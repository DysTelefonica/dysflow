import {
  buildMaintenanceRequest,
  buildQueryReadRequest,
  resolveIsDryRun,
} from "../../core/mapping/access-query-request-mapper.js";
import type { WriteExecutionPolicy } from "../../core/runtime/write-execution-policy.js";
import { isRecord } from "../../core/utils/index.js";
import { resultContractForDispatchTool } from "./contracts/dispatch-result-contracts.js";
import {
  enforceDestructiveToolConfirmation,
  isDestructiveTool,
  isDestructiveToolApplyCall,
} from "./destructive-tool-confirmation.js";
import {
  destinationRootRequired,
  enforceRequiresConfirmation,
  enrichmentForValidationMessage,
  erdOutsideProjectRoot,
  exportSourceGuardRefused,
  internalError,
  invalidInput,
  isWriteAllowed,
  mcpSchemaFor,
  normalizeLegacyReadToolDetails,
  remapLegacyReadToolCode,
  resolveGenerateErdTarget,
  withGenerateErdBackendRemediation,
  writesDisabled,
} from "./dispatch-common.js";
import type { GeneratedDispatchToolName } from "./dispatch-routes.js";
import { MCP_TOOL_ROUTES, queryActionFor } from "./dispatch-routes.js";
import {
  type DysflowMcpServices,
  type DysflowMcpTool,
  extractAccessPathFromInput,
  type McpAccessContextResolver,
  type McpWriteAccessResolver,
  resolveInScopeSecrets,
  translateCoreResultToMcpContent,
  withHumanCompileReminder,
} from "./result-translation.js";
import { getToolDefinition, isHiddenStubTool } from "./tool-parity-registry.js";
import { validateInput } from "./validator.js";
import { shapeVerifyCodeResponse, verifyCodeServiceInput } from "./verify-code-response-shaping.js";
import {
  requiresExportSourceConfirmation,
  resolveEffectiveDryRunInput,
} from "./write-execution-dispatch.js";

// ─── F13 — deprecated-parameter strip ─────────────────────────────────────────

/**
 * F13 (round-3 brief): the `compile` and `rollbackOnCompileFail` parameters
 * on `import_modules` / `import_all` were removed in v1.19.0 (#759, hard
 * break). The runtime no longer compiles; the human compiles in Access
 * (Debug > Compile) before re-running tests.
 *
 * Existing orchestrator briefs from before v1.19.0 still pass these
 * parameters. We honor the round-3 user direction by silently STRIPPING
 * the deprecated keys at the dispatch boundary (BEFORE `validateInput`),
 * so:
 *   - The schema layer (`validateInput`) keeps rejecting `compile` via
 *     `additionalProperties: false`. That preserves the v1.19.0 contract
 *     pinned by `test/adapters/mcp/schemas/vba-sync-schemas.test.ts`
 *     for direct-schema callers.
 *   - A consumer calling the dispatch handler with `compile: false` or
 *     `compile: true` (a legacy orchestrator brief) does NOT receive
 *     `MCP_INPUT_INVALID: compile is not allowed`. The call succeeds.
 *   - The forwarded payload to `vbaSyncToolService.execute` does NOT
 *     carry `compile` / `rollbackOnCompileFail` — the strip is real,
 *     not a bypass that leaves the deprecated keys in the downstream
 *     contract.
 *
 * A `console.warn` is emitted when `compile === true` (truthy) lands here:
 * before v1.19.0 that flag triggered `compile_vba`, which is the human's
 * job now. The silent no-op is intentional — the schema, the schema
 * rejection tests, and the dispatch strip are three independent pins so
 * any future re-introduction of the compile path is a deliberate PR.
 *
 * Returns the (possibly shallow-copied) input. The original object is
 * preserved when no strip is needed so consumers that pass a frozen
 * object don't see a clone they didn't ask for.
 */
