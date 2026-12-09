import type { AccessOperationMetadata } from "../operations/access-operation-registry.js";

export type DiagnosticLevel = "info" | "warning" | "error";

export type Diagnostic = {
  level: DiagnosticLevel;
  source: string;
  message: string;
  /** Optional machine-readable classification for structured diagnostics. */
  code?: string;
  /** Filesystem location associated with the diagnostic, when applicable. */
  path?: string;
  /** Operation phase that produced the diagnostic, when applicable. */
  phase?: string;
};

export type DysflowError = {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  /**
   * Currently-allowed procedure allowlist, populated only on refusals
   * that hit the gate (e.g. `PROCEDURE_NOT_ALLOWED`). Lets a consuming
   * agent read the live allowlist directly off the error envelope instead
   * of re-asking the user. Mirrors the field exposed by
   * `get_capabilities.allowedProcedures` (#656 / PR #661).
   */
  allowedProcedures?: readonly string[];
  /**
   * One-line fix instruction, populated only on refusals that hit the
   * gate (e.g. `PROCEDURE_NOT_ALLOWED`). The MCP text content mirrors
   * the same line for log-grep convenience.
   */
  remediation?: string;
};

/**
 * Protocol-neutral result envelope returned by core operations.
 *
 * Adapters should translate this shape to their transport protocol without
 * throwing for expected operation failures.
 *
 * `metadata` (#757) — optional structured bag for non-diagnostic machine-readable
 * signals (deprecation notices, schema-version hints, etc.). Distinct from
 * `diagnostics` so an AI consumer can branch on `metadata.deprecated.flag`
 * without text-grepping the diagnostics stream. When present it MAY also be
 * mirrored in `diagnostics` as a level:"warning" entry for human-readability.
 */
export type OperationResult<T> =
  | {
      ok: true;
      data: T;
      diagnostics: Diagnostic[];
      durationMs: number;
      operation?: AccessOperationMetadata;
      metadata?: OperationMetadata;
    }
  | {
      ok: false;
      error: DysflowError;
      diagnostics: Diagnostic[];
      durationMs: number;
      operation?: AccessOperationMetadata;
      metadata?: OperationMetadata;
    };

/**
 * Structured machine-readable metadata returned alongside an operation result.
 *
 * Today this carries `deprecated` (issue #757, C1 — surfacing
 * `diff:true → apply:true` migration hints on `export_all` / `export_modules`)
 * and `transactional` (issue #975 — proof of the copy / atomic-rename
 * round-trip when `transactional: true` was requested).
 * Future versions may add additional fields; consumers should treat unknown
 * keys as forward-compatible and use `metadata.deprecated` / `metadata.transactional`
 * as the stable branch keys for migrations.
 */
export type OperationMetadata = {
  /**
   * Migration hint for a deprecated flag the caller just exercised. The
   * adapter preserves the legacy behavior for at least one minor version
   * and emits this field whenever the legacy path is hit.
   */
  deprecated?: {
    /** The flag the caller passed (e.g. `"diff"`, `"compile"`). */
    flag: string;
    /** The runtime version that introduced the deprecation, `vX.Y.Z`. */
    since: string;
    /** The replacement flag the caller should switch to (e.g. `"apply"`). */
    use: string;
  };
  /**
   * Issue #975 — surfaced when the caller passed `transactional: true` and
   * the operation committed atomically. The SHA-256 of the ORIGINAL binary
   * is included so the consumer can verify the round-trip byte-for-byte.
   * The `stagingPath` field reports the absolute path of the staging copy
   * before the atomic commit. On failure the `transactional` field is
   * absent; the failure envelope already carries the originalSha256 inside
   * `details.originalSha256` so a rollback can be proven.
   */
  transactional?: {
    /** Absolute path the staging copy lived at before the atomic rename. */
    stagingPath: string;
    /** SHA-256 (hex) of the original binary BEFORE the staging copy was taken. */
    originalSha256: string;
  };
};

