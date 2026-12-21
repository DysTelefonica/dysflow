import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DysflowConfig } from "../../core/config/dysflow-config.js";
import { resolveExecutionTarget as resolveExecutionTargetInCore } from "../../core/config/execution-target.js";
import {
  createDysflowError,
  failureResult,
  type OperationResult,
  successResult,
  type VbaSyncExecutionOptions,
  type VbaSyncPort,
} from "../../core/contracts/index.js";
import type {
  ProcessInspector,
  ProcessKiller,
} from "../../core/operations/access-operation-cleanup.js";
import {
  type AccessOperationPreflightCleanup,
  type AccessOperationPreflightCleanupResult,
  diagnosticsFromPreflightCleanup,
  reapOrphanedAccessOnTimeout,
} from "../../core/operations/access-operation-preflight.js";
import {
  type AccessOperationRecord,
  type AccessOperationRegistry,
  createAccessOperationId,
} from "../../core/operations/access-operation-registry.js";
import {
  type RunOwnedAccessReapResult,
  reapRunOwnedAccess,
} from "../../core/operations/run-owned-access-reap.js";
import { extractResultPayload, RESULT_MARKER } from "../../core/runner/ps-result-channel.js";
import {
  parseTestVbaProgress,
  pendingTestVbaNotifications,
  type TestVbaProgress,
} from "../../core/services/test-vba-progress.js";
import type {
  VbaSourceComparisonEntry,
  VbaSourceComparisonFile,
  VbaSourceDiffEntry,
  VbaVerifyResult,
} from "../../core/services/vba-source-comparison.js";
import {
  invalidateVerifyBase,
  type VerifyBaseStorePort,
} from "../../core/services/vba-verify-base.js";
import {
  isValidTestRunOperationId,
  TEST_RUN_OPERATION_ID_ENV,
} from "../../core/test-runs/test-run-model.js";
import { isRecord, sanitizeSecrets, stringValue, truthy } from "../../core/utils/index.js";
import { logSwallowedIoError } from "../../core/utils/log-swallowed-io-error.js";
import { findPackageRootNear } from "../../core/utils/package-info.js";
import type { CodeGraphVbaInvoker } from "../codegraph-vba/index.js";
import { nodeConfigFileSystem } from "../config/dysflow-config-node.js";
import type { AllowedProcedures, StrictMode } from "../mcp/allowed-procedures-resolver.js";
import { POWERSHELL_EXE, spawnPowerShellProcess } from "../powershell/default-executor.js";
import { createNodeVbaSourceResolver } from "../services/node-vba-source-resolver.js";
import {
  type DestinationRootOrchestratorLike,
  withResolvedDestinationRoot,
} from "./destination-root-override.js";
import {
  DetachedTestRunLauncher,
  type DetachedTestRunSeams,
  type DetachedTestRunTarget,
} from "./detached-test-run-launcher.js";
import { importOutputReportsModuleFailure } from "./import-output-inspection.js";
import { enrichVbaSyncVerboseDiagnostics } from "./post-write-content-verify.js";
import {
  runSyncBinary,
  type SyncBinaryAdapterLike,
  type SyncBinaryExecution,
  type SyncBinaryPlan,
  type SyncBinarySuccessResult,
  type SyncVerifySummary,
} from "./sync-binary.js";
import { type MappedToolExecutionOptions, VbaExecutionAdapter } from "./vba-execution-adapter.js";
import { VbaFormsAdapter } from "./vba-forms-adapter.js";
import { VbaModulesAdapter } from "./vba-modules-adapter.js";
import type { VbaOperationsCleanupService } from "./vba-operations-adapter.js";
import { VbaOperationsAdapter } from "./vba-operations-adapter.js";
import type { DirectMapping } from "./vba-sync-types.js";
import { FileVerifyBaseStore } from "./verify-base-file-store.js";

export type {
  VbaSourceComparisonEntry,
  VbaSourceComparisonFile,
  VbaSourceDiffEntry,
  VbaVerifyResult,
};

export type VbaManagerExecutionRequest = {
  scriptPath: string;
  action: string;
  accessPath?: string;
  destinationRoot: string;
  moduleNames: readonly string[];
  /**
   * Set to true when the upstream caller explicitly provided a moduleNames
   * list (including an empty array). Lets the PowerShell script distinguish
   * "explicit empty" (R4 no-op plan) from "not provided" (import-all
   * fallback). When undefined or false, the script applies the legacy
   * "ModuleNamesJson absent -> import everything under ModulesPath" rule.
   */
  moduleNamesProvided?: boolean;
  password?: string;
  json: boolean;
  extra: Record<string, string | boolean | number | undefined>;
  timeoutMs: number;
  operationId?: string;
  operationFile?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
};

export type VbaManagerExecutionResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** True only when an explicit AbortSignal cancellation terminated the worker. */
  aborted?: boolean;
  /**
   * #781 P2 — propagated from `spawnPowerShellProcess` when the underlying
   * `child_process.spawn` itself failed (e.g. ENOENT, EACCES). Distinct from
   * `timedOut: true`. When set, the executor layer in `executeMappedTool`
   * surfaces a `POWERSHELL_SPAWN_FAILED` diagnostic instead of falling
   * through to the generic exit-code failure path.
   */
  spawnError?: string;
};

type TrackedVbaManagerOperation = {
  operationId: string;
  operationFile: string;
  record: AccessOperationRecord;
};

type VbaManagerOperationMarker = {
  operationId?: string;
  accessPid?: number;
  processStartTime?: string;
  /** Issue #1990 — raw per-test progress block written by Run-Tests. */
  progress?: unknown;
};

/** Issue #1990 — how often a running operation's marker is re-read. */
const DEFAULT_MARKER_POLL_INTERVAL_MS = 1_000;

/**
 * Issue #1993 — the longest a live run's registry record goes without a fresh
 * `updatedAt`, well under the registry's start window, so a run whose Access
 * PID is not attributed yet still reads as live to a detached start.
 */
const REGISTRY_HEARTBEAT_MS = 30_000;

export type VbaManagerExecutor = (
  request: VbaManagerExecutionRequest,
) => Promise<VbaManagerExecutionResult>;

export type VbaSyncAdapterOptions = {
  executor?: VbaManagerExecutor;
  operationRegistry?: AccessOperationRegistry;
  cleanupService?: VbaOperationsCleanupService;
  preflightCleanup?: AccessOperationPreflightCleanup;
  scriptPath?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  accessPath?: string;
  destinationRoot?: string;
  accessPassword?: string;
  timeoutMs?: number;
  /**
   * Issue #1911 — process ports used to reap the Access a run recorded in its
   * operation marker when the run ends with that Access still alive (timeout,
   * crash, a close that did not terminate it). Defaults to the Windows process
   * inspector/killer on win32 and to no reap elsewhere; tests inject fakes.
   */
  runOwnedAccessProcesses?: { processInspector: ProcessInspector; processKiller: ProcessKiller };
  /**
   * Issue #1990 — interval at which a running operation's marker is re-read,
   * so the registry shows the Access PID and per-test progress while the run
   * is still in flight. Defaults to one second; tests pass a short interval.
   */
  markerPollIntervalMs?: number;
  /**
   * `allowedProcedures` is forwarded to `VbaExecutionAdapter` as the test_vba
   * whitelist. It is enforced only under `procedureStrictMode`; within strict
   * mode, undefined or empty permits tests and a non-empty list is enforced
   * atomically. `run_vba` carries the same opt-in gate at the MCP boundary.
   *
   * #757 (F7) — accepts a per-input RESOLVER (function) as well as a frozen
   * array. The composition root passes a resolver so `test_vba` re-reads the
   * project's allowlist from `.dysflow/project.json` on every call instead of
   * freezing it at service-factory time (which the service cache then reused,
   * ignoring mid-session config edits until a server restart).
   */
  allowedProcedures?: AllowedProcedures;
  /**
   * Opt-in enforcement switch for the test_vba procedure gate, resolved from
   * `capabilities.procedures.strictMode`. Omitted or anything other than
   * `true` leaves the gate default-allow. Accepts a per-input resolver for the
   * same cross-worktree reason as `allowedProcedures`.
   */
  procedureStrictMode?: StrictMode;
  /**
   * Issue #830 — optional internal CodeGraph-VBA invoker. One-way only
   * (dysflow → codegraph-vba). When supplied, the `map_form_behavior`
   * tool's `autoFetchCodeGraph:true` opt-in path consults it. When
   * absent, that path falls back to the legacy `.form.txt`-only behavior
   * (no throw). The composition root in stdio.ts can opt in via this
   * option; tests inject fakes.
   */
  codeGraphVbaInvoker?: CodeGraphVbaInvoker;
  /**
   * Issue #1993 — the run store and runner spawn of detached `test_vba` runs.
   * Default to the production store under `<projectRoot>/.dysflow/runtime/`
   * and the real detached spawn; tests fake the spawn and process liveness.
   */
  detachedTestRuns?: DetachedTestRunSeams;
};

const VBA_MANAGER_EXTRA_KEYS = new Set([
  "backendPath",
  "erdPath",
  "importMode",
  "location",
  "proceduresJson",
  "procedureName",
  "argsJson",
  "force",
  "readOnly",
  // issue #752 — opt-in verbose contract. The script's switch is named
  // -VerboseContract (because [CmdletBinding()]$Verbose is the common
  // Write-Verbose parameter). The dispatch rewrites `verbose` → `-VerboseContract`
  // below to keep the JSON contract on the consumer side while the PS surface
  // stays unambiguous.
  "verbose",
  // Issue #2051 — test_vba: stop a test that makes no progress for this long.
  "stallTimeoutMs",
]);
const TOOL_NOT_IMPLEMENTED_MESSAGE =
  "This tool is tracked for parity but is not implemented by this service yet.";

export const MIN_PS_TIMEOUT_MS = 5_000;
const ABSURDLY_SMALL_TIMEOUT_MS = 1_000;

/**
 * Derives the per-call PowerShell timeout (ms) for executeMappedTool.
 *
 * Contract: the result is at least MIN_PS_TIMEOUT_MS (5 s). If effectiveTimeoutMs
 * is absurdly small (< 1 s), it is clamped to MIN_PS_TIMEOUT_MS so the wrapper
 * always has a meaningful budget for bookkeeping.
 *
 * The full effectiveTimeoutMs is available for the PowerShell spawn; the 25 s
 * hard-cap that existed before (#485) has been removed — the project's timeoutMs
 * is now honored end-to-end.
 */
export function derivePsTimeoutMs(effectiveTimeoutMs: number, preflightElapsedMs: number): number {
  if (effectiveTimeoutMs < ABSURDLY_SMALL_TIMEOUT_MS) {
    return MIN_PS_TIMEOUT_MS;
  }
  return Math.max(MIN_PS_TIMEOUT_MS, effectiveTimeoutMs - preflightElapsedMs);
}

// ─── #757 (F3): structured VBA_MANAGER_TIMEOUT envelope helpers ──────────────
// The bare `{ code, message }` timeout envelope forced a consuming agent to
// manually audit MSACCESS.EXE processes and .laccdb locks after every stall.
// These helpers enrich it with the phase, whether a write was in flight, the
// PIDs dysflow already reaped, and a remediation pointer — all derived from data
// dysflow already has (no new OS scans).

/** Maps a tool name to the coarse timeout phase a consumer can branch on. */
const TIMEOUT_PHASE_BY_TOOL: Readonly<Record<string, string>> = {
  export_all: "export",
  export_modules: "export",
  import_all: "import",
  import_modules: "import",
  compile_vba: "compile",
  compile_binary: "compile",
  verify_code: "verify",
  link_tables: "link",
  relink_tables: "link",
  relink_directory: "link",
  unlink_table: "link",
  localize_backend_links: "link",
  run_vba: "execute",
  test_vba: "execute",
};