function stripDeprecatedCompileParams(name: GeneratedDispatchToolName, input: unknown): unknown {
  const isImportTool = name === "import_modules" || name === "import_all";
  if (!isImportTool) return input;
  if (!isRecord(input)) return input;
  const hasCompile = hasOwn(input, "compile");
  const hasRollback = hasOwn(input, "rollbackOnCompileFail");
  if (!hasCompile && !hasRollback) return input;

  if (input.compile === true) {
    // compile:true used to invoke the (now-removed) compile_vba path. The
    // runtime no longer compiles; the human compiles in Access. Surface
    // the deprecation as a one-line warning so a consumer tailing stderr
    // sees the contract change without a hard error.
    console.warn(
      "[dysflow] import_modules/import_all 'compile:true' is a no-op since v1.19.0 (F13). " +
        "Import never compiles in place; call compile_binary (verified copy + backup) " +
        "or test_vba (sandbox copy) as a separate step.",
    );
  }

  // Shallow-copy excluding the deprecated keys. Preserve insertion order
  // for everything else so downstream consumers that read field order
  // (e.g. JSON.stringify snapshots in tests) see the same layout as the
  // no-strip call.
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "compile" || key === "rollbackOnCompileFail") continue;
    next[key] = value;
  }
  return next;
}

function normalizeFormSetPropertyInput(name: GeneratedDispatchToolName, input: unknown): unknown {
  if (name !== "form_set_property" || !isRecord(input)) return input;

  const hasPropertyName = hasOwn(input, "propertyName");
  const hasProperty = hasOwn(input, "property");
  if (!hasPropertyName && !hasProperty) return input;

  const { property: propertyAlias, ...rest } = input;
  return {
    ...rest,
    propertyName: hasPropertyName ? input.propertyName : propertyAlias,
  };
}

// ─── Dispatch tool factory ────────────────────────────────────────────────────