/**
 * Seam that allows the MCP adapter to dispatch VBA sync tool calls
 * through an injected implementation without importing the adapter module.
 *
 * The port uses `string` for `toolName` (not `DysflowMcpToolName`) so
 * that core does not import adapter-layer type definitions.
 * Concrete implementations (e.g. VbaSyncAdapter) live in src/adapters/.
 */
/**
 * Issue #1990 — per-call options a transport adapter may hand a VBA sync tool.
 * `onProgress` receives one call per finished unit of work (for `test_vba`,
 * one per test); `signal` cancels the run. Both are optional and ignored by
 * tools that do not report progress or are not interruptible.
 */
export type VbaSyncExecutionOptions = {
  onProgress?: AccessRunnerProgressCallback;
  signal?: AbortSignal;
};

export type VbaSyncPort = {
  execute(
    toolName: string,
    input: unknown,
    options?: VbaSyncExecutionOptions,
  ): Promise<OperationResult<unknown>>;
};

export type AccessProcessOwnership = {
  pid: number;
  processStartTime: string | null;
  commandLine?: string | null;
};

export type AccessRunnerProgressCallback = (
  percent: number,
  total?: number,
  message?: string,
) => void;

export type PowerShellExecutionResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** True only when an explicit AbortSignal cancellation terminated the worker. */
  aborted?: boolean;
  accessProcess?: AccessProcessOwnership;
  powershellWorkerPid?: number;
  /**
   * #781 P2 — non-empty when `child_process.spawn` itself failed (e.g. ENOENT
   * because `pwsh` is not on PATH). Distinct from `timedOut: true` (the
   * process was spawned and then killed by the timeout bound). When set,
   * `exitCode` is `null` and `timedOut` is `false`. Callers that need a
   * specific diagnostic for the "could not start" path MUST switch on
   * `spawnError` rather than treating the result as a generic exit-code
   * failure.
   */
  spawnError?: string;
};

export type PowerShellExecutorOptions = {
  /** Cancellation for a caller-verified interruptible operation, never an active write. */
  signal?: AbortSignal;
  timeoutMs: number;
  operationId: string;
  accessPath: string;
  env?: Record<string, string | undefined>;
  onAccessProcessCaptured(process: AccessProcessOwnership): Promise<void>;
  onProgress?: AccessRunnerProgressCallback;
};

export type PowerShellExecutor = (
  command: string,
  args: readonly string[],
  options: PowerShellExecutorOptions,
) => Promise<PowerShellExecutionResult>;

export type AccessVbaRequest = {
  moduleName: string;
  procedureName: string;
  arguments?: readonly unknown[];
  /**
   * PR1a (#621 F1) — explicit "plan only" escape hatch for VBA execution at
   * the MCP adapter boundary. When the project config does not declare
   * `allowedProcedures`, the adapter refuses execution unless the caller
   * sets `dryRun: true`. The core service honors this flag by skipping the
   * real Access side-effect and returning a plan-shaped result.
   *
   * Optional; default `undefined` is treated as "not a dry-run".
   */
  dryRun?: boolean;
  /**
   * #750 — explicit read-only marker for VBA operations that extract or
   * inspect the binary without writing (e.g. `export_modules`,
   * `export_all`). When `true`, the runner skips the cross-process file
   * lock so Access does not rewrite metadata on the .accdb for what is
   * actually a read. The `vba-sync-adapter` sets this automatically for
   * the export tools; other callers (HTTP / direct runner use) can set it
   * explicitly.
   *
   * Optional; default `undefined` is treated as "not read-only" (the
   * runner takes the write path with the cross-process lock).
   */
  readOnly?: boolean;
  // Overrides
  projectId?: string;
  contextId?: string;
  accessPath?: string;
  backendPath?: string;
  destinationRoot?: string;
  projectRoot?: string;
  timeoutMs?: number;
  strictContext?: boolean;
  expectedAccessPath?: string;
  expectedProjectRoot?: string;
  expectedDestinationRoot?: string;
};