export function deriveTimeoutPhase(toolName: string): string {
  return TIMEOUT_PHASE_BY_TOOL[toolName] ?? "other";
}

/** Tools whose timeout may have left a partially-committed write behind. */
const TIMEOUT_WRITE_TOOLS = new Set([
  "import_modules",
  "import_all",
  "delete_module",
  "compile_vba",
  "compile_binary",
  "export_all",
  "export_modules",
  "fix_encoding",
  "generate_erd",
]);

/** Full-project headless Access compilation + C# watcher boot needs >30s on cold Windows hosts. */
const DEFAULT_COMPILE_BINARY_TIMEOUT_MS = 120_000;

/**
 * Issue #2046 — sandbox copy + Access open + sandbox compile budget for
 * `test_vba`, kept separate from the per-test execution bound so a multi-minute
 * `.accdb` copy never eats into the tests' own timeout budget.
 */
export const DEFAULT_TEST_SANDBOX_PREP_TIMEOUT_MS = 180_000;

/**
 * Derives the lock file that MAY linger for an Access binary. This is a pure
 * path derivation, NOT a filesystem scan — it tells the consumer which file to
 * check, without asserting it exists.
 */
export function deriveExpectedLockFile(accessPath: string | undefined): string | undefined {
  if (accessPath === undefined) return undefined;
  const lower = accessPath.toLowerCase();
  if (lower.endsWith(".accdb")) return `${accessPath.slice(0, -".accdb".length)}.laccdb`;
  if (lower.endsWith(".mdb")) return `${accessPath.slice(0, -".mdb".length)}.ldb`;
  return undefined;
}

// ─── #757 (C3): actionable timeout envelope helpers ───────────────────────────
//
// Pre-C3 the timeout envelope carried `reapedProcessPids` (PIDs dysflow
// successfully cleaned) and `cleanupWarnings` (raw messages). The
// consumer had to *parse* the warnings to figure out which MSACCESS.EXE
// PIDs were still on the box. C3 ADDS a structured `lingeringProcesses`
// array so an AI consumer can branch on `pid` directly, plus a
// `lingeringLockFiles` array (superset of `expectedLockFile`) so the
// consumer gets one stable shape for the cleanup work it needs to do.

/**
 * Shape of a single `lingeringProcesses[]` entry (#757 C3). The exact
 * keys are pinned by `test/adapters/vba-sync/vba-sync-adapter-timeout-envelope.test.ts`.
 */
export interface LingeringProcess {
  /** The PID dysflow COULD NOT reap on this timeout. */
  pid: number;
  /** Process kind. Today always `"MSACCESS.EXE"` — a future release may
   * add other COM-spawned executables (e.g. `WinWord.exe` for Access
   * mail-merge exports). */
  kind: "MSACCESS.EXE" | string;
  /** Best-effort age (seconds) of the lingering process when the timeout
   * fired. The cleanup service does not always know the process start
   * time; `0` is the safe default. */
  ageSeconds: number;
  /** Best-effort "is the process headless?" hint derived from the
   * window handle. `false` is the conservative default — a process with
   * a visible window is by definition NOT headless and the orphan
   * cleanup refused to kill it (#574). */
  headless: boolean;
}

/** Errors that name a PID we couldn't reap. Keep in lockstep with the
 * PowerShell / preflight error messages so consumers can grep both. */
const REFUSED_KILL_PID_REGEX = /(?:Refused|refused)\s+to\s+kill\s+PID\s+(\d+)/;

/** Errors that signal the PID survived because its window was visible. */
const VISIBLE_WINDOW_REGEX = /mainWindowHandle\s+is\s+(?:non-zero|0x[A-F0-9]+),?\s+not\s+0/i;

/**
 * Derive the `lingeringProcesses[]` array from a preflight cleanup
 * result. Pure — does not call `process.list` or otherwise re-audit the
 * OS. Inputs are the cleanup's `killed[]`, `orphanedKilled[]`, and
 * `errors[]`; outputs are the PIDs that survived.
 *
 * The function is conservative: PIDs in `killed[]` / `orphanedKilled[]`
 * ARE NOT lingering (dysflow reaped them). PIDs whose cleanup error
 * matches `REFUSED_KILL_PID_REGEX` ARE lingering (the cleanup actively
 * refused to kill them).
 */
export function deriveLingeringProcesses(
  cleanupResult: AccessOperationPreflightCleanupResult,
): LingeringProcess[] {
  const lingering: LingeringProcess[] = [];
  // Reaping succeeded for these — they are NOT lingering.
  const reaped = new Set<number>([...cleanupResult.killed, ...cleanupResult.orphanedKilled]);
  for (const error of cleanupResult.errors) {
    const match = REFUSED_KILL_PID_REGEX.exec(error.message);
    if (match === null) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isFinite(pid) || reaped.has(pid)) continue;
    lingering.push({
      pid,
      kind: "MSACCESS.EXE",
      ageSeconds: 0,
      headless: !VISIBLE_WINDOW_REGEX.test(error.message),
    });
  }
  return lingering;
}

/**
 * Derive the `lingeringLockFiles[]` array — every file the consumer
 * might need to clean up if a future operation aborts on the same
 * binary. Today the only deterministic source is `expectedLockFile`; a
 * future release may add the `.ldb` backup or `~`-shadow file.
 */
export function deriveLingeringLockFiles(accessPath: string | undefined): string[] {
  const expected = deriveExpectedLockFile(accessPath);
  return expected === undefined ? [] : [expected];
}

/** Canonical remediation (#757 C3). Consumers grep `access_force_cleanup_orphaned`. */
export const VBA_MANAGER_TIMEOUT_REMEDIATION =
  "Call dysflow_access_force_cleanup_orphaned with projectId and accessPath. " +
  "No confirmPid on first call (read-only list). Then retry. " +
  "If orphans persist, repeat with an explicit confirmPid. " +
  "Consider raising timeoutMs for large projects.";

const POWERSHELL_CLR_EXCEPTION_EXIT_CODES = new Set([3_762_504_530, -532_462_766]);

function isGenerateErdTransientPowerShellOom(
  toolName: string,
  result: VbaManagerExecutionResult,
): boolean {
  if (
    toolName !== "generate_erd" ||
    result.timedOut ||
    result.spawnError !== undefined ||
    result.exitCode === null ||
    !POWERSHELL_CLR_EXCEPTION_EXIT_CODES.has(result.exitCode)
  ) {
    return false;
  }
  return `${result.stderr}\n${result.stdout}`.includes("OutOfMemoryException");
}

export class VbaSyncAdapter implements VbaSyncPort {
  public readonly executor: VbaManagerExecutor;
  public readonly scriptPath: string;
  public readonly env: Record<string, string | undefined>;
  public readonly cwd: string;
  public readonly accessPath?: string;
  public readonly destinationRoot?: string;
  public readonly accessPassword?: string;
  public readonly timeoutMs: number;
  /**
   * Allowlist forwarded to `VbaExecutionAdapter` so test_vba can enforce an
   * opt-in whitelist. Kept on the adapter for
   * inspection / debugging; the gate logic lives in
   * `VbaExecutionAdapter.ensureTestProceduresAllowed`. #757 (F7) — may be a
   * per-input resolver function, not just a frozen array.
   */
  public readonly allowedProcedures?: AllowedProcedures;

  private readonly operationsAdapter: VbaOperationsAdapter;
  private readonly operationRegistry?: AccessOperationRegistry;
  private readonly runOwnedAccessProcesses?: VbaSyncAdapterOptions["runOwnedAccessProcesses"];
  private readonly markerPollIntervalMs: number;
  private readonly executionAdapter: VbaExecutionAdapter;
  private readonly detachedTestRuns: DetachedTestRunLauncher;
  private readonly formsAdapter: VbaFormsAdapter;
  private readonly modulesAdapter: VbaModulesAdapter;
  /** Issue #1890 — the verify base store shared by every writer in this adapter. */
  private readonly verifyBaseStore: VerifyBaseStorePort;

  constructor(options: VbaSyncAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.executor = options.executor ?? spawnVbaManager;
    this.scriptPath = options.scriptPath ?? resolveDefaultVbaManagerScriptPath(this.env);
    this.cwd = options.cwd ?? process.cwd();
    this.accessPath = stringValue(options.accessPath);
    this.destinationRoot = stringValue(options.destinationRoot);
    this.accessPassword =
      stringValue(options.accessPassword) ?? stringValue(this.env.DYSFLOW_ACCESS_PASSWORD);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.operationRegistry = options.operationRegistry;
    this.runOwnedAccessProcesses = options.runOwnedAccessProcesses;
    this.markerPollIntervalMs = options.markerPollIntervalMs ?? DEFAULT_MARKER_POLL_INTERVAL_MS;
    this.allowedProcedures = options.allowedProcedures;
    this.detachedTestRuns = new DetachedTestRunLauncher(
      this.env,
      this.accessPassword,
      options.detachedTestRuns,
      options.operationRegistry,
    );

    // Sub-adapters instantiation delegating orchestrator context
    this.operationsAdapter = new VbaOperationsAdapter({
      operationRegistry: options.operationRegistry,
      cleanupService: options.cleanupService,
      preflightCleanup: options.preflightCleanup,
      cwd: this.cwd,
    });
    this.executionAdapter = new VbaExecutionAdapter(
      {
        cwd: this.cwd,
        executeMappedTool: (toolName, params, mapping, executionOptions) =>
          this.executeMappedTool(toolName, params, mapping, executionOptions),
        // #1823 — test_vba resolves each plan name against the SAME source
        // tree the run targets (per-call destinationRoot honored), exactly as
        // run_vba's preflight does.
        resolveSourceResolver: async (params) => {
          const target = await this.resolveExecutionTarget(params);
          return target.ok ? createNodeVbaSourceResolver(target.data.destinationRoot) : undefined;
        },
        // #1993 — detached runs and the synchronous guard target the same
        // database and project the synchronous run resolves.
        startDetachedTestRun: async (params, plannedTests) => {
          const target = await this.resolveDetachedTestRunTarget(params);
          if (!target.ok) return target;
          return this.detachedTestRuns.start(target.data, params, plannedTests);
        },
        refuseWhileDetachedRunActive: async (params) => {
          const target = await this.resolveDetachedTestRunTarget(params);
          // An unresolvable target is reported by the synchronous run itself.
          if (!target.ok) return undefined;
          return this.detachedTestRuns.refuseWhileActive(target.data);
        },
      },
      options.allowedProcedures, // PR1b: forward allowlist for the test_vba gate
      options.procedureStrictMode, // opt-in enforcement switch for that gate
    );
    this.verifyBaseStore = new FileVerifyBaseStore(this.cwd);
    this.formsAdapter = new VbaFormsAdapter(
      {
        executor: this.executor,
        env: this.env,
        cwd: this.cwd,
        // Issue #1169 — the forms adapter needs the configured
        // `destinationRoot` so the helper can tag the response with
        // `destinationRootSource: "config"` when no override is supplied.
        destinationRoot: this.destinationRoot,
        resolveExecutionTarget: (params) => this.resolveExecutionTarget(params),
        validateStrictContext: (params, target) =>
          this.validateStrictContext(
            params,
            target as { accessPath?: string; destinationRoot: string; projectRoot?: string },
          ),
        // Issue #1890 — form writes import through this seam directly, so the
        // verify base of the modules they load is invalidated here.
        executeMappedTool: async (toolName, params, mapping) =>
          this.invalidateVerifyBaseAfterFormWrite(
            params,
            mapping,
            await this.executeMappedTool(toolName, params, mapping),
          ),
        // Issue #830 — one-way: dysflow → codegraph-vba. Threaded through
        // from the composition root (stdio.ts) when an invoker is wired.
        codeGraphVbaInvoker: options.codeGraphVbaInvoker,
      },
      undefined, // fileSystem — VbaFormsAdapter defaults to Node fs.
      options.codeGraphVbaInvoker !== undefined
        ? { codeGraphVbaInvoker: options.codeGraphVbaInvoker }
        : undefined,
    );
    this.modulesAdapter = new VbaModulesAdapter(
      {
        env: this.env,
        scriptPath: this.scriptPath,
        accessPassword: this.accessPassword,
        cwd: this.cwd,
        // Issue #1169 — the modules adapter needs the configured
        // `destinationRoot` so the helper can tag the response with
        // `destinationRootSource: "config"` when no override is supplied.
        destinationRoot: this.destinationRoot,
        resolveExecutionTarget: (params) => this.resolveExecutionTarget(params),
        validateStrictContext: (params, target) => this.validateStrictContext(params, target),
        runPreflightCleanup: (target) => this.runPreflightCleanup(target),
        executor: this.executor,
        runTrackedVbaManager: (toolName, request, target) =>
          this.runTrackedVbaManager(toolName, request, target),
        executeMappedTool: (toolName, params, mapping, executionOptions) =>
          this.executeMappedTool(toolName, params, mapping, executionOptions),
      },
      undefined,
      undefined,
      this.verifyBaseStore,
    );
  }

