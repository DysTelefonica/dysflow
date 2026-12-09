import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  DEFAULT_NEGOTIATED_PROTOCOL_VERSION,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { DysflowConfig } from "../../core/config/dysflow-config.js";
import { type DysflowError, failureResult, successResult } from "../../core/contracts/index.js";
import { AccessOperationCleanupService } from "../../core/operations/access-operation-cleanup.js";
import {
  type AccessOperationRecord,
  createInMemoryAccessOperationRegistry,
  createProjectAccessOperationRegistry,
} from "../../core/operations/access-operation-registry.js";
import { AccessOrphanCleanupService } from "../../core/operations/access-orphan-cleanup.js";
import { createCleanStaleMarkersService } from "../../core/operations/clean-stale-markers-service.js";
import { AccessPowerShellRunner } from "../../core/runner/access-runner.js";
import { AccessDiagnosticsService } from "../../core/services/diagnostics-service.js";
import { AccessQueryService } from "../../core/services/query-service.js";
import { AccessVbaService } from "../../core/services/vba-service.js";
import {
  createSchemaAdvertisementAccountant,
  type SchemaAdvertisementAccountant,
  type SchemaAdvertisementObservation,
  type SchemaAdvertisementRecorder,
} from "../../core/telemetry/schema-advertisement.js";
import { isRecord, truthy } from "../../core/utils/index.js";
import { readPackageVersionNear } from "../../core/utils/package-info.js";
import { resolveDocumentationBundleStatusNearModule } from "../../shared/install-docs.js";
import { createDefaultCodeGraphVbaInvoker } from "../codegraph-vba/index.js";
import { loadDysflowConfigAsync } from "../config/dysflow-config-node.js";
import { diagnoseProjectConfig } from "../config/project-config-diagnostic.js";
import { nodeRegistryFileSystem } from "../operations/node-registry-file-system.js";
import { nodeStaleMarkerFileSystem } from "../operations/node-stale-marker-file-system.js";
import { createDefaultPowerShellExecutor } from "../powershell/default-executor.js";
import {
  createWindowsAccessOperationPreflightCleanup,
  WindowsMsAccessProcessInspector,
  WindowsMsAccessProcessScanner,
  WindowsProcessKiller,
} from "../process/windows-processes.js";
import { nodeLockFileSystem } from "../runner/node-lock-file-system.js";
import { createNodeVbaSourceResolver } from "../services/node-vba-source-resolver.js";
import { VbaSyncAdapter } from "../vba-sync/vba-sync-adapter.js";
import { isAdvertisedUnderSurface, type ToolSurface } from "./agent-workflow-registry.js";
import {
  RESULT_CONTRACT_VIOLATION,
  type ResultContractViolationDiagnostic,
  type ResultValidationPolicy,
  resolveResultValidationPolicy,
  validateToolResult,
} from "./contracts/result-validation.js";
import { MCP_TOOL_ROUTES, type McpToolRoute } from "./dispatch-routes.js";
import {
  buildInvocationTelemetryEntry,
  createInvocationTelemetryContextResolver,
  createSchemaAdvertisementRecorder,
  type InvocationTelemetryContextResolver,
  type InvocationTelemetryRecorder,
  resolveInvocationWriteIntent,
} from "./invocation-telemetry.js";
import { MCP_TOOL_CONTRACTS } from "./mcp-tool-contracts.js";
import { projectContextMissingError } from "./project-context-missing.js";
import { withWireResponseEnvelope } from "./response-envelope.js";
import { type McpToolResult, withSchemaVersion } from "./result-translation.js";
import { createSessionProjectRoot } from "./session-project-root.js";
import { DEFAULT_MAX_REQUEST_BYTES, SizeLimitTransform } from "./stdio-size-guard.js";
import {
  buildHiddenToolRegistry,
  wrapWithErrorAbsorber,
  wrapWithSanitizer,
} from "./stdio-wrappers.js";
import {
  buildCompactToolAdvertisementDescription,
  buildCompactToolAdvertisementMetadata,
  compactToolInputSchema,
} from "./tool-advertisement.js";
import { createDysflowMcpTools, type DysflowMcpServices, type DysflowMcpTool } from "./tools.js";
import type { McpToolContext } from "./types.js";
import { unknownToolResult } from "./unknown-tool-result.js";

const SERVER_VERSION = readPackageVersionNear(import.meta.url);
const MAX_UNAVAILABLE_SERVICE_CACHE_ENTRIES = 16;

/** Short bootstrap guidance returned in the MCP initialize result. */
export const INITIALIZE_INSTRUCTIONS =
  "Bootstrap: call get_capabilities({ view: 'compact' }), then schema({ view: 'index' }) to choose a tool and describe_tool({ name: '<tool>', sections: ['parameters'] }) for one-tool details.";

// MCP protocol version this server targets.
//
// Protocol negotiation is owned by the official SDK (McpServer +
// StdioServerTransport handle the initialize handshake). This constant is a
// maintenance marker that MUST reflect what the SDK actually negotiates, so it
// is DERIVED from the SDK's own `DEFAULT_NEGOTIATED_PROTOCOL_VERSION` rather
// than hand-maintained — that way it can never silently drift from reality.
// The SDK additionally supports up to `LATEST_PROTOCOL_VERSION`.
// Check https://spec.modelcontextprotocol.io for newer revisions.
export const MCP_PROTOCOL_VERSION = DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
export const MCP_PROTOCOL_VERSION_LATEST_SUPPORTED = LATEST_PROTOCOL_VERSION;

/**
 * Maintenance marker for the targeted MCP protocol version.
 *
 * Bumping `MCP_PROTOCOL_VERSION` requires updating this object in the same
 * commit so the protocol change is mechanically auditable:
 *   - `version` must stay equal to `MCP_PROTOCOL_VERSION`
 *   - `reviewedAt` records the date the upstream MCP spec was last cross-checked
 *   - `specRef` cites the upstream MCP spec revision that justifies the bump
 *
 * The release checklist (docs/release-checklist.md) must be reviewed before
 * tagging a release. See docs/testing/mcp-protocol-maintenance.md for the
 * hand-written JSON-RPC adapter policy.
 */
export const MCP_PROTOCOL_VERSION_REVIEW = {
  version: MCP_PROTOCOL_VERSION,
  // DELTA-012 — bump reviewedAt on each upstream MCP spec cross-check. The
  // Vitest age gate in test/adapters/mcp/stdio-protocol-review.test.ts
  // fails when this is older than 90 days; see
  // docs/testing/mcp-protocol-maintenance.md.
  reviewedAt: "2026-09-28",
  specRef: "https://modelcontextprotocol.io/specification/2025-03-26",
} as const;

export { DEFAULT_MAX_REQUEST_BYTES };