export function createDispatchTool(
  name: GeneratedDispatchToolName,
  services: DysflowMcpServices,
  writesEnabled: boolean,
  writeAccessResolver: McpWriteAccessResolver | undefined,
  env: Record<string, string | undefined>,
  // Issue #785 (v2.1.1) — resolved write-execution policy. Defaults to
  // `safe-by-default` so legacy call sites (no `writeExecutionPolicy`
  // option) keep byte-for-byte identical behavior. In `developer` mode the
  // policy helper injects `dryRun: false` on `routine-dev-write` tools when
  // the caller omitted both `dryRun` and `apply`; everywhere else
  // (other modes, other risks) the helper returns the input verbatim.
  writeExecutionPolicy: WriteExecutionPolicy = "safe-by-default",
  // Issue #785 (v2.1.1) — per-call MCP access-context resolver used by
  // the export-source guard to read the project's active source root.
  // Optional; when omitted the guard is best-effort (no refusal for
  // would-be source-overlap cases that depend on the project root) but
  // keeps every existing contract intact. Production wiring
  // (`createDysflowMcpTools` in tools.ts) forwards the same resolver
  // already wired for the canonical tool handlers.
  accessContextResolver?: McpAccessContextResolver,
): DysflowMcpTool {
  const definition = getToolDefinition(name);
  const schema = mcpSchemaFor(name);
  const route = MCP_TOOL_ROUTES[name];
  // Route metadata is the only write-intent declaration. Raw binary writers
  // use `always-gated`; preview-capable and service-plan tools resolve the
  // caller's canonical apply/dryRun input before the write gate.
  const isBinaryWrite = route.kind === "vba-sync" && route.mutatesBinary;
  const isFilesystemWrite = route.kind === "vba-sync" && route.mutatesFilesystem;
  const isAlwaysGatedWrite = route.kind === "vba-sync" && route.writeIntent === "always-gated";

  const isWriteGated =
    (route.kind === "query-maintenance" && route.queryMode === "write") ||
    isBinaryWrite ||
    isFilesystemWrite;

  return {
    name,
    description: definition.description,
    inputSchema: schema,
    resultContract: resultContractForDispatchTool(name),
    hidden: isHiddenStubTool(name) ? true : undefined,
    handler: async (input, context) => {
      // F13 — strip the v1.18-and-earlier `compile` / `rollbackOnCompileFail`
      // params from import_modules/import_all inputs BEFORE schema
      // validation. See the `stripDeprecatedCompileParams` doc comment for
      // the rationale; tests pin the contract at
      // `test/adapters/mcp/import-modules-compile-flag.test.ts`.
      let normalizedInput = stripDeprecatedCompileParams(name, input);
      normalizedInput = normalizeFormSetPropertyInput(name, normalizedInput);
      const validation = validateInput(normalizedInput, schema);
      if (validation !== undefined) {
        if (
          isDestructiveToolApplyCall(normalizedInput, name) &&
          isRecord(normalizedInput) &&
          normalizedInput.implements_check !== undefined
        ) {
          const destructiveRejection = enforceDestructiveToolConfirmation(normalizedInput, name);
          if (destructiveRejection?.error?.rejectedFlag === "implements_check") {
            return destructiveRejection;
          }
        }
        // Issue #1078 / #757 (C4) — `enrichmentForValidationMessage`
        // produces the structured enrichment (rejectedFlag /
        // rejectedFlags / toolCommitFlag / remediation) for the two
        // known shape variants of `validateInput` output. The legacy
        // text body is preserved so regex consumers keep working;
        // the structured `error` block is additive.
        const enrichment = enrichmentForValidationMessage(validation, name, schema);
        if (enrichment !== undefined) {
          return invalidInput(validation, undefined, enrichment);
        }
        return invalidInput(validation, undefined, { toolName: name });
      }
      if (
        name === "export_modules" &&
        isRecord(normalizedInput) &&
        normalizedInput.allowExternalDestinationRoot === true &&
        normalizedInput.apply !== false
      ) {
        return invalidInput(
          "allowExternalDestinationRoot is allowed only with explicit apply:false on export_modules.",
          "Use apply:false for an external preview destination. External filesystem writes remain forbidden.",
          { rejectedFlag: "allowExternalDestinationRoot", toolName: name },
        );
      }
      // Issue #785 (v2.1.1) — inject the policy-driven dry-run default
      // AFTER `stripDeprecatedCompileParams` (so the strip runs on the
      // caller-supplied payload, untouched by the policy injection) and
      // AFTER `validateInput` (so the helper only sees shape-valid input;
      // an invalid payload is rejected with `MCP_INPUT_INVALID` before
      // any policy application). `resolveEffectiveDryRunInput` returns
      // the input verbatim when the caller expressed explicit intent
      // (`dryRun` or `apply` key present) or when the tool is in the
      // route-declared service-plan family. Only
      // `routine-dev-write` tools in `developer` mode without explicit
      // flags receive `dryRun: false`.
      normalizedInput = resolveEffectiveDryRunInput(name, writeExecutionPolicy, normalizedInput);
      // #694 — relink_directory rejects inline raw passwords before any write-gate
      // response, so callers always receive the security-specific remediation.
      // passwordEnv is resolved via the env callback and never appears in transcripts.
      if (name === "relink_directory") {
        const inputRecord = isRecord(normalizedInput) ? normalizedInput : {};
        const hasInlinePassword =
          hasOwn(inputRecord, "backendPassword") || hasOwn(inputRecord, "password");
        if (hasInlinePassword) {
          return invalidInput(
            "relink_directory does not accept raw inline 'backendPassword' or 'password'. " +
              "Use 'passwordEnv' to name an environment variable containing the password " +
              "instead. " +
              'Example: { "passwordEnv": "DYSFLOW_BACKEND_PASSWORD" }',
            "Use 'passwordEnv' instead of inline 'backendPassword' or 'password'. " +
              'Example: { "passwordEnv": "DYSFLOW_BACKEND_PASSWORD" }',
          );
        }
      }
      const destructiveConfirmation = enforceDestructiveToolConfirmation(normalizedInput, name);
      if (destructiveConfirmation !== undefined) return destructiveConfirmation;
      // Diagnostic confirmation remains separate from the six mandatory
      // destructive-operation tokens. A satisfied destructive call must not
      // be reinterpreted as an unknown Doctor check.
      if (!isDestructiveTool(name)) {
        const confirmationCheck = enforceRequiresConfirmation(normalizedInput, name);
        if (confirmationCheck !== undefined) return confirmationCheck;
      }
      // DELTA-003 — filesystem-mutating dispatch tools reject arguments:{} with
      // MCP_INPUT_INVALID. Empty input does NOT silently target the startup
      // config (inputTargetsConfig returns false for {}), so a filesystem write
      // like catalog_add_control/generate_form would otherwise bypass
      // identification and either short-circuit to startup.allowWrites or fail
      // ambiguously. Binary-mutating tools (compile_vba, delete_module, ...)
      // are gated by MCP_WRITES_DISABLED instead — the binary IS the startup
      // binary, so empty input is still meaningful there.
      // Issue #1861 — generate_erd({}) is meaningful: it targets the
      // committed project ERD, so it is exempt from the empty-input guard.
      if (isWriteGated && isFilesystemWrite && name !== "generate_erd") {
        const inputRecord = isRecord(normalizedInput) ? normalizedInput : {};
        if (Object.keys(inputRecord).length === 0) {
          return invalidInput(
            `${name} requires explicit projectId, accessPath, projectRoot, or another identifying field — empty input does not target the startup config.`,
          );
        }
      }
      const isDryRun = isAlwaysGatedWrite ? false : resolveIsDryRun(normalizedInput);
      // Issue #1861 — the ERD is a documentation export. When its resolved
      // output file lies inside the project root it runs without write
      // permission; any other target keeps the write gate, and with writes
      // disabled an outside target is refused as OUTSIDE_PROJECT_ROOT.
      let isProjectDocumentationExport = false;
      if (name === "generate_erd") {
        const erdTarget = await resolveGenerateErdTarget(normalizedInput, accessContextResolver);
        // Issue #1913 — forward the resolved backend so Generate-ERD never
        // falls back to scanning the current directory when the project
        // config already names it. An explicit backendPath input wins.
        if (
          erdTarget.kind !== "unresolved" &&
          erdTarget.backendPath !== undefined &&
          !(isRecord(normalizedInput) && typeof normalizedInput.backendPath === "string")
        ) {
          normalizedInput = {
            ...(isRecord(normalizedInput) ? normalizedInput : {}),
            backendPath: erdTarget.backendPath,
          };
        }
        if (erdTarget.kind === "inside") {
          isProjectDocumentationExport = true;
          normalizedInput = {
            ...(isRecord(normalizedInput) ? normalizedInput : {}),
            erdPath: erdTarget.erdPath,
          };
        } else if (
          erdTarget.kind === "outside" &&
          !(await isWriteAllowed(normalizedInput, writesEnabled, writeAccessResolver))
        ) {
          return erdOutsideProjectRoot({
            toolName: name,
            erdPath: erdTarget.erdPath,
            projectRoot: erdTarget.projectRoot,
          });
        }
      }
      if (
        isWriteGated &&
        !isDryRun &&
        !isProjectDocumentationExport &&
        !(await isWriteAllowed(normalizedInput, writesEnabled, writeAccessResolver))
      ) {
        return writesDisabled(name);
      }
      switch (route.kind) {
        case "vba-sync": {
          // Issue #1226 — pre-resolve destinationRoot gate. The
          // export-source guard (#785) fires AFTER resolution, on the
          // post-resolve destination/sourceRoot pair. Before the guard
          // can fire, the caller MUST declare where bytes land. The
          // gate below catches three ways to satisfy the contract:
          //   1. `params.destinationRoot: string`
          //   2. `params.exportPath: string` (legacy alias — converted
          //      to `destinationRoot` by the adapter for write tools)
          //   3. `params.allowConfiguredDestinationRoot: true` (opt-in)
          // Any other shape → `DESTINATION_ROOT_REQUIRED`. The check
          // is strictly pre-resolve: it does NOT consult the configured
          // value, so a stale `.dysflow/project.json` cannot silently
          // satisfy the contract.
          //
          // Scoped to `export_modules` / `export_all` because those
          // are the two write-class tools where the silent config
          // fallback was the documented footgun. Other vba-sync
          // writers (import_modules, import_all, sync_binary,
          // delete_module, fix_encoding) follow their own pre-flight
          // contracts and are not affected.
          if (name === "export_modules" || name === "export_all") {
            const inputRecord = isRecord(normalizedInput) ? normalizedInput : {};
            const explicitDestinationRoot =
              typeof inputRecord.destinationRoot === "string" &&
              inputRecord.destinationRoot.length > 0;
            const explicitExportPath =
              typeof inputRecord.exportPath === "string" && inputRecord.exportPath.length > 0;
            const optedInToConfig = inputRecord.allowConfiguredDestinationRoot === true;
            if (!explicitDestinationRoot && !explicitExportPath && !optedInToConfig) {
              return destinationRootRequired({
                toolName: name,
                missingFields: ["destinationRoot", "allowConfiguredDestinationRoot"],
              });
            }
          }
          // Issue #785 (v2.1.1) — export-source guard fires here, before
          // forwarding to `vbaSyncToolService.execute`. The guard is
          // policy-driven (developer mode only), execute-mode-only (plan
          // calls bypass via the dispatch-seam `dryRun` injection), and
          // bypassed by `confirmOverwriteSource: true`.
          //
          // Source-root resolution priority:
          //   1. The MCP access-context resolver (when provided) — the
          //      authoritative project-level source root from the loaded
          //      project config.
          //   2. Fallback: the caller's `params.destinationRoot` — what
          //      THEY declared as their source/exec root. This is not
          //      authoritative (the resolver is) but lets the guard fire
          //      in tests and in single-project servers without the
          //      resolver, AND catches the common mistake of
          //      `exportPath: <caller-declared-root>`.
          //
          // Project-resolution failures must NOT escalate into a refusal:
          // the export-source guard is best-effort; the write-gate and
          // the adapter-level guards remain authoritative.
          let sourceRootForGuard: string | undefined;
          if (accessContextResolver !== undefined) {
            try {
              const contextResult = await accessContextResolver(normalizedInput);
              if (contextResult.ok) {
                sourceRootForGuard = contextResult.data.destinationRoot;
              }
            } catch {
              // Fall through to the input-derived fallback.
            }
          }
          if (sourceRootForGuard === undefined && isRecord(normalizedInput)) {
            const fallbackDestinationRoot = normalizedInput.destinationRoot;
            if (typeof fallbackDestinationRoot === "string") {
              sourceRootForGuard = fallbackDestinationRoot;
            }
          }
          if (sourceRootForGuard !== undefined) {
            const destinationForGuard = isRecord(normalizedInput)
              ? typeof normalizedInput.exportPath === "string"
                ? normalizedInput.exportPath
                : typeof normalizedInput.destinationRoot === "string"
                  ? normalizedInput.destinationRoot
                  : undefined
              : undefined;
            const refusal = requiresExportSourceConfirmation(
              name,
              writeExecutionPolicy,
              normalizedInput,
              {
                destination: destinationForGuard,
                sourceRoot: sourceRootForGuard,
              },
            );
            if (refusal !== undefined) {
              return exportSourceGuardRefused({
                toolName: refusal.toolName,
                destination: refusal.destination,
                sourceRoot: refusal.sourceRoot,
              });
            }
          }
          if (services.vbaSyncToolService !== undefined) {
            // PR-1 (issue #762, v1.20.0) — wrap the vba-sync result with the
            // human-compile reminder surface when the per-project pending flag
            // is set. The flag is keyed by `accessPath`, sourced from the
            // caller's input (explicit override) or the project config.
            //
            // F13 — forward `normalizedInput` (the post-strip payload) so the
            // vbaSyncToolService never sees `compile` / `rollbackOnCompileFail`,
            // even if the caller passed them. The strip happens at the dispatch
            // boundary; downstream contracts (the VBA-sync port, the vba-modules
            // adapter) only see the cleaned payload.
            //
            // #980 — wrap unexpected throws from `vbaSyncToolService.execute`
            // (synchronous OR async-rejected promise) with an INTERNAL_ERROR
            // envelope. The wire response carries the JS error class name in
            // `details.errorClass` and a sanitized message; raw stacks NEVER
            // reach the MCP wire. This applies to BOTH read and write tools so
            // any unexpected throw from a vba-sync service is observable from
            // the same envelope shape across the whole taxonomy.
            //
            // #980 — when the service returns a legacy runner-layer code
            // (`CONFIG_TARGET_NOT_FOUND`, `BINARY_ALREADY_LOCKED`,
            // `ACCESS_PASSWORD_INVALID`, `ACCDB_FORMAT_UNSUPPORTED`) the
            // dispatch boundary remaps it to the canonical #980 taxonomy
            // (`BINARY_NOT_FOUND`, `BINARY_LOCKED`, `BINARY_PASSWORD_INVALID`,
            // `BINARY_FORMAT_UNSUPPORTED`) BEFORE the envelope reaches the
            // translator. The original message + remediation + details survive
            // the translation so consumers see the canonical code with the
            // runner's diagnostics intact.
            let coreResult: Awaited<
              ReturnType<NonNullable<typeof services.vbaSyncToolService>["execute"]>
            >;
            const diagnostic =
              name === "verify_code" &&
              isRecord(normalizedInput) &&
              normalizedInput.diagnostic === true;
            const serviceInput =
              name === "verify_code" ? verifyCodeServiceInput(normalizedInput) : normalizedInput;
            try {
              // Issue #1990 — test_vba reports one progress notification per
              // finished test and is cancellable: it runs against a temporary
              // sandbox copy, never the configured binary.
              coreResult =
                name === "test_vba"
                  ? await services.vbaSyncToolService.execute(name, serviceInput, {
                      onProgress: context?.sendProgress,
                      signal: context?.signal,
                    })
                  : await services.vbaSyncToolService.execute(name, serviceInput);
            } catch (caught) {
              const err = caught instanceof Error ? caught : new Error(String(caught));
              return internalError({ error: err });
            }
            if (!coreResult.ok) {
              const remappedCode = remapLegacyReadToolCode(coreResult.error.code);
              if (remappedCode !== coreResult.error.code) {
                coreResult = {
                  ...coreResult,
                  error: {
                    ...coreResult.error,
                    code: remappedCode,
                    ...(coreResult.error.details !== undefined
                      ? {
                          details: normalizeLegacyReadToolDetails(
                            coreResult.error.code,
                            coreResult.error.details,
                          ),
                        }
                      : {}),
                  },
                };
              }
            }
            if (name === "generate_erd") {
              coreResult = withGenerateErdBackendRemediation(coreResult, serviceInput);
            }
            const resultForWire =
              name === "verify_code" && coreResult.ok
                ? {
                    ...coreResult,
                    data: shapeVerifyCodeResponse(coreResult.data, { diagnostic }),
                  }
                : coreResult;
            const mcpResult = translateCoreResultToMcpContent(resultForWire);
            const accessPath = extractAccessPathFromInput(normalizedInput);
            if (accessPath === undefined) return mcpResult;
            return withHumanCompileReminder(mcpResult, { toolName: name, accessPath });
          }
          return {
            isError: true,
            ok: false,
            content: [
              {
                type: "text",
                text: `MCP_SERVICE_UNAVAILABLE: ${name} requires the VBA sync service to be configured.`,
              },
            ],
          };
        }
        case "query-maintenance": {
          // route.queryMode is the single source of truth (narrowed to "read" | "write"
          // by the query-maintenance branch). No second lookup, no "write" fallback.
          const maintenanceRequest = buildMaintenanceRequest(
            queryActionFor(name),
            route.queryMode,
            // #847 — forward `normalizedInput` (post-strip, post-#785 policy
            // injection), NOT the raw `input`. The write-gate and `isDryRun`
            // above are computed from `normalizedInput`; building the request
            // from `input` dropped the policy-injected `dryRun: false`, so a
            // developer-mode routine-dev-write (link_tables, relink_tables,
            // unlink_table, localize_backend_links) passed the gate as a real
            // write yet silently planned. Mirrors the `vba-sync` branch (F13).
            normalizedInput,
            (key) => env[key],
          );
          // Only backendPassword is passed as an in-scope secret here, by design —
          // this is NOT a missing-accessPassword-redaction defect. The
          // AccessPowerShellRunner owns accessPassword and already redacts it from
          // EVERY error message at the source (secrets = [accessPassword,
          // backendPassword]) before any failureResult reaches this sink, and the
          // value travels to PowerShell via env only, never argv. backendPassword is
          // re-passed here only as belt-and-suspenders / HTTP parity (#429).
          // Verified by test/core/runner/access-runner-error-redaction.test.ts.
          return translateCoreResultToMcpContent(
            await services.queryService.execute(maintenanceRequest),
            resolveInScopeSecrets(maintenanceRequest.backendPassword),
          );
        }
        case "query-read":
          return translateCoreResultToMcpContent(
            await services.queryService.execute(buildQueryReadRequest(queryActionFor(name), input)),
          );
      }
    },
  };
}

function hasOwn(value: unknown, key: string): boolean {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key);
}