  /**
   * Issue #1890 — a form write that imports or deletes through the mapped-tool
   * seam invalidates the verify base of the modules it loaded. Best-effort: a
   * store failure is appended as a warning and never changes the outcome.
   */
  private async invalidateVerifyBaseAfterFormWrite(
    params: Record<string, unknown>,
    mapping: DirectMapping,
    result: OperationResult<unknown>,
  ): Promise<OperationResult<unknown>> {
    if (mapping.action !== "Import" && mapping.action !== "Delete") return result;
    const target = await this.resolveExecutionTarget(params);
    if (!target.ok || target.data.accessPath === undefined) return result;
    const moduleNames = mapping.moduleNames(params);
    const diagnostics = await invalidateVerifyBase(
      this.verifyBaseStore,
      { accessPath: target.data.accessPath, projectRoot: target.data.projectRoot },
      moduleNames.length > 0 ? moduleNames : "all",
      new Date(),
    );
    if (diagnostics.length === 0) return result;
    return { ...result, diagnostics: [...result.diagnostics, ...diagnostics] };
  }

  async execute(
    toolName: string,
    input: unknown,
    options?: VbaSyncExecutionOptions,
  ): Promise<OperationResult<unknown>> {
    const params = isRecord(input) ? input : {};

    // Issue #809 - `sync_binary` is the workflow that composes verify_code +
    // import_modules + export_modules. It is handled at the orchestrator
    // level (NOT inside any single sub-adapter) so it can fan out to the
    // three primitives through the existing sub-adapter seam. This keeps
    // the compose layer pure and testable (sync-binary.ts has zero I/O
    // imports); only the adapter bridge here touches Access / PowerShell.
    if (toolName === "sync_binary") {
      return this.executeSyncBinary(params, options);
    }

    if (VbaOperationsAdapter.handles(toolName)) {
      return this.operationsAdapter.execute(toolName, params);
    }
    if (VbaExecutionAdapter.handles(toolName)) {
      return this.executionAdapter.execute(toolName, params, options);
    }
    if (VbaFormsAdapter.handles(toolName)) {
      return this.formsAdapter.execute(toolName, params);
    }
    if (VbaModulesAdapter.handles(toolName)) {
      return this.modulesAdapter.execute(toolName, params, options?.signal);
    }

    return failureResult(createDysflowError("TOOL_NOT_IMPLEMENTED", TOOL_NOT_IMPLEMENTED_MESSAGE));
  }

  /**
   * Issue #809 - `sync_binary` orchestrator bridge.
   *
   * Composes the three existing primitives through `runSyncBinary` (the
   * pure compose layer in `./sync-binary.ts`). Each primitive is invoked
   * through `this.modulesAdapter.execute(...)` so the same write-gate /
   * preflight cleanup / registry tracking the direct tools get applies
   * to every sub-call. The adapter does NOT thread `compile:true` to any
   * inner call (the runtime does not compile; the human compiles in
   * Access, see feat-759-no-compile).
   *
   * Errors:
   *   - Pre-verify failure -> propagate the DysflowError envelope.
   *   - Chunk failure (apply:true, onChunkError:'abort') -> propagate.
   *   - Post-verify failure -> propagate.
   *   - Chunk failure (apply:true, onChunkError:'continue') -> the chunk
   *     error is recorded on `execution.importResult` / `execution.exportResult`
   *     and the next chunk proceeds; the final post-verify surfaces the
   *     real state.
   *
   * The orchestrator NEVER short-circuits to a TOOL_NOT_IMPLEMENTED: the
   * whole point of sync_binary is to compose primitives that already
   * exist; the bridge just routes the calls.
   */
  private async executeSyncBinary(
    params: Record<string, unknown>,
    options?: VbaSyncExecutionOptions,
  ): Promise<OperationResult<unknown>> {
    if (params.transactional === true && params.apply === true && params.dryRun !== true) {
      return this.modulesAdapter.withStagedImports(params, options?.signal, (modules) =>
        this.runSyncWorkflow(params, modules),
      );
    }
    return this.runSyncWorkflow(params, this.modulesAdapter);
  }

  private async runSyncWorkflow(
    params: Record<string, unknown>,
    modules: VbaModulesAdapter,
  ): Promise<OperationResult<unknown>> {
    const startTime = Date.now();
    const adapter = this.buildSyncBinaryAdapter(modules);
    const result = await runSyncBinary({
      adapter,
      input: {
        direction: readDirection(params.direction),
        acceptBothChanged: params.acceptBothChanged === true,
        acknowledgeCodeBehindWins: params.acknowledgeCodeBehindWins === true,
        scope: readScope(params.scope),
        moduleNames: readStringArray(params.moduleNames),
        directoryPath:
          params.directoryPath === undefined
            ? undefined
            : (stringValue(params.directoryPath) ?? ""),
        recursive: params.recursive === undefined ? undefined : params.recursive === true,
        includeTests: params.includeTests === undefined ? undefined : params.includeTests === true,
        includeForms: params.includeForms === undefined ? undefined : params.includeForms === true,
        strict: params.strict === undefined ? undefined : params.strict === true,
        dryRun: params.dryRun === true,
        apply: params.apply === true,
        batchSize: typeof params.batchSize === "number" ? params.batchSize : undefined,
        onChunkError:
          params.onChunkError === "continue" || params.onChunkError === "abort"
            ? params.onChunkError
            : undefined,
        returnFullDiff: params.returnFullDiff === true,
        // Forward everything except the sync-binary-specific keys so the
        // inner verify_code / import_modules / export_modules calls
        // resolve the project the same way the dispatch layer did
        // (projectId / contextId / accessPath / strictContext / etc.).
        forward: stripSyncBinaryOwnParams(params),
      },
    });
    const durationMs = Date.now() - startTime;
    // The failure branch carries `error`; the success branch carries
    // the full envelope (with `ok: boolean` reflecting post-sync state).
    if ("error" in result) {
      return failureResult(result.error, { durationMs });
    }
    if (params.transactional === true && result.execution && !result.ok) {
      return failureResult(
        createDysflowError(
          "TRANSACTIONAL_VERIFY_FAILED",
          "Staged sync has unresolved differences; no binary changes were published.",
        ),
        { durationMs },
      );
    }
    // Issue #1169 — stamp the success envelope with the EFFECTIVE
    // destinationRoot + provenance tag. The orchestrator's own
    // `resolveExecutionTarget` already honors `params.destinationRoot`
    // as a precedence-1 override; the helper just classifies the
    // resolved value so a consumer can audit the path without
    // re-running the resolver. Applies to `sync_binary` and to the
    // inner import_modules / export_modules calls the orchestrator
    // dispatches.
    const response = toSyncBinaryResponse(result);
    // Cast `this` to the helper's structural type. `resolveExecutionTarget`
    // is private on VbaSyncAdapter but the helper only needs the public
    // shape; the cast keeps the public API surface stable.
    return withResolvedDestinationRoot(
      successResult(response, { durationMs }),
      params,
      this as unknown as DestinationRootOrchestratorLike,
    );
  }

  /**
   * Build the `SyncBinaryAdapterLike` seam that `runSyncBinary` consumes.
   * Every method forwards to `this.modulesAdapter.execute(...)` so the
   * existing write-gate / preflight / registry tracking applies uniformly.
   */
  private buildSyncBinaryAdapter(modules: VbaModulesAdapter): SyncBinaryAdapterLike {
    return {
      resolveDirectoryScope: (directory, input) => modules.resolveSyncDirectory(directory, input),
      runVerify: (verifyParams) => this.runSyncBinaryVerify(verifyParams, modules),
      runImportModules: (importParams) =>
        modules.execute("import_modules", { ...importParams, transactional: false }),
      runExportModules: (exportParams) => modules.execute("export_modules", exportParams),
    };
  }

  private async runSyncBinaryVerify(
    params: Record<string, unknown>,
    modules: VbaModulesAdapter,
  ): Promise<
    | { ok: true; summary: SyncVerifySummary }
    | { ok: false; error: import("../../core/contracts/index.js").DysflowError }
  > {
    // Access and source files may change outside Dysflow between any two calls.
    // Pre- and post-sync evidence must come from a live comparison, never a
    // process-local snapshot keyed only by paths/options (#1817).
    const verifyResult = await modules.execute("verify_code", params);
    if (!verifyResult.ok) {
      return { ok: false, error: verifyResult.error };
    }
    const verifyData = verifyResult.data as VbaVerifyResult;
    return { ok: true, summary: projectVerifyToSyncSummary(verifyData) };
  }

  /** Issue #1993 — the database and project a `test_vba` run drives, as the synchronous path resolves them. */
  private async resolveDetachedTestRunTarget(
    params: Record<string, unknown>,
  ): Promise<OperationResult<DetachedTestRunTarget>> {
    const target = await this.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const strict = this.validateStrictContext(params, target.data);
    if (!strict.ok) return strict;
    const accessPath = target.data.accessPath;
    if (accessPath === undefined) {
      return failureResult(
        createDysflowError(
          "CONFIG_MISSING_ACCESS_PATH",
          "test_vba needs an Access database: pass accessPath or projectId, or configure the project's frontend.",
        ),
      );
    }
    return successResult({ accessPath, projectRoot: target.data.projectRoot ?? this.cwd });
  }

