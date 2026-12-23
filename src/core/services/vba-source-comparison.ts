import { basename, extname, parse, relative, resolve } from "node:path";
import type { ResolvedDestinationRoot } from "../config/execution-target.js";
import {
  createDysflowError,
  type Diagnostic,
  type DysflowError,
  failureResult,
  type OperationResult,
  successResult,
} from "../contracts/index.js";
import {
  type AccessOperationPreflightCleanupResult,
  diagnosticsFromPreflightCleanup,
  reapOrphanedAccessOnTimeout,
} from "../operations/access-operation-preflight.js";
import { extractResultPayload } from "../runner/ps-result-channel.js";
import { isRecord, sanitizeSecrets, truthy } from "../utils/index.js";
import { buildRuntimeDiagnostics, type RuntimeDiagnostics } from "../utils/runtime-info.js";
import { compareForms } from "./form-ir-compare-service.js";
import { parseFormTxt } from "./form-ir-service.js";
import {
  classifyVbaPair,
  SEMANTIC_CLASSIFIER_RULES,
  type VbaComparisonMode,
  type VbaRecommendation,
  type VbaSemanticCategory,
} from "./vba-semantic-classifier.js";
import {
  buildArtifactIdentityKey,
  type SnapshotArtifactFamily,
  type SnapshotRepresentation,
} from "./vba-source-snapshot.js";
import {
  type BaseAwareClassification,
  hashCanonicalVbaText,
  loadVerifyBaseLookup,
  recordVerifyBaseAgreement,
  resolveDirectionAgainstBase,
  type VerifyBaseAgreement,
  type VerifyBaseLookup,
  type VerifyBaseStorePort,
  verifyBaseModuleKey,
} from "./vba-verify-base.js";

/** Runtime package version, resolved once. Surfaced in verify/reconcile results. */
// DYSFLOW_VERSION is now embedded in RuntimeDiagnostics via buildRuntimeDiagnostics()
// and resolved to the real package version at build time.

export type VbaSourceComparisonFile = {
  moduleName: string;
  fileType: string;
  path: string;
  relativePath: string;
  /**
   * Canonical identity key: `${family}\0${casefold(moduleName)}\0${representation}`.
   Built by `buildArtifactIdentityKey` from the file's snapshot family + representation
   so two files that share `(family, casefold(moduleName), representation)` collide
   in the collector map and surface a `DUPLICATE_IDENTITY_KEY` completeness reason.
   */
  identityKey: string;
  /**
   * Form/report document files only: the case-folded Access component name
   * (`form_<form>`), whatever the file is called. Every file of one document
   * shares it.
   */
  documentKey?: string;
  /** True when one side holds two files of one kind for this document. */
  ambiguousDocument?: boolean;
};

export type VbaSourceComparisonEntry = {
  moduleName: string;
  fileType: string;
  sourcePath?: string;
  binaryPath?: string;
  /**
   * Set when one side holds two files of one kind (two `.cls`, or two layout
   * files) for the same form/report, e.g. a stale `Form_X.cls` next to `X.cls`.
   * Every file of that document is then a conflict: never bulk-synced or
   * planned by sync_binary without `acceptBothChanged`.
   */
  ambiguousDocument?: true;
  // Additive semantic fields (populated in semantic mode for entries that land
  // in `actionableDifferent` or `nonActionableDifferent`). Strict-mode and
  // missing-* entries leave these undefined.
  classification?: VbaSemanticCategory;
  reason?: string;
  category?: "control-property-mismatch";
  controlName?: string;
  propertyName?: string;
  sourceValue?: string;
  binaryValue?: string;
  /**
   * Issue #1890 — `"base"` when the classifier saw `bothChanged` and the
   * last-synced base inferred the direction. Never applied without confirmation.
   */
  resolvedBy?: "base";
};

export type VbaSourceDiffEntry = VbaSourceComparisonEntry & {
  sourceSnippet: string;
  binarySnippet: string;
  // Additive semantic fields (present in semantic mode)
  classification?: VbaSemanticCategory;
  reason?: string;
  srcUniqueFunctionalLines?: number;
  binaryUniqueFunctionalLines?: number;
  recommendation?: string;
  /** Whether this difference requires a sync action (true) or is noise (false). */
  isActionable?: boolean;
  /** Human-facing action key, mirrors recommendation (e.g. "no_action", "import_to_binary"). */
  recommendedAction?: string;
  /**
   * WU-3 v2-categories (Refs #1724): ordered list of `NormalizationReason`
   * entries the canonicalizer attributed to this diff. Mirrors the
   * `SemanticClassification.normalizationReasons` field; populated by the
   * classifier for every diff entry. Empty for actionable categories
   * and for `matched`. Use it to render a human-readable "why this is
   * non-actionable" line in dashboards without re-parsing the reason
   * string.
   */
  normalizationReasons?: readonly string[];
};

/** Per-category count map present in semantic mode results. */
export type VbaSemanticSummary = Partial<Record<VbaSemanticCategory, number>>;

/**
 * Nested companion to the flat {@link VbaSemanticSummary} produced by
 * `verify_code` in semantic mode. Round 5 (PR5) ships this as an ADDITIVE
 * consumer-ready summary so callers do not have to re-parse the flat
 * `summary` map to know "how many to import" / "how many caseOnly vs
 * whitespaceOnly?". Every `total` is the sum of its named buckets and
 * `different` is the count of semantic-mode diffs (i.e. `diffs.length`,
 * not including `missingInSource` / `missingInBinary`).
 */
export type SummaryStructured = {
  matched: number;
  different: number;
  missingInSource: number;
  missingInBinary: number;
  actionable: {
    sourceNewer: number;
    binaryNewer: number;
    bothChanged: number;
    total: number;
  };
  nonActionable: {
    caseOnly: number;
    whitespaceOnly: number;
    attributeOnly: number;
    formSerializationOnly: number;
    encodingOnly: number;
    commentOnly: number;
    continuationOnly: number;
    statementBoundaryOnly: number;
    nonActionableMixed: number;
    total: number;
  };
};

/**
 * Issue #1057 (F3) — explicit module-unit counts for `verify_code`. Every
 * field name carries the unit (`*Modules`) so the surface cannot be
 * confused with `list_vba_modules.summary` presence counts or with the
 * line-unit view in {@link VbaSummaryUnits}. Semantic mode only.
 */
export type VbaModuleCounts = {
  matchedModules: number;
  differentModules: number;
  missingInSourceModules: number;
  missingInBinaryModules: number;
  sourceNewerModules: number;
  binaryNewerModules: number;
  bothChangedModules: number;
};

/**
 * Issue #1057 (F3) — per-category `{ modulesCount, linesCount }` pairs.
 * `modulesCount` mirrors the flat {@link VbaSemanticSummary} value;
 * `linesCount` totals the classifier's unique functional lines across the
 * category's diffs (0 when the category carries no line information).
 */
export type VbaSummaryUnits = Partial<
  Record<VbaSemanticCategory, { modulesCount: number; linesCount: number }>
>;

/** Warning produced when a module fails to export (e.g. form open in design view). */
export type ExportWarning = {
  module: string;
  error: string;
  message: string;
};

export type VbaVerifyResult = {
  operation: "verify_code";
  ok: boolean;
  dryRun: true;
  willModifyAccess: false;
  sourceRoot: string;
  matched: readonly VbaSourceComparisonEntry[];
  different: readonly VbaSourceComparisonEntry[];
  missingInSource: readonly VbaSourceComparisonEntry[];
  missingInBinary: readonly VbaSourceComparisonEntry[];
  diffs?: readonly VbaSourceDiffEntry[];
  // Additive semantic fields (present in semantic mode, absent in strict mode)
  summary?: VbaSemanticSummary;
  actionableDifferent?: readonly VbaSourceComparisonEntry[];
  nonActionableDifferent?: readonly VbaSourceComparisonEntry[];
  hasFunctionalDifferences?: boolean;
  actionableOk?: boolean;
  /** Aggregated human-facing recommendation for the whole comparison (semantic mode). */
  recommendation?: string;
  /** Machine key for the aggregated recommendation (semantic mode). */
  recommendedAction?: VbaRecommendation;
  /**
   * Nested companion to {@link summary} (semantic mode only). Same vocabulary
   * as the flat summary but shaped for direct consumption: top-level counts
   * plus `actionable.{sourceNewer,binaryNewer,bothChanged,total}` and
   * `nonActionable.{caseOnly,whitespaceOnly,attributeOnly,formSerializationOnly,encodingOnly,commentOnly,continuationOnly,statementBoundaryOnly,nonActionableMixed,total}`
   * (9 named buckets; WU-3 v2-categories).
   * `total`s are sum-of-named-buckets; `different` is the count of semantic
   * diffs (NOT including `missingIn*`). Strict mode leaves this undefined.
   */
  summaryStructured?: SummaryStructured;
  /** #1057 (F3) — explicit module-unit counts. Semantic mode only. */
  moduleCounts?: VbaModuleCounts;
  /** #1057 (F3) — per-category { modulesCount, linesCount } pairs. Semantic mode only. */
  summaryUnits?: VbaSummaryUnits;
  /**
   * Pre-computed list of module names that the source has and the binary is
   * missing or behind on, sorted lexicographically and deduped. Drop-in for
   * `import_modules({ moduleNames: bulkImportable })`. `bothChanged` modules
   * are excluded — those still need human review. Semantic mode only.
   */
  bulkImportable?: readonly string[];
  /** Length of {@link bulkImportable}. Equal to `bulkImportable.length`. */
  bulkImportableCount?: number;
  /**
   * Pre-computed list of module names that the binary has and the source is
   * missing or behind on, sorted lexicographically and deduped. Drop-in for
   * `export_modules({ moduleNames: bulkExportable })`. `bothChanged` modules
   * are excluded. Semantic mode only.
   */
  bulkExportable?: readonly string[];
  /** Length of {@link bulkExportable}. Equal to `bulkExportable.length`. */
  bulkExportableCount?: number;
  /**
   * Issue #1890 — modules with an entry whose direction was inferred from the
   * last-synced base (`resolvedBy: "base"`). They are in neither bulk list:
   * confirm the direction before importing or exporting them. Semantic mode only.
   */
  baseResolved?: readonly string[];
  /** Length of {@link baseResolved}. */
  baseResolvedCount?: number;
  /**
   * Always-present caveat. verify_code compares on-disk source against the
   * on-disk binary only; it cannot observe the user's live Access/VBE in-memory
   * cache, which may hold a stale compiled image even when disk content matches.
   * A consumer that gets a clean result but the user still reports errors should
   * advise closing and reopening Access.
   */
  vbeCacheNote: string;
  /** Runtime package version that produced this result (e.g. "1.2.53"). */
  dysflowVersion?: string;
  /** Fingerprint of the active semantic-classification rule set. */
  classifierRules?: string;
  /**
   * Ambient runtime diagnostics — which Dysflow binary is running, through which
   * interface (CLI / MCP stdio / shared-core), and when it was built.
   */
  runtimeDiagnostics?: RuntimeDiagnostics;
  /**
   * Warnings from the export phase of verify_code. Present when one or more
   * modules failed to export (e.g. a form open in design view). The comparison
   * is still run on the modules that were successfully exported, but a consumer
   * should treat a non-empty warnings array as evidence that the result may be
   * incomplete and should not be assumed clean.
   */
  warnings?: readonly ExportWarning[];
};