/** Resolve the write policy advertised by startup-scoped MCP tools. */
export function resolveStartupWriteExecutionPolicy(
  config?: DysflowConfig,
): "safe-by-default" | "developer" {
  return config?.writeExecutionPolicy ?? "safe-by-default";
}

/** Resolve `tools/list` surface precedence: CLI > project config > core. */
export function resolveToolSurface(
  config: DysflowConfig | undefined,
  override: ToolSurface | undefined,
): ToolSurface {
  return override ?? config?.mcp?.toolSurface ?? "core";
}

export type StdioServerOptions = NonNullable<Parameters<typeof startWithSdkServer>[2]>;

/**
 * The tools and server options of the stdio MCP server, built from the
 * startup config exactly as `startMcpStdioAdapter` serves them. Issue #1993 —
 * the detached test runner calls `test_vba` through this same tool set, so its
 * stored result equals the synchronous one.
 */
export async function createStdioToolRuntime(
  config?: DysflowConfig,
  options?: { writesEnabled?: boolean; toolSurfaceOverride?: ToolSurface },
): Promise<{ tools: DysflowMcpTool[]; serverOptions: StdioServerOptions }> {
  const configResult =
    config === undefined ? await loadDysflowConfigAsync() : { ok: true as const, data: config };
  // Issue #1867 — the project resolve_project fixes for this session. The tool
  // surface sets it; every per-input resolver reads it as the fallback cwd.
  const sessionProjectRoot = createSessionProjectRoot();
  const sessionOptions = { sessionCwd: sessionProjectRoot.get };
  const writesEnabled = options?.writesEnabled ?? true;
  const services = createDynamicServices(
    configResult.ok ? configResult.data : undefined,
    configResult.ok ? undefined : configResult.error,
    // Issue #1993 — a detached test_vba records this switch, so its runner
    // serves the replay with the same one instead of forcing writes on.
    { ...sessionOptions, sessionWritesEnabled: writesEnabled },
  );
  const startupConfig = configResult.ok ? configResult.data : undefined;
  // Issue #1492 — resolve the effective tool surface.
  // Precedence: CLI override > project config > default "core".
  const toolSurface = resolveToolSurface(startupConfig, options?.toolSurfaceOverride);

  const tools = createDysflowMcpTools({
    services,
    writes: writesEnabled,
    toolSurface, // Issue #1492 — propagate to bootstrap + tools/list filter
    sessionProjectRoot,
    writeAccessResolver: async (input) =>
      resolveMcpWriteAccessForInput(input, startupConfig, sessionOptions),
    env: process.env,
    // #674 — per-input allowedProcedures resolution. The MCP gate (see
    // canonical-handlers.ts:ensureProcedureAllowed) now sees the allowlist
    // of the project the input targets, not the startup one. Without this,
    // a caller could pass the gate with project A's allowlist and execute
    // against project B's binary.
    allowedProcedures: async (input) => {
      const configResult = await resolveConfigForInput(input, sessionOptions);
      if (!configResult.ok) return undefined;
      return configResult.data.allowedProcedures;
    },
    // The procedure gate is default-allow and enforces the allowlist only for
    // projects that declare `capabilities.procedures.strictMode: true`. This
    // resolver reads that flag from the config of the project the input
    // targets, for the same cross-project reason as the allowlist above.
    procedureStrictMode: async (input) => {
      const configResult = await resolveConfigForInput(input, sessionOptions);
      if (!configResult.ok) return undefined;
      return configResult.data.procedureStrictMode;
    },
    accessContextResolver: async (input) =>
      resolveMcpAccessContextForInput(input, startupConfig, sessionOptions),
    projectConfigResolver: (input, cwd = process.cwd()) =>
      diagnoseProjectConfig(
        cwd,
        typeof input === "object" && input !== null ? (input as Record<string, string>) : {},
      ),
    // Issue #940 — documentation bundle resolver. Probes the live install
    // for the diagnostic markdown files so `get_capabilities` can report
    // which docs are present without an explicit filesystem call from the
    // caller. Prefer the packaged entry point's runtime over ambient variables;
    // long-lived MCP clients can retain a stale DYSFLOW_HOME across updates.
    documentationBundleResolver: () =>
      resolveDocumentationBundleStatusNearModule(import.meta.url, process.env, SERVER_VERSION),
    cwd: process.cwd(),
    // allowWrites: leave undefined → defaults to writesEnabled at the
    // capabilities snapshot layer.
    projectId: undefined,
    // #731 — startup project's lint rule overrides (e.g. enabled:false
    // for identifier-safety on a legacy Spanish project). Surfaced into
    // lint_module so it honors opt-outs and triggers the legacy
    // auto-detection downgrade.
    lintOverrides: startupConfig?.lintRulesOverride ?? {},
    // Issue #789 — opt-in to the historical strict (error) severity for
    // the `identifier-safety` non-ASCII check. Resolved from
    // `capabilities.lint.identifierSafety.strictNonAscii` in
    // `.dysflow/project.json`. Default `false`; when `true` the
    // `lint_module` tool restores the legacy strict contract.
    lintIdentifierSafetyStrict: startupConfig?.lintIdentifierSafetyStrict === true,
    // PR-1 (issue #762, v1.20.0) — forward the resolved front-end `.accdb`
    // path so `get_capabilities` can surface the per-project
    // `humanCompilePending` flag from the process-local state cache.
    accessDbPath: startupConfig?.accessDbPath,
    writeExecutionPolicy: resolveStartupWriteExecutionPolicy(startupConfig),
    resultValidationPolicy: "enforce",
  });

  // New SDK-based path: wire SizeLimitTransform → StdioServerTransport → McpServer.
  const fallbackTelemetryCwd = startupConfig?.projectRoot ?? process.cwd();
  const serverOptions: StdioServerOptions = {
    resultValidationPolicy: "enforce",
    toolSurface,
    // Issue #1459 — the advertisement stream follows the same enable flag as
    // the invocation stream, so a project that opted out of telemetry opts out
    // of both. It is project-local and resolved once at startup: `tools/list`
    // carries no arguments, so there is no per-call project to resolve.
    schemaAdvertisementRecorder: createSchemaAdvertisementRecorder({
      cwd: fallbackTelemetryCwd,
      enabled: startupConfig?.invocationTelemetryEnabled !== false,
    }),
    invocationContextResolver: createInvocationTelemetryContextResolver({
      fallback: {
        cwd: fallbackTelemetryCwd,
        enabled: startupConfig?.invocationTelemetryEnabled !== false,
        writeExecutionPolicy: resolveStartupWriteExecutionPolicy(startupConfig),
      },
      resolveTarget: async (input) => {
        const params = isRecord(input) ? input : {};
        const callCwd = stringOrUndefined(params.cwd);
        const result = await resolveConfigForInput(input, {
          cwd: callCwd ?? fallbackTelemetryCwd,
        });
        if (!result.ok) return undefined;
        return {
          cwd: result.data.projectRoot ?? callCwd ?? fallbackTelemetryCwd,
          enabled: result.data.invocationTelemetryEnabled !== false,
          writeExecutionPolicy: resolveStartupWriteExecutionPolicy(result.data),
        };
      },
    }),
  };
  return { tools, serverOptions };
}