  private async executeMappedTool(
    toolName: string,
    params: Record<string, unknown>,
    mapping: DirectMapping,
    executionOptions?: MappedToolExecutionOptions,
  ): Promise<OperationResult<unknown>> {
    // The port receives the actual write path, but strict context and tracking
    // must describe the original target rather than its disposable copy.
    const contextParams = executionOptions?.stagedAccessPath
      ? { ...params, accessPath: executionOptions.trackedAccessPath }
      : params;
    // A caller's run cap must not overwrite the project's per-test budget.
    const target = await this.resolveExecutionTarget(
      toolName === "test_vba" ? { ...contextParams, timeoutMs: undefined } : contextParams,
    );
    if (!target.ok) return target;
    const strict = this.validateStrictContext(contextParams, target.data);
    if (!strict.ok) return strict;
    const accessPath = executionOptions?.stagedAccessPath ?? target.data.accessPath;
    const destinationRoot = target.data.destinationRoot;
    const password = this.accessPassword;
    const explicitTimeoutMs =
      typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs : undefined;
    const explicitStallTimeoutMs =
      typeof params.stallTimeoutMs === "number" && params.stallTimeoutMs > 0
        ? params.stallTimeoutMs
        : undefined;
    const perTestTimeoutMs = explicitStallTimeoutMs ?? target.data.timeoutMs;
    const plannedTestCount = Math.max(1, executionOptions?.testProcedureNames?.length ?? 1);
    const effectiveTimeoutMs =
      explicitTimeoutMs ??
      (toolName === "compile_binary"
        ? Math.max(target.data.timeoutMs, DEFAULT_COMPILE_BINARY_TIMEOUT_MS)
        : toolName === "test_vba"
          ? Math.max(target.data.timeoutMs, DEFAULT_TEST_SANDBOX_PREP_TIMEOUT_MS) +
            plannedTestCount * perTestTimeoutMs
          : target.data.timeoutMs);
    const trackedAccessPath = executionOptions?.trackedAccessPath ?? accessPath;
    const trackedProjectRoot =
      executionOptions?.trackedProjectRoot ??
      target.data.owningProjectRoot ??
      target.data.projectRoot;
    const trackedTarget =
      trackedAccessPath !== accessPath ||
      trackedProjectRoot !== target.data.projectRoot ||
      trackedProjectRoot !== target.data.owningProjectRoot
        ? {
            ...target.data,
            accessPath: trackedAccessPath,
            projectRoot: trackedProjectRoot,
            owningProjectRoot: trackedProjectRoot,
          }
        : target.data;
    const moduleNames = mapping.moduleNames(params);
    // moduleNamesProvided is the consumer-request signal that the upstream
    // caller actually wanted PowerShell to receive `-ModuleNamesJson`.
    //
    // Two valid shapes collapse into one rule:
    //   1. `import_all` with an explicit empty `moduleNames: []` payload
    //      (R4 no-op plan) — preserve the explicit-empty contract by checking
    //      the literal key presence only for `import_all`.
    //   2. Any other tool whose mapping produced a non-empty `moduleNames`
    //      array (singular `moduleName`/`name` aliases for `exists` and
    //      `delete_module` resolve to an array inside the mapping).
    //
    // Before this rule the check was `Object.hasOwn(params, "moduleNames")`,
    // which only saw the literal plural key. Singular inputs returned
    // `false` even when the mapping produced a non-empty array, sending
    // PowerShell an empty module list and triggering the `Exists requiere
    // exactamente un nombre de módulo/objeto.` throw from
    // dysflow-vba-manager.ps1:4150.
    // optional-presence-guard: allow
    const moduleNamesProvided =
      // optional-presence-guard: allow
      (toolName === "import_all" && Object.hasOwn(params, "moduleNames")) || moduleNames.length > 0;
    const request: VbaManagerExecutionRequest = {
      scriptPath: this.scriptPath,
      action: mapping.action,
      accessPath,
      destinationRoot,
      moduleNames,
      moduleNamesProvided,
      password,
      json: mapping.json ?? false,
      extra: {
        ...mapping.extra(params),
        ...(toolName === "test_vba" && explicitStallTimeoutMs === undefined
          ? { stallTimeoutMs: perTestTimeoutMs }
          : {}),
      },
      timeoutMs: effectiveTimeoutMs,
      cwd: target.data.projectRoot ?? this.cwd,
      env:
        password === undefined
          ? undefined
          : { DYSFLOW_ACCESS_PASSWORD: password, ACCESS_VBA_PASSWORD: password },
      ...(executionOptions?.signal === undefined ? {} : { signal: executionOptions.signal }),
    };
    const extraValidation = validateVbaManagerExtra(request.extra);
    if (!extraValidation.ok) return extraValidation;
    const missingDestination = await missingExplicitDestinationRoot(params, request.cwd);
    if (missingDestination !== undefined) return missingDestination;

    const preflightStart = Date.now();
    const preflightDiagnostics = diagnosticsFromPreflightCleanup(
      await this.runPreflightCleanup(trackedTarget),
    );
    const preflightElapsedMs = Date.now() - preflightStart;

    const psTimeoutMs =
      explicitTimeoutMs !== undefined
        ? effectiveTimeoutMs
        : derivePsTimeoutMs(effectiveTimeoutMs, preflightElapsedMs);
    const timedRequest =
      psTimeoutMs !== effectiveTimeoutMs ? { ...request, timeoutMs: psTimeoutMs } : request;
    const trackedOperation = await this.startTrackedOperation(
      toolName,
      mapping.action,
      timedRequest,
      trackedTarget,
      trackedAccessPath !== accessPath ? accessPath : undefined,
    );
    const trackedRequest = trackedOperation
      ? {
          ...timedRequest,
          operationId: trackedOperation.operationId,
          operationFile: trackedOperation.operationFile,
        }
      : timedRequest;
    // Issue #673: try to advance the registry record from "starting" to
    // "running" the moment we have a PID. The PowerShell marker file may
    // not exist yet (process still spinning up) — `transitionToRunning`
    // is a best-effort no-op in that case, and the final `finishTrackedOperation`
    // call below will still stamp the terminal status with whatever PID is
    // eventually recorded.
    await this.transitionToRunning(trackedOperation);
    // Issue #1990 — the marker is written while the run is in flight (the
    // Access PID once it opens; Run-Tests' progress after each test), so it
    // is re-read on an interval until the run ends.
    const progress = new TrackedOperationProgress(executionOptions);
    const stopWatching = this.watchOperationMarker(trackedOperation, progress);
    let result: VbaManagerExecutionResult & { stalledTest?: string };
    try {
      result =
        toolName === "test_vba"
          ? await executeTestWithDeadline(this.executor, trackedRequest, progress, perTestTimeoutMs)
          : await this.executor(trackedRequest);
      // Issue #1294 — Windows PowerShell 5.1 may terminate while its DLR
      // background compiler promotes a hot loop, surfacing CLR exit
      // 0xE0434352 plus OutOfMemoryException before DYSFLOW_RESULT is emitted.
      // generate_erd only overwrites one derived Markdown file, so replaying
      // this exact request once is safe. Keep every other tool/failure
      // terminal to avoid duplicating arbitrary Access mutations.
      if (isGenerateErdTransientPowerShellOom(toolName, result)) {
        const firstAttemptDurationMs = result.durationMs;
        const retryResult = await this.executor(trackedRequest);
        result = {
          ...retryResult,
          durationMs: firstAttemptDurationMs + retryResult.durationMs,
        };
      }
    } catch (error) {
      await stopWatching();
      await this.finishTrackedOperation(trackedOperation, { status: "failed" }, progress);
      try {
        await reapOrphanedAccessOnTimeout(() => this.runPreflightCleanup(trackedTarget));
      } catch {
        // Ignore errors during cleanup
      }
      throw error;
    }
    await stopWatching();
    const ownedAccessReap = await this.finishTrackedOperation(
      trackedOperation,
      {
        status: result.timedOut
          ? "timed_out"
          : result.exitCode === 0 && result.aborted !== true
            ? "completed"
            : "failed",
      },
      progress,
    );
    // Issue #1990 — a run cut short keeps what it already finished: the
    // registry record holds it, and the failure envelope carries it too.
    const partialProgress = progress.latest === undefined ? {} : { testProgress: progress.latest };
    // Issue #1016 Part A — on a non-timeout failure for a binary-mutating
    // tool, the runner's `finally` block tried to kill the spawned MSACCESS
    // but the kill can fail silently (`Stop-AccessPidAndWait` returning
    // false leaves the process alive holding the lock). Reap the orphan
    // HERE — before the failure envelope reaches the consumer — so the
    // bench never reaches DIRTY state with a stuck MSACCESS that the
    // cleanup tools can later find.
    //
    // The timeout path (#757 F3) already runs the same preflight; this
    // mirrors it for non-timeout failures so the recovery contract is
    // uniform across all failure modes.
    if (result.exitCode !== 0 && !result.timedOut && result.spawnError === undefined) {
      try {
        await this.runPreflightCleanup(trackedTarget);
      } catch {
        // Defensive: a failure-path reap must NEVER mask the original
        // failure. The preflight itself is best-effort.
      }
    }
    const secrets = [password].filter((secret): secret is string => Boolean(secret));
    // #781 P2 — surface a spawn failure (e.g. ENOENT for `pwsh` not on PATH,
    // EACCES on Windows) with a specific diagnostic code instead of letting it
    // fall through to the generic exit-code failure path. The result has
    // `exitCode: null` and `timedOut: false` — a shape that historically was
    // indistinguishable from a clean timeout-kill, which made spawn errors
    // surface as opaque "exited with code unknown" messages.
    if (result.spawnError !== undefined) {
      return failureResult(
        createDysflowError(
          "POWERSHELL_SPAWN_FAILED",
          `${toolName} could not start PowerShell worker: ${result.spawnError}`,
          {
            details: {
              toolName,
              durationMs: result.durationMs,
              spawnError: result.spawnError,
              stderrTail: result.stderr.slice(-2000),
            },
          },
        ),
        { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
      );
    }
    if (result.aborted === true) {
      return failureResult(
        createDysflowError("VBA_MANAGER_ABORTED", `${toolName} was cancelled before completion.`, {
          details: {
            toolName,
            durationMs: result.durationMs,
            ...partialProgress,
          },
        }),
        { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
      );
    }
    if (result.timedOut) {
      // The PowerShell process is killed on timeout, but the Access COM process it
      // spawned survives as an orphan. Reap it immediately via the path/lock
      // cleanup so a timeout never leaks an Access process (otherwise it lingers
      // until the next operation's preflight).
      // #757 (F3) — capture the RAW cleanup result (not just its diagnostics)
      // so the timeout envelope can report which orphaned Access PIDs dysflow
      // reaped and which it could not, letting a consumer act without a manual
      // OS audit. Defensive: a timeout is already a failure path, so a cleanup
      // throw degrades to a warning rather than masking the timeout.
      let cleanupResult: AccessOperationPreflightCleanupResult;
      try {
        cleanupResult = await this.runPreflightCleanup(trackedTarget);
      } catch (error) {
        cleanupResult = {
          cleaned: [],
          killed: [],
          orphanedKilled: [],
          errors: [
            {
              operationId: "orphan_cleanup",
              message: `orphan cleanup after timeout failed: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
      // #1911 — the run's own recorded Access, reaped before the preflight.
      if (ownedAccessReap?.outcome === "killed") {
        cleanupResult = {
          ...cleanupResult,
          killed: [ownedAccessReap.pid, ...cleanupResult.killed],
        };
      } else if (
        ownedAccessReap !== undefined &&
        "reason" in ownedAccessReap &&
        ownedAccessReap.reason !== undefined
      ) {
        cleanupResult = {
          ...cleanupResult,
          errors: [
            ...cleanupResult.errors,
            {
              operationId: trackedOperation?.operationId ?? "run_owned_access",
              message: `Access PID ${ownedAccessReap.pid} recorded by this run was not reaped (${ownedAccessReap.outcome}): ${ownedAccessReap.reason}`,
            },
          ],
        };
      }
      const timeoutCleanupDiagnostics = diagnosticsFromPreflightCleanup(cleanupResult);
      const reapedProcessPids = [
        ...new Set([...cleanupResult.killed, ...cleanupResult.orphanedKilled]),
      ];
      const expectedLockFile = deriveExpectedLockFile(accessPath);
      // #757 (C3) — actionable timeout envelope. The new structured
      // surfaces (`lingeringProcesses`, `lingeringLockFiles`) sit ALONGSIDE
      // the F3 fields (`reapedProcessPids`, `cleanupWarnings`,
      // `expectedLockFile`) so consumers that already parse the F3
      // envelope keep working unchanged. New consumers branch on the
      // structured fields directly.
      const lingeringProcesses = deriveLingeringProcesses(cleanupResult);
      const lingeringLockFiles = deriveLingeringLockFiles(accessPath);
      return failureResult(
        createDysflowError(
          result.stalledTest ? "VBA_TEST_STALLED" : "VBA_MANAGER_TIMEOUT",
          result.stalledTest
            ? "No test completed within the per-test deadline."
            : `${toolName} timed out after ${result.durationMs}ms`,
          {
            retryable: true,
            ...(result.stalledTest ? {} : { remediation: VBA_MANAGER_TIMEOUT_REMEDIATION }),
            details: {
              ...(result.stalledTest
                ? { currentTest: result.stalledTest, stallTimeoutMs: perTestTimeoutMs }
                : {}),
              phase: deriveTimeoutPhase(toolName),
              wasApply:
                TIMEOUT_WRITE_TOOLS.has(toolName) &&
                params.dryRun !== true &&
                request.extra.readOnly !== true,
              operationTimeoutMs: effectiveTimeoutMs,
              durationMs: result.durationMs,
              // Orphaned Access PIDs dysflow reaped on this timeout — the
              // consumer does NOT need to clean these.
              reapedProcessPids,
              // Cleanup steps that could NOT complete (refused/suppressed kills,
              // enumeration failures) — a process here may still be lingering.
              cleanupWarnings: cleanupResult.errors.map(
                (error) => `${error.operationId}: ${error.message}`,
              ),
              ...(expectedLockFile !== undefined ? { expectedLockFile } : {}),
              // #757 (C3) — structured survivors + lock surface for consumers
              // that prefer the typed view over parsing `cleanupWarnings`.
              lingeringProcesses,
              lingeringLockFiles,
              ...partialProgress,
            },
          },
        ),
        {
          diagnostics: [...preflightDiagnostics, ...timeoutCleanupDiagnostics],
          durationMs: result.durationMs,
        },
      );
    }
    let parsedOutput: unknown;
    try {
      parsedOutput = parseOutput(result.stdout, secrets);
      parsedOutput = enrichVbaSyncVerboseDiagnostics(parsedOutput);
    } catch (error) {
      if (result.exitCode !== 0 || isImportTool(toolName)) {
        return failureResult(failureFromUnexpectedRunnerExit(toolName, result, error, secrets), {
          diagnostics: preflightDiagnostics,
          durationMs: result.durationMs,
        });
      }
      return failureResult(
        createDysflowError(
          "VBA_MANAGER_INVALID_OUTPUT",
          `${toolName} produced output with no ${RESULT_MARKER.trim()} sentinel line.`,
        ),
        { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
      );
    }
    if (result.exitCode !== 0) {
      // issue #861 — a non-zero process exit AFTER a fully-successful per-module
      // import (e.g. a best-effort post-import Save-VbaProjectModules that threw)
      // must NOT masquerade as a `VBA_MANAGER_FAILED exit code 1` wrapper around
      // a `status:"ok"` result. The per-module structured result is the source of
      // truth: when every module reports success, the call is a success and must
      // return the SAME envelope shape as a clean (exit 0) import.
      if (isImportTool(toolName) && importOutputIsFullySuccessful(parsedOutput)) {
        return successResult(
          {
            result: parsedOutput,
            ...buildTargetDiagnostics(toolName, params, target.data, true),
          },
          { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
        );
      }
      const structuredFailure = failureFromStructuredRunnerResult(
        toolName,
        result,
        parsedOutput,
        secrets,
      );
      return failureResult(structuredFailure, {
        diagnostics: preflightDiagnostics,
        durationMs: result.durationMs,
      });
    }
    if (toolName === "import_all" || toolName === "import_modules") {
      // issue #951 — a zero process exit does NOT prove a successful import.
      // The runner can exit 0 while the structured payload carries per-module
      // failures (e.g. a `remove-existing` SaveAsText error). Wrapping that
      // payload as success made `applyGuardedFormWrite` skip its rollback and
      // leaked the error inside a `mode:"apply"` success shape. The per-module
      // structured result is the source of truth on BOTH exit paths, and the
      // failure envelope construction is shared with the exit≠0 branch so
      // consumers see one consistent shape.
      if (importOutputReportsModuleFailure(parsedOutput)) {
        return failureResult(
          failureFromStructuredRunnerResult(toolName, result, parsedOutput, secrets),
          { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
        );
      }
      return successResult(
        {
          result: parsedOutput,
          ...buildTargetDiagnostics(toolName, params, target.data, true),
        },
        { diagnostics: preflightDiagnostics, durationMs: result.durationMs },
      );
    }

    return successResult(parsedOutput, {
      diagnostics: preflightDiagnostics,
      durationMs: result.durationMs,
    });
  }

  private async runPreflightCleanup(target: {
    accessPath?: string;
    projectRoot?: string;
  }): Promise<AccessOperationPreflightCleanupResult> {
    return this.operationsAdapter.runPreflightCleanup(target);
  }

  /**
   * Issue #1908 — run one runner request as a tracked Access operation scoped
   * to `request.accessPath`, which may be a snapshot rather than the configured
   * binary. The record makes the run visible to list_access_operations and owns
   * the Access PID from the marker; a timeout or failure reaps that PID before
   * the result returns, because cleanup keyed on any other path cannot match it.
   */
  private async runTrackedVbaManager(
    toolName: string,
    request: VbaManagerExecutionRequest,
    target: Pick<DysflowConfig, "projectRoot" | "accessDbPath"> & { destinationRoot: string },
  ): Promise<VbaManagerExecutionResult> {
    const runtimeRoot =
      (target as { owningProjectRoot?: string }).owningProjectRoot ?? target.projectRoot;
    const scope = {
      ...target,
      accessPath: request.accessPath,
      projectRoot: runtimeRoot,
      owningProjectRoot: runtimeRoot,
    };
    const trackedOperation = await this.startTrackedOperation(
      toolName,
      request.action,
      request,
      scope,
    );
    const trackedRequest = trackedOperation
      ? {
          ...request,
          operationId: trackedOperation.operationId,
          operationFile: trackedOperation.operationFile,
        }
      : request;
    await this.transitionToRunning(trackedOperation);
    let result: VbaManagerExecutionResult;
    try {
      result = await this.executor(trackedRequest);
    } catch (error) {
      await this.finishTrackedOperation(trackedOperation, { status: "failed" });
      await reapOrphanedAccessOnTimeout(() => this.runPreflightCleanup(scope));
      throw error;
    }
    await this.finishTrackedOperation(trackedOperation, {
      status: result.timedOut ? "timed_out" : result.exitCode === 0 ? "completed" : "failed",
    });
    if (result.timedOut || (result.exitCode !== 0 && result.spawnError === undefined)) {
      await reapOrphanedAccessOnTimeout(() => this.runPreflightCleanup(scope));
    }
    return result;
  }

  private async startTrackedOperation(
    toolName: string,
    managerAction: string,
    request: VbaManagerExecutionRequest,
    target: Pick<DysflowConfig, "projectRoot" | "accessDbPath"> & {
      accessPath?: string;
      destinationRoot: string;
    },
    stagingAccessPath?: string,
  ): Promise<TrackedVbaManagerOperation | undefined> {
    if (this.operationRegistry === undefined || target.accessPath === undefined) return undefined;

    const runtimeRoot =
      (target as { owningProjectRoot?: string }).owningProjectRoot ??
      target.projectRoot ??
      request.cwd ??
      this.cwd;
    const operationId = createAccessOperationId();
    const operationFile = join(
      runtimeRoot,
      ".dysflow",
      "runtime",
      "markers",
      `${operationId}.json`,
    );
    // The launcher exposes a different ID than this inner Access operation.
    const detachedRunId = toolName === "test_vba" ? this.env[TEST_RUN_OPERATION_ID_ENV] : undefined;
    const record = await this.operationRegistry.create({
      operationId,
      action: "vba",
      accessPath: target.accessPath,
      destinationRootAbs: target.destinationRoot,
      projectRootAbs: runtimeRoot,
      accessPid: null,
      processStartTime: null,
      status: "starting",
      metadata: {
        toolName,
        ...(detachedRunId && isValidTestRunOperationId(detachedRunId) ? { detachedRunId } : {}),
        managerAction,
        moduleNames: [...request.moduleNames],
        ...(stagingAccessPath === undefined ? {} : { stagingAccessPath }),
      },
      updatedAt: new Date().toISOString(),
    });
    return { operationId, operationFile, record };
  }

  /**
   * Stamps the terminal status from the run's operation marker. Issue #1911:
   * first reaps the Access this run recorded when it is still alive — a
   * timeout kills only the PowerShell tree, and a COM-activated MSACCESS.EXE
   * is a DCOM child outside it. Only that PID is ever a kill target (see
   * `reapRunOwnedAccess`). An Access that survived the reap keeps the record
   * listed (`cleanup_pending` instead of a purged `completed`).
   */
  private async finishTrackedOperation(
    operation: TrackedVbaManagerOperation | undefined,
    update: { status: AccessOperationRecord["status"] },
    progress?: TrackedOperationProgress,
  ): Promise<RunOwnedAccessReapResult | undefined> {
    if (operation === undefined || this.operationRegistry === undefined) return undefined;
    let marker = await readVbaManagerOperationMarker(operation.operationFile);
    // Cancellation may remove the final marker. Only fall back to a complete
    // identity observed together for this operation. The reap still verifies
    // the live process name and start time before any termination.
    if (
      update.status === "timed_out" &&
      marker.accessPid === undefined &&
      (marker.operationId === undefined || marker.operationId === operation.operationId) &&
      progress?.observedOwner
    ) {
      marker = { ...marker, ...progress.observedOwner };
    }
    // Issue #1990 — the last marker may hold tests the poll had not seen yet.
    progress?.observe(marker.progress);
    const reap = await this.reapRunOwnedAccess(marker);
    const accessSurvived = reap?.outcome === "kill_failed" || reap?.outcome === "refused";
    const status =
      accessSurvived && update.status === "completed" ? "cleanup_pending" : update.status;
    const recordsReap = reap !== undefined && reap.outcome !== "not_recorded";
    const testProgress = progress?.latest;
    const metadata =
      recordsReap || testProgress !== undefined
        ? {
            ...((await this.operationRegistry.get(operation.operationId))?.metadata ??
              operation.record.metadata),
            ...(testProgress === undefined ? {} : { testProgress }),
            ...(recordsReap ? { runOwnedAccessReap: reap } : {}),
          }
        : undefined;
    await this.operationRegistry.update(operation.operationId, {
      accessPid: marker.accessPid ?? operation.record.accessPid,
      processStartTime: marker.processStartTime ?? operation.record.processStartTime,
      status,
      ...(metadata === undefined ? {} : { metadata }),
      updatedAt: new Date().toISOString(),
    });
    await rm(operation.operationFile, { force: true }).catch(() => undefined);
    return reap;
  }

  private async reapRunOwnedAccess(
    marker: VbaManagerOperationMarker,
  ): Promise<RunOwnedAccessReapResult | undefined> {
    if (marker.accessPid === undefined) return { outcome: "not_recorded" };
    const ports = await this.resolveRunOwnedAccessProcesses();
    if (ports === undefined) return undefined;
    return reapRunOwnedAccess(marker, ports);
  }

  private async resolveRunOwnedAccessProcesses(): Promise<
    VbaSyncAdapterOptions["runOwnedAccessProcesses"]
  > {
    if (this.runOwnedAccessProcesses !== undefined) return this.runOwnedAccessProcesses;
    if (process.platform !== "win32") return undefined;
    const { WindowsMsAccessProcessInspector, WindowsProcessKiller } = await import(
      "../process/windows-processes.js"
    );
    const inspector = new WindowsMsAccessProcessInspector();
    return {
      // A PID that no longer exists needs no PowerShell process query: after a
      // clean close (the common case) the reap costs one signal-0 probe.
      processInspector: {
        getProcess: async (pid) => (pidExists(pid) ? inspector.getProcess(pid) : undefined),
      },
      processKiller: new WindowsProcessKiller(),
    };
  }

  /**
   * Issue #673: while a VBA manager execution is in flight, the registry
   * record MUST reach `status: "running"` so the orphan-ownership guards
   * (`ORPHAN_CLEANUP_REGISTRY_OWNED` and the preflight cleanup scan) can
   * see the operation as live. Without this transition, the record stays
   * at `status: "starting"` and `accessPid: null`, so a `confirmPid` kill
   * from another session can wipe a real in-flight import.
   *
   * Best-effort: reads the PowerShell-written marker file. If the marker
   * is not yet present (PowerShell hasn't started yet), this is a no-op —
   * the followup `finishTrackedOperation` call will still produce the
   * final status with whatever PID was discovered by then. Swallows
   * errors so a failed transition never breaks the underlying executor.
   */
  /**
   * Issue #1990 — re-read the run's marker every `markerPollIntervalMs` while
   * the runner is in flight. A new Access PID or new test progress advances
   * the registry record to `running` with a fresh `updatedAt` and
   * `metadata.testProgress`; new finished tests are reported to the caller's
   * progress callback. The returned stop function waits for an in-flight read,
   * so no poll can land after the terminal update.
   *
   * Issue #1993 — when nothing changed for {@link REGISTRY_HEARTBEAT_MS}, the
   * poll refreshes only the record's `updatedAt`, so a live run stays fresh
   * through a long test even before its Access PID is known.
   */
  private watchOperationMarker(
    operation: TrackedVbaManagerOperation | undefined,
    progress: TrackedOperationProgress,
  ): () => Promise<void> {
    const registry = this.operationRegistry;
    if (operation === undefined || registry === undefined) return async () => undefined;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let inFlight: Promise<void> = Promise.resolve();
    let recordedPid: number | undefined;
    let lastWriteMs = Date.now();
    const poll = async (): Promise<void> => {
      const marker = await readVbaManagerOperationMarker(operation.operationFile);
      if (operation.record.metadata.toolName === "test_vba" && marker.accessPid !== undefined) {
        progress.observedOwner =
          marker.operationId === operation.operationId && marker.processStartTime
            ? { accessPid: marker.accessPid, processStartTime: marker.processStartTime }
            : undefined;
      }
      const progressChanged = progress.observe(marker.progress);
      const pidChanged = marker.accessPid !== undefined && marker.accessPid !== recordedPid;
      if (stopped) return;
      if (!progressChanged && !pidChanged) {
        if (Date.now() - lastWriteMs < REGISTRY_HEARTBEAT_MS) return;
        lastWriteMs = Date.now();
        await registry.update(operation.operationId, { updatedAt: new Date().toISOString() });
        return;
      }
      lastWriteMs = Date.now();
      recordedPid = marker.accessPid ?? recordedPid;
      const testProgress = progress.latest;
      await registry.update(operation.operationId, {
        ...(marker.accessPid === undefined
          ? {}
          : { accessPid: marker.accessPid, processStartTime: marker.processStartTime ?? null }),
        status: "running",
        ...(testProgress === undefined
          ? {}
          : { metadata: { ...operation.record.metadata, testProgress } }),
        updatedAt: new Date().toISOString(),
      });
    };
    const schedule = (): void => {
      timer = setTimeout(() => {
        inFlight = poll()
          .catch((err: unknown) => logSwallowedIoError("vba-sync-adapter:marker-poll", err))
          .finally(() => {
            if (!stopped) schedule();
          });
      }, this.markerPollIntervalMs);
      timer.unref?.();
    };
    schedule();
    return async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    };
  }

  private async transitionToRunning(
    operation: TrackedVbaManagerOperation | undefined,
  ): Promise<void> {
    if (operation === undefined || this.operationRegistry === undefined) return;
    try {
      const marker = await readVbaManagerOperationMarker(operation.operationFile);
      if (marker.accessPid === undefined) return;
      await this.operationRegistry.update(operation.operationId, {
        accessPid: marker.accessPid,
        processStartTime: marker.processStartTime ?? null,
        status: "running",
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      logSwallowedIoError("vba-sync-adapter:transition-to-running", err);
    }
  }

  private async resolveExecutionTarget(params: Record<string, unknown>) {
    return resolveExecutionTargetInCore(params, {
      env: this.env,
      cwd: this.cwd,
      accessPath: this.accessPath,
      destinationRoot: this.destinationRoot,
      timeoutMs: this.timeoutMs,
      fileSystem: nodeConfigFileSystem,
    });
  }

  private validateStrictContext(
    params: Record<string, unknown>,
    target: { accessPath?: string; destinationRoot: string; projectRoot?: string },
  ): OperationResult<undefined> {
    if (!truthy(params.strictContext) && !truthy(params.strictWrite))
      return successResult(undefined);
    const checks: Array<[string, string | undefined, string | undefined]> = [
      ["expectedAccessPath", stringValue(params.expectedAccessPath), target.accessPath],
      [
        "expectedDestinationRoot",
        stringValue(params.expectedDestinationRoot),
        target.destinationRoot,
      ],
      ["expectedProjectRoot", stringValue(params.expectedProjectRoot), target.projectRoot],
    ];
    for (const [name, expected, actual] of checks) {
      if (expected !== undefined && actual === undefined) {
        return failureResult(
          createDysflowError(
            "STRICT_CONTEXT_MISMATCH",
            `${name} was provided but the resolved target has no matching value.`,
          ),
        );
      }
      if (expected !== undefined && actual !== undefined && resolve(expected) !== resolve(actual)) {
        return failureResult(
          createDysflowError(
            "STRICT_CONTEXT_MISMATCH",
            `${name} does not match resolved target. Expected ${expected}; resolved ${actual}.`,
          ),
        );
      }
    }
    return successResult(undefined);
  }
}

function validateVbaManagerExtra(
  extra: Record<string, string | boolean | number | undefined>,
): OperationResult<undefined> {
  for (const key of Object.keys(extra)) {
    if (!VBA_MANAGER_EXTRA_KEYS.has(key)) {
      return failureResult(
        createDysflowError(
          "VBA_MANAGER_EXTRA_NOT_ALLOWED",
          `Unsupported VBA manager option: ${key}.`,
        ),
      );
    }
  }
  return successResult(undefined);
}

/**
 * Issue #1914 — an explicit `exportPath` / `destinationRoot` override also
 * becomes the worker's spawn cwd (#1169), and Node reports a missing cwd as
 * `spawn <exe> ENOENT`. Name the missing folder before spawning so it never
 * surfaces as `POWERSHELL_SPAWN_FAILED`.
 */
async function missingExplicitDestinationRoot(
  params: Record<string, unknown>,
  cwd: string | undefined,
): Promise<OperationResult<never> | undefined> {
  if (cwd === undefined || stringValue(params.projectRoot) !== undefined) return undefined;
  const parameterName =
    stringValue(params.exportPath) !== undefined
      ? "exportPath"
      : stringValue(params.destinationRoot) !== undefined
        ? "destinationRoot"
        : undefined;
  if (parameterName === undefined) return undefined;
  const isDirectory = await stat(cwd).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
  if (isDirectory) return undefined;
  return failureResult(
    createDysflowError(
      "DESTINATION_ROOT_NOT_FOUND",
      `${parameterName} directory does not exist: ${cwd}.`,
      {
        details: { [parameterName]: cwd },
        remediation: `Create the folder (mkdir '${cwd}') or point ${parameterName} at an existing directory, then retry.`,
      },
    ),
  );
}

// ─── sync_binary helpers (#809) ────────────────────────────────────────────

/**
 * sync_binary-specific parameter keys. Stripped from the payload the
 * orchestrator forwards to inner verify_code / import_modules /
 * export_modules calls so those primitives never see sync-binary-shaped
 * noise. Context keys (projectId / contextId / accessPath / ...),
 * strictContext, expectedAccessPath, and timeoutMs are kept - the inner
 * primitives resolve the project the same way the dispatch layer did.
 */
const SYNC_BINARY_OWN_PARAMS = new Set([
  "direction",
  "scope",
  "moduleNames",
  "directoryPath",
  "recursive",
  "includeTests",
  "includeForms",
  "dryRun",
  "apply",
  "batchSize",
  "onChunkError",
  "parallelChunks",
  "returnFullDiff",
]);

function readDirection(value: unknown): "src-to-binary" | "binary-to-src" | "both" | undefined {
  if (value === "src-to-binary" || value === "binary-to-src" || value === "both") return value;
  return undefined;
}

function readScope(
  value: unknown,
):
  | { actionableOnly?: boolean; includeBothChanged?: boolean; moduleNamesOnly?: boolean }
  | undefined {
  if (!isRecord(value)) return undefined;
  const scope: {
    actionableOnly?: boolean;
    includeBothChanged?: boolean;
    moduleNamesOnly?: boolean;
  } = {};
  if (typeof value.actionableOnly === "boolean") scope.actionableOnly = value.actionableOnly;
  if (typeof value.includeBothChanged === "boolean") {
    scope.includeBothChanged = value.includeBothChanged;
  }
  if (typeof value.moduleNamesOnly === "boolean") {
    scope.moduleNamesOnly = value.moduleNamesOnly;
  }
  return scope;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.length > 0) out.push(entry);
  }
  return out;
}

function stripSyncBinaryOwnParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (SYNC_BINARY_OWN_PARAMS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Project a `VbaVerifyResult` (full verify_code payload) onto the
 * `SyncVerifySummary` the compose layer consumes. Pure projection - no
 * I/O. Reads only the additive semantic fields, defaults to safe zeros
 * when the runtime ran in strict mode (which omits the summary).
 *
 * Named actionable entries are derived from `actionableDifferent` by
 * classification. Strict mode has no `actionableDifferent`; the named
 * entry lists default to [].
 */
function projectVerifyToSyncSummary(value: unknown): SyncVerifySummary {
  const result = (value ?? {}) as {
    ok?: boolean;
    missingInBinary?: ReadonlyArray<{ moduleName: string; ambiguousDocument?: boolean }>;
    missingInSource?: ReadonlyArray<{ moduleName: string; ambiguousDocument?: boolean }>;
    actionableDifferent?: ReadonlyArray<{
      moduleName: string;
      classification?: string;
      resolvedBy?: string;
      ambiguousDocument?: boolean;
    }>;
    nonActionableDifferent?: ReadonlyArray<unknown>;
    hasFunctionalDifferences?: boolean;
    recommendedAction?: string;
    recommendation?: string;
    summaryStructured?: {
      actionable?: { total: number; sourceNewer: number; binaryNewer: number; bothChanged: number };
      nonActionable?: { total: number };
    };
  };
  // Issue #1043 — the PowerShell compare layer emits one entry per
  // `(moduleName, fileType)` pair (e.g. `Form_frmSplash` shows up once
  // for `.cls` and once for `.form.txt`). The consumer-facing
  // `SyncVerifySummary.missingInBinary` / `missingInSource` are keyed
  // by moduleName only, so duplicates must collapse to a single entry
  // before projection. First occurrence wins (preserves the fileType
  // pair from the original verify_code result while keeping the
  // consumer's view deterministic).
  const missingInBinary = dedupeByModuleName(result.missingInBinary ?? []).map((entry) => ({
    moduleName: entry.moduleName,
  }));
  const missingInSource = dedupeByModuleName(result.missingInSource ?? []).map((entry) => ({
    moduleName: entry.moduleName,
  }));
  const reported = result.summaryStructured?.actionable ?? {
    total: 0,
    sourceNewer: 0,
    binaryNewer: 0,
    bothChanged: 0,
  };
  const nonActionable = result.summaryStructured?.nonActionable ?? { total: 0 };
  const allActionableEntries = result.actionableDifferent ?? [];
  // Issue #1890 — a direction inferred from the last-synced base is a hint, not
  // an instruction: it is planned and counted exactly like bothChanged, so it
  // needs the same acknowledgement (acceptBothChanged) before it is applied.
  const baseResolved = allActionableEntries.filter((entry) => entry.resolvedBy === "base");
  const actionableEntries = allActionableEntries.filter((entry) => entry.resolvedBy !== "base");
  const resolvedAs = (classification: string) =>
    baseResolved.filter((entry) => entry.classification === classification).length;
  const actionable = {
    ...reported,
    sourceNewer: Math.max(0, reported.sourceNewer - resolvedAs("sourceNewer")),
    binaryNewer: Math.max(0, reported.binaryNewer - resolvedAs("binaryNewer")),
    bothChanged: reported.bothChanged + baseResolved.length,
  };
  const entriesFor = (classification: string) =>
    dedupeByModuleName(
      actionableEntries.filter((entry) => entry.classification === classification),
    ).map((entry) => ({ moduleName: entry.moduleName }));
  const sourceNewerEntries = entriesFor("sourceNewer");
  const binaryNewerEntries = entriesFor("binaryNewer");
  const baseResolvedEntries = dedupeByModuleName(baseResolved).map((entry) => ({
    moduleName: entry.moduleName,
    inferredDirection:
      entry.classification === "sourceNewer"
        ? ("import_to_binary" as const)
        : ("export_to_src" as const),
  }));
  // A form with two files of one kind on one side (a stale `Form_X.cls` next to
  // `X.cls`) is a conflict under every name it carries: importing either name
  // could load the stale file over the binary.
  const conflicted = dedupeByModuleName([
    ...actionableEntries.filter((entry) => entry.classification === "bothChanged"),
    ...baseResolved,
  ]);
  const conflictedKeys = new Set(conflicted.map((entry) => entry.moduleName.toLowerCase()));
  const ambiguous = dedupeByModuleName(
    [
      ...allActionableEntries,
      ...(result.missingInBinary ?? []),
      ...(result.missingInSource ?? []),
    ].filter(
      (entry) =>
        entry.ambiguousDocument === true && !conflictedKeys.has(entry.moduleName.toLowerCase()),
    ),
  );
  actionable.bothChanged += ambiguous.length;
  const bothChangedEntries = [...conflicted, ...ambiguous].map((entry) => ({
    moduleName: entry.moduleName,
  }));
  return {
    ok: result.ok === true,
    missingInBinary,
    missingInSource,
    actionable,
    nonActionable,
    hasFunctionalDifferences: result.hasFunctionalDifferences === true,
    recommendedAction: result.recommendedAction ?? "no_action",
    recommendation: result.recommendation ?? "",
    sourceNewerEntries,
    binaryNewerEntries,
    bothChangedEntries,
    baseResolvedEntries,
  };
}

/**
 * Issue #1043 — dedupe helper for `projectVerifyToSyncSummary`. Keeps
 * the FIRST occurrence of each `moduleName` (case-insensitive) so the
 * projected shape is deterministic for both `Form_frmSplash` style
 * collisions and any other (moduleName, fileType) pair that resolves
 * to the same module identifier.
 */
function dedupeByModuleName<T extends { moduleName: string }>(entries: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of entries) {
    const key = entry.moduleName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * Wrap the pure `SyncBinarySuccessResult` in a response-friendly envelope.
 * The MCP-side translation (`translateCoreResultToMcpContent`) reads
 * `result.data` verbatim; we shape it so a consumer reading
 * `sync_binary` output sees the same flat shape the issue spec lists.
 */
function toSyncBinaryResponse(result: SyncBinarySuccessResult): {
  ok: boolean;
  dryRun: boolean;
  preSync: SyncVerifySummary;
  plan: SyncBinaryPlan;
  execution: SyncBinaryExecution | null;
  postSync: SyncVerifySummary | null;
  recommendation: string;
} {
  return {
    ok: result.ok,
    dryRun: result.dryRun,
    preSync: result.preSync,
    plan: result.plan,
    execution: result.execution,
    postSync: result.postSync,
    recommendation: result.recommendation,
  };
}

export function resolveDefaultVbaManagerScriptPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const home = env.DYSFLOW_HOME;
  if (home !== undefined && home.trim().length > 0) {
    return `${home.replace(/\\$/, "")}/app/scripts/dysflow-vba-manager.ps1`;
  }
  // No DYSFLOW_HOME (dev / tests): resolve an ABSOLUTE path from the package root so the script
  // is found regardless of the spawn's working directory. The bare relative default broke when
  // an operation spawned PowerShell with a project-directory cwd (list_objects E2E:
  // "scripts/dysflow-vba-manager.ps1 ... no existe").
  const root = findPackageRootNear(import.meta.url);
  return root !== undefined
    ? join(root, "scripts", "dysflow-vba-manager.ps1")
    : "scripts/dysflow-vba-manager.ps1";
}

function buildTargetDiagnostics(
  operation: string,
  params: Record<string, unknown>,
  target: Pick<DysflowConfig, "backendPath" | "configSource" | "projectId" | "projectRoot"> & {
    accessPath?: string;
    destinationRoot: string;
  },
  willModifyAccess: boolean,
): Record<string, unknown> {
  return {
    operation,
    dryRun: false,
    willModifyAccess,
    requestedProjectId: stringValue(params.projectId),
    requestedContextId: stringValue(params.contextId),
    resolvedProjectId: target.projectId,
    configSource:
      target.configSource === "explicit-request" ? "explicit-overrides" : target.configSource,
    projectRoot: target.projectRoot,
    accessPath: target.accessPath,
    backendPath: target.backendPath,
    destinationRoot: target.destinationRoot,
  };
}

function isImportTool(toolName: string): boolean {
  return toolName === "import_all" || toolName === "import_modules";
}

/**
 * Strict sentinel-based output extractor (issue #440).
 * Result MUST be on a `DYSFLOW_RESULT <compact-json>` line.
 * Throws RunnerResultChannelError on missing/duplicate sentinel,
 * or SyntaxError on malformed payload. No silent fallback.
 */
function parseOutput(stdout: string, secrets: readonly string[]): unknown {
  return extractResultPayload(stdout, secrets);
}

/**
 * issue #861 — decide whether an import's structured `DYSFLOW_RESULT` payload
 * represents a fully-successful import, independent of the process exit code.
 *
 * The runner emits either:
 *   - a bare per-module object `{module, status:"ok", ...}` (PowerShell unwraps a
 *     single-element array on ConvertTo-Json), or
 *   - an array of per-module objects, or
 *   - an `{ok:true, modules}` transport envelope, or
 *   - a failure envelope `{ok:false, error, modules}` when any module failed.
 *
 * A payload is "fully successful" only when every per-module entry reports
 * `status:"ok"` and it is NOT the `ok:false` failure envelope. An empty array is
 * NOT treated as success (there is no positive per-module proof to override a
 * non-zero exit).
 */
function importOutputIsFullySuccessful(parsedOutput: unknown): boolean {
  const moduleIsOk = (entry: unknown): boolean => isRecord(entry) && entry.status === "ok";

  if (Array.isArray(parsedOutput)) {
    return parsedOutput.length > 0 && parsedOutput.every(moduleIsOk);
  }
  if (isRecord(parsedOutput)) {
    if (parsedOutput.ok === false) return false;
    if (parsedOutput.ok === true && Array.isArray(parsedOutput.modules)) {
      return parsedOutput.modules.length > 0 && parsedOutput.modules.every(moduleIsOk);
    }
    return moduleIsOk(parsedOutput);
  }
  return false;
}

function failureFromStructuredRunnerResult(
  toolName: string,
  result: VbaManagerExecutionResult,
  parsedOutput: unknown,
  secrets: readonly string[],
) {
  const outputDetails = buildRunnerFailureOutputDetails(result, secrets);
  if (isRecord(parsedOutput) && parsedOutput.ok === false && isRecord(parsedOutput.error)) {
    const code = stringValue(parsedOutput.error.code) ?? "VBA_MANAGER_FAILED";
    const message =
      stringValue(parsedOutput.error.message) ?? "VBA manager returned a failed result.";
    const suffix =
      outputDetails.displayOutput.trim().length > 0
        ? ` Output: ${outputDetails.displayOutput}`
        : "";
    // Forward the fine-grained error metadata (machine, user, remediation)
    // when the script's structured envelope carries them. ACCESS_DATABASE_LOCKED
    // (R5 of the consumer request) relies on this so the MCP caller can
    // render an actionable remediation message ("close interactive Access on
    // machine 'X' (user 'Y')"). Keys are intentionally narrow — unknown
    // fields stay in the raw envelope under data.result.error, not in the
    // DysflowError contract.
    const extraDetails: Record<string, unknown> = { ...outputDetails.details };
    const machine = stringValue(parsedOutput.error.machine);
    const user = stringValue(parsedOutput.error.user);
    const remediation = stringValue(parsedOutput.error.remediation);
    if (machine !== undefined) extraDetails.machine = machine;
    if (user !== undefined) extraDetails.user = user;
    if (remediation !== undefined) extraDetails.remediation = remediation;
    const firstCompileError = compileErrorContextFromRunnerResult(parsedOutput);
    if (firstCompileError !== undefined) {
      extraDetails.firstError = firstCompileError;
    }
    // Issue #2051 — the modal watcher's evidence for a blocked or stalled test.
    if (isRecord(parsedOutput.error.details)) {
      for (const key of MODAL_WATCHER_DETAIL_KEYS) {
        const value = parsedOutput.error.details[key];
        if (value !== undefined) extraDetails[key] = value;
      }
    }
    return createDysflowError(code, `${message}${suffix}`, { details: extraDetails });
  }

  // issue #951 — the exit-0 per-module validation can reach this generic
  // branch (array payload with an error entry but no top-level envelope).
  // Blaming "exit code 0" would read as a contradiction, so name the real
  // signal: the structured result reported per-module failures.
  const failureOrigin =
    result.exitCode === 0
      ? "reported per-module failures in its structured result"
      : `failed with exit code ${result.exitCode ?? "unknown"}`;
  return createDysflowError(
    "VBA_MANAGER_FAILED",
    `${toolName} ${failureOrigin}: ${outputDetails.displayOutput}`,
    { details: outputDetails.details },
  );
}

const MODAL_WATCHER_DETAIL_KEYS = [
  "dialog",
  "currentTest",
  "action",
  "stallTimeoutMs",
  "targetPath",
  "originalUntouched",
  "restoredFromBackup",
  "backupPath",
  "backupFileName",
  "attempts",
  "lastIoError",
] as const;

function compileErrorContextFromRunnerResult(
  parsedOutput: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const component = stringValue(parsedOutput.component);
  const line = numberValue(parsedOutput.line);
  const column = numberValue(parsedOutput.column);
  const endLine = numberValue(parsedOutput.endLine);
  const endColumn = numberValue(parsedOutput.endColumn);
  const sourceLine = rawStringValue(parsedOutput.sourceLine);
  if (
    component === undefined &&
    line === undefined &&
    column === undefined &&
    endLine === undefined &&
    endColumn === undefined &&
    sourceLine === undefined
  ) {
    return undefined;
  }

  return {
    ...(component !== undefined ? { module: component, component } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endColumn !== undefined ? { endColumn } : {}),
    ...(sourceLine !== undefined ? { sourceLine } : {}),
  };
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function rawStringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function failureFromUnexpectedRunnerExit(
  toolName: string,
  result: VbaManagerExecutionResult,
  parseError: unknown,
  secrets: readonly string[],
) {
  const outputDetails = buildRunnerFailureOutputDetails(result, secrets);
  const parseDetails = describeParseError(parseError);
  return createDysflowError(
    "VBA_MANAGER_UNEXPECTED_EXIT",
    `${toolName} exited with code ${result.exitCode ?? "unknown"} before producing valid ${RESULT_MARKER.trim()} output. Output: ${outputDetails.displayOutput}`,
    {
      details: {
        ...outputDetails.details,
        parseError: parseDetails,
      },
    },
  );
}

function describeParseError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
    };
  }

  return {
    message: String(error),
  };
}

function buildRunnerFailureOutputDetails(
  result: VbaManagerExecutionResult,
  secrets: readonly string[],
): { displayOutput: string; details: Record<string, unknown> } {
  const stdout = sanitizeRunnerFailureStdout(result.stdout, secrets);
  const stderr = sanitizeSecrets(result.stderr, secrets);
  const displayOutput =
    stderr.trim().length > 0 ? stderr : stdout.trim().length > 0 ? stdout : "No output.";

  return {
    displayOutput,
    details: {
      exitCode: result.exitCode,
      stdout,
      stderr,
    },
  };
}

/**
 * Failure details preserve runner logs for diagnosis, but a structured result
 * can contain private comparison bodies used only at the classifier seam.
 * Sanitize every sentinel payload before it can reach an error message or
 * `error.details.stdout`; malformed private payloads fail closed to redaction.
 */
function sanitizeRunnerFailureStdout(stdout: string, secrets: readonly string[]): string {
  const sanitized = sanitizeSecrets(stdout, secrets);
  return sanitized
    .split("\n")
    .map((line) => {
      if (!line.startsWith(RESULT_MARKER)) return line;
      const rawPayload = line.slice(RESULT_MARKER.length).trim();
      try {
        const publicPayload = enrichVbaSyncVerboseDiagnostics(JSON.parse(rawPayload));
        return `${RESULT_MARKER}${JSON.stringify(publicPayload)}`;
      } catch {
        if (/"_(?:source|destination|binary|file)Text"\s*:/.test(rawPayload)) {
          return `${RESULT_MARKER}{"privateVerbosePayload":"redacted"}`;
        }
        return line;
      }
    })
    .join("\n");
}

async function readVbaManagerOperationMarker(
  operationFile: string,
): Promise<VbaManagerOperationMarker> {
  // A concurrent Windows writer can briefly deny sharing. Keep retries well
  // below the normal marker poll interval and still log an unrecovered error.
  for (const retryDelayMs of [20, 40, 0]) {
    try {
      const raw = await readFile(operationFile, "utf8");
      return parseVbaManagerOperationMarker(raw);
    } catch (err) {
      if (hasFileErrorCode(err, "ENOENT")) return {};
      if (retryDelayMs > 0 && hasFileErrorCode(err, "EBUSY")) {
        await delay(retryDelayMs);
        continue;
      }
      logSwallowedIoError("vba-sync-adapter:operation-marker-read", err);
      return {};
    }
  }
  return {};
}

function parseVbaManagerOperationMarker(raw: string): VbaManagerOperationMarker {
  try {
    // Issue #1990 — Windows PowerShell 5.1 writes `Set-Content -Encoding UTF8`
    // with a byte-order mark, which JSON.parse rejects. Unstripped, every
    // marker the packaged runner wrote parsed as empty and its PID was lost.
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown;
    if (!isRecord(parsed)) return {};
    const accessPid = typeof parsed.accessPid === "number" ? parsed.accessPid : undefined;
    const processStartTime = stringValue(parsed.processStartTime);
    return {
      operationId: stringValue(parsed.operationId),
      accessPid,
      processStartTime,
      progress: parsed.progress,
    };
  } catch (err) {
    logSwallowedIoError("vba-sync-adapter:operation-marker-parse", err);
    return {};
  }
}

/**
 * Issue #1990 — the latest per-test progress of one tracked run, and how many
 * finished tests were already reported to the caller's progress callback.
 */
class TrackedOperationProgress {
  latest: TestVbaProgress | undefined;
  observedOwner: { accessPid: number; processStartTime: string } | undefined;
  onTestChange: ((progress: TestVbaProgress) => void) | undefined;
  private notified = 0;

  constructor(private readonly options: MappedToolExecutionOptions | undefined) {}

  /** Record a marker's progress block; `true` when it differs from the last one. */
  observe(raw: unknown): boolean {
    const next = parseTestVbaProgress(raw, this.options?.testProcedureNames);
    if (next === undefined) return false;
    const previous = this.latest;
    this.latest = next;
    if (previous?.phase !== next.phase || previous?.completed !== next.completed) {
      this.onTestChange?.(next);
    }
    const onProgress = this.options?.onProgress;
    for (const notification of pendingTestVbaNotifications(next, this.notified)) {
      try {
        onProgress?.(notification.progress, notification.total, notification.message);
      } catch (err) {
        logSwallowedIoError("vba-sync-adapter:progress-callback", err);
      }
    }
    this.notified = Math.max(this.notified, next.results.length);
    return (
      previous === undefined ||
      previous.phase !== next.phase ||
      previous.completed !== next.completed ||
      previous.results.length !== next.results.length ||
      previous.currentTest !== next.currentTest
    );
  }
}

/** Bound a blocked test even if the worker never acknowledges cancellation. */
async function executeTestWithDeadline(
  executor: VbaManagerExecutor,
  request: VbaManagerExecutionRequest,
  progress: TrackedOperationProgress,
  stallTimeoutMs: number,
): Promise<VbaManagerExecutionResult & { stalledTest?: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const signal = request.signal
    ? AbortSignal.any([request.signal, controller.signal])
    : controller.signal;
  let stallTimer: NodeJS.Timeout | undefined;
  let runTimer: NodeJS.Timeout | undefined;
  let grace: NodeJS.Timeout | undefined;
  let termination: (VbaManagerExecutionResult & { stalledTest?: string }) | undefined;
  const fallback = new Promise<VbaManagerExecutionResult>((resolve) => {
    const expire = (stalledTest?: string) => {
      if (termination) return;
      const cancelled = request.signal?.aborted === true;
      const failure = {
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: Date.now() - started,
        timedOut: !cancelled,
        aborted: cancelled,
        ...(!cancelled && stalledTest ? { stalledTest } : {}),
      };
      termination = failure;
      // Give a cooperative worker a chance to close its pipes. Never let a
      // blocked executor own the only route to operation finalization.
      grace = setTimeout(() => resolve(failure), 750);
      controller.abort();
    };
    progress.onTestChange = (next) => {
      clearTimeout(stallTimer);
      const name = next.currentTest;
      if (next.phase === "running_tests" && name && !termination) {
        stallTimer = setTimeout(() => expire(name), stallTimeoutMs);
      }
    };
    runTimer = setTimeout(() => expire(), request.timeoutMs);
  });
  try {
    const result = await Promise.race([executor({ ...request, signal }), fallback]);
    return termination ?? result;
  } catch (error) {
    if (termination) return termination;
    throw error;
  } finally {
    clearTimeout(runTimer);
    clearTimeout(stallTimer);
    clearTimeout(grace);
    progress.onTestChange = undefined;
  }
}

/** Signal-0 probe: `true` unless the OS reports that no process has this PID. */
function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !(typeof err === "object" && err !== null && "code" in err && err.code === "ESRCH");
  }
}

function hasFileErrorCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

/**
 * Inline length above which `proceduresJson` is offloaded to a temp file passed
 * via `-ProceduresJsonFile` instead of inline `-ProceduresJson`. Windows caps a
 * process command line at ~32K chars; a full VBA test plan (one entry per test,
 * with args) easily blows past that once enough tests accumulate, and Node's
 * `spawn` then throws `ENAMETOOLONG` before MSACCESS.EXE ever starts. Offloading
 * keeps the command line bounded. Kept well below the OS limit so the rest of the
 * arguments (paths, flags) can never tip the total over.
 */
const PROCEDURES_JSON_INLINE_LIMIT = 8_000;

export const spawnVbaManager: VbaManagerExecutor = async (request) => {
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    request.scriptPath,
    "-Action",
    request.action,
    "-DestinationRoot",
    request.destinationRoot,
  ];
  if (request.accessPath) args.push("-AccessPath", request.accessPath);
  // Always forward moduleNames when the caller provided it, including an empty
  // array — that is the consumer-request contract: an explicit `moduleNames: []`
  // is a "no-op plan" (R4) and must NOT be silently expanded to import-all.
  // The script distinguishes "explicit empty" via $PSBoundParameters on
  // -ModuleNamesJson (bound with "[]") from "not provided" (parameter absent).
  if (request.moduleNamesProvided) {
    args.push("-ModuleNamesJson", JSON.stringify(request.moduleNames));
  }
  if (request.json) args.push("-Json");
  if (request.operationId !== undefined) args.push("-OperationId", request.operationId);
  if (request.operationFile !== undefined) args.push("-OperationFile", request.operationFile);

  let proceduresJsonFile: string | undefined;
  for (const [key, value] of Object.entries(request.extra)) {
    if (value === undefined) continue;
    // A large test plan would overflow the Windows command line (spawn
    // ENAMETOOLONG). Write it to a temp file the PS script reads via
    // -ProceduresJsonFile; cleaned up in the finally below.
    if (
      key === "proceduresJson" &&
      typeof value === "string" &&
      value.length > PROCEDURES_JSON_INLINE_LIMIT
    ) {
      proceduresJsonFile = join(tmpdir(), `dysflow-procedures-${randomUUID()}.json`);
      await writeFile(proceduresJsonFile, value, "utf8");
      args.push("-ProceduresJsonFile", proceduresJsonFile);
      continue;
    }
    const flag = `-${key.charAt(0).toUpperCase()}${key.slice(1)}`;
    // Booleans map to PowerShell [switch] params: emit the bare flag for true,
    // omit it entirely for false. Never "-Flag true", which a switch rejects.
    if (typeof value === "boolean") {
      if (value) {
        // issue #752 — rename the JSON key `verbose` to the PS switch
        // `-VerboseContract`. The script uses `-VerboseContract` because
        // [CmdletBinding()]$Verbose is the common Write-Verbose parameter
        // and reusing the name would collide with the Write-Verbose surface.
        args.push(key === "verbose" ? "-VerboseContract" : flag);
      }
      continue;
    }
    args.push(key === "verbose" ? "-VerboseContract" : flag, String(value));
  }

  // ---- ROUND-9 (#869) PATCH BOUNDARY ----
  // Symmetry target: executeMappedTool (vba-sync-adapter.ts:592-595). When a raw
  // executor caller passes `password` without `env` (e.g. runListVbaModules), derive
  // the child PowerShell env exactly the way executeMappedTool does, so
  // $env:ACCESS_VBA_PASSWORD reaches scripts/dysflow-vba-manager.ps1:259.
  // Variant 2 (password-in-args) was rejected; see proposal.md.
  const childEnv: Record<string, string | undefined> | undefined =
    request.password !== undefined && request.env === undefined
      ? {
          ACCESS_VBA_PASSWORD: request.password,
          DYSFLOW_ACCESS_PASSWORD: request.password,
        }
      : request.env;
  // ---- /ROUND-9 PATCH BOUNDARY ----
  try {
    return await spawnPowerShellProcess({
      command: POWERSHELL_EXE,
      args,
      timeoutMs: request.timeoutMs,
      cwd: request.cwd,
      env: childEnv,
      signal: request.signal,
    });
  } finally {
    if (proceduresJsonFile !== undefined) {
      await rm(proceduresJsonFile, { force: true }).catch(() => undefined);
    }
  }
};