export type LinkClassification =
  | "alreadyLocal"
  | "plannedRelink"
  | "ambiguous"
  | "unresolved"
  | "cycle"
  | "applied"
  | "removed";

export type RelinkDirectoryLinkResult = {
  database: string;
  linkName: string;
  originalBackendPath: string;
  classification: LinkClassification;
  resolvedLocalPath?: string | null;
  cycleDetected?: boolean;
  chainHops?: number;
  ambiguous?: boolean;
  reason?: string;
};

export type RelinkDirectoryFileResult = {
  filePath: string;
  linkedTablesFound: number;
  alreadyLocal: number;
  plannedRelinks: number;
  appliedRelinks: number;
  links: RelinkDirectoryLinkResult[];
  backupPath?: string;
  errors: string[];
};

export type RelinkDirectoryReport = {
  mode: "dry-run" | "apply" | "verify";
  root: string;
  filesScanned: number;
  linkedTablesFound: number;
  alreadyLocal: number;
  plannedRelinks: number;
  appliedRelinks: number;
  unresolved: RelinkDirectoryLinkResult[];
  removed: RelinkDirectoryLinkResult[];
  externalLinkCount: number;
  datosteLinkCount: number;
  brokenLinkCount: number;
  backupPaths: string[];
  errors: string[];
  fileResults: RelinkDirectoryFileResult[];
};

export type AccessQueryRequest = {
  sql: string;
  mode: "read" | "write";
  action?:
    | "query_sql"
    | "list_tables"
    | "list_linked_tables"
    | "get_schema"
    | "count_rows"
    | "distinct_values"
    | "compare_backends"
    | "list_access_files"
    | "get_relationships"
    | "list_links"
    | "link_tables"
    | "relink_tables"
    | "localize_backend_links"
    | "unlink_table"
    | "export_queries"
    | "import_queries"
    | "compact_repair"
    | "exec_sql"
    | "run_script"
    | "create_table"
    | "drop_table"
    | "seed_fixture"
    | "teardown_fixture"
    | "relink_directory";
  tableName?: string;
  columnName?: string;
  backendPath?: string;
  rootPath?: string;
  databasePath?: string;
  /**
   * Semantic target role for read-only query/schema tools (#716).
   * `frontend` resolves to the configured `accessPath`; `backend` resolves to `backendPath`.
   * `auto` (PR-2 of v1.20.0, issue #763) triggers the cross-DB table
   * lookup primitive: the runner probes the configured backend first,
   * then the frontend, and resolves to whichever one contains the
   * table. When both have it, the runner returns a typed
   * `ACCESS_TABLE_AMBIGUOUS` error (issue #764).
   *
   * Resolution requires `projectId` (or `contextId`) and happens
   * downstream of the mapper; explicit `accessPath`/`backendPath`/
   * `databasePath` win when provided.
   */
  target?: "frontend" | "backend" | "auto";
  exportPath?: string;
  importPath?: string;
  queryDefinitions?: readonly { name: string; sql: string }[];
  scriptPath?: string;
  definition?: string;
  rows?: readonly Record<string, unknown>[];
  /**
   * Bounded row selector for `teardown_fixture` (#1453).
   *
   * The runner deletes only rows whose numeric fixture/test id is inside the
   * inclusive range. All three fields are required and validated before
   * Access is opened for mutation.
   */
  predicate?: FixtureTeardownPredicate;
  dryRun?: boolean;
  /** compact_repair: back up the database (Backup-AccessFile) before compacting. */
  backupFirst?: boolean;
  allowTables?: readonly string[];
  denyTables?: readonly string[];
  maps?: readonly { from: string; to: string }[];
  denyPrefixes?: readonly string[];
  /**
   * Issue #851 — opt-in `link_tables` create capability. `"create-or-relink"`
   * creates a linked TableDef for each requested backend table missing from the
   * frontend (and relinks existing ones); when omitted, `link_tables` keeps its
   * default relink-only semantics and never creates a missing link. Named
   * `linkMode` to avoid colliding with the read/write dispatch `mode` above.
   */
  linkMode?: "relink-only" | "create-or-relink";
  /** Issue #851 — scope link/relink/create to specific backend tables. */
  tableNames?: readonly string[];
  strictLocal?: boolean;
  removeUnresolved?: boolean;
  noBackup?: boolean;
  recursive?: boolean;
  timeoutMs?: number;
  backendPassword?: string;
  // Overrides
  cwd?: string;
  projectId?: string;
  contextId?: string;
  accessPath?: string;
  destinationRoot?: string;
  projectRoot?: string;
  strictContext?: boolean;
  expectedAccessPath?: string;
  expectedProjectRoot?: string;
  expectedDestinationRoot?: string;
};