export async function startMcpStdioAdapter(
  config?: DysflowConfig,
  options?: { writesEnabled?: boolean; toolSurfaceOverride?: ToolSurface },
): Promise<void> {
  const { tools, serverOptions } = await createStdioToolRuntime(config, options);
  await startWithSdkServer(tools, undefined, serverOptions);
}

/**
 * Starts an McpServer backed by the official SDK transport.
 *
 * Hidden tools are registered via server.tool() so the SDK's tools/call handler
 * dispatches them normally. We override tools/list via server.server.setRequestHandler
 * to strip hidden tools from the advertised list — keeping them callable but invisible
 * to clients that enumerate tools.
 *
 * SizeLimitTransform guards stdin: oversized lines emit a -32700 error frame and are
 * dropped; normal lines pass through for JSON-RPC parsing by StdioServerTransport.
 *
 * @param tools - The tools to register.
 * @param transport - Optional transport override. When provided, the SizeLimitTransform
 *   and StdioServerTransport are skipped. Used in tests with InMemoryTransport.
 */
type SendNotificationFn = (n: unknown) => Promise<unknown>;

interface ProgressExtra {
  sendNotification: SendNotificationFn;
}

/**
 * Build a progress notifier that catches sendNotification rejections so they
 * never escape as unhandledRejection. Logs only when DYSFLOW_DEBUG_PROGRESS
 * is set (opt-in verbose mode); silently swallows otherwise.
 *
 * Extracted as a pure helper (DELTA-008) so it can be unit-tested directly
 * with a mock `sendNotification` that rejects — the SDK's InMemoryTransport
 * does not propagate client-side onprogress throws back to the server's
 * sendNotification, so the only way to exercise the .catch path is to
 * invoke the closure with a rejecting notifier.
 */
export function createProgressNotifier(
  progressToken: string | number | undefined,
  extra: ProgressExtra,
): McpToolContext["sendProgress"] {
  if (progressToken === undefined) return undefined;
  return (progress, total, message) => {
    extra
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          ...(total !== undefined ? { total } : {}),
          ...(message !== undefined ? { message } : {}),
        },
      })
      .catch((err: unknown) => {
        if (process.env.DYSFLOW_DEBUG_PROGRESS === "true") {
          process.stderr.write(`[dysflow] sendProgress error: ${String(err)}\n`);
        }
      });
  };
}

/**
 * Issue #2027 — keepalive cadence. MCP clients reset their request deadline
 * (~60 s by default) on `notifications/progress`, so a tool that outlives it
 * (verify_code / import_modules on a large front) stays alive on the client.
 * `DYSFLOW_PROGRESS_HEARTBEAT_MS` overrides the cadence; `0` disables it.
 */
const DEFAULT_PROGRESS_HEARTBEAT_MS = 15_000;
/** test_vba reports its own per-test progress (#1990); a heartbeat would interleave with it. */
const HEARTBEAT_EXEMPT_TOOLS = new Set(["test_vba"]);

function resolveHeartbeatMs(): number {
  const raw = process.env.DYSFLOW_PROGRESS_HEARTBEAT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PROGRESS_HEARTBEAT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_PROGRESS_HEARTBEAT_MS;
}

const DEFAULT_ABANDONED_RECORD_GRACE_MS = 3_000;

function resolveAbandonedRecordGraceMs(): number {
  const parsed = Number(process.env.DYSFLOW_ABANDONED_RECORD_GRACE_MS);
  return process.env.DYSFLOW_ABANDONED_RECORD_GRACE_MS !== undefined &&
    Number.isFinite(parsed) &&
    parsed >= 0
    ? parsed
    : DEFAULT_ABANDONED_RECORD_GRACE_MS;
}