export type VbaExecutionTarget = {
  accessPath?: string;
  destinationRoot: ResolvedDestinationRoot;
  projectRoot?: string;
  timeoutMs?: number;
};

export type VbaExecutionRequest = {
  scriptPath: string;
  action: string;
  accessPath?: string;
  destinationRoot: string;
  moduleNames: readonly string[];
  moduleNamesProvided?: boolean;
  password?: string;
  json: boolean;
  extra: Record<string, string | boolean | number | undefined>;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
};

export type VbaExecutionResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
};

export type VbaComparisonContext = {
  scriptPath: string;
  accessPassword?: string;
  resolveExecutionTarget(
    params: Record<string, unknown>,
  ): Promise<OperationResult<VbaExecutionTarget>>;
  validateStrictContext(
    params: Record<string, unknown>,
    target: VbaExecutionTarget,
  ): OperationResult<undefined>;
  runPreflightCleanup(target: VbaExecutionTarget): Promise<AccessOperationPreflightCleanupResult>;
  runVbaManager(request: VbaExecutionRequest): Promise<VbaExecutionResult>;
  /**
   * Issue #1890 — optional last-synced base snapshot. When present, semantic mode
   * resolves the direction of an actionable difference against it.
   */
  verifyBaseStore?: VerifyBaseStorePort;
};