export type FixtureTeardownPredicate = {
  column: string;
  min: number;
  max: number;
};

export function createDiagnostic(
  level: DiagnosticLevel,
  source: string,
  message: string,
): Diagnostic {
  return { level, source, message };
}

export type {
  PayloadType,
  SerializationFailedEnvelope,
} from "./result-writer.js";
export {
  buildSerializationFailedEnvelope,
  DIAGNOSTICS_MAX_LENGTH,
  DIAGNOSTICS_PREFIX,
  PAYLOAD_TYPE_WHITELIST,
  PayloadTypeSchema,
  RESULT_MARKER,
  ResultEnvelopeSchema,
  SERIALIZATION_FAILED_CODE,
  SerializationFailedEnvelopeSchema,
  whyPayloadTypeIsNotWhitelisted,
} from "./result-writer.js";

/**
 * #1912 — Access cannot save VBA changes while another process holds the
 * database open. The remediation names that lock and the dysflow recovery
 * tools; it never suggests killing MSACCESS.EXE by name.
 */
export const ACCESS_DATABASE_LOCKED_REMEDIATION =
  "Another process holds the Access database open, so Access has no exclusive access and cannot save VBA changes. Run list_access_operations to reconcile a tracked Access operation and access_force_cleanup_orphaned to list orphaned Access processes; release the lock holder only after verifying its pid, then retry.";

/**
 * #1912 — a module of a partially failed import was imported but its save
 * did not complete, so it is reported as an error instead of `ok`.
 */
export const VBA_IMPORT_SAVE_FAILED_REMEDIATION =
  "The module was imported but its save did not complete, so the change may not be in the database. Fix the other failing modules of the batch, then import this module again.";

/**
 * #1945 — Access opened the database without exposing a VBA project for it,
 * so the runner refused before reading or changing any module.
 */
export const VBA_PROJECT_UNAVAILABLE_REMEDIATION =
  "Access opened the database without a VBA project, so no module was read or changed; it is safe to retry. Run list_access_operations to reconcile a leftover Access operation on this file (access_force_cleanup_orphaned lists orphaned Access processes), then retry the same call. If it persists, check that the file is an editable .accdb/.mdb (an .accde/.mde has no editable VBA project) and open it once in Access to confirm the VBA project loads.";

/**
 * #1993 — a detached `test_vba` run already drives this accessPath. Tests run
 * one Access at a time, so the new run is refused, never queued or started in
 * parallel. `details.activeOperationId` names the run holding the database.
 */
export const TEST_RUN_ALREADY_ACTIVE = "TEST_RUN_ALREADY_ACTIVE";

export const TEST_RUN_ALREADY_ACTIVE_REMEDIATION =
  "A detached test run is already running against this database (details.activeOperationId). Wait for it to finish and read its result, then retry; tests never run two Access sessions on the same database.";

/** #1993 — `get_test_run` names a run this project has no record of (never started, or pruned). */
export const TEST_RUN_NOT_FOUND = "TEST_RUN_NOT_FOUND";

export const TEST_RUN_NOT_FOUND_REMEDIATION =
  "Pass the operationId test_vba returned with detach:true, against the same project (projectId or cwd). Only the last 20 runs of a project are kept.";