/** Starts the keepalive; returns the stop function. No-op without a progress callback. */
function startProgressHeartbeat(
  toolName: string,
  sendProgress: McpToolContext["sendProgress"],
): () => void {
  const intervalMs = resolveHeartbeatMs();
  if (sendProgress === undefined || intervalMs === 0 || HEARTBEAT_EXEMPT_TOOLS.has(toolName)) {
    return () => undefined;
  }
  const startedAt = performance.now();
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    const elapsedS = Math.round((performance.now() - startedAt) / 1000);
    sendProgress(tick, undefined, `${toolName} still running (${elapsedS}s elapsed)`);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function startWithSdkServer(
  tools: DysflowMcpTool[],
  transport?: import("@modelcontextprotocol/sdk/shared/transport.js").Transport,
  options: {
    resultValidationPolicy?: ResultValidationPolicy;
    reportResultContractViolation?: (diagnostic: ResultContractViolationDiagnostic) => void;
    invocationRecorder?: InvocationTelemetryRecorder;
    invocationContextResolver?: InvocationTelemetryContextResolver;
    /**
     * Issue #1459 — schema-advertisement accounting. Optional: when absent,
     * `tools/list` behaves exactly as before and records nothing.
     */
    schemaAdvertisementRecorder?: SchemaAdvertisementRecorder;
    writeExecutionPolicy?: "safe-by-default" | "developer";
    /** Issue #1492 — advertised tool surface (default "core"). */
    toolSurface?: ToolSurface;
  } = {},
): Promise<void> {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const hiddenRegistry = buildHiddenToolRegistry(tools);

  const server = new McpServer(
    { name: "dysflow", version: SERVER_VERSION },
    { instructions: INITIALIZE_INSTRUCTIONS },
  );

  // Register capabilities and handlers directly on the underlying Server to avoid
  // overload ambiguity from passing raw JSON Schema objects to server.tool().
  server.server.registerCapabilities({ tools: {} });

  const advertisementAccountant = createSchemaAdvertisementAccountant();

  const activeSurface: ToolSurface = options.toolSurface ?? "core";
  server.server.setRequestHandler(ListToolsRequestSchema, () => {
    const advertised = tools
      .filter((t) => !hiddenRegistry.has(t.name))
      .filter((t) => isAdvertisedUnderSurface(t.name, activeSurface))
      .map((t) => {
        const access =
          MCP_TOOL_CONTRACTS[t.name as keyof typeof MCP_TOOL_CONTRACTS]?.access ?? "read-only";
        return {
          name: t.name,
          description: buildCompactToolAdvertisementDescription(t.name, access),
          inputSchema: compactToolInputSchema(
            t.inputSchema ?? {
              type: "object" as const,
              additionalProperties: false,
              properties: {},
            },
          ),
          ...buildCompactToolAdvertisementMetadata(t.name, access),
        };
      });

    // Issue #1459 — record what this advertisement costs the client, never
    // blocking or altering the response. A telemetry failure must not turn a
    // successful tools/list into an error, so the write is fire-and-forget and
    // its rejection is swallowed the same way invocation telemetry does it.
    recordSchemaAdvertisementBestEffort(
      options.schemaAdvertisementRecorder,
      advertisementAccountant,
      {
        surface: "tools/list",
        view: "compact",
        toolCount: advertised.length,
        payloadBytes: Buffer.byteLength(JSON.stringify(advertised), "utf8"),
      },
    );

    return { tools: advertised };
  });

  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args, _meta } = request.params;
    const startedAt = performance.now();
    const invocationContext = await resolveInvocationContext(options, args);
    const tool = toolMap.get(name);
    if (tool === undefined) {
      const result = unknownToolResult(name, tools);
      await recordInvocationBestEffort(invocationContext.recorder, {
        toolName: name,
        toolKnown: false,
        args,
        result,
        durationMs: performance.now() - startedAt,
        writeIntent: "read",
      });
      return withWireResponseEnvelope(result);
    }

    const progressToken = _meta?.progressToken;
    const sendProgress = createProgressNotifier(progressToken, {
      sendNotification: (n) =>
        extra.sendNotification(n as Parameters<typeof extra.sendNotification>[0]),
    });

    const auditEvents: string[] = [];
    const context: McpToolContext = {
      progressToken,
      sendProgress,
      auditEvents,
      signal: extra.signal,
    };
    const wrappedHandler = wrapWithSanitizer(
      wrapWithErrorAbsorber(async (input, toolContext) => {
        if (extra.signal.aborted) {
          throw Object.assign(new Error("Request was cancelled before tool execution."), {
            code: "MCP_REQUEST_CANCELLED",
          });
        }
        return tool.handler(input, toolContext);
      }),
    );
    // Issue #2027 — a handler that keeps running after the client gave up may
    // outlive any observer, so it would leave no record. The handler's own
    // record (actual outcome, e.g. RUNNER_ABORTED, #1834) always wins and is
    // written exactly once on the normal path; this fallback is written only
    // when the handler is still running a grace period after the abort.
    let fallbackRecorded = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      fallbackTimer = setTimeout(() => {
        fallbackRecorded = true;
        void recordInvocationBestEffort(invocationContext.recorder, {
          toolName: name,
          toolKnown: true,
          args,
          result: cancelledInvocationResult(),
          durationMs: performance.now() - startedAt,
          writeIntent: resolveInvocationWriteIntent(
            name,
            true,
            args,
            invocationContext.writeExecutionPolicy,
          ),
        });
      }, resolveAbandonedRecordGraceMs());
      fallbackTimer.unref?.();
    };
    extra.signal.addEventListener("abort", onAbort, { once: true });
    const stopHeartbeat = startProgressHeartbeat(name, sendProgress);
    let result: Awaited<ReturnType<typeof wrappedHandler>>;
    try {
      result = await wrappedHandler(args, context);
    } finally {
      stopHeartbeat();
      extra.signal.removeEventListener("abort", onAbort);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
    }
    if (fallbackRecorded) {
      auditEvents.push("completed_after_client_cancel");
    }
    const invocationRecorder = await resolvePostHandlerInvocationRecorder(
      options,
      context,
      invocationContext.recorder,
    );
    const validatedResult = validateMcpResultBeforeSerialization(tool, result, options);
    // Issue #1168 — the schemaVersion discriminator is injected at the
    // central MCP seam so every tool response (success, error, contract
    // violation, "tool not found") carries it without per-tool changes.
    const stamped = withWireResponseEnvelope(validatedResult);
    await recordInvocationBestEffort(invocationRecorder, {
      toolName: name,
      toolKnown: true,
      args,
      result: stamped,
      durationMs: performance.now() - startedAt,
      writeIntent: resolveInvocationWriteIntent(
        name,
        true,
        args,
        invocationContext.writeExecutionPolicy,
      ),
      auditEvents: context.auditEvents,
    });
    // Spread readonly content[] into mutable array as required by the SDK's CallToolResult type.
    return { ...stamped, content: [...stamped.content] };
  });

  if (transport !== undefined) {
    await server.connect(transport);
    return;
  }

  const sizeGuard = new SizeLimitTransform(DEFAULT_MAX_REQUEST_BYTES, process.stdout);
  process.stdin.pipe(sizeGuard);

  const stdioTransport = new StdioServerTransport(sizeGuard, process.stdout);
  await server.connect(stdioTransport);
}

function cancelledInvocationResult(): McpToolResult {
  const message =
    "The MCP client cancelled or abandoned the request before the tool returned. Non-cancellable Access operations continue in the background; check list_access_operations for live status and logs for the final outcome.";
  return withSchemaVersion({
    content: [{ type: "text", text: `MCP_REQUEST_CANCELLED: ${message}` }],
    isError: true,
    ok: false,
    error: {
      code: "MCP_REQUEST_CANCELLED",
      errorCode: "MCP_REQUEST_CANCELLED",
      message,
      remediation:
        "Check list_access_operations before starting another write, then inspect logs once it finishes to read the background operation's final outcome.",
    },
  });
}

async function resolvePostHandlerInvocationRecorder(
  options: {
    invocationContextResolver?: InvocationTelemetryContextResolver;
  },
  context: McpToolContext,
  originalRecorder: InvocationTelemetryRecorder | undefined,
): Promise<InvocationTelemetryRecorder | undefined> {
  const projectRoot = context.authenticatedTelemetryProjectRoot;
  if (projectRoot === undefined) return originalRecorder;
  const contextResolver = options.invocationContextResolver;
  if (contextResolver === undefined) return originalRecorder;
  const resolveAuthenticated = contextResolver.resolveAuthenticatedProjectRoot;
  if (resolveAuthenticated === undefined) return undefined;
  try {
    return (await resolveAuthenticated(projectRoot))?.recorder;
  } catch {
    // Authenticated evidence supersedes any recorder selected from raw input.
    // If rebinding fails, telemetry fails closed instead of misattributing it.
    return undefined;
  }
}