export interface ComparisonFileSystemEntry {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

/**
 * Refs #1724 — WU-1 declared the next three optional methods. Implementations
 * land in WU-5 (frozen snapshot seam). They are optional so the existing
 * single-flight call path is unchanged; WU-5 wires the call sites that
 * actually use them.
 */
export interface ComparisonFileSystemPort {
  mkdtemp(prefix: string): Promise<string>;
  readdir(path: string): Promise<readonly ComparisonFileSystemEntry[]>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  /** Optional. When present, enables reliable encodingOnly detection via raw bytes. */
  readFileBytes?(path: string): Promise<Uint8Array>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
  tmpdir(): string;
  /** Optional. When present, lets callers check path existence without throwing. */
  exists?(path: string): Promise<boolean>;
  /** Optional. Declared by WU-1, implemented by WU-5. */
  copyFile?(src: string, dest: string): Promise<void>;
  /** Optional. Declared by WU-1, implemented by WU-5. Returns lowercase 64-char hex SHA-256. */
  hashSha256?(path: string): Promise<string>;
  /** Optional. Declared by WU-1, implemented by WU-5. */
  writeFile?(path: string, data: string | Uint8Array): Promise<void>;
}

export async function compareSourceAgainstBinary(
  params: Record<string, unknown>,
  ctx: VbaComparisonContext,
  fileSystem: ComparisonFileSystemPort,
): Promise<OperationResult<VbaVerifyResult>> {
  const target = await ctx.resolveExecutionTarget(params);
  if (!target.ok) return target;
  const strict = ctx.validateStrictContext(params, target.data);
  if (!strict.ok) return strict;

  // Issue #807 (Feature 3) — internal chunking + parallel chunks. When
  // the chunking contract is absent (legacy default), the call falls
  // through to the single-flight path that has shipped since v2.3.x.
  // When any of `chunkSize` / `parallelChunks` / `onChunkTimeout` are
  // set, the chunked driver takes over and merges per-chunk results
  // back into the same shape. The legacy invariants are preserved:
  // missing modules stay in `missingInBinary` (issue #805 round-3),
  // `ok: true` is the default, and a single chunk timeout never
  // aborts the call unless `onChunkTimeout === "fail"`.
  const chunked = resolveChunkOptions(params);
  if (!chunked.disabled && target.data.destinationRoot !== undefined) {
    const requestedModules = stringArray(params.moduleNames);
    if (requestedModules.length > 0) {
      const chunkRun = await runChunkedVerify({
        compareChunk: compareSourceAgainstBinary,
        params,
        ctx,
        fileSystem,
        requestedModules,
        options: chunked.options as ChunkedVerifyOptions,
      });
      return successResult(chunkRun);
    }
  }

  const password = ctx.accessPassword;
  const effectiveTimeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0
      ? params.timeoutMs
      : (target.data.timeoutMs ?? 30000);
  const requestedModules = stringArray(params.moduleNames);
  if (Array.isArray(params.moduleNames) && requestedModules.length === 0) {
    return failureResult(
      createDysflowError(
        "INVALID_INPUT",
        "verify_code moduleNames was provided as an empty list. Omit moduleNames for a whole-project verify, or pass at least one module name for a focused verify.",
      ),
    );
  }

  const sourceRoot = target.data.destinationRoot;
  // Issue #1890 — an agreement this run records is dated to its start, so any
  // write that invalidates the base during the run voids it.
  const observedAt = new Date();
  let tempExportRoot = await fileSystem.mkdtemp(
    resolve(fileSystem.tmpdir(), "dysflow-vba-verify-"),
  );
  const deadlineMs = Date.now() + effectiveTimeoutMs;
  let pendingResult: OperationResult<VbaVerifyResult> | undefined;
  let cleanupTempExportRoot = true;
  let snapshotRoot: string | undefined;
  const finalize = (result: OperationResult<VbaVerifyResult>): OperationResult<VbaVerifyResult> => {
    pendingResult = result;
    return result;
  };
  try {
    const preflightTimeoutMs = phaseTimeoutBeforeDeadline(deadlineMs);
    const preflightCleanup = await withPhaseTimeout(
      ctx.runPreflightCleanup(target.data),
      preflightTimeoutMs,
      createVerifyCodePhaseTimeoutError({
        phase: "preflight",
        moduleNames: requestedModules,
        operationTimeoutMs: effectiveTimeoutMs,
        phaseTimeoutMs: preflightTimeoutMs,
      }),
    );
    if (!preflightCleanup.ok) {
      return finalize(failureResult(preflightCleanup.error, { durationMs: preflightTimeoutMs }));
    }
    const preflightDiagnostics = diagnosticsFromPreflightCleanup(preflightCleanup.data);
    // Issue #1866 item 1 — verify_code is read-only. The runner opens the database
    // with write-capable maintenance (bypass key, startup disable), which rewrites
    // the committed .accdb even for an export. Export from a disposable copy so
    // the original file stays byte-identical. A missing database has nothing to
    // protect: the runner reports it.
    let exportAccessPath = await snapshotAccessDatabase(target.data.accessPath, fileSystem, {
      onCreated: (dir) => {
        snapshotRoot = dir;
      },
    });
    // Focused read-only exports (<= 10 modules) with a generous budget (>= 180 s) reserve half of
    // the budget on Attempt 1 so a rare transient DCOM / CLR hang in Access can be reaped and
    // retried once against a fresh disposable snapshot before returning VBA_MANAGER_TIMEOUT.
    const canRetryTransientExport =
      effectiveTimeoutMs >= 180_000 && requestedModules.length > 0 && requestedModules.length <= 10;
    const initialRemainingMs = phaseTimeoutBeforeDeadline(deadlineMs);
    let exportTimeoutMs = canRetryTransientExport
      ? Math.min(initialRemainingMs, Math.floor(effectiveTimeoutMs * 0.5))
      : initialRemainingMs;
    const buildExportRequest = (
      attemptDestinationRoot: string,
      attemptAccessPath: string | undefined,
      attemptTimeoutMs: number,
    ) => ({
      scriptPath: ctx.scriptPath,
      action: "Export",
      accessPath: attemptAccessPath,
      destinationRoot: attemptDestinationRoot,
      moduleNames: requestedModules,
      moduleNamesProvided: requestedModules.length > 0,
      password,
      json: true,
      extra: {},
      timeoutMs: attemptTimeoutMs,
      env:
        password === undefined
          ? undefined
          : { DYSFLOW_ACCESS_PASSWORD: password, ACCESS_VBA_PASSWORD: password },
    });

    let result = await ctx.runVbaManager(
      buildExportRequest(tempExportRoot, exportAccessPath, exportTimeoutMs),
    );
    const isTransientClrExit =
      !result.timedOut && (result.exitCode === 4294901760 || result.exitCode === -65536);
    if (canRetryTransientExport && (result.timedOut || isTransientClrExit)) {
      const midCleanupBudgetMs = cleanupTimeoutBeforeDeadline(deadlineMs);
      const midCleanup = await withPhaseTimeout(
        reapOrphanedAccessOnTimeout(() => ctx.runPreflightCleanup(target.data)),
        midCleanupBudgetMs,
        createVerifyCodePhaseTimeoutError({
          phase: "cleanup",
          moduleNames: requestedModules,
          operationTimeoutMs: effectiveTimeoutMs,
          phaseTimeoutMs: midCleanupBudgetMs,
        }),
      );
      if (midCleanup.ok) {
        preflightDiagnostics.push(...midCleanup.data);
      }
      const retryTimeoutMs = phaseTimeoutBeforeDeadline(deadlineMs);
      if (retryTimeoutMs >= 30_000) {
        if (snapshotRoot !== undefined) {
          await fileSystem
            .rm(snapshotRoot, { recursive: true, force: true })
            .catch(() => undefined);
          snapshotRoot = undefined;
        }
        await fileSystem
          .rm(tempExportRoot, { recursive: true, force: true })
          .catch(() => undefined);
        tempExportRoot = await fileSystem.mkdtemp(
          resolve(fileSystem.tmpdir(), "dysflow-vba-verify-"),
        );
        exportAccessPath = await snapshotAccessDatabase(target.data.accessPath, fileSystem, {
          onCreated: (dir) => {
            snapshotRoot = dir;
          },
        });
        exportTimeoutMs = retryTimeoutMs;
        result = await ctx.runVbaManager(
          buildExportRequest(tempExportRoot, exportAccessPath, exportTimeoutMs),
        );
      }
    }
    const secrets = [password].filter((secret): secret is string => Boolean(secret));
    if (result.timedOut) {
      const timeoutError = createDysflowError(
        "VBA_MANAGER_TIMEOUT",
        `verify_code export phase timed out after ${result.durationMs}ms for ${formatRequestedModules(requestedModules)}.`,
        {
          retryable: true,
          details: phaseTimeoutDetails({
            phase: "export",
            moduleNames: requestedModules,
            operationTimeoutMs: effectiveTimeoutMs,
            phaseTimeoutMs: exportTimeoutMs,
            durationMs: result.durationMs,
          }),
        },
      );
      const cleanupTimeoutMs = cleanupTimeoutBeforeDeadline(deadlineMs);
      // The export timed out: the PowerShell process is killed, but the Access COM
      // process it spawned is a separate process that survives as an orphan. Reap
      // it immediately by re-running the path/lock cleanup so a timeout never
      // leaks an Access process (orphans would otherwise linger until the next op).
      const timeoutCleanup = await withPhaseTimeout(
        reapOrphanedAccessOnTimeout(() => ctx.runPreflightCleanup(target.data)),
        cleanupTimeoutMs,
        createVerifyCodePhaseTimeoutError({
          phase: "cleanup",
          moduleNames: requestedModules,
          operationTimeoutMs: effectiveTimeoutMs,
          phaseTimeoutMs: cleanupTimeoutMs,
        }),
      );
      const timeoutCleanupDiagnostics = timeoutCleanup.ok
        ? timeoutCleanup.data
        : markCleanupTimedOut(timeoutError, cleanupTimeoutMs);
      return finalize(
        failureResult(timeoutError, {
          diagnostics: [...preflightDiagnostics, ...timeoutCleanupDiagnostics],
          durationMs: result.durationMs,
        }),
      );
    }
    if (result.exitCode !== 0) {
      return finalize(
        failureResult(
          createDysflowError(
            "VBA_MANAGER_FAILED",
            `verify export failed with exit code ${result.exitCode ?? "unknown"}: ${sanitizeSecrets(result.stderr || result.stdout || "No output.", secrets)}`,
          ),
          { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
        ),
      );
    }

    // Parse export stdout to extract warnings (issue #690). verify_code asks the
    // export action for JSON so per-module export failures are returned as
    // warnings instead of throwing away the rest of the comparison evidence.
    let exportWarnings: readonly ExportWarning[] = [];
    try {
      const parsed = extractResultPayload(result.stdout, secrets);
      if (isRecord(parsed) && parsed.ok === false) {
        const error = isRecord(parsed.error) ? parsed.error : {};
        const code = typeof error.code === "string" ? error.code : "EXPORT_RESULT_FAILED";
        const message =
          typeof error.message === "string"
            ? sanitizeSecrets(error.message, secrets)
            : "verify export returned a structured failure payload; export warning state is unknown.";
        exportWarnings = [
          {
            module: "__export__",
            error: code,
            message,
          },
        ];
      } else if (isRecord(parsed) && Array.isArray(parsed.warnings)) {
        exportWarnings = parsed.warnings;
      }
    } catch {
      exportWarnings = [
        {
          module: "__export__",
          error: "EXPORT_WARNING_PARSE_FAILED",
          message:
            "verify export succeeded, but its structured result payload could not be parsed; export warning state is unknown.",
        },
      ];
    }

    const comparisonMode: VbaComparisonMode = truthy(params.strict) ? "strict" : "semantic";
    // Issue #1890 — the base only refines semantic direction; strict mode and a
    // target without a binary path compare the two texts exactly as before.
    const base =
      comparisonMode === "semantic" && target.data.accessPath !== undefined
        ? await loadVerifyBaseLookup(
            ctx.verifyBaseStore,
            { accessPath: target.data.accessPath, projectRoot: target.data.projectRoot },
            sourceRoot,
          )
        : { diagnostics: [] };
    preflightDiagnostics.push(...base.diagnostics);
    const agreed: VerifyBaseAgreement[] | undefined =
      comparisonMode === "semantic" &&
      target.data.accessPath !== undefined &&
      ctx.verifyBaseStore !== undefined
        ? []
        : undefined;
    const compareTimeoutMs = phaseTimeoutBeforeDeadline(deadlineMs);
    const comparison = await withPhaseTimeout(
      compareVbaSourceTrees(
        sourceRoot,
        tempExportRoot,
        requestedModules,
        truthy(params.diff),
        fileSystem,
        comparisonMode,
        { lookup: base.lookup, agreed, exportWarnings },
      ),
      compareTimeoutMs,
      createVerifyCodePhaseTimeoutError({
        phase: "compare",
        moduleNames: requestedModules,
        operationTimeoutMs: effectiveTimeoutMs,
        phaseTimeoutMs: compareTimeoutMs,
      }),
    );
    if (!comparison.ok) {
      cleanupTempExportRoot = false;
      return finalize(
        failureResult(comparison.error, {
          diagnostics: [
            ...preflightDiagnostics,
            {
              level: "warning",
              source: "verify_code:cleanup",
              message:
                "Skipped temporary export directory cleanup after compare timeout because the uncancelled comparison may still be reading from it.",
            },
          ],
          durationMs: result.durationMs + compareTimeoutMs,
        }),
      );
    }
    if (requestedModules.length > 0) {
      const found =
        comparison.data.matched.length +
        comparison.data.different.length +
        comparison.data.missingInSource.length +
        comparison.data.missingInBinary.length;
      if (found === 0) {
        return finalize(
          failureResult(
            createDysflowError(
              "MODULE_NOT_FOUND",
              `No requested module was found in source or binary export: ${requestedModules.join(", ")}.`,
            ),
            { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
          ),
        );
      }
    }
    if (agreed !== undefined && agreed.length > 0 && target.data.accessPath !== undefined) {
      preflightDiagnostics.push(
        ...(await recordVerifyBaseAgreement(
          ctx.verifyBaseStore,
          { accessPath: target.data.accessPath, projectRoot: target.data.projectRoot },
          sourceRoot,
          agreed,
          observedAt,
        )),
      );
    }
    return finalize(
      successResult(
        {
          operation: "verify_code",
          ...comparison.data,
          // Merge collector-level completeness reasons (DUPLICATE_IDENTITY_KEY, …)
          // from `compareVbaSourceTrees` together with the export-phase warnings
          // so neither side's evidence is silently overwritten by the other.
          warnings: [...(comparison.data.warnings ?? []), ...exportWarnings],
        },
        { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
      ),
    );
  } finally {
    if (snapshotRoot !== undefined) {
      await fileSystem.rm(snapshotRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    if (cleanupTempExportRoot) {
      const cleanupDiagnostics = await cleanupTempExportRootBounded(
        () => fileSystem.rm(tempExportRoot, { recursive: true, force: true }),
        cleanupTimeoutBeforeDeadline(deadlineMs),
      );
      pendingResult?.diagnostics.push(...cleanupDiagnostics);
    }
  }
}

import {
  type ChunkedVerifyOptions,
  resolveChunkOptions,
  runChunkedVerify,
} from "./vba-source-comparison-chunking.js";

/**
 * Always-present advisory on every verify_code result. verify_code is a
 * disk-vs-disk comparison and is blind to the user's live Access/VBE in-memory
 * cache, so a clean result does not rule out stale-cache errors in an open
 * session. See issue #559.
 */
export const VBE_CACHE_NOTE =
  "verify_code compares on-disk source against the on-disk binary only; it cannot " +
  "see the user's live Access/VBE in-memory cache. If the user still hits " +
  "'method or member not found' errors after this check passes, advise File > Close " +
  "and reopen Access to clear the stale VBE cache.";

const VERIFY_CODE_TIMEOUT_RESERVE_MIN_MS = 100;
const VERIFY_CODE_TIMEOUT_RESERVE_MAX_MS = 1000;
const VERIFY_CODE_TIMEOUT_RESERVE_RATIO = 0.1;
const VERIFY_CODE_CLEANUP_TIMEOUT_MAX_MS = 100;

type VerifyCodePhase = "preflight" | "export" | "compare" | "cleanup";

function phaseTimeoutBeforeOperationDeadline(operationTimeoutMs: number): number {
  const reserveMs = Math.min(
    VERIFY_CODE_TIMEOUT_RESERVE_MAX_MS,
    Math.max(
      VERIFY_CODE_TIMEOUT_RESERVE_MIN_MS,
      Math.floor(operationTimeoutMs * VERIFY_CODE_TIMEOUT_RESERVE_RATIO),
    ),
  );
  return Math.max(1, operationTimeoutMs - reserveMs);
}

function phaseTimeoutBeforeDeadline(deadlineMs: number): number {
  return phaseTimeoutBeforeOperationDeadline(Math.max(1, deadlineMs - Date.now()));
}

function cleanupTimeoutBeforeDeadline(deadlineMs: number): number {
  return Math.min(VERIFY_CODE_CLEANUP_TIMEOUT_MAX_MS, Math.max(1, deadlineMs - Date.now()));
}

function createVerifyCodePhaseTimeoutError(input: {
  phase: VerifyCodePhase;
  moduleNames: readonly string[];
  operationTimeoutMs: number;
  phaseTimeoutMs: number;
  durationMs?: number;
}): DysflowError {
  return createDysflowError(
    "VERIFY_CODE_PHASE_TIMEOUT",
    `verify_code ${input.phase} phase timed out after ${input.phaseTimeoutMs}ms for ${formatRequestedModules(input.moduleNames)}.`,
    {
      retryable: true,
      details: phaseTimeoutDetails(input),
    },
  );
}

function phaseTimeoutDetails(input: {
  phase: VerifyCodePhase;
  moduleNames: readonly string[];
  operationTimeoutMs: number;
  phaseTimeoutMs: number;
  durationMs?: number;
}): Record<string, unknown> {
  return {
    tool: "verify_code",
    phase: input.phase,
    moduleName: input.moduleNames.length === 1 ? input.moduleNames[0] : null,
    moduleNames: [...input.moduleNames],
    operationTimeoutMs: input.operationTimeoutMs,
    phaseTimeoutMs: input.phaseTimeoutMs,
    ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
  };
}

function formatRequestedModules(moduleNames: readonly string[]): string {
  if (moduleNames.length === 0) return "the whole project";
  if (moduleNames.length === 1) return `module '${moduleNames[0]}'`;
  return `modules ${moduleNames.map((name) => `'${name}'`).join(", ")}`;
}

function markCleanupTimedOut(error: DysflowError, cleanupTimeoutMs: number): Diagnostic[] {
  error.details = {
    ...(error.details ?? {}),
    cleanupTimedOut: true,
    cleanupTimeoutMs,
  };
  return [
    {
      level: "warning",
      source: "verify_code:cleanup",
      message: `Post-timeout Access orphan cleanup did not finish within ${cleanupTimeoutMs}ms; returning the typed verify_code timeout without waiting for cleanup to complete.`,
    },
  ];
}

async function cleanupTempExportRootBounded(
  cleanup: () => Promise<void>,
  cleanupTimeoutMs: number,
): Promise<Diagnostic[]> {
  try {
    const result = await withPhaseTimeout(
      cleanup(),
      cleanupTimeoutMs,
      createDysflowError(
        "VERIFY_CODE_CLEANUP_TIMEOUT",
        `verify_code temporary export directory cleanup timed out after ${cleanupTimeoutMs}ms.`,
        { retryable: true },
      ),
    );
    if (result.ok) return [];
    return [
      {
        level: "warning",
        source: "verify_code:cleanup",
        message:
          "verify_code temporary export directory cleanup timed out; returning without waiting for filesystem cleanup to complete.",
      },
    ];
  } catch (error) {
    return [
      {
        level: "warning",
        source: "verify_code:cleanup",
        message: `verify_code temporary export directory cleanup failed: ${String(error)}`,
      },
    ];
  }
}

async function withPhaseTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  error: DysflowError,
): Promise<{ ok: true; data: T } | { ok: false; error: DysflowError }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ ok: false; error: DysflowError }>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ ok: false, error }), timeoutMs);
  });
  try {
    return await Promise.race([promise.then((data) => ({ ok: true as const, data })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Issue #1866 item 1 — copy the Access database to a disposable directory so a
 * read-only verify never writes the committed file. Returns the original path
 * unchanged when the file does not exist (the runner reports the missing file)
 * or when the port cannot copy (optional `copyFile`; the production port always
 * provides it, pinned by the adapter wiring test).
 */
async function snapshotAccessDatabase(
  accessPath: string | undefined,
  fileSystem: ComparisonFileSystemPort,
  hooks: { onCreated: (dir: string) => void },
): Promise<string | undefined> {
  if (accessPath === undefined || fileSystem.copyFile === undefined) return accessPath;
  if (fileSystem.exists !== undefined && !(await fileSystem.exists(accessPath))) {
    return accessPath;
  }
  const dir = await fileSystem.mkdtemp(resolve(fileSystem.tmpdir(), "dysflow-vba-verify-db-"));
  hooks.onCreated(dir);
  const snapshotPath = resolve(dir, basename(accessPath));
  await fileSystem.copyFile(accessPath, snapshotPath);
  return snapshotPath;
}

function controlPropertyMismatchFields(
  sourceText: string,
  binaryText: string,
  moduleName: string,
): Pick<
  VbaSourceComparisonEntry,
  "category" | "controlName" | "propertyName" | "sourceValue" | "binaryValue"
> {
  try {
    const report = compareForms({
      left: parseFormTxt(sourceText, { name: moduleName }),
      right: parseFormTxt(binaryText, { name: moduleName }),
      leftName: moduleName,
      rightName: moduleName,
    });
    const mismatch = report.drifts.find(
      (drift) => drift.kind === "propertyChanged" && drift.actionable,
    );
    if (
      mismatch?.kind !== "propertyChanged" ||
      mismatch.controlName === undefined ||
      mismatch.key === undefined
    ) {
      return {};
    }
    return {
      category: "control-property-mismatch",
      controlName: mismatch.controlName,
      propertyName: mismatch.key,
      sourceValue: mismatch.oldValue,
      binaryValue: mismatch.newValue,
    };
  } catch {
    return {};
  }
}

export async function compareVbaSourceTrees(
  sourceRoot: string,
  binaryExportRoot: string,
  moduleNames: readonly string[],
  includeDiffs: boolean,
  fileSystem: ComparisonFileSystemPort,
  mode: VbaComparisonMode = "semantic",
  base: {
    /** Base hashes for this source root; breaks `bothChanged` ties. */
    lookup?: VerifyBaseLookup;
    /** Receives every pair whose two sides have identical canonical hashes. */
    agreed?: VerifyBaseAgreement[];
    /**
     * Issue #2049 — warnings from the runner's export phase. A per-module
     * export failure (anything other than `VBA_MODULE_NOT_FOUND`) means the
     * binary side could not be read, never that the module is absent from the
     * binary, so `verify_code` must withhold it from `missingInBinary` and
     * `bulkImportable` instead of recommending `import_to_binary`.
     */
    exportWarnings?: readonly ExportWarning[];
  } = {},
): Promise<Omit<VbaVerifyResult, "operation">> {
  const moduleFilter = new Set(moduleNames.map((name) => name.toLowerCase()));
  // Completeness reasons raised by the collector (e.g. DUPLICATE_IDENTITY_KEY).
  // Merged into the returned `warnings[]` so callers see them alongside any
  // export-phase warnings from the runner.
  const collectorWarnings: ExportWarning[] = [];
  // Keep the text that established a selected identity only for this comparison.
  // Separate maps prevent a path shared by the two roots from masking a change.
  const sourceTextByPath = new Map<string, string>();
  const binaryTextByPath = new Map<string, string>();
  const [sourceFiles, binaryFiles] = unifyDocumentIdentities(
    await discoverVbaSourceFiles(sourceRoot, moduleFilter, fileSystem, false, sourceTextByPath),
    await discoverVbaSourceFiles(
      binaryExportRoot,
      moduleFilter,
      fileSystem,
      false,
      binaryTextByPath,
    ),
    collectorWarnings,
  );
  const sourceByKey = buildFileIndex(sourceFiles, collectorWarnings);
  const binaryByKey = buildFileIndex(binaryFiles, collectorWarnings);
  const matched: VbaSourceComparisonEntry[] = [];
  const different: VbaSourceComparisonEntry[] = [];
  const missingInSource: VbaSourceComparisonEntry[] = [];
  const missingInBinary: VbaSourceComparisonEntry[] = [];
  const diffs: VbaSourceDiffEntry[] = [];

  // Semantic mode accumulators
  const actionableDifferent: VbaSourceComparisonEntry[] = [];
  const nonActionableDifferent: VbaSourceComparisonEntry[] = [];
  const semanticSummary: Record<string, number> = {};
  // #1057 (F3) — per-category unique-functional-line totals so consumers
  // can tell "modules with drift" from "lines of drift" without
  // re-walking `diffs`. Accumulated in the semantic loop below.
  const semanticLineTotals: Record<string, number> = {};

  for (const [key, binaryFile] of binaryByKey) {
    const sourceFile = sourceByKey.get(key);
    if (sourceFile === undefined) {
      missingInSource.push(toComparisonEntry(undefined, binaryFile));
      continue;
    }

    const [sourceText, binaryText] = await Promise.all([
      sourceTextByPath.get(sourceFile.path) ?? fileSystem.readFile(sourceFile.path, "utf8"),
      binaryTextByPath.get(binaryFile.path) ?? fileSystem.readFile(binaryFile.path, "utf8"),
    ]);
    const entry = toComparisonEntry(sourceFile, binaryFile);

    // --- Strict mode: byte-exact comparison (backward-compat behavior) ---
    if (mode === "strict") {
      if (sourceText === binaryText) {
        matched.push(entry);
      } else {
        different.push(entry);
        if (includeDiffs) {
          diffs.push({
            ...entry,
            sourceSnippet: firstDifferentLineSnippet(sourceText, binaryText, "source"),
            binarySnippet: firstDifferentLineSnippet(binaryText, sourceText, "binary"),
          });
        }
      }
      continue;
    }

    // --- Semantic mode: classify each differing pair ---
    // Issue #1890 — both sides observed agreeing is the strongest evidence for
    // a last-synced base: record it, keyed by the canonical hash.
    const agreedHash =
      base.agreed === undefined ? undefined : hashCanonicalVbaText(sourceText, sourceFile.fileType);
    if (
      agreedHash !== undefined &&
      (sourceText === binaryText ||
        agreedHash === hashCanonicalVbaText(binaryText, sourceFile.fileType))
    ) {
      base.agreed?.push({
        moduleName: sourceFile.moduleName,
        fileType: sourceFile.fileType,
        hash: agreedHash,
      });
    }

    // Fast path: raw equality (no need to classify)
    if (sourceText === binaryText) {
      matched.push(entry);
      continue;
    }

    // Read raw bytes if available (enables reliable encodingOnly detection)
    const [sourceBytes, binaryBytes] = fileSystem.readFileBytes
      ? await Promise.all([
          fileSystem.readFileBytes(sourceFile.path),
          fileSystem.readFileBytes(binaryFile.path),
        ])
      : [undefined, undefined];

    const pairClassification = classifyVbaPair({
      sourceText,
      binaryText,
      sourceBytes,
      binaryBytes,
      fileType: sourceFile.fileType,
      mode: "semantic",
    });
    // Issue #1890 — a changed value is one unique line per side, so the pair
    // alone says `bothChanged`. The last-synced base names the side that moved.
    // Only that tie is resolved; a one-sided verdict is never overridden.
    const baseHash = base.lookup?.get(
      verifyBaseModuleKey(sourceFile.moduleName, sourceFile.fileType),
    );
    const classification: BaseAwareClassification =
      baseHash === undefined || pairClassification.classification !== "bothChanged"
        ? pairClassification
        : resolveDirectionAgainstBase(pairClassification, {
            base: baseHash,
            source: hashCanonicalVbaText(sourceText, sourceFile.fileType),
            binary: hashCanonicalVbaText(binaryText, sourceFile.fileType),
          });

    // If classifier resolves to "matched" (e.g. normalization equalized), treat as matched
    if (classification.classification === "matched") {
      matched.push(entry);
      continue;
    }

    // Add to different[] for backward compat
    const controlPropertyFields =
      sourceFile.fileType === "form.txt" || sourceFile.fileType === "report.txt"
        ? controlPropertyMismatchFields(sourceText, binaryText, sourceFile.moduleName)
        : {};
    different.push({ ...entry, ...controlPropertyFields });

    // Accumulate semantic summary
    const cat = classification.classification;
    semanticSummary[cat] = (semanticSummary[cat] ?? 0) + 1;
    // #1057 (F3) — line-unit companion to the module-unit summary.
    semanticLineTotals[cat] =
      (semanticLineTotals[cat] ?? 0) +
      (classification.srcUniqueFunctionalLines ?? 0) +
      (classification.binaryUniqueFunctionalLines ?? 0);

    // Bucket into actionable / nonActionable. Attach the classifier's
    // classification + reason to the entry so consumers can read the same
    // vocabulary from `nonActionableDifferent[*]` that they already read
    // from `diffs[*]` (round 5 / PR5 additive ergonomics).
    const entryWithClassification: VbaSourceComparisonEntry = {
      ...entry,
      ...controlPropertyFields,
      classification: classification.classification,
      reason:
        controlPropertyFields.category === "control-property-mismatch"
          ? `${classification.reason}; control "${controlPropertyFields.controlName}" property "${controlPropertyFields.propertyName}" differs`
          : classification.reason,
      ...(classification.resolvedBy === undefined ? {} : { resolvedBy: classification.resolvedBy }),
    };
    if (classification.actionable) {
      actionableDifferent.push(entryWithClassification);
    } else {
      nonActionableDifferent.push(entryWithClassification);
    }

    if (includeDiffs) {
      diffs.push({
        ...entry,
        ...controlPropertyFields,
        sourceSnippet: functionalLineSnippet(
          sourceText,
          binaryText,
          "source",
          classification.firstUniqueSourceLine,
        ),
        binarySnippet: functionalLineSnippet(
          binaryText,
          sourceText,
          "binary",
          classification.firstUniqueBinaryLine,
        ),
        // Additive semantic fields
        classification: classification.classification,
        reason: classification.reason,
        srcUniqueFunctionalLines: classification.srcUniqueFunctionalLines,
        binaryUniqueFunctionalLines: classification.binaryUniqueFunctionalLines,
        recommendation: classification.recommendation,
        isActionable: classification.actionable,
        recommendedAction: classification.recommendation,
        ...(classification.resolvedBy === undefined
          ? {}
          : { resolvedBy: classification.resolvedBy }),
        // WU-3 v2-categories: surface the canonicalizer-side reason list on
        // every diff entry so consumers can render "why this is non-actionable"
        // without re-parsing the reason string. Empty for actionable and
        // `matched`; populated by `selectNormalizationReasons` for every
        // non-actionable category (single-family and mixed).
        normalizationReasons: classification.normalizationReasons,
      });
    }
  }

  const failedExportKeys = buildFailedExportModuleKeys(base.exportWarnings);
  const isUnverifiedBinaryExport = (moduleName: string): boolean => {
    if (failedExportKeys.size === 0) return false;
    const lower = moduleName.toLowerCase();
    return (
      failedExportKeys.has(lower) || failedExportKeys.has(lower.replace(/^(form_|report_)/, ""))
    );
  };
  let unverifiedBinaryExports = 0;

  for (const [key, sourceFile] of sourceByKey) {
    if (!binaryByKey.has(key)) {
      if (isUnverifiedBinaryExport(sourceFile.moduleName)) {
        unverifiedBinaryExports += 1;
        continue;
      }
      missingInBinary.push(toComparisonEntry(sourceFile, undefined));
    }
  }

  const hasFunctionalDifferences =
    actionableDifferent.length > 0 ||
    missingInSource.length > 0 ||
    missingInBinary.length > 0 ||
    unverifiedBinaryExports > 0;

  // Resolve real version once so top-level dysflowVersion and runtimeDiagnostics agree
  const runtimeDiagnostics = buildRuntimeDiagnostics();

  // Project the flat semanticSummary + array lengths into the nested
  // SummaryStructured shape (round 5 / PR5). Pure O(1) projection — no
  // second pass over the diffs. `different` is the count of semantic diffs
  // (diffs.length), not including missingIn*; missingInSource / missingInBinary
  // are surfaced as their own top-level counts so consumers do not have to
  // recompute them.
  const summaryStructured: SummaryStructured | undefined =
    mode === "semantic"
      ? {
          matched: matched.length,
          different: different.length,
          missingInSource: missingInSource.length,
          missingInBinary: missingInBinary.length,
          actionable: {
            sourceNewer: semanticSummary.sourceNewer ?? 0,
            binaryNewer: semanticSummary.binaryNewer ?? 0,
            bothChanged: semanticSummary.bothChanged ?? 0,
            total:
              (semanticSummary.sourceNewer ?? 0) +
              (semanticSummary.binaryNewer ?? 0) +
              (semanticSummary.bothChanged ?? 0),
          },
          nonActionable: {
            caseOnly: semanticSummary.caseOnly ?? 0,
            whitespaceOnly: semanticSummary.whitespaceOnly ?? 0,
            attributeOnly: semanticSummary.attributeOnly ?? 0,
            formSerializationOnly: semanticSummary.formSerializationOnly ?? 0,
            encodingOnly: semanticSummary.encodingOnly ?? 0,
            commentOnly: semanticSummary.commentOnly ?? 0,
            continuationOnly: semanticSummary.continuationOnly ?? 0,
            statementBoundaryOnly: semanticSummary.statementBoundaryOnly ?? 0,
            nonActionableMixed: semanticSummary.nonActionableMixed ?? 0,
            total:
              (semanticSummary.caseOnly ?? 0) +
              (semanticSummary.whitespaceOnly ?? 0) +
              (semanticSummary.attributeOnly ?? 0) +
              (semanticSummary.formSerializationOnly ?? 0) +
              (semanticSummary.encodingOnly ?? 0) +
              (semanticSummary.commentOnly ?? 0) +
              (semanticSummary.continuationOnly ?? 0) +
              (semanticSummary.statementBoundaryOnly ?? 0) +
              (semanticSummary.nonActionableMixed ?? 0),
          },
        }
      : undefined;

  return {
    ok:
      different.length === 0 &&
      missingInSource.length === 0 &&
      missingInBinary.length === 0 &&
      unverifiedBinaryExports === 0,
    dryRun: true,
    willModifyAccess: false,
    sourceRoot,
    vbeCacheNote: VBE_CACHE_NOTE,
    dysflowVersion: runtimeDiagnostics.dysflowVersion,
    classifierRules: SEMANTIC_CLASSIFIER_RULES,
    runtimeDiagnostics,
    matched: sortComparisonEntries(matched),
    different: sortComparisonEntries(different),
    missingInSource: sortComparisonEntries(missingInSource),
    missingInBinary: sortComparisonEntries(missingInBinary),
    // Collector-level completeness reasons (DUPLICATE_IDENTITY_KEY, …). The
    // export-phase caller merges these into the final `warnings[]` so the
    // chunked driver (`vba-source-comparison-chunking.ts`) and the
    // single-flight caller (`compareSourceAgainstBinary`) both surface
    // them without losing evidence.
    warnings: collectorWarnings,
    ...(includeDiffs ? { diffs: sortDiffEntries(diffs) } : {}),
    // Additive semantic fields (only in semantic mode)
    ...(mode === "semantic"
      ? {
          summary: semanticSummary as VbaSemanticSummary,
          actionableDifferent: sortComparisonEntries(actionableDifferent),
          nonActionableDifferent: sortComparisonEntries(nonActionableDifferent),
          hasFunctionalDifferences,
          actionableOk: !hasFunctionalDifferences,
          ...aggregateRecommendation(
            countUnconfirmedAsConflicts(
              semanticSummary,
              actionableDifferent,
              [...missingInSource, ...missingInBinary],
              unverifiedBinaryExports,
            ),
            missingInSource.length,
            missingInBinary.length,
            hasFunctionalDifferences,
            unverifiedBinaryExports,
          ),
          summaryStructured,
          // #1057 (F3) — explicit module-unit surface. Field names carry
          // the unit so a consumer can no longer misread "0 modules
          // missing" as "0 modules with content drift".
          moduleCounts: {
            matchedModules: matched.length,
            differentModules: different.length,
            missingInSourceModules: missingInSource.length,
            missingInBinaryModules: missingInBinary.length,
            sourceNewerModules: semanticSummary.sourceNewer ?? 0,
            binaryNewerModules: semanticSummary.binaryNewer ?? 0,
            bothChangedModules: semanticSummary.bothChanged ?? 0,
          },
          // #1057 (F3) — per-category { modulesCount, linesCount } pairs.
          summaryUnits: Object.fromEntries(
            Object.entries(semanticSummary).map(([category, modulesCount]) => [
              category,
              { modulesCount, linesCount: semanticLineTotals[category] ?? 0 },
            ]),
          ) as VbaSummaryUnits,
          ...deriveBulkLists(
            actionableDifferent,
            missingInBinary,
            missingInSource,
            isUnverifiedBinaryExport,
          ),
        }
      : {}),
  };
}

function buildFailedExportModuleKeys(
  exportWarnings: readonly ExportWarning[] | undefined,
): ReadonlySet<string> {
  const keys = new Set<string>();
  if (exportWarnings === undefined) return keys;
  for (const warning of exportWarnings) {
    if (!warning || typeof warning.module !== "string") continue;
    if (warning.module === "__export__" || warning.module === "__collector__") continue;
    if (warning.error === "VBA_MODULE_NOT_FOUND") continue;
    const lower = warning.module.trim().toLowerCase();
    if (lower.length === 0) continue;
    keys.add(lower);
    keys.add(lower.replace(/^(form_|report_)/, ""));
  }
  return keys;
}

/**
 * Issue #1890 — a direction inferred from the last-synced base needs the same
 * confirmation as a conflict, so the top-level recommendation counts it as
 * `bothChanged` (as sync_binary does). So does any file of a document with two
 * files of one kind (`ambiguousDocument`). The reported summary keeps its counts.
 */
function countUnconfirmedAsConflicts(
  summary: Record<string, number>,
  actionableDifferent: readonly VbaSourceComparisonEntry[],
  missing: readonly VbaSourceComparisonEntry[],
  unverifiedBinaryExports = 0,
): Record<string, number> {
  const counted = { ...summary };
  for (const entry of actionableDifferent) {
    const unconfirmed = entry.resolvedBy === "base" || entry.ambiguousDocument === true;
    if (!unconfirmed || entry.classification === undefined) continue;
    if (entry.classification === "bothChanged") continue;
    counted[entry.classification] = Math.max(0, (counted[entry.classification] ?? 0) - 1);
    counted.bothChanged = (counted.bothChanged ?? 0) + 1;
  }
  // A document with two files of one kind is a conflict even when its files
  // are only missing on one side.
  if (missing.some((entry) => entry.ambiguousDocument === true)) {
    counted.bothChanged = (counted.bothChanged ?? 0) + 1;
  }
  if (unverifiedBinaryExports > 0) {
    counted.bothChanged = (counted.bothChanged ?? 0) + unverifiedBinaryExports;
  }
  return counted;
}

/**
 * Derives a single whole-comparison recommendation from the per-category summary
 * and the missing buckets. This is the aggregate the old `reconcile_binary`
 * surfaced, made classification-aware: the consumer reads one direction instead
 * of inferring it from the per-module diffs.
 *
 * - missingInBinary = present on disk, absent in the binary -> import to binary.
 * - missingInSource = present in the binary, absent on disk -> export to source.
 */
function aggregateRecommendation(
  summary: Record<string, number>,
  missingInSourceCount: number,
  missingInBinaryCount: number,
  hasFunctional: boolean,
  unverifiedBinaryExports = 0,
): { recommendation: string; recommendedAction: VbaRecommendation } {
  if (!hasFunctional) {
    return {
      recommendedAction: "no_action",
      recommendation:
        "Source and the Access binary already match (ignoring non-functional noise); no sync needed.",
    };
  }
  const sourceNewer = summary.sourceNewer ?? 0;
  const binaryNewer = summary.binaryNewer ?? 0;
  const bothChanged = summary.bothChanged ?? 0;
  const wantsImport = sourceNewer > 0 || missingInBinaryCount > 0;
  const wantsExport = binaryNewer > 0 || missingInSourceCount > 0;
  if (
    unverifiedBinaryExports > 0 &&
    !wantsImport &&
    !wantsExport &&
    bothChanged === unverifiedBinaryExports
  ) {
    return {
      recommendedAction: "manual_merge",
      recommendation:
        "One or more modules could not be exported from the Access binary (see warnings); resolve the export warnings before syncing.",
    };
  }
  if (bothChanged > 0 || (wantsImport && wantsExport)) {
    return {
      recommendedAction: "manual_merge",
      recommendation:
        "Both source and the Access binary changed; review the per-module diffs and merge manually before syncing.",
    };
  }
  if (wantsImport) {
    return {
      recommendedAction: "import_to_binary",
      recommendation: "Source is ahead; import the listed modules into the Access binary.",
    };
  }
  if (wantsExport) {
    return {
      recommendedAction: "export_to_src",
      recommendation: "The Access binary is ahead; export the listed modules to source.",
    };
  }
  return { recommendedAction: "no_action", recommendation: "No actionable differences." };
}

/**
 * Derives the consumer-ready bulk-import / bulk-export lists (round 5 / PR5).
 * Pure sibling of {@link aggregateRecommendation}; both consume the same
 * accumulators produced by the main diff loop. The four arrays are
 * computed once, here, so consumers can pass them straight to
 * `import_modules({ moduleNames: bulkImportable })` or
 * `export_modules({ moduleNames: bulkExportable })` without re-deriving.
 *
 * Semantics (matches the PR5 spec):
 *   bulkImportable = sourceNewer moduleNames ∪ missingInBinary moduleNames
 *   bulkExportable = binaryNewer moduleNames ∪ missingInSource moduleNames
 *   bothChanged excluded from BOTH (those still need human review)
 *
 * Dedup is `Set`-based; output is sorted lexicographically for byte-stable
 * determinism across runs. `bothChanged` is filtered out of BOTH lists
 * by virtue of the per-entry classification check (its entry.classification
 * is neither 'sourceNewer' nor 'binaryNewer').
 *
 * Issue #1890 — a module with any entry whose direction was inferred from the
 * last-synced base (`resolvedBy: "base"`) is in NEITHER bulk list, because an
 * import or export moves the whole module. It is listed in `baseResolved`
 * instead, so no consumer bulk-applies an inferred direction without
 * confirmation.
 *
 * Likewise a module with a `bothChanged` file is in neither list, even when
 * another of its files has a clear direction: importing a form also loads its
 * code-behind `.cls`, so a `.form.txt` that is `sourceNewer` must not carry a
 * conflicted `.cls` into the binary. A module whose files point in opposite
 * directions (a `sourceNewer` `.form.txt` with a `binaryNewer` `.cls`) is a
 * conflict too: importing then exporting it would lose the newer code on both
 * sides. Every file of a document with two files of one kind on one side
 * (`ambiguousDocument`) is a conflict as well. Module names are compared
 * case-insensitively, as VBA does.
 */
function deriveBulkLists(
  actionableDifferent: readonly VbaSourceComparisonEntry[],
  missingInBinary: readonly VbaSourceComparisonEntry[],
  missingInSource: readonly VbaSourceComparisonEntry[],
  isUnverifiedBinaryExport: (moduleName: string) => boolean = () => false,
): {
  bulkImportable: string[];
  bulkImportableCount: number;
  bulkExportable: string[];
  bulkExportableCount: number;
  baseResolved: string[];
  baseResolvedCount: number;
} {
  // Keyed by the case-folded name; the value is the reported name.
  const importSet = new Map<string, string>();
  const exportSet = new Map<string, string>();
  const baseResolvedSet = new Map<string, string>();
  const conflictedSet = new Set<string>();
  const keyOf = (e: VbaSourceComparisonEntry) => e.moduleName.toLowerCase();
  for (const e of [...actionableDifferent, ...missingInBinary, ...missingInSource]) {
    if (e.resolvedBy === "base") baseResolvedSet.set(keyOf(e), e.moduleName);
    if (
      e.classification === "bothChanged" ||
      e.ambiguousDocument === true ||
      isUnverifiedBinaryExport(e.moduleName)
    ) {
      conflictedSet.add(keyOf(e));
    }
  }
  for (const e of actionableDifferent) {
    if (e.classification === "sourceNewer") {
      importSet.set(keyOf(e), e.moduleName);
    } else if (e.classification === "binaryNewer") {
      exportSet.set(keyOf(e), e.moduleName);
    }
  }
  for (const e of missingInBinary) importSet.set(keyOf(e), e.moduleName);
  for (const e of missingInSource) exportSet.set(keyOf(e), e.moduleName);
  for (const key of importSet.keys()) if (exportSet.has(key)) conflictedSet.add(key);
  const allowed = (entries: Map<string, string>) =>
    [...entries]
      .filter(([key]) => !baseResolvedSet.has(key) && !conflictedSet.has(key))
      .map(([, name]) => name)
      .sort();
  const bulkImportable = allowed(importSet);
  const bulkExportable = allowed(exportSet);
  const baseResolved = [...baseResolvedSet.values()].sort();
  return {
    bulkImportable,
    bulkImportableCount: bulkImportable.length,
    bulkExportable,
    bulkExportableCount: bulkExportable.length,
    baseResolved,
    baseResolvedCount: baseResolved.length,
  };
}

export async function collectVbaSourceFiles(
  root: string,
  moduleFilter: ReadonlySet<string>,
  fileSystem: ComparisonFileSystemPort,
  requireComplete = false,
): Promise<VbaSourceComparisonFile[]> {
  return discoverVbaSourceFiles(root, moduleFilter, fileSystem, requireComplete);
}

async function discoverVbaSourceFiles(
  root: string,
  moduleFilter: ReadonlySet<string>,
  fileSystem: ComparisonFileSystemPort,
  requireComplete: boolean,
  selectedText?: Map<string, string>,
): Promise<VbaSourceComparisonFile[]> {
  // Bound retained code per tree, including duplicate identities. Oversized files
  // and exhaustive scans keep the existing read-on-comparison behavior.
  let remainingCharacters = 512 * 1024;
  const files: VbaSourceComparisonFile[] = [];
  async function visit(directory: string): Promise<void> {
    let entries: readonly ComparisonFileSystemEntry[];
    try {
      entries = await fileSystem.readdir(directory);
    } catch (err) {
      if (!requireComplete && isMissingPathError(err)) {
        entries = [];
      } else {
        // Non-ENOENT readdir failures (EACCES, EPERM, EBUSY, EMFILE, …) are
        // operator-visible defects, not silent missing-path state. Surface a
        // typed `SOURCE_DIRECTORY_UNREADABLE` error so the caller can route
        // it to the structured `warnings[]` channel as a completeness reason
        // instead of swallowing it.
        throw createDysflowError(
          "SOURCE_DIRECTORY_UNREADABLE",
          `verify_code collector could not read source directory '${directory}': ${errorMessage(err)}`,
          {
            retryable: false,
            details: { directory, cause: errorCode(err) ?? "unknown" },
          },
        );
      }
    }
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const fileType = vbaSourceFileType(entry.name);
      if (fileType === undefined) continue;
      const documentPrefix = documentPrefixForFile(root, directory, fileType);
      const { vbaName, text } = await resolveVbaModuleName(
        fileSystem,
        path,
        fileType,
        entry.name,
        requireComplete,
      );
      // A form/report document is two files named alike (`frmX.form.txt`,
      // `frmX.cls`) while the `.cls` says `VB_Name = "Form_frmX"`. Both files
      // carry the file name as the module name, so bulk lists and sync plans
      // see one module, and pair on the prefix-free name.
      const moduleName = documentPrefix === undefined ? vbaName : moduleNameFromVbaFile(entry.name);
      // Documents pair on their Access component name (`Form_<form>`), which a
      // standard module or class can never share with them.
      const pairingName =
        documentPrefix === undefined
          ? moduleName
          : `${documentPrefix}${stripDocumentPrefix(moduleName, documentPrefix)}`;
      if (
        moduleFilter.size > 0 &&
        ![
          moduleName,
          vbaName,
          pairingName,
          documentPrefix === undefined ? moduleName : pairingName.slice(documentPrefix.length),
        ].some((name) => moduleFilter.has(name.toLowerCase()))
      ) {
        continue;
      }
      if (
        selectedText &&
        moduleFilter.size &&
        text !== undefined &&
        text.length <= remainingCharacters
      ) {
        selectedText.set(path, text);
        remainingCharacters -= text.length;
      }
      const identityKey = buildArtifactIdentityKey(
        familyForFileType(fileType),
        pairingName,
        representationForFileType(fileType),
      );
      files.push({
        moduleName,
        fileType,
        path,
        relativePath: relative(root, path).replace(/\\/g, "/"),
        identityKey,
        ...(documentPrefix === undefined ? {} : { documentKey: pairingName.toLowerCase() }),
      });
    }
  }

  await visit(root);
  return files;
}

/**
 * Gives every file of one form/report document a single reported module name,
 * so the bulk lists, the conflict guards and sync_binary see one module even
 * when its files are named differently (`Clientes.form.txt` next to
 * `Form_Clientes.cls`, or `FORM_CLIENTES.cls`).
 *
 * The name is the stem of the first file found in this order: the source
 * layout (`.form.txt`/`.report.txt`), the source `.cls`, the binary layout,
 * the binary `.cls`. Import resolves that name to every file of the document,
 * and export rewrites the source files in place under it.
 *
 * Two Access documents literally named `X` and `Form_X` fold to the same key.
 * Folding them would compare only one of them, so for such a key every file
 * on both sides pairs on its exact file stem instead, and a
 * `DUPLICATE_IDENTITY_KEY` warning names the ambiguity.
 */
function unifyDocumentIdentities(
  sourceFiles: VbaSourceComparisonFile[],
  binaryFiles: VbaSourceComparisonFile[],
  warnings: ExportWarning[],
): [VbaSourceComparisonFile[], VbaSourceComparisonFile[]] {
  const ambiguous = new Set<string>();
  for (const files of [sourceFiles, binaryFiles]) {
    const seen = new Set<string>();
    for (const file of files) {
      if (file.documentKey === undefined) continue;
      if (seen.has(file.identityKey)) ambiguous.add(file.documentKey);
      seen.add(file.identityKey);
    }
  }
  for (const key of [...ambiguous].sort()) {
    const listed = [sourceFiles, binaryFiles].flatMap((files, side) =>
      files
        .filter((file) => file.documentKey === key)
        .map((file) => `${side === 0 ? "source" : "binary"}:${file.relativePath}`),
    );
    warnings.push({
      module: "__collector__",
      error: "DUPLICATE_IDENTITY_KEY",
      message: `More than one file of the same kind resolves to the Access component '${key}' (${listed.sort().join(", ")}). Every file of it is treated as a conflict and is never synced automatically; delete the stale file.`,
    });
  }

  const rank = (file: VbaSourceComparisonFile, side: number) =>
    side * 2 + (file.fileType === "cls" ? 1 : 0);
  const chosen = new Map<string, { name: string; rank: number }>();
  [sourceFiles, binaryFiles].forEach((files, side) => {
    for (const file of files) {
      if (file.documentKey === undefined || ambiguous.has(file.documentKey)) continue;
      const candidate = { name: file.moduleName, rank: rank(file, side) };
      const current = chosen.get(file.documentKey);
      if (
        current === undefined ||
        candidate.rank < current.rank ||
        (candidate.rank === current.rank && candidate.name < current.name)
      ) {
        chosen.set(file.documentKey, candidate);
      }
    }
  });

  const rename = (file: VbaSourceComparisonFile): VbaSourceComparisonFile => {
    if (file.documentKey === undefined) return file;
    if (!ambiguous.has(file.documentKey)) {
      return { ...file, moduleName: chosen.get(file.documentKey)?.name ?? file.moduleName };
    }
    return {
      ...file,
      ambiguousDocument: true,
      identityKey: buildArtifactIdentityKey(
        familyForFileType(file.fileType),
        // Not a valid VBA name, so it never meets a standard module or class.
        `document:${file.moduleName}`,
        representationForFileType(file.fileType),
      ),
    };
  };
  return [sourceFiles.map(rename), binaryFiles.map(rename)];
}

/**
 * The Access object prefix of a form/report document file, or `undefined` for
 * any other file. Mirrors the export layout: document modules (`.cls` code-behind
 * and `.form.txt`/`.report.txt` layout) live under `forms/` or `reports/`. A
 * folder nested below one of them (`forms/sub/`) counts as that document folder
 * too (#1962): dysflow never exports one, but a hand-made layout must still keep
 * a form's files under one identity so a conflict on any of them blocks it. A
 * standard module or class elsewhere keeps its `VB_Name`, even one that starts
 * with `Form_`.
 */
function documentPrefixForFile(
  root: string,
  directory: string,
  fileType: string,
): "Form_" | "Report_" | undefined {
  if (fileType !== "cls" && fileType !== "form.txt" && fileType !== "report.txt") {
    return undefined;
  }
  const below = relative(root, directory)
    .split(/[\\/]/)
    .map((segment) => segment.toLowerCase());
  // The nearest `forms`/`reports` ancestor decides; the source root itself
  // counts when it is the document folder.
  const folder =
    below.reverse().find((segment) => segment === "forms" || segment === "reports") ??
    basename(directory).toLowerCase();
  if (folder === "forms" && fileType !== "report.txt") return "Form_";
  if (folder === "reports" && fileType !== "form.txt") return "Report_";
  return undefined;
}

function stripDocumentPrefix(name: string, prefix: string): string {
  return name.toLowerCase().startsWith(prefix.toLowerCase()) && name.length > prefix.length
    ? name.slice(prefix.length)
    : name;
}

function vbaSourceFileType(fileName: string): string | undefined {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".form.txt")) return "form.txt";
  if (lower.endsWith(".report.txt")) return "report.txt";
  const extension = extname(lower);
  if (extension === ".bas" || extension === ".cls" || extension === ".frm")
    return extension.slice(1);
  return undefined;
}

function familyForFileType(fileType: string): SnapshotArtifactFamily {
  // `.bas` is the only "standard" module family per the snapshot taxonomy;
  // every other code-bearing extension (.cls, .frm) is class-family. The
  // ternary preserves the parent-committed mapping exactly: bas→standard,
  // cls→class, frm→class (everything else falls through to class).
  return fileType === "cls" ? "class" : fileType === "bas" ? "standard" : "class";
}

function representationForFileType(fileType: string): SnapshotRepresentation {
  // code modules (.bas/.cls/.frm) are compared on their CODE representation;
  // form.txt / report.txt are the LAYOUT representation. Anything unknown
  // is treated as code (defensive default that matches the existing
  // CODE_FILE_TYPES set in vba-semantic-classifier.ts).
  if (fileType === "form.txt" || fileType === "report.txt") return "layout";
  return "code";
}

/**
 * Resolve the canonical module name for a VBA source file.
 *
 * For `.bas`/`.cls`/`.frm` (code modules) the source of truth is the
 * `Attribute VB_Name = "…"` header that Access emits on export. When the
 * header is absent or unparseable, we fall back to the filename case-folded
 * — this keeps behavior stable for callers that feed ad-hoc `.bas` text
 * (test fixtures, scratch scripts) without an `Attribute VB_Name` line.
 *
 * For `.form.txt`/`.report.txt` there is no `Attribute VB_Name` (the
 * layout document names the form in `Begin … End`), so the filename minus
 * the `.form.txt`/`.report.txt` suffix is the canonical name verbatim.
 */
async function resolveVbaModuleName(
  fileSystem: ComparisonFileSystemPort,
  path: string,
  fileType: string,
  fileName: string,
  requireComplete = false,
): Promise<{ vbaName: string; text?: string }> {
  const filenameDerived = moduleNameFromVbaFile(fileName);
  if (fileType !== "bas" && fileType !== "cls" && fileType !== "frm") {
    return { vbaName: filenameDerived };
  }
  try {
    const text = await fileSystem.readFile(path, "utf8");
    const vbName = parseAttributeVbName(text);
    return { vbaName: vbName || filenameDerived, text };
  } catch (error) {
    if (requireComplete) throw error;
    // Read failure during VB_Name parsing is non-fatal: fall back to the
    // filename-derived name so the collector still emits a usable entry.
  }
  return { vbaName: filenameDerived };
}

function moduleNameFromVbaFile(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".form.txt")) return fileName.slice(0, -".form.txt".length);
  if (lower.endsWith(".report.txt")) return fileName.slice(0, -".report.txt".length);
  return parse(fileName).name;
}