/** #1993 — the detached test runner process could not be started; nothing ran. */
export const TEST_RUN_SPAWN_FAILED = "TEST_RUN_SPAWN_FAILED";

export const TEST_RUN_SPAWN_FAILED_REMEDIATION =
  "The detached test runner did not start, so no test ran and the database was released. Retry, or run test_vba without detach.";

/** Codes whose same call is expected to succeed once the reported condition clears. */
const CANONICAL_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  "ACCESS_DATABASE_LOCKED",
  "BINARY_REPLACE_LOCKED",
  "VBA_PROJECT_UNAVAILABLE",
  TEST_RUN_ALREADY_ACTIVE,
]);

/**
 * Creates a normalized Dysflow error for failed operation results.
 */
const CANONICAL_ERROR_REMEDIATION: Readonly<Record<string, string>> = {
  ACCESS_DATABASE_LOCKED: ACCESS_DATABASE_LOCKED_REMEDIATION,
  BINARY_REPLACE_LOCKED:
    "The compiled copy passed verification, but another process held the target .accdb locked during final replacement (the original binary was preserved). Check list_access_operations and close any external process holding the .accdb (never kill MSACCESS.EXE by name), then rerun compile_binary with apply:true.",
  VBA_IMPORT_SAVE_FAILED: VBA_IMPORT_SAVE_FAILED_REMEDIATION,
  VBA_PROJECT_UNAVAILABLE: VBA_PROJECT_UNAVAILABLE_REMEDIATION,
  [TEST_RUN_ALREADY_ACTIVE]: TEST_RUN_ALREADY_ACTIVE_REMEDIATION,
  [TEST_RUN_NOT_FOUND]: TEST_RUN_NOT_FOUND_REMEDIATION,
  [TEST_RUN_SPAWN_FAILED]: TEST_RUN_SPAWN_FAILED_REMEDIATION,
  FORM_CONTROL_NOT_FOUND:
    "Run dysflow.form_list_controls to enumerate existing controls in the form.",
  FORM_IMPORT_GATE_FAILED:
    "Inspect details.cause and details.rollback, then follow references/error-codes.md#form_import_gate_failed before retrying.",
  VBA_IMPORT_PHASE_FAILED:
    "The Access parser rejected the module source. See references/error-codes.md#vba_import_phase_failed for diagnostic decoding.",
  MCP_INPUT_INVALID:
    "Check the tool schema and replace unsupported or missing fields before retrying.",
  FORM_UNKNOWN_PROPERTY:
    "Inspect details.knownProperties to find the right key. Use form_list_controls, form_get_geometry, or inspect_form for the full inventory.",
  FORM_PROPERTY_VALUE_INVALID:
    'Inspect details.expectedType vs details.actualType. Wrap as the appropriate literal: text → "value", boolean → true/false, integer → number, color → &HBBGGRR& hex, twip → finite number 0..50000.',
  // #1174 — distinguishes "in binary but not callable via COM" from the
  // "procedure not in binary" case (PROCEDURE_NOT_FOUND). The remediation
  // is a single Action: recompile in Access VBE so the binary's p-code
  // matches the source on disk. Without this distinction, agents would
  // chase a phantom import issue when the real fix is a VBE recompile.
  PROCEDURE_NOT_CALLABLE:
    "Recompile the binary with compile_binary (apply:false then apply:true) so its compiled p-code matches the on-disk source, then retry.",
  // #1681 — the opposite case to PROCEDURE_NOT_CALLABLE: the procedure was
  // invoked and ran, then raised. Recompiling cannot change the outcome, so
  // the remediation points at the raised message instead. Before this code
  // existed, these failures were reported as PROCEDURE_NOT_CALLABLE and the
  // caller recompiled forever without ever seeing the real error.
  // #1850 — the atom ran but its result envelope is not valid JSON, so the
  // runner cannot read its ok/error. The fix is in the atom's JSON builder.
  ATOM_OUTPUT_UNPARSABLE:
    "Inspect details.failures[].outputExcerpt, fix the atom's JSON envelope builder (escape backslashes, quotes, and control characters; no trailing commas), then rerun the atom.",
  VBA_RUNTIME_ERROR:
    "The procedure executed and raised. Read details.vbaMessage for the error VBA emitted, then fix the procedure or the data it depends on. Recompiling does not apply.",
  // #1911 — test_vba compiles its temporary sandbox copy before running any
  // test; this is the only producer. No test ran, so the fix is in the source.
  VBA_COMPILE_ERROR:
    "Compilation failed on the temporary copy (the original binary was not modified). Fix the module named in details.firstError.module (when present) in src/, import it with import_modules, then rerun compile_binary or test_vba unattended.",
  // #2051 — test_vba's modal watcher found a dialog blocking the sandbox run, or no
  // progress for stallTimeoutMs. details.dialog / details.currentTest name the cause.
  VBA_RUNTIME_ERROR_DIALOG:
    "An unhandled VBA runtime error opened a Debug/End dialog in details.currentTest; the watcher pressed End. Read details.dialog.text, add error handling or fix the cause, then rerun test_vba.",
  VBA_MODAL_BLOCKED:
    "A modal dialog (details.dialog) blocked details.currentTest and the sandbox Access was stopped. Remove the MsgBox/InputBox or modal form from the test path (or gate it behind test mode), then rerun test_vba.",
  VBA_TEST_STALLED:
    "details.currentTest made no progress for details.stallTimeoutMs ms with no dialog open, so the sandbox Access was stopped. Look for an endless loop, a lock wait or a slow query in that test, then rerun test_vba.",
  RUN_ARGUMENT_MARSHALING_FAILED:
    "Access.Application.Run refused an argument before the procedure ran. The message names the argsJson position (1-based) and, when known, the parameter and its declared passing mode. Check that argument's JSON value and type against the VBA signature. Recompiling does not apply.",
};
const DEFAULT_ERROR_REMEDIATION =
  "Review the error message and correct the reported condition before retrying.";