async function resolveInvocationContext(
  options: {
    invocationRecorder?: InvocationTelemetryRecorder;
    invocationContextResolver?: InvocationTelemetryContextResolver;
    writeExecutionPolicy?: "safe-by-default" | "developer";
  },
  args: unknown,
): Promise<{
  recorder: InvocationTelemetryRecorder | undefined;
  writeExecutionPolicy: "safe-by-default" | "developer";
}> {
  if (options.invocationContextResolver !== undefined) {
    try {
      return await options.invocationContextResolver(args);
    } catch {
      // The invocation result must never depend on telemetry resolution.
    }
  }
  return {
    recorder: options.invocationRecorder,
    writeExecutionPolicy: options.writeExecutionPolicy ?? "safe-by-default",
  };
}

/**
 * Issue #1459 — sibling of `recordInvocationBestEffort` for the advertisement
 * stream. Synchronous by design: `tools/list` is a synchronous handler and its
 * response must not wait on a disk write, so the promise is deliberately not
 * awaited and its rejection is absorbed here.
 */
function recordSchemaAdvertisementBestEffort(
  recorder: SchemaAdvertisementRecorder | undefined,
  accountant: SchemaAdvertisementAccountant,
  observation: SchemaAdvertisementObservation,
): void {
  if (recorder === undefined) return;
  void recorder.record(accountant.next(observation)).catch((error: unknown) => {
    if (process.env.DYSFLOW_DEBUG_TELEMETRY === "true") {
      process.stderr.write(`[dysflow] schema advertisement telemetry error: ${String(error)}
`);
    }
  });
}

async function recordInvocationBestEffort(
  recorder: InvocationTelemetryRecorder | undefined,
  input: Parameters<typeof buildInvocationTelemetryEntry>[0],
): Promise<void> {
  if (recorder === undefined) return;
  try {
    await recorder.record(buildInvocationTelemetryEntry(input));
  } catch (error) {
    if (process.env.DYSFLOW_DEBUG_TELEMETRY === "true") {
      process.stderr.write(`[dysflow] invocation telemetry error: ${String(error)}\n`);
    }
  }
}

function validateMcpResultBeforeSerialization(
  tool: DysflowMcpTool,
  result: McpToolResult,
  options: {
    resultValidationPolicy?: ResultValidationPolicy;
    reportResultContractViolation?: (diagnostic: ResultContractViolationDiagnostic) => void;
  },
): McpToolResult {
  if (result.isError || tool.resultContract === undefined) return result;

  const policy = resolveResultValidationPolicy(options.resultValidationPolicy);
  if (policy === "off") return result;

  let payload: unknown;
  try {
    const text = result.content.length === 1 ? result.content[0]?.text : undefined;
    payload = text === undefined ? undefined : JSON.parse(text);
  } catch {
    payload = undefined;
  }

  const validation = validateToolResult({
    toolName: tool.name,
    contract: tool.resultContract,
    payload,
    policy,
    report: options.reportResultContractViolation ?? reportResultContractViolationToStderr,
  });
  if (validation.ok || policy === "report") return result;

  const message = `Result from ${tool.name} did not satisfy its executable result contract.`;
  const schemaPaths = validation.diagnostic.issues.map((issue) => issue.path);
  const binaryMutated = binaryMutatedBySuccessfulResult(tool.name, payload);
  const mutationNote =
    binaryMutated === true
      ? "The handler reported success, so the Access binary WAS mutated: re-read it (list_vba_modules / verify_code) before retrying. "
      : "";
  const remediation =
    mutationNote +
    `Inspect the actualShape/expectedShape fields and schemaPaths below to identify which keys differ. ` +
    `The handler payload does not satisfy the resultContract at ${schemaPaths.join(", ") || "$"}. ` +
    "Adjust the handler to emit a payload matching the contract, or adjust the contract schema if the new payload is intentional. See test/adapters/mcp/result-contract-violation-shape.test.ts for the synthetic repro.";
  return withSchemaVersion({
    content: [{ type: "text", text: `${RESULT_CONTRACT_VIOLATION}: ${message}` }],
    isError: true,
    ok: false,
    error: {
      code: RESULT_CONTRACT_VIOLATION,
      errorCode: RESULT_CONTRACT_VIOLATION,
      message,
      errorMessage: message,
      remediation,
      remediationHint: {
        kind: "agent-guidance",
        description: remediation,
        skill: "dysflow-usage",
        section: "Executable result contract validation",
        tool: "describe_tool",
        hint: "Call describe_tool({ name: '<tool>' }) to inspect the executable result contract before changing the handler or contract.",
      },
      actualShape: validation.diagnostic.actualShape,
      expectedShape: validation.diagnostic.expectedShape,
      ...(binaryMutated === undefined ? {} : { binaryMutated }),
      details: {
        toolName: validation.diagnostic.toolName,
        schemaPaths,
        ...(binaryMutated === undefined ? {} : { binaryMutated }),
      },
      diagnostics: [
        {
          code: RESULT_CONTRACT_VIOLATION,
          severity: "error",
          message,
          remediation,
        },
      ],
      relatedIssueNumbers: ["#1096"],
    },
  });
}

/**
 * Issue #1920 — a contract violation is only ever raised on a SUCCESSFUL
 * handler result, so for a binary-mutating route the write already happened
 * unless the payload is a plan. Returns `undefined` for tools outside the
 * generated route table (aliases), whose mutation cannot be derived here.
 */
function binaryMutatedBySuccessfulResult(toolName: string, payload: unknown): boolean | undefined {
  const route = (MCP_TOOL_ROUTES as Partial<Record<string, McpToolRoute>>)[toolName];
  if (route === undefined) return undefined;
  const mutatesBinary =
    (route.kind === "vba-sync" && route.mutatesBinary) ||
    (route.kind === "query-maintenance" && route.queryMode === "write");
  if (!mutatesBinary) return false;
  if (
    isRecord(payload) &&
    (payload.dryRun === true || payload.mode === "plan" || payload.willModifyAccess === false)
  ) {
    return false;
  }
  return true;
}

function reportResultContractViolationToStderr(
  diagnostic: ResultContractViolationDiagnostic,
): void {
  process.stderr.write(`[dysflow] ${JSON.stringify(diagnostic)}\n`);
}

/** Options shared by the per-input config resolvers (#1867 session fallback). */
export type ResolveConfigOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** The project fixed by resolve_project for this session, if any. */
  sessionCwd?: () => string | undefined;
};

export async function resolveMcpWriteAccessForInput(
  input: unknown,
  _startupConfig?: DysflowConfig,
  options: ResolveConfigOptions = {},
): Promise<boolean> {
  const configResult = await resolveConfigForInput(input, options, { preferProjectConfig: true });
  return configResult.ok ? configResult.data.allowWrites : false;
}