/**
 * Parse the canonical `Attribute VB_Name = "…"` header from a VBA source
 * file's text. Returns the value or null when absent. The regex is
 * case-insensitive and anchored to start/end of line so leading whitespace
 * or trailing comments cannot confuse the parse. Multiple matches (rare,
 * but possible in hand-edited files) resolve to the FIRST match — the
 * Access VBE writes exactly one `Attribute VB_Name` line per module.
 */
export function parseAttributeVbName(text: string): string | null {
  const match = text.match(/^\s*Attribute\s+VB_Name\s*=\s*"([^"]*)"\s*$/im);
  if (!match) return null;
  const captured = match[1];
  return typeof captured === "string" ? captured : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/**
 * Build a `Map<identityKey, file>` while detecting duplicate identity keys.
 * On duplicate, throws a `TypeError` whose message identifies the colliding
 * identity key — mirroring the `indexByIdentityKey` contract in
 * `./vba-source-snapshot.js`. Callers convert that throw into a typed
 * `DUPLICATE_IDENTITY_KEY` completeness reason without losing evidence.
 */
function indexFilesByIdentityKey(
  files: readonly VbaSourceComparisonFile[],
): Map<string, VbaSourceComparisonFile> {
  const out = new Map<string, VbaSourceComparisonFile>();
  for (const file of files) {
    if (out.has(file.identityKey)) {
      throw new TypeError(`Duplicate identity key in collector: ${file.identityKey}`);
    }
    out.set(file.identityKey, file);
  }
  return out;
}