export function createDysflowError(
  code: string,
  message: string,
  options: {
    retryable?: boolean;
    details?: Record<string, unknown>;
    allowedProcedures?: readonly string[];
    remediation?: string;
  } = {},
): DysflowError {
  const remediation =
    options.remediation ?? CANONICAL_ERROR_REMEDIATION[code] ?? DEFAULT_ERROR_REMEDIATION;
  return {
    code,
    message,
    retryable: options.retryable ?? CANONICAL_RETRYABLE_CODES.has(code),
    ...(options.details ? { details: options.details } : {}),
    ...(options.allowedProcedures ? { allowedProcedures: options.allowedProcedures } : {}),
    remediation,
  };
}

/**
 * Creates a successful operation result with optional diagnostics, timing, and
 * Access operation metadata.
 */
export function successResult<T>(
  data: T,
  options: {
    diagnostics?: Diagnostic[];
    durationMs?: number;
    operation?: AccessOperationMetadata;
    metadata?: OperationMetadata;
  } = {},
): OperationResult<T> {
  return {
    ok: true,
    data,
    diagnostics: options.diagnostics ?? [],
    durationMs: options.durationMs ?? 0,
    ...(options.operation ? { operation: options.operation } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
}

/**
 * Creates a failed operation result without throwing, preserving diagnostics,
 * timing, and optional Access operation metadata for adapter translation.
 */
export function failureResult(
  error: DysflowError,
  options: {
    diagnostics?: Diagnostic[];
    durationMs?: number;
    operation?: AccessOperationMetadata;
    metadata?: OperationMetadata;
  } = {},
): OperationResult<never> {
  return {
    ok: false,
    error,
    diagnostics: options.diagnostics ?? [],
    durationMs: options.durationMs ?? 0,
    ...(options.operation ? { operation: options.operation } : {}),
  };
}