export async function resolveMcpAccessContextForInput(
  input: unknown,
  _startupConfig?: DysflowConfig,
  options: ResolveConfigOptions = {},
) {
  const configResult = await resolveConfigForInput(input, options);
  if (!configResult.ok) return configResult;
  return successAccessContext(configResult.data, options.cwd);
}

function successAccessContext(config: DysflowConfig, cwd = process.cwd()) {
  return successResult({
    accessPath: config.accessDbPath,
    projectRoot: config.projectRoot ?? cwd,
    destinationRoot: config.destinationRoot,
    backendPath: config.backendPath,
    ...(config.lintProfile === undefined ? {} : { lintProfile: config.lintProfile }),
    ...(config.postgresAlikeEscapeHelper === undefined
      ? {}
      : { postgresAlikeEscapeHelper: config.postgresAlikeEscapeHelper }),
    ...(config.storedSql === undefined ? {} : { storedSql: config.storedSql }),
  });
}

// #757 (F7) — exported as a test seam so the per-input allowedProcedures
// resolver wiring (below) can be asserted directly without spinning up the
// full SDK server.
export function createConfiguredServices(
  config: DysflowConfig,
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    /** Issue #1993 — the MCP session write switch a detached test run records for its runner. */
    sessionWritesEnabled?: boolean;
  } = {},
): DysflowMcpServices {
  const operationRegistry = createProjectAccessOperationRegistry({
    ...config,
    fileSystem: nodeRegistryFileSystem,
  });
  const runner = new AccessPowerShellRunner({
    executor: createDefaultPowerShellExecutor(),
    lockFileSystem: nodeLockFileSystem,
    operationRegistry,
    preflightCleanup: createWindowsAccessOperationPreflightCleanup({ registry: operationRegistry }),
  });
  const cleanupService = new AccessOperationCleanupService({
    registry: operationRegistry,
    processInspector: new WindowsMsAccessProcessInspector(),
    processKiller: new WindowsProcessKiller(),
    processScanner: new WindowsMsAccessProcessScanner(),
  });
  const orphanCleanupService = new AccessOrphanCleanupService({
    registry: operationRegistry,
    processScanner: new WindowsMsAccessProcessScanner(),
    processInspector: new WindowsMsAccessProcessInspector(),
    processKiller: new WindowsProcessKiller(),
  });
  return {
    // #1045 — wire the procedure-existence preflight source resolver so a
    // known-absent procedureName is surfaced as typed PROCEDURE_NOT_FOUND
    // instead of flattening into RUNNER_FAILED. The resolver closes over
    // the project's configured destinationRoot so it cannot escape the
    // project tree. When destinationRoot is absent, the resolver returns
    // empty results and the preflight is a no-op (defensive — runner
    // still surfaces the real Access-side failure in that case).
    vbaService: new AccessVbaService({
      runner,
      config,
      sourceResolver: createNodeVbaSourceResolver(config.destinationRoot),
      // #1440 — per-call destinationRoot override. The static resolver above
      // is bound to the configured `config.destinationRoot` at service
      // construction; a per-call `request.destinationRoot` override would
      // otherwise be ignored by the preflight. The factory closes over
      // `createNodeVbaSourceResolver` so callers can target a different root
      // than the one captured at startup without restarting the MCP server.
      createSourceResolver: (destinationRoot: string) =>
        createNodeVbaSourceResolver(destinationRoot),
    }),
    queryService: new AccessQueryService({ runner, config }),
    diagnosticsService: new AccessDiagnosticsService({ runner, config }),
    operationRegistry,
    cleanupService,
    orphanCleanupService,
    // Round-12 (#976) — user-callable companion to the #967 auto-cleanup.
    // Wired against the production `nodeStaleMarkerFileSystem` port so
    // the dynamic-services wrapper below can resolve it per-call without
    // re-reading the filesystem port from disk.
    cleanStaleMarkersService: createCleanStaleMarkersService({
      fileSystem: nodeStaleMarkerFileSystem,
    }),
    vbaSyncToolService: new VbaSyncAdapter({
      operationRegistry,
      cleanupService,
      timeoutMs: config.timeoutMs,
      cwd: config.projectRoot ?? process.cwd(),
      env: process.env,
      accessPassword: config.accessPassword,
      // Forward the project's allowedProcedures list so test_vba can enforce
      // it. Enforcement itself is opt-in through `procedureStrictMode` below;
      // without it the gate is default-allow. `run_vba` carries the same
      // opt-in gate in `handleMcpVbaExecute`.
      //
      // #757 (F7) — pass a per-input RESOLVER instead of the frozen
      // config.allowedProcedures. This service bundle is cached by serviceCache
      // per resolved-config key, so a frozen array meant a mid-session edit to
      // .dysflow/project.json was ignored by test_vba until a server restart.
      // The resolver re-reads config on every call (loadDysflowConfig has no
      // cache), so a newly-added test procedure takes effect immediately —
      // mirroring the MCP-handler gate resolver wired in startMcpStdioAdapter
      // (#674/#748) that already gives run_vba this behavior.
      allowedProcedures: async (input: unknown) => {
        const resolved = await resolveConfigForInput(input, options);
        return resolved.ok ? resolved.data.allowedProcedures : undefined;
      },
      // Opt-in enforcement switch for that gate, resolved per input from the
      // targeted project's `capabilities.procedures.strictMode`.
      procedureStrictMode: async (input: unknown) => {
        const resolved = await resolveConfigForInput(input, options);
        return resolved.ok ? resolved.data.procedureStrictMode : undefined;
      },
      // Issue #830 — internal CodeGraph-VBA invoker (one-way: dysflow →
      // codegraph-vba). The default factory shells out to the
      // `codegraph-vba` CLI on demand when `map_form_behavior` is invoked
      // with `autoFetchCodeGraph:true`. Graceful fallback on any failure
      // (no `.codegraph/` index, CLI missing, parse error) is built into
      // the factory — never throws.
      codeGraphVbaInvoker: createDefaultCodeGraphVbaInvoker(),
      ...(options.sessionWritesEnabled === undefined
        ? {}
        : { detachedTestRuns: { sessionWritesEnabled: options.sessionWritesEnabled } }),
    }),
  };
}