function buildFileIndex(
  files: readonly VbaSourceComparisonFile[],
  warnings: ExportWarning[],
): Map<string, VbaSourceComparisonFile> {
  try {
    return indexFilesByIdentityKey(files);
  } catch (err) {
    if (err instanceof TypeError && err.message.startsWith("Duplicate identity key")) {
      warnings.push({
        module: "__collector__",
        error: "DUPLICATE_IDENTITY_KEY",
        message: err.message,
      });
      // Degraded fallback: rebuild with last-write-wins so the comparison
      // still completes on partial evidence. The completeness reason is
      // already surfaced via `warnings[]` for downstream visibility.
      const fallback = new Map<string, VbaSourceComparisonFile>();
      for (const file of files) fallback.set(file.identityKey, file);
      return fallback;
    }
    throw err;
  }
}

function toComparisonEntry(
  sourceFile: VbaSourceComparisonFile | undefined,
  binaryFile: VbaSourceComparisonFile | undefined,
): VbaSourceComparisonEntry {
  const file = sourceFile ?? binaryFile;
  return {
    moduleName: file?.moduleName ?? "",
    fileType: file?.fileType ?? "",
    sourcePath: sourceFile?.relativePath,
    binaryPath: binaryFile?.relativePath,
    ...(sourceFile?.ambiguousDocument === true || binaryFile?.ambiguousDocument === true
      ? { ambiguousDocument: true as const }
      : {}),
  };
}

function sortComparisonEntries(entries: VbaSourceComparisonEntry[]): VbaSourceComparisonEntry[] {
  return entries.sort((left, right) =>
    `${left.moduleName}\0${left.fileType}`.localeCompare(`${right.moduleName}\0${right.fileType}`),
  );
}

function sortDiffEntries(entries: VbaSourceDiffEntry[]): VbaSourceDiffEntry[] {
  return entries.sort((left, right) =>
    `${left.moduleName}\0${left.fileType}`.localeCompare(`${right.moduleName}\0${right.fileType}`),
  );
}

/**
 * Issue #1866 item 4 — point the snippet at the first line that counts toward the
 * functional diff. `functionalLine` is the normalized text the classifier reported;
 * the raw line is matched case-insensitively. Falls back to the first raw
 * difference when the side has no functional line or no raw line matches.
 */
function functionalLineSnippet(
  leftText: string,
  rightText: string,
  label: string,
  functionalLine: string | undefined,
): string {
  if (functionalLine !== undefined) {
    const key = functionalLine.trim().toLowerCase();
    const lines = leftText.split("\n");
    const index = lines.findIndex((line) => line.trim().toLowerCase() === key);
    if (index >= 0) return `${label}:${index + 1}: ${(lines[index] ?? "").trimEnd()}`;
  }
  return firstDifferentLineSnippet(leftText, rightText, label);
}

function firstDifferentLineSnippet(leftText: string, rightText: string, label: string): string {
  const leftLines = leftText.split(/\r?\n/);
  const rightLines = rightText.split(/\r?\n/);
  const max = Math.max(leftLines.length, rightLines.length);
  for (let index = 0; index < max; index += 1) {
    if (leftLines[index] !== rightLines[index])
      return `${label}:${index + 1}: ${leftLines[index] ?? ""}`;
  }
  return `${label}: files differ`;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

function isMissingPathError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