export function createDynamicServices(
  startupConfig?: DysflowConfig,
  startupError?: DysflowError,
  options: ResolveConfigOptions & {
    serviceFactory?: (config: DysflowConfig) => DysflowMcpServices;
    /** Issue #1993 — forwarded to {@link createConfiguredServices}. */
    sessionWritesEnabled?: boolean;
  } = {},
): DysflowMcpServices {
  const serviceCache = new Map<string, DysflowMcpServices>();

  const defaultRegistry = startupConfig
    ? createProjectAccessOperationRegistry({
        ...startupConfig,
        fileSystem: nodeRegistryFileSystem,
      })
    : createInMemoryAccessOperationRegistry();

  const resolveService = async (
    input: unknown,
  ): Promise<{ ok: true; services: DysflowMcpServices } | { ok: false; error: DysflowError }> => {
    const configResult = await resolveConfigForInput(input, options);
    if (!configResult.ok) {
      // Issue #1867 — a call with no project context fails by naming that cause.
      const missingContext = projectContextMissingError(input, {
        sessionCwd: () => undefined,
        startupError: startupError === undefined ? undefined : { code: startupError.code },
      });
      if (missingContext !== undefined) return { ok: false, error: missingContext };
      if (startupError !== undefined) {
        return { ok: false, error: startupError };
      }
      return { ok: false, error: configResult.error };
    }

    if (!existsSync(configResult.data.accessDbPath)) {
      if (startupError !== undefined) {
        return { ok: false, error: startupError };
      }
      return {
        ok: false,
        error: {
          code: "CONFIG_TARGET_NOT_FOUND",
          message: `Configured accessPath does not exist on disk: ${configResult.data.accessDbPath}.`,
          retryable: false,
          details: {
            accessDbPath: configResult.data.accessDbPath,
            configPath: configResult.data.configPath,
            projectRoot: configResult.data.projectRoot,
          },
        },
      };
    }

    const cacheKey = resolvedConfigCacheKey(configResult.data);
    let services = serviceCache.get(cacheKey);
    if (services !== undefined) {
      // DELTA-009 — LRU eviction. Re-insert the entry on get so the
      // insertion-order iterator's head always points at the LEAST recently
      // accessed key. The side-effect (re-set) is acceptable because
      // serviceCache stores unavailable-service references (the wrappers),
      // not the underlying services themselves — see
      // dysflow/mcp-reliability-fix/lru-strategy.
      serviceCache.delete(cacheKey);
      serviceCache.set(cacheKey, services);
    } else {
      // #757 (F7) — the default factory needs `options` (cwd/env) so its
      // per-input allowedProcedures resolver resolves config against the same
      // roots the dispatcher uses. An injected serviceFactory keeps the legacy
      // single-arg shape (tests supply their own allowlist directly).
      services = options.serviceFactory
        ? options.serviceFactory(configResult.data)
        : createConfiguredServices(configResult.data, options);
      if (serviceCache.size >= MAX_UNAVAILABLE_SERVICE_CACHE_ENTRIES) {
        const oldestKey = serviceCache.keys().next().value;
        if (oldestKey !== undefined) serviceCache.delete(oldestKey);
      }
      serviceCache.set(cacheKey, services);
    }
    return { ok: true, services };
  };

  return {
    vbaService: {
      execute: async (request, onProgress) => {
        const res = await resolveService(request);
        if (!res.ok) return failureResult(res.error);
        return res.services.vbaService.execute(request, onProgress);
      },
    },
    queryService: {
      execute: async (request, onProgress, signal) => {
        const res = await resolveService(request);
        if (!res.ok) return failureResult(res.error);
        return res.services.queryService.execute(request, onProgress, signal);
      },
    },
    diagnosticsService: {
      run: async (request) => {
        const res = await resolveService(request);
        if (!res.ok) return failureResult(res.error);
        return res.services.diagnosticsService.run(request);
      },
    },
    cleanupService: {
      cleanup: async (request) => {
        const res = await resolveService(request);
        if (!res.ok) return failureResult(res.error);
        if (res.services.cleanupService === undefined) {
          return failureResult({
            code: "SERVICE_UNAVAILABLE",
            message: "Cleanup service is not available.",
            retryable: false,
          });
        }
        return res.services.cleanupService.cleanup(request);
      },
    },
    orphanCleanupService: {
      listOrphans: async (request) => {
        // DELTA-005 — mirror cleanupOrphan: return failureResult, never throw.
        // A raw throw breaks symmetry with cleanupOrphan and reaches the SDK
        // as an unhandled exception instead of a structured error frame.
        const res = await resolveService(request);
        if (!res.ok) return failureResult(res.error);
        if (res.services.orphanCleanupService === undefined) {
          return failureResult({
            code: "SERVICE_UNAVAILABLE",
            message: "Orphan cleanup service is not available.",
            retryable: false,
          });
        }
        return res.services.orphanCleanupService.listOrphans(request);
      },
      listCandidates: async (request) => {
        const res = await resolveService(request);
        if (!res.ok) return failureResult(res.error);
        const service = res.services.orphanCleanupService;
        if (service === undefined) {
          return failureResult({
            code: "SERVICE_UNAVAILABLE",
            message: "Orphan cleanup service is not available.",
            retryable: false,
          });
        }
        if (service.listCandidates !== undefined) return service.listCandidates(request);
        const listing = await service.listOrphans(request);
        if (!listing.ok) return listing;
        return successResult({ orphans: listing.data, unattributed: [] });
      },
      cleanupOrphan: async (request) => {
        const res = await resolveService(request);
        if (!res.ok) return failureResult(res.error);
        if (res.services.orphanCleanupService === undefined) {
          return failureResult({
            code: "SERVICE_UNAVAILABLE",
            message: "Orphan cleanup service is not available.",
            retryable: false,
          });
        }
        return res.services.orphanCleanupService.cleanupOrphan(request);
      },
    },
    // Round-12 (#976) — `clean_stale_markers` is a pure I/O sweep, so the
    // wrapper just forwards to the resolved config's service. The MCP
    // handler computes the markersRoot from the resolved project root and
    // passes it in; no extra resolution is needed at this layer. The
    // handler is responsible for surfacing service-unavailability as
    // CLEAN_STALE_MARKERS_NOT_CONFIGURED before reaching this wrapper.
    cleanStaleMarkersService: {
      run: async (request) => {
        const res = await resolveService(request);
        if (!res.ok) throw res.error;
        const svc = res.services.cleanStaleMarkersService;
        if (svc === undefined) {
          throw new Error("CLEAN_STALE_MARKERS_NOT_CONFIGURED");
        }
        return svc.run(request);
      },
    },
    operationRegistry: {
      create: async (record) => {
        const res = await resolveService(record);
        const reg =
          res.ok && res.services.operationRegistry
            ? res.services.operationRegistry
            : defaultRegistry;
        return reg.create(record);
      },
      update: async (operationId, patch) => {
        // update() is a no-op returning undefined when the registry does not own the id
        // (see AccessOperationRegistry.update), so we can probe each cached registry with a
        // single locked read-modify-write instead of a separate get() followed by update() —
        // which, for the file-backed registry, read the JSON twice per call.
        for (const service of serviceCache.values()) {
          if (service.operationRegistry) {
            const updated = await service.operationRegistry.update(operationId, patch);
            if (updated) return updated;
          }
        }
        return defaultRegistry.update(operationId, patch);
      },
      get: async (operationId) => {
        for (const service of serviceCache.values()) {
          if (service.operationRegistry) {
            const record = await service.operationRegistry.get(operationId);
            if (record) return record;
          }
        }
        return defaultRegistry.get(operationId);
      },
      listRecent: async (opts) => {
        const allRecordsMap = new Map<string, AccessOperationRecord>();
        const addRecords = (records: AccessOperationRecord[]) => {
          for (const r of records) {
            allRecordsMap.set(r.operationId, r);
          }
        };
        for (const service of serviceCache.values()) {
          if (service.operationRegistry) {
            try {
              const records = await service.operationRegistry.listRecent(opts);
              addRecords(records);
            } catch {
              // ignore
            }
          }
        }
        try {
          const records = await defaultRegistry.listRecent(opts);
          addRecords(records);
        } catch {
          // ignore
        }
        const sorted = Array.from(allRecordsMap.values()).sort(
          (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
        );
        const limit = opts?.limit ?? 50;
        return sorted.slice(0, limit);
      },
      // DELTA-001 (#575): aggregate `registryHealth` across every cached service
      // (and the default registry). If ANY of them is degraded, the aggregate is
      // degraded — corrupt-registry detection must not be hidden behind
      // fan-out. The first degraded entry wins so the caller gets a concrete
      // quarantinePath to inspect.
      getHealth: () => {
        for (const service of serviceCache.values()) {
          if (service.operationRegistry) {
            const health = service.operationRegistry.getHealth();
            if (health.status === "degraded") return health;
          }
        }
        return defaultRegistry.getHealth();
      },
    },
    vbaSyncToolService: {
      // Issue #1993 T5 — `options` carries test_vba's progress callback and
      // cancel signal (#1990); dropping it here silenced both in production.
      execute: async (toolName, input, executionOptions) => {
        const res = await resolveService(input);
        if (res.ok && res.services.vbaSyncToolService !== undefined) {
          return res.services.vbaSyncToolService.execute(toolName, input, executionOptions);
        }
        const fallbackService = createUnavailableVbaSyncToolService(
          res.ok
            ? { code: "CONFIG_MISSING_ACCESS_PATH", message: "Missing", retryable: false }
            : res.error,
          options,
        );
        return fallbackService.execute(toolName, input, executionOptions);
      },
    },
  };
}

export function createUnavailableServices(
  error: DysflowError,
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    serviceFactory?: (config: DysflowConfig) => DysflowMcpServices;
  } = {},
): DysflowMcpServices {
  return createDynamicServices(undefined, error, options);
}

async function resolveConfigForInput(
  input: unknown,
  options: ResolveConfigOptions = {},
  resolutionOptions: { preferProjectConfig?: boolean } = {},
) {
  const params = isRecord(input) ? input : {};
  const projectRoot = stringOrUndefined(params.projectRoot);
  const cwd = stringOrUndefined(params.cwd);
  // Issue #1867 — without an explicit cwd, a call with no projectId follows the
  // project the session fixed with resolve_project, before the startup cwd.
  const sessionCwd =
    cwd === undefined &&
    projectRoot === undefined &&
    stringOrUndefined(params.projectId) === undefined
      ? options.sessionCwd?.()
      : undefined;
  const preferProjectConfig = resolutionOptions.preferProjectConfig === true;
  const timeoutMs =
    typeof params.timeoutMs === "number"
      ? params.timeoutMs
      : typeof params.timeoutMs === "string" && !Number.isNaN(Number(params.timeoutMs))
        ? Number(params.timeoutMs)
        : undefined;

  return await loadDysflowConfigAsync({
    cwd: projectRoot ?? cwd ?? sessionCwd ?? options.cwd,
    env: options.env,
    projectId: stringOrUndefined(params.projectId),
    contextId: stringOrUndefined(params.contextId),
    accessDbPath: preferProjectConfig
      ? undefined
      : stringOrUndefined(params.accessPath ?? params.databasePath ?? params.accessDbPath),
    backendPath: preferProjectConfig ? undefined : stringOrUndefined(params.backendPath),
    destinationRoot: stringOrUndefined(params.destinationRoot),
    projectRoot,
    timeoutMs,
  });
}

export function inputTargetsConfig(input: unknown, config: DysflowConfig): boolean {
  const params = isRecord(input) ? input : {};
  const requestedProjectId = stringOrUndefined(params.projectId);
  if (requestedProjectId !== undefined) return requestedProjectId === config.projectId;

  const accessPath = stringOrUndefined(params.accessPath);
  if (accessPath !== undefined && pathsMatch(accessPath, config.accessDbPath)) return true;

  const projectRoot = stringOrUndefined(params.projectRoot);
  if (projectRoot !== undefined && config.projectRoot !== undefined) {
    return pathsMatch(projectRoot, config.projectRoot);
  }

  return false;
}

function resolvedConfigCacheKey(config: DysflowConfig): string {
  const identity = [
    config.configSource,
    config.allowWrites,
    config.allowedProcedures === undefined ? null : [...new Set(config.allowedProcedures)].sort(),
    pathIdentity(config.accessDbPath),
    optionalPathIdentity(config.backendPath),
    optionalPathIdentity(config.destinationRoot),
    optionalPathIdentity(config.projectRoot),
    config.projectId ?? null,
    config.timeoutMs,
    config.accessPassword ?? null,
    config.backendPassword ?? null,
    config.accessPasswordEnv ?? null,
    config.backendPasswordEnv ?? null,
    optionalPathIdentity(config.configPath),
    config.httpToken ?? null,
    config.httpTokenEnv ?? null,
  ];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function optionalPathIdentity(value: string | undefined): string | null {
  return value === undefined ? null : pathIdentity(value);
}

function pathIdentity(value: string): string {
  return resolve(value).toLowerCase();
}

function pathsMatch(left: string, right: string): boolean {
  return pathIdentity(left) === pathIdentity(right);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function createUnavailableVbaSyncToolService(
  error: DysflowError,
  options: { cwd?: string; env?: Record<string, string | undefined> },
): NonNullable<DysflowMcpServices["vbaSyncToolService"]> {
  const fallback = new VbaSyncAdapter({
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
  });
  return {
    execute: async (toolName, input, executionOptions) => {
      const params = isRecord(input) ? input : {};
      const isSafeImportDryRun =
        (toolName === "import_all" || toolName === "import_modules") && truthy(params.dryRun);
      if (isSafeImportDryRun) return fallback.execute(toolName, input, executionOptions);
      return failureResult(error);
    },
  };
}

// re-exported from core — do not add new imports from adapters here
export { resolveProjectOperationRegistryPath } from "../../core/operations/access-operation-registry.js";
