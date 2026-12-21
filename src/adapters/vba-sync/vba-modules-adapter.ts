import { copyFile, mkdtemp, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, parse, relative, resolve } from "node:path";
import packageJson from "../../../package.json" with { type: "json" };
import {
  createDysflowError,
  type Diagnostic,
  failureResult,
  type OperationMetadata,
  type OperationResult,
  successResult,
} from "../../core/contracts/index.js";
import { resolveIsDryRun } from "../../core/mapping/access-query-request-mapper.js";
import {
  recordPersistence,
  recordVerifyFail,
  recordVerifyOk,
} from "../../core/runtime/human-compile-state.js";
import {
  type ControlPropertyLookup,
  postprocessFormTxt,
} from "../../core/services/control-property-allow-list.js";
import { parseFormTxt } from "../../core/services/form-ir-service.js";
import {
  type PreparedBulkImport,
  prepareBulkImport,
} from "../../core/services/import-modules-bulk.js";
import { runListVbaModules } from "../../core/services/list-vba-modules-service.js";
import { resolveSyncSelection } from "../../core/services/sync-directory-selection.js";
import {
  cleanupOrphanedTransactionalCopies,
  type TransactionalWriteInput,
  transactionalWrite,
} from "../../core/services/transactional-write.js";
import {
  buildDeleteApplyResult,
  buildDeletePlanResult,
  buildImportPlanResult,
  type DeletePlanResult,
  deriveImportPlanClassificationTimeoutMs,
  type ImportPlanModuleClassification,
  type ImportPlanResult,
} from "../../core/services/vba-import-plan.js";
import {
  type ComparisonFileSystemEntry,
  type ComparisonFileSystemPort,
  compareSourceAgainstBinary,
} from "../../core/services/vba-source-comparison.js";
import {
  invalidateVerifyBase,
  type VerifyBaseStorePort,
} from "../../core/services/vba-verify-base.js";
import { verifyBaseWriteScope } from "../../core/services/vba-verify-base-recording.js";
import { stringValue, truthy } from "../../core/utils/index.js";
import {
  removeTemporaryDirectoryWithRetry,
  TemporaryDirectoryCleanupError,
} from "../../core/utils/temporary-directory-cleanup.js";
import { isWithinRuntime } from "../../shared/runtime-dir.js";
import {
  type ControlPropertyBatch,
  type ControlPropertyReader,
  NoopControlPropertyReader,
} from "./control-property-reader.js";
import {
  DESTINATION_ROOT_WRITE_TOOLS,
  type DestinationRootOrchestratorLike,
  withResolvedDestinationRoot,
} from "./destination-root-override.js";
import {
  collectFormCodeBehindDivergences,
  collectFormSourceDefects,
  type FormCodeBehindDivergence,
  type FormSourceDefect,
} from "./form-source-quality.js";
import { collectImportLintFindings, type ImportLintFinding } from "./import-lint-gate.js";
import { nodeTransactionalFileSystem } from "./node-transactional-file-system.js";
import { type SyncBinaryInput, stagedImportIncomplete } from "./sync-binary.js";
import { type DirectMapping, mapping, stringArray } from "./vba-sync-types.js";
import { FileVerifyBaseStore } from "./verify-base-file-store.js";

// ========================================================================
// #732 — compile-failure rollback types + constants REMOVED in v1.19.0
// (feat-759-no-compile): compile + rollbackOnCompileFail leave the public
// surface entirely, so the rollback helpers and the COMPILE_MAPPING constant
// are gone with them. Save-only persistence (acCmdSaveAllModules = 280) is
// the canonical mutation path per openspec/specs/vba-manager-actions/spec.md.
// ========================================================================

/** Issue #1863 — one-line description of a lint finding, marked new or inherited. */
function formatLintFinding(finding: ImportLintFinding): string {
  const status = finding.inherited ? "inherited" : "new";
  return `LINT_FINDING: ${finding.file}:${finding.line} [${finding.rule}] ${finding.severity} ${status}: ${finding.message}`;
}

/** Issue #1863 — an inherited finding as a success-result warning. */
function lintDiagnostic(finding: ImportLintFinding): Diagnostic {
  return {
    level: "warning",
    source: "import-lint",
    code: "LINT_INHERITED",
    path: finding.file,
    message: formatLintFinding(finding),
  };
}
// Issue #1866 item 3 — plan-side mapping from a verify_code classification to the
// action an import/export would take. Mirrors the recommendations verify_code emits.
const ACTIONABLE_PLAN_CLASSIFICATIONS: ReadonlySet<string> = new Set([
  "sourceNewer",
  "binaryNewer",
  "bothChanged",
]);
const PLAN_RECOMMENDATION_BY_CLASSIFICATION: Readonly<Record<string, string>> = {
  sourceNewer: "import_to_binary",
  binaryNewer: "export_to_src",
  bothChanged: "manual_merge",
  missingInBinary: "import_to_binary",
  missingInSource: "export_to_src",
};

const nodeComparisonFileSystem: ComparisonFileSystemPort = {
  mkdtemp: (prefix) => mkdtemp(prefix),
  readdir: (path) => readdir(path, { withFileTypes: true }),
  readFile: (path, encoding) => readFile(path, encoding),
  readFileBytes: async (path) => {
    const buf = await readFile(path);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  },
  rm: (path, options) => rm(path, options),
  tmpdir: () => tmpdir(),
  // Issue #1866 item 1 — verify_code exports from a disposable copy of the .accdb.
  copyFile: (src, dest) => copyFile(src, dest),
  // Issue #807 (Feature 2) — `exists` lets the bulk import walker probe
  // the sourceDir before recursion. Adding it on the runtime port keeps
  // the core walker free of direct filesystem imports (architectural
  // boundary at `test/architecture/core-boundary`).
  exists: async (path) =>
    await stat(path)
      .then(() => true)
      .catch(() => false),
};

// COMPILE_MAPPING was removed in v1.19.0 (feat-759-no-compile). The runtime
// no longer compiles after a mutation. Persistence is save-only via
// acCmdSaveAllModules (RunCommand 280).

const MODULE_MAPPINGS: Record<string, DirectMapping> = {
  export_modules: mapping(
    "Export",
    false,
    (input) => stringArray(input.moduleNames),
    // issue #752 — forward the opt-in verbose flag so the per-module export
    // result carries {source, destination, truncated, mismatchReason}.
    (input) => ({
      verbose: input.verbose === true,
      readOnly: input.readOnly === true ? true : undefined,
    }),
  ),
  export_all: mapping(
    "Export",
    false,
    (input) => {
      const filter = stringValue(input.filter);
      return filter === undefined ? [] : [filter];
    },
    (input) => ({
      verbose: input.verbose === true,
      readOnly: input.readOnly === true ? true : undefined,
    }),
  ),
  import_modules: mapping(
    "Import",
    false,
    (input) => stringArray(input.moduleNames),
    (input) => ({
      importMode: normalizeImportMode(stringValue(input.importMode)),
      // issue #752 — opt-in verbose flag for truncation detection.
      verbose: input.verbose === true,
    }),
  ),
  import_all: mapping(
    "Import",
    false,
    () => [],
    (input) => ({
      importMode: normalizeImportMode(stringValue(input.importMode)),
      // issue #752 — opt-in verbose flag for truncation detection.
      verbose: input.verbose === true,
    }),
  ),
  list_objects: mapping("List-Objects", true),
  exists: mapping("Exists", true, (input) => {
    const moduleName = stringValue(input.moduleName) || stringValue(input.name);
    return moduleName ? [moduleName] : [];
  }),
  fix_encoding: mapping(
    "Fix-Encoding",
    false,
    (input) => stringArray(input.moduleNames),
    (input) => ({ location: stringValue(input.location) }),
  ),
  delete_module: mapping(
    "Delete",
    true,
    (input) => {
      const moduleNames = stringArray(input.moduleNames);
      const moduleName = stringValue(input.moduleName);
      return moduleNames.length > 0 ? moduleNames : moduleName ? [moduleName] : [];
    },
    (input) => ({ force: input.force === true ? true : undefined }),
  ),
  compile_binary: mapping(
    "Compile-Binary",
    true,
    () => [],
    (input) => ({ readOnly: resolveIsDryRun(input) ? true : undefined }),
  ),
};

import type { DysflowConfig } from "../../core/config/dysflow-config.js";
import type { ResolvedDestinationRoot } from "../../core/config/execution-target.js";
import type { AccessOperationPreflightCleanupResult } from "../../core/operations/access-operation-preflight.js";
import type { VbaExecutionTarget } from "../../core/services/vba-source-comparison.js";
import type { VbaManagerExecutor } from "./vba-sync-adapter.js";

/** Dedicated staging directory created beside the binary for transactional writes. */
const TRANSACTIONAL_STAGING_DIR = ".dysflow-transactional";

export type VbaModulesExecutionTarget = VbaExecutionTarget &
  Pick<
    DysflowConfig,
    "accessDbPath" | "backendPath" | "projectRoot" | "projectId" | "configSource"
  >;

export interface VbaModulesOrchestrator {
  scriptPath: string;
  accessPassword?: string;
  cwd: string;
  /**
   * Issue #1169 — the configured `destinationRoot` (typically forwarded
   * from `VbaSyncAdapter.destinationRoot`). The helper uses this to tag
   * the `destinationRootSource` field as `"config"` when the resolved
   * value matches it. Optional for backward compatibility — when the
   * orchestrator has no configured `destinationRoot`, the helper falls
   * back to `"projectRoot"` / `"cwd"` / `"default"`.
   */
  destinationRoot?: string;
  env?: Record<string, string | undefined>;
  resolveExecutionTarget(
    params: Record<string, unknown>,
  ): Promise<OperationResult<VbaModulesExecutionTarget>>;
  validateStrictContext(
    params: Record<string, unknown>,
    target: VbaModulesExecutionTarget,
  ): OperationResult<undefined>;
  runPreflightCleanup(
    target: VbaModulesExecutionTarget,
  ): Promise<AccessOperationPreflightCleanupResult>;
  executor: VbaManagerExecutor;
  /**
   * Issue #1908 — runs one runner request as a tracked Access operation scoped
   * to `request.accessPath` (registered, visible to list_access_operations, its
   * Access PID reaped on timeout or failure). Optional: without it, callers fall
   * back to the untracked `executor`.
   */
  runTrackedVbaManager?(
    toolName: string,
    request: Parameters<VbaManagerExecutor>[0],
    target: VbaModulesExecutionTarget,
  ): ReturnType<VbaManagerExecutor>;
  executeMappedTool(
    toolName: string,
    params: Record<string, unknown>,
    mapping: DirectMapping,
    options?: {
      trackedAccessPath?: string;
      trackedProjectRoot?: string;
      stagedAccessPath?: string;
      signal?: AbortSignal;
    },
  ): Promise<OperationResult<unknown>>;
}

const MANAGED_CODE_EXTENSIONS = [".bas", ".cls"];

/**
 * Maps a disk file name to the VBA module name it represents, or null when the
 * file is not a managed source artifact. Forms/reports serialize as
 * `<name>.form.txt` / `<name>.report.txt`; code lives in `.bas` / `.cls`.
 * Keep this aligned with the export layout so orphan detection and pruning
 * agree on what counts as a managed file.
 */
function managedDiskModuleName(entryName: string): string | null {
  const lower = entryName.toLowerCase();
  if (lower.endsWith(".form.txt")) return entryName.slice(0, -".form.txt".length);
  if (lower.endsWith(".report.txt")) return entryName.slice(0, -".report.txt".length);
  if (MANAGED_CODE_EXTENSIONS.includes(extname(entryName).toLowerCase())) {
    return parse(entryName).name;
  }
  return null;
}

function managedSourceFile(
  entry: ComparisonFileSystemEntry,
): { entryName: string; moduleName: string } | null {
  if (!entry.isFile()) return null;
  const moduleName = managedDiskModuleName(entry.name);
  return moduleName === null ? null : { entryName: entry.name, moduleName };
}

/** Folders that hold managed source artifacts. Queries are intentionally excluded. */
function managedFolders(destinationRoot: ResolvedDestinationRoot): string[] {
  return [
    destinationRoot,
    resolve(destinationRoot, "modules"),
    resolve(destinationRoot, "classes"),
    resolve(destinationRoot, "forms"),
    resolve(destinationRoot, "reports"),
  ];
}

export function postprocessExportedFormText(
  formText: string,
  lookup: ControlPropertyLookup,
): string {
  return postprocessFormTxt(formText, lookup);
}

/**
 * Async wrapper around `postprocessFormTxt`. The pure seam takes a sync lookup;
 * the wired export pipeline owns an async `ControlPropertyReader`, so this
 * helper does a single async batch-read per (form, control) before handing
 * the resulting lookup map back to the sync post-processor.
 *
 * The post-processor's own round-trip invariant
 * (`serializeFormTxt(parseFormTxt(x)) === x` for clean forms) means the
 * default `NoopControlPropertyReader` produces byte-identical output to
 * raw SaveAsText — see `control-property-allow-list.ts:36`.
 */
async function postprocessFormTextWithReader(
  formText: string,
  formName: string,
  reader: ControlPropertyReader,
): Promise<string> {
  // Parse once to learn which (control, missingProperty) pairs need a value.
  // Then batch-read those pairs from the reader (parallel awaits) and feed a
  // sync lookup map into the pure sync post-processor — avoiding per-property
  // round-trips through the parser/serializer for empty lookups.
  const form = parseFormTxt(formText);

  type Pending = { controlName: string; missing: readonly string[] };
  const pendingByControl: Pending[] = [];
  const seen = new Set<string>();

  const visit = (node: import("../../core/models/form-ir.js").FormNode): void => {
    const entry = node.entries.find(
      (candidate) => candidate.kind === "scalar" && candidate.key === "Name",
    );
    const controlName =
      entry !== undefined && entry.kind === "scalar" ? extractControlName(entry.value) : undefined;
    if (controlName !== undefined && /^(ComboBox|ListBox)$/i.test(node.blockType)) {
      const missing: string[] = [];
      for (const propertyName of COMBOBOX_LISTBOX_NAMES) {
        const exists = node.entries.some(
          (candidate) => candidate.kind === "scalar" && candidate.key === propertyName,
        );
        if (!exists) missing.push(propertyName);
      }
      if (missing.length > 0) {
        const key = `${controlName}::${missing.join(",")}`;
        if (!seen.has(key)) {
          seen.add(key);
          pendingByControl.push({ controlName, missing });
        }
      }
    }
    for (const child of node.children) visit(child);
  };
  visit(form.root);

  const valueByControl = new Map<string, ControlPropertyBatch>();
  await Promise.all(
    pendingByControl.map(async ({ controlName, missing }) => {
      const batch = await reader.readProperties(formName, controlName, missing);
      valueByControl.set(controlName, batch);
    }),
  );

  const lookup: ControlPropertyLookup = (controlName, propertyName) => {
    const batch = valueByControl.get(controlName);
    if (batch === undefined) return undefined;
    return batch.get(propertyName);
  };

  return postprocessFormTxt(formText, lookup);
}

function extractControlName(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Return the first path that resolves to an existing file, or `undefined` if
 * none do. Used to locate an exported form file when the precise on-disk
 * convention (under `forms/` vs flat in `destinationRoot`) is not externally
 * knowable.
 */
async function firstExistingPath(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      const result = await stat(candidate);
      if (result.isFile()) return candidate;
    } catch {
      // Missing or unreadable — try the next candidate.
    }
  }
  return undefined;
}

const COMBOBOX_LISTBOX_NAMES: readonly string[] = [
  "BoundColumn",
  "ColumnCount",
  "ColumnHeads",
  "RowSource",
  "ColumnWidths",
  "Format",
  "StatusBarText",
  "ListRows",
  "ListWidth",
];

const CODE_BEHIND_DIVERGES_REMEDIATION =
  "Move the edit into the .cls (the single source of code), or re-run with acknowledgeCodeBehindWins:true to let the .cls win.";

/** Issue #1865 — one-line description of a code-behind divergence. */
function formatCodeBehindWarning(divergence: FormCodeBehindDivergence): string {
  const differences = divergence.firstDifferences.join(" | ");
  return `FORM_CODE_BEHIND_DIVERGES: ${divergence.file} has a CodeBehindForm copy that differs from ${divergence.clsFile} (${differences}). On import ${divergence.clsFile} wins and the copy edit is lost.`;
}

export class VbaModulesAdapter {
  private readonly verifyBaseStore: VerifyBaseStorePort;

  constructor(
    private readonly orchestrator: VbaModulesOrchestrator,
    private readonly fileSystem: ComparisonFileSystemPort = nodeComparisonFileSystem,
    private readonly controlPropertyReader: ControlPropertyReader = new NoopControlPropertyReader(),
    verifyBaseStore?: VerifyBaseStorePort,
    private readonly staged = false,
  ) {
    // Issue #1890 — last-synced base snapshot, local state under the project's
    // `.dysflow/runtime/verify-base/`.
    this.verifyBaseStore = verifyBaseStore ?? new FileVerifyBaseStore(orchestrator.cwd);
  }

  async resolveSyncDirectory(
    directory: string,
    input: SyncBinaryInput,
  ): Promise<OperationResult<{ names: string[]; destinationRoot: string }>> {
    const params = input.forward ?? {};
    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const strict = this.orchestrator.validateStrictContext(params, target.data);
    if (!strict.ok) return strict;
    const selection = await resolveSyncSelection(
      target.data.destinationRoot,
      resolve(this.orchestrator.cwd, directory),
      input,
      this.fileSystem,
    );
    if (!selection.ok) return selection;
    return successResult({ names: selection.data, destinationRoot: target.data.destinationRoot });
  }

  /**
   * Issue #975 — wrap a write-tool dispatch with the transactional copy /
   * atomic-rename contract. When `effectiveParams.transactional === true`:
   *
   *   1. The target is resolved (if not pre-resolved) and validated against
   *      the strict context.
   *   2. The original binary is copied to
   *      `<binaryDir>/.dysflow-transactional/<uuid>/<basename>`. Staging sits
   *      beside the binary because the commit is a rename(2), which cannot
   *      cross devices (EXDEV): a project on C: and a binary on D: or a
   *      network share must still commit.
   *   3. The actual mutation runs against the staging copy (the orchestrator
   *      receives `accessPath: stagingPath` in the forwarded params).
   *   4. On any failure (pre-flight, gate, post-write verify), the staging
   *      copy is deleted and the original is untouched.
   *   5. On success, a single `rename(2)` syscall atomically commits the
   *      staging copy back to the original path.
   *
   * When the flag is absent or `false`, this is a no-op pass-through to
   * `orchestrator.executeMappedTool(...)` — the legacy non-atomic path is
   * preserved exactly.
   *
   * The `preResolvedTarget` lets export_modules / export_all reuse the
   * target they already resolved for the exportPath + runtime-guard rails,
   * avoiding a redundant `resolveExecutionTarget` round-trip.
   */
  private async executeMappedToolTransactional(
    toolName: string,
    effectiveParams: Record<string, unknown>,
    mapping: DirectMapping,
    preResolvedTarget?: VbaModulesExecutionTarget,
  ): Promise<OperationResult<unknown>> {
    if (effectiveParams.transactional !== true) {
      return this.orchestrator.executeMappedTool(toolName, effectiveParams, mapping);
    }

    let target = preResolvedTarget;
    if (target === undefined) {
      const resolved = await this.orchestrator.resolveExecutionTarget(effectiveParams);
      if (!resolved.ok) return resolved;
      const strict = this.orchestrator.validateStrictContext(effectiveParams, resolved.data);
      if (!strict.ok) return strict;
      target = resolved.data;
    }

    const binaryPath = target.accessPath;
    if (binaryPath === undefined) {
      return failureResult(
        createDysflowError(
          "INVALID_INPUT",
          "transactional:true requires a resolved accessPath (binary path). Provide an explicit accessPath or ensure .dysflow/project.json is configured.",
        ),
      );
    }

    return this.withStage(target, binaryPath, {
      execute: async (stagingPath) =>
        this.orchestrator.executeMappedTool(
          toolName,
          { ...effectiveParams, accessPath: stagingPath },
          mapping,
          {
            trackedAccessPath: binaryPath,
            trackedProjectRoot:
              (target as { owningProjectRoot?: string }).owningProjectRoot ?? target.projectRoot,
          },
        ),
    });
  }

  /** One snapshot, including both comparisons. Nothing from a failed attempt
   * is published to the original database's comparison or persistence state. */
  async withStagedImports<T>(
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    run: (adapter: VbaModulesAdapter) => Promise<OperationResult<T>>,
  ): Promise<OperationResult<T>> {
    const started = Date.now();
    if (signal?.aborted)
      return failureResult(createDysflowError("VBA_MANAGER_ABORTED", "Import cancelled."));
    const resolved = await this.orchestrator.resolveExecutionTarget(params);
    if (!resolved.ok) return resolved;
    const target = resolved.data;
    const strict = this.orchestrator.validateStrictContext(params, target);
    if (!strict.ok) return strict;
    const binaryPath = target.accessPath;
    if (!binaryPath)
      return failureResult(
        createDysflowError("INVALID_INPUT", "Transactional import requires a resolved binary."),
      );
    const canonical = { accessPath: binaryPath, projectRoot: target.projectRoot };
    const updates: Array<() => Promise<void>> = [];
    let wrote = false;
    const deferred: VerifyBaseStorePort = {
      available: () => this.verifyBaseStore.available(canonical),
      list: () => this.verifyBaseStore.list(canonical),
      put: async (_, entry) => {
        if (wrote) updates.push(() => this.verifyBaseStore.put(canonical, entry));
      },
      invalidate: async (_, entry) => {
        updates.push(() => this.verifyBaseStore.invalidate(canonical, entry));
      },
    };
    const transaction = await this.withStage<OperationResult<T>>(target, binaryPath, {
      guardPublication: { signal },
      shouldPublish: () => wrote,
      execute: async (stagingPath) => {
        const owner = this.orchestrator;
        const staged = new VbaModulesAdapter(
          {
            ...owner,
            resolveExecutionTarget: async () =>
              successResult({ ...target, accessPath: stagingPath }),
            validateStrictContext: (p) => owner.validateStrictContext(p, target),
            runPreflightCleanup: () => owner.runPreflightCleanup(target),
            executeMappedTool: async (tool, p, mapping) => {
              if (tool !== "import_modules")
                return failureResult(
                  createDysflowError(
                    "INVALID_INPUT",
                    "Only imports can write to a staged sync binary.",
                  ),
                );
              if (signal?.aborted)
                return failureResult(
                  createDysflowError("VBA_MANAGER_ABORTED", "Import cancelled."),
                );
              wrote = true;
              return owner.executeMappedTool(tool, { ...p, accessPath: stagingPath }, mapping, {
                trackedAccessPath: binaryPath,
                stagedAccessPath: stagingPath,
                signal,
              });
            },
          },
          this.fileSystem,
          this.controlPropertyReader,
          deferred,
          true,
        );
        const inner = await run(staged);
        return inner.ok ? { ok: true, data: inner } : { ok: false, error: inner.error };
      },
    });
    if (!transaction.ok) return transaction;
    const result = transaction.data;
    if (!result.ok || !wrote) return result;
    result.durationMs = Date.now() - started;
    result.diagnostics.push(...transaction.diagnostics);
    if (transaction.metadata)
      result.metadata = mergeOperationMetadata(result.metadata, transaction.metadata);
    recordPersistence(binaryPath);
    for (const update of updates) {
      try {
        await update();
      } catch {
        result.diagnostics.push({
          level: "warning",
          source: "verify-base",
          message:
            "Binary committed; failed to update the comparison baseline. Re-run verify_code.",
        });
        break;
      }
    }
    return result;
  }

  private async withStage<T>(
    target: VbaModulesExecutionTarget,
    binaryPath: string,
    options: Pick<TransactionalWriteInput<T>, "execute" | "shouldPublish" | "guardPublication">,
  ): Promise<OperationResult<T>> {
    const stagingRoot = join(dirname(binaryPath), TRANSACTIONAL_STAGING_DIR);
    // Staging used to live under the project root; keep sweeping that
    // location so copies orphaned by older releases are still reclaimed.
    const projectRoot = target.projectRoot ?? target.destinationRoot ?? this.orchestrator.cwd;
    if (projectRoot !== undefined) {
      await cleanupOrphanedTransactionalCopies({
        fileSystem: nodeTransactionalFileSystem,
        stagingRoot: join(projectRoot, ".dysflow", "runtime", "transactional"),
      });
    }

    // Issue #975 — orphan sweep. A process killed mid-transaction (SIGKILL /
    // power loss) leaves the staging copy behind; clean it on the next
    // transactional call so stale `<uuid>/<name>.accdb` copies cannot leak.
    // Best-effort: a failure here surfaces as a warning diagnostic, never as
    // a hard failure of the write itself.
    await cleanupOrphanedTransactionalCopies({
      fileSystem: nodeTransactionalFileSystem,
      stagingRoot,
    });

    const txResult = await transactionalWrite<T>({
      fileSystem: nodeTransactionalFileSystem,
      stagingRoot,
      binaryPath,
      ...options,
    }).catch(() => undefined);
    // Remove the dedicated staging directory once it is empty, so no stray
    // folder is left beside the user's binary. rmdir refuses a non-empty
    // directory, so a concurrent transaction or a retained copy is safe.
    await rmdir(stagingRoot).catch(() => undefined);

    if (!txResult)
      return failureResult(
        createDysflowError(
          "TRANSACTIONAL_IO_ERROR",
          "Could not prepare the transaction. Check the original binary and permissions.",
        ),
      );
    if (!txResult.ok) {
      const retained =
        txResult.stagingPath &&
        (txResult.error.code === "TRANSACTIONAL_COMMIT_FAILED" ||
          txResult.error.code === "TRANSACTIONAL_ROLLBACK_FAILED");
      const error = retained
        ? {
            ...txResult.error,
            details: { ...txResult.error.details, stagingPath: txResult.stagingPath },
          }
        : txResult.error;
      return failureResult(error, {
        diagnostics: [
          {
            level: "info",
            source: "transactional",
            message: options.guardPublication
              ? `Transaction not published. Initial SHA-256: ${txResult.originalSha256}.`
              : `transactional rollback: original SHA-256 ${txResult.originalSha256} preserved.`,
          },
        ],
      });
    }

    return successResult(txResult.data, {
      diagnostics: txResult.cleanupPending
        ? [
            {
              level: "warning",
              source: "transactional",
              message: "Binary committed; staging directory cleanup is pending.",
            },
          ]
        : [],
      metadata: {
        transactional: {
          stagingPath: txResult.stagingPath,
          originalSha256: txResult.originalSha256,
        },
      },
    });
  }

  /**
   * Export from a disposable binary copy unless the caller explicitly opts
   * into the legacy side effect. Access may rewrite database metadata merely
   * by opening/exporting a project, so Quit(acQuitSaveNone) is not a sufficient
   * non-mutation guarantee for the original file.
   */
  private async executeExportWithBinaryIsolation(
    toolName: string,
    effectiveParams: Record<string, unknown>,
    mapping: DirectMapping,
    target: VbaModulesExecutionTarget | undefined,
  ): Promise<OperationResult<unknown>> {
    if (
      (toolName !== "export_modules" && toolName !== "export_all") ||
      effectiveParams.mutateBinary === true ||
      effectiveParams.transactional === true
    ) {
      const result = await this.executeMappedToolTransactional(
        toolName,
        effectiveParams,
        mapping,
        target,
      );
      if (!result.ok || (toolName !== "export_modules" && toolName !== "export_all")) return result;
      return {
        ...result,
        data: { ...(result.data as Record<string, unknown>), binaryMutated: true },
      };
    }

    const binaryPath = target?.accessPath ?? target?.accessDbPath;
    if (binaryPath === undefined) {
      const result = await this.orchestrator.executeMappedTool(toolName, effectiveParams, mapping);
      if (!result.ok) return result;
      return {
        ...result,
        data: { ...(result.data as Record<string, unknown>), binaryMutated: false },
      };
    }

    // Several port-level tests use a synthetic accessPath and a fake runner.
    // Preserve that seam: the real runner will report a missing database,
    // while a fake can still verify mapping behavior without disk fixtures.
    try {
      await stat(binaryPath);
    } catch {
      const result = await this.orchestrator.executeMappedTool(toolName, effectiveParams, mapping);
      if (!result.ok) return result;
      return {
        ...result,
        data: { ...(result.data as Record<string, unknown>), binaryMutated: false },
      };
    }

    const stagingDirectory = await mkdtemp(join(tmpdir(), "dysflow-export-"));
    const stagingPath = join(stagingDirectory, parse(binaryPath).base);
    let result: OperationResult<unknown> | undefined;
    let executionError: unknown;
    try {
      await copyFile(binaryPath, stagingPath);
      result = await this.orchestrator.executeMappedTool(
        toolName,
        { ...effectiveParams, accessPath: stagingPath, transactional: false },
        mapping,
      );
    } catch (error) {
      executionError = error;
    }
    try {
      await removeTemporaryDirectoryWithRetry(stagingDirectory, { remove: rm });
    } catch (error) {
      if (error instanceof TemporaryDirectoryCleanupError) {
        return failureResult(
          createDysflowError("TEMP_CLEANUP_FAILED", error.message, {
            retryable: true,
            details: { causeCode: error.causeCode, attempts: error.attempts },
          }),
        );
      }
      throw error;
    }
    if (executionError !== undefined) throw executionError;
    if (result === undefined) {
      return failureResult(
        createDysflowError(
          "TEMP_CLEANUP_FAILED",
          "The disposable export did not produce a result.",
        ),
      );
    }
    if (!result.ok) return result;
    return {
      ...result,
      data: { ...(result.data as Record<string, unknown>), binaryMutated: false },
    };
  }

  static handles(toolName: string): boolean {
    return (
      toolName === "export_modules" ||
      toolName === "export_all" ||
      toolName === "import_modules" ||
      toolName === "import_all" ||
      toolName === "list_objects" ||
      toolName === "list_vba_modules" ||
      toolName === "exists" ||
      toolName === "verify_code" ||
      toolName === "delete_module" ||
      toolName === "fix_encoding" ||
      toolName === "compile_binary" ||
      toolName === "vba_orphan_audit"
    );
  }

  /**
   * Issue #1863 — import_modules / import_all lint gate. A real import (not a
   * dry run) is refused when a module it would load has a NEW error-severity
   * finding. Inherited findings never block; they are returned as diagnostics
   * on a successful import.
   */
  async execute(
    toolName: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<OperationResult<unknown>> {
    // The staged adapter owns baseline updates for the individual names.
    // Do not invalidate the original for a rolled-back directory request.
    if (
      isDirectoryImport(toolName, params) &&
      params.transactional === true &&
      params.apply === true &&
      params.dryRun !== true &&
      !this.staged
    ) {
      return this.withStagedImports(params, signal, (adapter) =>
        adapter.runBulkImportByDirectory({ ...params, transactional: false }),
      );
    }
    const result = isDirectoryImport(toolName, params)
      ? await this.runBulkImportByDirectory(params)
      : await this.executeWithImportLint(toolName, params);
    if (
      toolName === "compile_binary" &&
      result.ok &&
      typeof result.data === "object" &&
      result.data !== null &&
      (result.data as Record<string, unknown>).compiled === true
    ) {
      const accessPath = await this.resolveAccessPathForRecording(params);
      if (accessPath !== undefined) recordVerifyOk(accessPath);
    }
    return this.invalidateVerifyBaseAfterWrite(toolName, params, result);
  }

  private async executeWithImportLint(
    toolName: string,
    params: Record<string, unknown>,
    directory?: PreparedBulkImport,
  ): Promise<OperationResult<unknown>> {
    const isImport = toolName === "import_all" || toolName === "import_modules";
    const dryRun = params.dryRun === true || params.apply === false;
    if (!isImport || dryRun) return this.executeCore(toolName, params, directory);

    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return this.executeCore(toolName, params, directory);
    const findings = await this.collectImportLint(toolName, params, target.data);
    const newErrors = findings.filter((f) => f.severity === "error" && !f.inherited);
    if (newErrors.length > 0) {
      const listing = newErrors.map(formatLintFinding).join(" | ");
      return failureResult(
        createDysflowError(
          "LINT_FINDINGS_ERROR",
          `Refused import: ${newErrors.length} new lint error(s) in the modules to import: ${listing}`,
          {
            details: { findings: newErrors },
            remediation:
              "Fix the new findings in the source and retry. Findings that the committed version already had are reported as warnings and do not block. Run the same call with apply:false to see every finding, marked new or inherited.",
          },
        ),
      );
    }

    const result = await this.executeCore(toolName, params, directory);
    const inherited = findings.filter((f) => f.inherited).map(lintDiagnostic);
    if (!result.ok || inherited.length === 0) return result;
    return { ...result, diagnostics: [...result.diagnostics, ...inherited] };
  }

  private async executeCore(
    toolName: string,
    params: Record<string, unknown>,
    directory?: PreparedBulkImport,
  ): Promise<OperationResult<unknown>> {
    if (toolName === "vba_orphan_audit") {
      return this.auditOrphans(params);
    }
    // Issue #807 (Feature 1) — list_vba_modules short-circuits to the dedicated
    // service. It never touches the runner dispatch / mapping table; the
    // runner is invoked by the service with a tailored request shape so the
    // PowerShell side stays narrowly responsible for one step (binary-side
    // enumeration + COM cleanup). The orchestrator's stricter types
    // (VbaModulesExecutionTarget) are sound cast targets: the service only
    // reads `accessPath` / `destinationRoot` / `timeoutMs`, the shape it
    // declares is a structural subset.
    if (toolName === "list_vba_modules") {
      const runTracked = this.orchestrator.runTrackedVbaManager?.bind(this.orchestrator);
      let resolvedTarget: VbaModulesExecutionTarget | undefined;
      const ctx: Parameters<typeof runListVbaModules>[1] = {
        scriptPath: this.orchestrator.scriptPath,
        accessPassword: this.orchestrator.accessPassword,
        resolveExecutionTarget: async (p: Record<string, unknown>) => {
          const resolved = await this.orchestrator.resolveExecutionTarget(p);
          if (resolved.ok) {
            resolvedTarget = resolved.data;
          }
          return resolved as unknown as Awaited<
            ReturnType<Parameters<typeof runListVbaModules>[1]["resolveExecutionTarget"]>
          >;
        },
        validateStrictContext: (p: Record<string, unknown>, t: never) =>
          // The orchestrator expects the wider `VbaModulesExecutionTarget`;
          // service declares a strict-subset and never touches `projectRoot`.
          // Cast at the seam only.
          this.orchestrator.validateStrictContext(
            p,
            t as unknown as Parameters<typeof this.orchestrator.validateStrictContext>[1],
          ) as unknown as ReturnType<
            Parameters<typeof runListVbaModules>[1]["validateStrictContext"]
          >,
        runPreflightCleanup: (t: never) =>
          this.orchestrator.runPreflightCleanup(
            t as unknown as Parameters<typeof this.orchestrator.runPreflightCleanup>[0],
          ) as unknown as ReturnType<
            Parameters<typeof runListVbaModules>[1]["runPreflightCleanup"]
          >,
        runVbaManager: (req) => {
          const runnerRequest = req as unknown as Parameters<VbaManagerExecutor>[0];
          const promise =
            runTracked !== undefined && resolvedTarget !== undefined
              ? runTracked("list_vba_modules", runnerRequest, resolvedTarget)
              : this.orchestrator.executor(runnerRequest);
          return promise as unknown as ReturnType<
            Parameters<typeof runListVbaModules>[1]["runVbaManager"]
          >;
        },
      };
      return runListVbaModules(params, ctx, this.fileSystem);
    }
    if (toolName === "verify_code") {
      // PR-1 (issue #762, v1.20.0) — record the verify_code round-trip into
      // the human-compile state cache. `actionableOk === true` means the
      // comparison surfaced no actionable differences → the user has
      // confirmed the binary state; anything else (failure envelope,
      // warnings, drift) is recorded as a failed verify (the reminder stays
      // visible).
      const verifyResult = await compareSourceAgainstBinary(
        params,
        this.getComparisonContext(),
        this.fileSystem,
      );
      if (verifyResult.ok && this.staged && verifyResult.data.warnings?.length) {
        return failureResult(
          createDysflowError(
            "TRANSACTIONAL_VERIFY_FAILED",
            "Incomplete staged comparison. Resolve verify_code warnings before retrying.",
          ),
        );
      }
      if (verifyResult.ok) {
        const accessPath = await this.resolveAccessPathForRecording(params);
        if (accessPath !== undefined) {
          if (verifyResult.data.actionableOk === true) {
            recordVerifyOk(accessPath);
          } else {
            recordVerifyFail(accessPath);
          }
        }
      }
      return verifyResult;
    }

    // Issue #785 (v2.1.1) — the dispatch seam (capa 1) is the SINGLE source
    // of truth for the policy-driven dryRun default. By the time the
    // adapter is invoked through the MCP dispatch boundary, the helper has
    // already injected `dryRun: false` for `routine-dev-write` tools in
    // `developer` mode (or `dryRun: true` for every other combination) —
    // caller intent is preserved. The adapter therefore only needs to
    // honor EXPLICIT dryRun / apply intent. Removing the implicit
    // "absence = plan" rule (`params.dryRun !== false`) enables the
    // developer loop to actually execute routine imports without each
    // caller having to thread `dryRun: false` through the pipeline.
    //
    // Pre-2.1.1 the line was `const dryRun = params.apply === true ? false :
    // params.dryRun !== false;`. Post-2.1.1 the truth table collapses to:
    //   - `dryRun === true`           → plan.
    //   - `dryRun === false`          → execute.
    //   - `apply === true`            → execute (commit signal; legacy contract).
    //   - absent (caller omitted both) → execute for the routine tools handled
    //     by this shared branch. The export family is normalized separately
    //     below and defaults to a no-write plan (#1250).
    const dryRun = params.dryRun === true || params.apply === false;
    if (dryRun && (toolName === "import_all" || toolName === "import_modules")) {
      return this.planImport(toolName, params, directory !== undefined);
    }
    // `dryRun && toolName === "delete_module"` handles dryRun:true or apply:false
    if (dryRun && toolName === "delete_module") {
      return this.planDelete(params);
    }
    if (toolName === "fix_encoding" && resolveIsDryRun(params)) {
      return this.planFixEncoding(params);
    }

    // An empty selection means no work, not the form gate's "all files" sentinel.
    if (directory?.names.length === 0) return directory.run();

    // Issue #958 — pre-import structural quality gate. Every planned
    // .form.txt / .report.txt must parse with the strict FormIR parser
    // BEFORE the runner (and Access) is spawned. Metadata-only legacy
    // defects pass through (the PS import path self-heals them); an
    // unparseable control tree fails closed with FORM_SOURCE_MALFORMED
    // so a broken source can never half-load into the binary.
    if (toolName === "import_all" || toolName === "import_modules") {
      const gate = await this.gateImportFormSources(toolName, params);
      if (!gate.ok) return gate;
      // Issue #1865 — a code-behind edit made only in the .form.txt copy would
      // be overwritten by the .cls. Refuse unless the caller acknowledges it.
      if (params.acknowledgeCodeBehindWins !== true) {
        const divergences = await this.gateCodeBehindDivergences(toolName, params);
        if (!divergences.ok) return divergences;
      }
    }

    if (directory) return this.executePreparedDirectory(directory);

    // Issue #757 (C1) — `diff:true` is the legacy no-write alias for the
    // export_ family. Pre-#757 the adapter refused it outright via
    // `DIFF_MODE_REQUIRES_VERIFY_CODE` (#802). Post-#757 the rejection is
    // REMOVED — `diff:true` is honored as a no-write mapping (the runner
    // receives `readOnly:true`) and the response carries
    // `metadata.deprecated = { flag: "diff", since: "<runtime>", use: "apply" }`
    // so an AI consumer can migrate without a manual source-tree audit.
    //
    // `apply:true` overrides `diff:true` (apply wins). Issue #1250 makes
    // omission plan-only: consent to export must be explicit. The flag
    // routing happens BEFORE the mapping lookup / exportPath guard / target
    // resolution so this branch never touches the orchestrator.
    //
    // Issue #1055: `apply:false` or `dryRun:true` on export_modules / export_all
    // routes as no-write (readOnly:true) unless apply:true is also present.
    let effectiveExportReadOnly: boolean | undefined;
    let deprecationNotice: { metadata: OperationMetadata; diagnostic: Diagnostic } | undefined;
    if (toolName === "export_all" || toolName === "export_modules") {
      effectiveExportReadOnly = resolveIsDryRun(params);
    }
    const isExportWithDeprecationAlias =
      (toolName === "export_all" || toolName === "export_modules") && params.diff === true;
    if (isExportWithDeprecationAlias) {
      const runtimeVersion = readRuntimeVersionSafe();
      deprecationNotice = {
        metadata: {
          deprecated: {
            flag: "diff",
            since: runtimeVersion,
            use: "apply",
          },
        },
        diagnostic: {
          level: "warning",
          source: "export-deprecation",
          message: `${toolName}(diff:true) is deprecated since ${runtimeVersion}; pass apply:true to commit or apply:false / omitted for the historical no-write semantics (see #757 C1).`,
        },
      };
      if (params.apply !== true) {
        // No apply:true override — route as the legacy no-write mapping
        // (readOnly:true). apply:true wins otherwise (see below).
        effectiveExportReadOnly = true;
      }
      // When apply:true IS also present, we keep the deprecation notice
      // for the consumer's migration log but DO NOT inject readOnly —
      // apply:true is the explicit commit signal.
    }

    const mapping = MODULE_MAPPINGS[toolName];
    if (mapping === undefined) {
      return failureResult(
        createDysflowError(
          "TOOL_NOT_IMPLEMENTED",
          `Tool ${toolName} not supported by VbaModulesAdapter.`,
        ),
      );
    }

    // For export_modules/export_all: exportPath overrides destinationRoot so the export goes to
    // the caller-specified directory instead of the project's default src/ folder (issue #185).
    // Guardrail (#574): an exportPath that points inside the dysflow production runtime would
    // overwrite installed code under AGENTS.md hard rule. Refuse BEFORE invoking the runner.
    const exportPath = stringValue(params.exportPath);
    if (
      (toolName === "export_modules" || toolName === "export_all") &&
      exportPath !== undefined &&
      isWithinRuntime(
        exportPath,
        this.orchestrator.env ?? (process.env as Record<string, string | undefined>),
      )
    ) {
      return failureResult(
        createDysflowError(
          "INVALID_INPUT",
          `Refusing to export to exportPath '${exportPath}' inside the dysflow production runtime. Point exportPath at your project, not the installed runtime.`,
        ),
      );
    }
    const effectiveParams =
      (toolName === "export_modules" || toolName === "export_all") && exportPath !== undefined
        ? { ...params, destinationRoot: exportPath }
        : params;

    // F1 (#619): after the explicit-exportPath guard, resolve the target and refuse
    // if destinationRoot (from project config, context defaults, or a caller override)
    // falls inside the dysflow production runtime. The runner MUST NOT be invoked
    // when the resolved target is unsafe; mirror vba-execution-adapter.ts:160-175.
    //
    // #644 — runtime-guard regression fix: when the user has supplied an explicit
    // exportPath, the exportPath guard above has ALREADY validated the user's intent.
    // The orchestrator's resolved destinationRoot is then irrelevant for the
    // destinationRoot guard, because the runner receives `effectiveParams` with
    // `destinationRoot: exportPath` (see lines above). Trusting the user's explicit
    // override is the correct contract; without this guard, the user's safe export
    // path would be silently shadowed by whatever the orchestrator resolves
    // (misconfigured project config, MCP context defaults, etc.), breaking the
    // `exportPath` override path documented in #185.
    let resolvedExportTarget: OperationResult<VbaModulesExecutionTarget> | undefined;
    if (toolName === "export_modules" || toolName === "export_all") {
      const target = await this.orchestrator.resolveExecutionTarget(effectiveParams);
      if (!target.ok) return target;
      resolvedExportTarget = target;
      if (
        exportPath === undefined &&
        isWithinRuntime(
          target.data.destinationRoot,
          this.orchestrator.env ?? (process.env as Record<string, string | undefined>),
        )
      ) {
        return failureResult(
          createDysflowError(
            "INVALID_INPUT",
            `Refusing to export to destinationRoot '${target.data.destinationRoot}' inside the dysflow production runtime. Point destinationRoot at your project, not the installed runtime.`,
          ),
        );
      }
    }

    if (
      toolName === "export_all" &&
      truthy(params.prune) &&
      stringValue(params.filter) !== undefined
    ) {
      return failureResult(
        createDysflowError(
          "INVALID_INPUT",
          "export_all prune is incompatible with filter: a filtered export only lists the matching modules, so pruning would delete every other on-disk file. Run an unfiltered export_all to prune.",
        ),
      );
    }

    if (
      (toolName === "export_modules" || toolName === "export_all") &&
      effectiveExportReadOnly === true &&
      params.diff !== true
    ) {
      return successResult({
        operation: toolName,
        mode: "plan",
        exportedPaths: [],
        dryRun: true,
        willExecute: false,
        willModifyAccess: false,
        willModifyFilesystem: false,
        destinationRoot: resolvedExportTarget?.ok
          ? resolvedExportTarget.data.destinationRoot
          : stringValue(effectiveParams.destinationRoot),
        ...(toolName === "export_modules"
          ? { moduleNames: stringArray(params.moduleNames) }
          : { filter: stringValue(params.filter) }),
        ...(toolName === "export_all" && truthy(params.prune)
          ? { prune: { applied: false, reason: "preview", deleted: [] } }
          : {}),
      });
    }

    if (toolName === "export_all" && truthy(params.prune)) {
      return this.exportAllWithPrune(effectiveParams, resolvedExportTarget);
    }

    const importPruneResult =
      toolName === "import_all" && truthy(params.prune)
        ? await this.pruneBinaryModulesAbsentFromSource(effectiveParams)
        : successResult({ applied: false, deleted: [] as string[] });
    if (!importPruneResult.ok) return importPruneResult;

    let importResult = await this.executeExportWithBinaryIsolation(
      toolName,
      effectiveExportReadOnly === true ? { ...effectiveParams, readOnly: true } : effectiveParams,
      mapping,
      resolvedExportTarget?.ok ? resolvedExportTarget.data : undefined,
    );
    if (!importResult.ok) return importResult;

    // Issue #1920 — shape the applied delete into its contract envelope; the
    // raw runner payload varies with the batch size.
    if (toolName === "delete_module") {
      importResult = {
        ...importResult,
        data: buildDeleteApplyResult(importResult.data, mapping.moduleNames(effectiveParams)),
      };
    }

    // REQ-003 (issue #1053) — wire the curated ComboBox/ListBox control-property
    // allow-list into the export pipeline. After Access writes each `.form.txt`
    // (its raw SaveAsText output), re-read the file, run `postprocessFormTxt`
    // with the injected reader's batched value lookups, and overwrite with
    // the post-processed text. With the default `NoopControlPropertyReader`
    // this is observationally a no-op (the sync post-processor's round-trip
    // invariant keeps the file byte-identical) — see
    // `control-property-allow-list.ts:36`. Failure to read or rewrite a
    // single form is contained: post-process errors on one form never
    // abort the whole export, so a partial SaveAsText result remains on disk.
    if (toolName === "export_all" || toolName === "export_modules") {
      const postProcResult = await this.applyControlPropertyPostprocess(
        importResult,
        resolvedExportTarget?.ok ? resolvedExportTarget.data : undefined,
        effectiveParams,
      );
      if (postProcResult.ok) {
        // Mutate the data envelope in place so the deprecation-notice
        // merge downstream still observes the full export shape.
        importResult = {
          ...importResult,
          data: {
            ...(importResult.data as Record<string, unknown>),
            postprocess: postProcResult.summary,
          },
        };
      } else {
        // A post-process failure must NEVER mask the successful export.
        // Surface it as a warning diagnostic instead and continue.
        const existingDiagnostics = Array.isArray(importResult.diagnostics)
          ? importResult.diagnostics
          : [];
        importResult = {
          ...importResult,
          diagnostics: [
            ...existingDiagnostics,
            {
              level: "warning",
              source: "export-all-postprocess",
              message: `control-property postprocess skipped: ${postProcResult.error}`,
            },
          ],
        };
      }
    }

    // PR-1 (issue #762, v1.20.0) — record the save-only persistence into the
    // human-compile state cache so `get_capabilities` and the result
    // reminder surface know there is something for the human to compile.
    // Only recorded for the tools that actually mutate the binary (import_*
    // and delete_module) — verify_code, export_*, and read-only tools do not
    // trigger this hook.
    if (
      toolName === "import_modules" ||
      toolName === "import_all" ||
      toolName === "delete_module"
    ) {
      const accessPath = await this.resolveAccessPathForRecording(effectiveParams);
      if (accessPath !== undefined) {
        recordPersistence(accessPath);
      }
    }

    const resultWithPrune: OperationResult<unknown> =
      importResult.ok && toolName === "import_all" && truthy(params.prune)
        ? {
            ...importResult,
            data: {
              ...(importResult.data as Record<string, unknown>),
              prune: importPruneResult.data,
            },
          }
        : importResult;

    // Issue #757 (C1) — propagate the export_* deprecation notice onto
    // the outbound envelope. Two surfaces, both stable:
    //   - `metadata.deprecated` for AI consumers (programmatic branch).
    //   - `diagnostics[*]` (level:"warning") for log-grep + legacy
    //     readers.
    let result: OperationResult<unknown> = resultWithPrune;
    if (deprecationNotice !== undefined) {
      // Cast to widen the discriminated union to the shared shape so
      // both branches can spread `diagnostics` + `metadata` without
      // TypeScript collapsing the let-binding to `never` after the
      // `result.ok` narrowing.
      const stamped: OperationResult<unknown> = {
        ...(result as OperationResult<unknown>),
        diagnostics: [...result.diagnostics, deprecationNotice.diagnostic],
        metadata: mergeOperationMetadata(result.metadata, deprecationNotice.metadata),
      };
      result = stamped;
    }

    // Issue #1169 — stamp the success envelope with the EFFECTIVE
    // destinationRoot + provenance tag. The orchestrator already
    // honors `params.destinationRoot` as a precedence-1 override; the
    // helper just classifies the resolved value so a consumer can audit
    // the path without re-running `resolveExecutionTarget`. Restricted
    // to write-class tools only (read-class tools like `list_objects`,
    // `verify_code`, `exists`, etc. must keep their exact prior
    // envelope shape — the contract only commits to the destinationRoot
    // surface on writes).
    if (DESTINATION_ROOT_WRITE_TOOLS.has(toolName)) {
      return withResolvedDestinationRoot(
        result,
        effectiveParams,
        this.orchestrator satisfies DestinationRootOrchestratorLike,
      );
    }
    return result;
  }

  /**
   * REQ-003 (issue #1053) — wire the curated ComboBox/ListBox control-property
   * allow-list into the export pipeline. After the orchestrator returns a
   * successful `export_all` / `export_modules` result with its `exported`
   * module-name list, walk the resolved `destinationRoot/forms/` folder for
   * each form name in `exported`, run `postprocessFormTxt` with the injected
   * `ControlPropertyReader`, and overwrite the on-disk `.form.txt` file with
   * the post-processed text.
   *
   * Failure isolation: a read/parse/rewrite error on a single form is caught
   * and recorded in the summary; it never aborts the export or rewinds the
   * other forms. Errors that prevent the whole pipeline from running at all
   * (e.g. destinationRoot missing, `exported` not an array) yield `ok: false`
   * with a recoverable shape that the caller converts to a warning diagnostic.
   */
  private async applyControlPropertyPostprocess(
    importResult: OperationResult<unknown>,
    preResolvedTarget: VbaModulesExecutionTarget | undefined,
    effectiveParams: Record<string, unknown>,
  ): Promise<
    | {
        ok: true;
        summary: {
          formsScanned: number;
          formsRewritten: number;
          errors: Array<{ formName: string; message: string }>;
        };
      }
    | { ok: false; error: string }
  > {
    if (!importResult.ok) {
      return { ok: true, summary: { formsScanned: 0, formsRewritten: 0, errors: [] } };
    }
    const data = (importResult.data ?? {}) as Record<string, unknown>;
    if (!Array.isArray(data.exported)) {
      // Pre-#689 contract — the runtime returns an array of exported names;
      // absent or non-array means the export payload was malformed/truncated.
      // Skip postprocess in that case rather than risk scanning the wrong tree.
      return {
        ok: false,
        error: "exported list missing or invalid; skipping control-property postprocess.",
      };
    }
    if (this.controlPropertyReader === undefined) {
      // Defensive: a missing reader keeps the noop contract (legacy callers
      // that bypassed the new constructor default still observe byte-identical
      // output rather than a no-op skip that nobody would notice).
      return {
        ok: true,
        summary: { formsScanned: 0, formsRewritten: 0, errors: [] },
      };
    }
    const target =
      preResolvedTarget ??
      (await this.orchestrator
        .resolveExecutionTarget(effectiveParams)
        .then((res) => (res.ok ? res.data : undefined)));
    if (target === undefined) {
      return {
        ok: false,
        error: "could not resolve destinationRoot for control-property postprocess; skipping.",
      };
    }
    const destinationRoot = target.destinationRoot;
    if (typeof destinationRoot !== "string" || destinationRoot.length === 0) {
      return {
        ok: false,
        error: "destinationRoot is empty; cannot locate exported forms on disk.",
      };
    }

    const formsScanned: string[] = [];
    const formsRewritten: string[] = [];
    const errors: Array<{ formName: string; message: string }> = [];

    for (const exportedName of data.exported as unknown[]) {
      if (typeof exportedName !== "string" || exportedName.length === 0) continue;
      // Only `.form.txt` files participate — reports and code modules are
      // outside the ComboBox/ListBox allow-list scope.
      const candidates = [
        join(destinationRoot, "forms", `${exportedName}.form.txt`),
        join(destinationRoot, `${exportedName}.form.txt`),
      ];
      const formPath = await firstExistingPath(candidates);
      if (formPath === undefined) {
        // No `.form.txt` for this exported name — likely a code module or
        // report. The postprocessor scope is forms only, so this is a no-op.
        continue;
      }
      let rawText: string;
      try {
        rawText = await readFile(formPath, "utf8");
      } catch (error) {
        errors.push({
          formName: exportedName,
          message: `read failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      let postprocessed: string;
      try {
        postprocessed = await postprocessFormTextWithReader(
          rawText,
          exportedName,
          this.controlPropertyReader,
        );
      } catch (error) {
        errors.push({
          formName: exportedName,
          message: `postprocess failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      if (postprocessed !== rawText) {
        try {
          await writeFile(formPath, postprocessed, "utf8");
          formsRewritten.push(exportedName);
        } catch (error) {
          errors.push({
            formName: exportedName,
            message: `write failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
      }
      formsScanned.push(exportedName);
    }

    return {
      ok: true,
      summary: {
        formsScanned: formsScanned.length,
        formsRewritten: formsRewritten.length,
        errors,
      },
    };
  }

  private async pruneBinaryModulesAbsentFromSource(
    params: Record<string, unknown>,
  ): Promise<OperationResult<{ applied: boolean; deleted: string[] }>> {
    const listMapping = MODULE_MAPPINGS.list_objects;
    const deleteMapping = MODULE_MAPPINGS.delete_module;
    if (!listMapping || !deleteMapping) {
      return failureResult(createDysflowError("MAPPING_ERROR", "Missing VBA module mapping."));
    }

    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;

    const sourceRootStatus = await stat(target.data.destinationRoot)
      .then((stats) => (stats.isDirectory() ? "directory" : "not-directory"))
      .catch(() => "missing");
    if (sourceRootStatus !== "directory") {
      return failureResult(
        createDysflowError(
          "IMPORT_PRUNE_SOURCE_UNSAFE",
          `Refusing import_all prune because destinationRoot is not a readable source directory: ${target.data.destinationRoot}`,
          { details: { destinationRoot: target.data.destinationRoot, reason: sourceRootStatus } },
        ),
      );
    }

    const sourceDiscovery = await discoverManagedSource(
      target.data.destinationRoot,
      this.fileSystem,
      {
        failOnRootReadError: true,
        failOnManagedFolderReadError: true,
      },
    );
    if (!sourceDiscovery.ok) {
      return failureResult(
        createDysflowError(
          "IMPORT_PRUNE_SOURCE_UNSAFE",
          `Refusing import_all prune because source discovery failed: ${sourceDiscovery.error.message}`,
          { details: { destinationRoot: target.data.destinationRoot } },
        ),
      );
    }
    if (sourceDiscovery.data.modules.length === 0) {
      return failureResult(
        createDysflowError(
          "IMPORT_PRUNE_SOURCE_UNSAFE",
          `Refusing import_all prune because destinationRoot contains no managed VBA source files: ${target.data.destinationRoot}`,
          { details: { destinationRoot: target.data.destinationRoot } },
        ),
      );
    }

    const sourceModules = new Set(
      sourceDiscovery.data.protectedNames.map((name) => name.toLowerCase()),
    );
    const listResult = await this.orchestrator.executeMappedTool(
      "list_objects",
      params,
      listMapping,
    );
    if (!listResult.ok) return listResult;

    const binaryModules = listObjectModuleNames(listResult.data);
    const deleteNames = binaryModules.filter((name) => !sourceModules.has(name.toLowerCase()));
    if (deleteNames.length === 0) return successResult({ applied: true, deleted: [] });

    const deleteResult = await this.orchestrator.executeMappedTool(
      "delete_module",
      { ...params, moduleNames: deleteNames, force: true },
      deleteMapping,
    );
    if (!deleteResult.ok) return deleteResult;

    return successResult({ applied: true, deleted: deleteNames });
  }

  /**
   * Runs export_all, then deletes managed source files whose object no longer
   * exists in the binary, so `src` mirrors the live project.
   *
   * Safety invariant: pruning NEVER runs after a non-clean export. If any module
   * failed to serialize (e.g. a form open in design view), it is still live in
   * the binary, so deleting its file would destroy real source. In that case the
   * prune is skipped and reported, never silently applied. The export result's
   * `exported` list is the single source of truth for what must survive; queries
   * are never pruned.
   */
  private async exportAllWithPrune(
    params: Record<string, unknown>,
    preResolvedTarget?: OperationResult<VbaModulesExecutionTarget>,
  ): Promise<OperationResult<unknown>> {
    const mapping = MODULE_MAPPINGS.export_all;
    if (!mapping) {
      return failureResult(createDysflowError("MAPPING_ERROR", "Missing export_all mapping."));
    }
    const exportResult = await this.orchestrator.executeMappedTool(
      "export_all",
      { ...params, readOnly: true },
      mapping,
    );
    if (!exportResult.ok) return exportResult;

    const data = (exportResult.data ?? {}) as Record<string, unknown>;
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    const meta = { diagnostics: exportResult.diagnostics, durationMs: exportResult.durationMs };

    // A preview still performs the read-only export inventory, but it must not
    // postprocess or prune source files. `apply:true` remains the explicit
    // commit override when callers also supply a preview flag.
    if (params.apply !== true && (params.apply === false || params.dryRun === true)) {
      return successResult(
        {
          ...data,
          postprocess: undefined,
          prune: { applied: false, reason: "preview", deleted: [] },
        },
        meta,
      );
    }

    // REQ-003 (issue #1053) — wire the curated ComboBox/ListBox allow-list
    // BEFORE prune runs. The post-process overwrites the same `.form.txt`
    // files that prune later inspects for keepsets, so the order matters:
    // postprocess first (preserves the on-disk form content with curated
    // defaults), then prune (removes orphans). With the default
    // `NoopControlPropertyReader` the postprocess is observationally a
    // no-op (round-trip identity for clean forms), so this is backward-
    // compatible at the public envelope level.
    const postProc = await this.applyControlPropertyPostprocess(
      exportResult,
      preResolvedTarget?.ok ? preResolvedTarget.data : undefined,
      params,
    );
    const exportResultWithPostprocess: OperationResult<unknown> = (() => {
      if (!postProc.ok) {
        // Wire a warning diagnostic instead of failing closed — the prune
        // path below still needs the same shape.
        const existing: Diagnostic[] = Array.isArray(exportResult.diagnostics)
          ? [...exportResult.diagnostics]
          : [];
        return {
          ...exportResult,
          diagnostics: [
            ...existing,
            {
              level: "warning",
              source: "export-all-postprocess",
              message: `control-property postprocess skipped: ${postProc.error}`,
            },
          ],
        };
      }
      return exportResult;
    })();

    if (warnings.length > 0) {
      return successResult(
        {
          ...data,
          postprocess: postProc.ok ? postProc.summary : undefined,
          prune: { applied: false, reason: "export-had-warnings", deleted: [] },
        },
        { ...meta, diagnostics: exportResultWithPostprocess.diagnostics },
      );
    }

    // When the caller has already resolved and pre-validated the target (the F1 top-level
    // guard at the execute() entry), reuse it. Otherwise fall back to resolving here so
    // existing internal callers still work. The post-resolution guard below remains as
    // defense-in-depth in case a future refactor bypasses the top-level guard.
    const target = preResolvedTarget ?? (await this.orchestrator.resolveExecutionTarget(params));
    if (!target.ok) return target;
    const destinationRoot = target.data.destinationRoot;

    // Guardrail (#574): export_all prune deletes managed source files under destinationRoot.
    // Refuse if the resolved destinationRoot is inside the dysflow production runtime,
    // BEFORE the rm loop runs.
    if (
      isWithinRuntime(
        destinationRoot,
        this.orchestrator.env ?? (process.env as Record<string, string | undefined>),
      )
    ) {
      return failureResult(
        createDysflowError(
          "INVALID_INPUT",
          `Refusing to run export_all prune inside the dysflow production runtime (destinationRoot='${destinationRoot}'). Point destinationRoot at your project, not the installed runtime.`,
        ),
      );
    }

    // Guardrail: `exported` must be a trustworthy, explicit array. A missing or non-array
    // value can mean the export payload was malformed or truncated — treating it as `[]`
    // would delete every managed source file, which is catastrophic and non-recoverable.
    // Instead, skip the prune with a stable reason so the caller can investigate.
    if (
      !Array.isArray(data.exported) ||
      data.exported.some((name) => typeof name !== "string" || name.trim().length === 0)
    ) {
      return successResult(
        {
          ...data,
          postprocess: postProc.ok ? postProc.summary : undefined,
          prune: { applied: false, reason: "exported-missing-or-invalid", deleted: [] },
        },
        { ...meta, diagnostics: exportResultWithPostprocess.diagnostics },
      );
    }

    const exported = data.exported;
    const keep = new Set(exported.map((name) => name.toLowerCase()));

    const deleted: string[] = [];
    const failed: { path: string; message: string }[] = [];
    for (const folder of managedFolders(destinationRoot)) {
      let entries: readonly ComparisonFileSystemEntry[];
      try {
        entries = await this.fileSystem.readdir(folder);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const sourceFile = managedSourceFile(entry);
        if (sourceFile === null || keep.has(sourceFile.moduleName.toLowerCase())) continue;
        const { entryName } = sourceFile;
        const fullPath = resolve(folder, entryName);
        // #1573 — a locked file (Access or an editor holding a handle) rejects with
        // EPERM/EBUSY on Windows; `force: true` suppresses only ENOENT. Letting that
        // escape aborted the sweep and discarded `deleted` with the stack unwind,
        // leaving no audit record of an irreversible action. Record and continue so
        // the envelope always reports what was removed and what resisted.
        try {
          await this.fileSystem.rm(fullPath, { recursive: false, force: true });
          deleted.push(fullPath);
        } catch (error) {
          failed.push({
            path: fullPath,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return successResult(
      {
        ...data,
        postprocess: postProc.ok ? postProc.summary : undefined,
        prune: { applied: true, deleted, failed },
      },
      { ...meta, diagnostics: exportResultWithPostprocess.diagnostics },
    );
  }

  async auditOrphans(params: Record<string, unknown>): Promise<OperationResult<unknown>> {
    const mapping = MODULE_MAPPINGS.list_objects;
    if (!mapping) {
      return failureResult(createDysflowError("MAPPING_ERROR", "Missing list_objects mapping."));
    }
    const listResult = await this.orchestrator.executeMappedTool("list_objects", params, mapping);
    if (!listResult.ok) return listResult;

    // Narrow shape of the `list_objects` result: each category is a list of
    // VBE component names. Fields are optional — an older runtime may omit a
    // category entirely, so every access falls back to an empty list.
    type VbeObjectList = {
      modules?: readonly string[];
      classes?: readonly string[];
      forms?: readonly string[];
      reports?: readonly string[];
      documentModules?: readonly string[];
    };
    const vbeData = listResult.data as VbeObjectList | null;
    const vbeModules = vbeData?.modules || [];
    const vbeClasses = vbeData?.classes || [];
    const vbeForms = vbeData?.forms || [];
    const vbeReports = vbeData?.reports || [];
    const vbeDocumentModules = vbeData?.documentModules || [];

    const vbeAll = new Set<string>([
      ...vbeModules,
      ...vbeClasses,
      ...vbeForms,
      ...vbeReports,
      ...vbeDocumentModules,
    ]);

    const targetResult = await this.orchestrator.resolveExecutionTarget(params);
    if (!targetResult.ok) return targetResult;
    const destinationRoot = targetResult.data.destinationRoot;

    // VBA identifiers are case-insensitive and the VBE re-cases module names on
    // import, so a disk file "myform.bas" and a VBE name "MyForm" are the SAME
    // module. Key the cross-reference by lowercase name (keeping the original
    // disk name for display) to avoid reporting one real module as two orphans.
    type DiskModule = { name: string; path: string };
    const diskModulesMap = new Map<string, DiskModule>();
    const diskModuleCandidates = new Map<string, DiskModule[]>();
    for (const folder of managedFolders(destinationRoot)) {
      try {
        const entries = await this.fileSystem.readdir(folder);
        for (const entry of entries) {
          const sourceFile = managedSourceFile(entry);
          if (sourceFile === null) continue;
          const { entryName, moduleName: modName } = sourceFile;

          const key = modName.toLowerCase();
          const fullPath = resolve(folder, entryName);
          const candidate = { name: modName, path: fullPath };
          const candidates = diskModuleCandidates.get(key);
          if (candidates) candidates.push(candidate);
          else diskModuleCandidates.set(key, [candidate]);
          const current = diskModulesMap.get(key);
          if (!current) {
            diskModulesMap.set(key, candidate);
          } else if (current.path.endsWith(".form.txt") || current.path.endsWith(".report.txt")) {
            diskModulesMap.set(key, candidate);
          }
        }
      } catch {
        // Folder missing or readdir failed, ignore
      }
    }

    const documentCategories = [
      { names: vbeForms, folder: "forms", prefix: "Form_" },
      { names: vbeReports, folder: "reports", prefix: "Report_" },
    ] as const;
    const documentSources = documentCategories.map((category) => ({
      ...category,
      folderPath: resolve(destinationRoot, category.folder).toLowerCase(),
      keys: new Set(category.names.map((name) => name.toLowerCase())),
    }));
    const findDocumentSource = (name: string, category: (typeof documentSources)[number]) => {
      const candidates = (
        diskModuleCandidates.get(documentAlias(name, category.prefix).toLowerCase()) ?? []
      ).filter((candidate) => parse(candidate.path).dir.toLowerCase() === category.folderPath);
      return (
        candidates.find((candidate) => candidate.path.toLowerCase().endsWith(".cls")) ??
        candidates[0]
      );
    };
    const findDiskModule = (name: string) => {
      const key = name.toLowerCase();
      const exact = diskModulesMap.get(key);
      if (exact) return exact;
      for (const category of documentSources) {
        if (!category.keys.has(key)) continue;
        const aliased = findDocumentSource(name, category);
        if (aliased) return aliased;
      }
      return undefined;
    };

    const vbeKeys = new Set<string>([...vbeAll].map((n) => n.toLowerCase()));
    for (const category of documentSources) {
      for (const name of category.names) {
        if (findDocumentSource(name, category)) {
          vbeKeys.add(documentAlias(name, category.prefix).toLowerCase());
        }
      }
    }
    const SUSPICIOUS_REGEX =
      /^(Form_|Report_)?(Módulo|Modulo|Class|Clase|Form|Formulario|Report|Reporte)\d+$/i;
    const orphans = [];
    for (const name of vbeAll) {
      const disk = findDiskModule(name);
      orphans.push({
        moduleName: name,
        isOrphan: disk === undefined,
        isSuspicious: SUSPICIOUS_REGEX.test(name),
        sourcePath: disk?.path ?? null,
      });
    }

    for (const [key, disk] of diskModulesMap) {
      if (!vbeKeys.has(key)) {
        orphans.push({
          moduleName: disk.name,
          isOrphan: true,
          isSuspicious: SUSPICIOUS_REGEX.test(disk.name),
          sourcePath: disk.path,
        });
      }
    }

    return successResult({ orphans });
  }

  private getComparisonContext(
    toolName = "verify_code",
    preResolvedTarget?: VbaModulesExecutionTarget,
  ) {
    const runTracked = this.orchestrator.runTrackedVbaManager?.bind(this.orchestrator);
    let resolvedTarget = preResolvedTarget;
    return {
      scriptPath: this.orchestrator.scriptPath,
      accessPassword: this.orchestrator.accessPassword,
      resolveExecutionTarget: async (params: Record<string, unknown>) => {
        const resolved = await this.orchestrator.resolveExecutionTarget(params);
        if (resolved.ok) {
          resolvedTarget = resolved.data;
        }
        return resolved;
      },
      validateStrictContext: this.orchestrator.validateStrictContext.bind(this.orchestrator),
      runPreflightCleanup: this.orchestrator.runPreflightCleanup.bind(this.orchestrator),
      runVbaManager: (request: Parameters<VbaManagerExecutor>[0]) =>
        runTracked !== undefined && resolvedTarget !== undefined
          ? runTracked(toolName, request, resolvedTarget)
          : this.orchestrator.executor(request),
      verifyBaseStore: this.verifyBaseStore,
    };
  }

  /**
   * Issue #1890 — a write invalidates the verify base of every module it may
   * have touched, whatever its outcome: a failed or partial write can still
   * have changed one side. The scope comes from the caller's request, so a
   * staging copy never redirects the invalidation. Best-effort: a store failure
   * is appended as a warning and never changes the outcome of the write.
   */
  private async invalidateVerifyBaseAfterWrite(
    toolName: string,
    params: Record<string, unknown>,
    result: OperationResult<unknown>,
  ): Promise<OperationResult<unknown>> {
    const scope = verifyBaseWriteScope(toolName, params);
    if (scope === undefined) return result;
    let diagnostics: Diagnostic[];
    try {
      const target = await this.orchestrator.resolveExecutionTarget(params);
      if (!target.ok || target.data.accessPath === undefined) return result;
      diagnostics = await invalidateVerifyBase(
        this.verifyBaseStore,
        { accessPath: target.data.accessPath, projectRoot: target.data.projectRoot },
        scope,
        new Date(),
      );
    } catch (error) {
      diagnostics = [
        {
          level: "warning",
          source: "verify-base",
          message: `The last-synced base snapshot could not be invalidated: ${error instanceof Error ? error.message : String(error)}`,
        },
      ];
    }
    if (diagnostics.length === 0) return result;
    return { ...result, diagnostics: [...result.diagnostics, ...diagnostics] };
  }

  /**
   * Resolve the `accessPath` for a recording hook (v1.20.0, #762). Used by
   * the verify_code and `import_modules` / `import_all` / `delete_module`
   * recording sites. Returns `undefined` when the target resolution fails
   * or the resolved target has no `accessPath` — recording is best-effort
   * and never throws.
   *
   * The orchestrator's `resolveExecutionTarget` is independent from the
   * executor path used by `executeMappedTool`, so calling it here does not
   * short-circuit the executor. The double-resolve is intentional: the
   * recording hook keeps the consumer of the recording decoupled from the
   * executor's internal target handling.
   */
  private async resolveAccessPathForRecording(
    params: Record<string, unknown>,
  ): Promise<string | undefined> {
    if (this.staged) return undefined;
    try {
      const target = await this.orchestrator.resolveExecutionTarget(params);
      if (!target.ok) return undefined;
      const accessPath = target.data.accessPath;
      return typeof accessPath === "string" && accessPath.length > 0 ? accessPath : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Issue #958 — resolve the planned form/report sources and run the
   * structural quality gate over them. Returns a failure envelope with
   * `FORM_SOURCE_MALFORMED` (and the per-file defect list in `details`)
   * when any planned document source cannot be parsed; the runner is
   * never invoked in that case.
   */
  private async gateImportFormSources(
    toolName: "import_all" | "import_modules",
    params: Record<string, unknown>,
  ): Promise<OperationResult<undefined>> {
    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const defects = await this.collectImportFormDefects(toolName, params, target.data);
    if (defects.length === 0) return successResult(undefined);
    const listing = defects.map((d) => `${d.file} — ${d.message}`).join(" | ");
    return failureResult(
      createDysflowError(
        "FORM_SOURCE_MALFORMED",
        `Pre-import quality gate rejected ${defects.length} form/report source file(s): ${listing}`,
        {
          details: { defects },
          remediation:
            "Repair the listed .form.txt/.report.txt files (or re-export them from a healthy binary with export_modules/export_all) and retry. Metadata-only legacy defects are self-healed during import; this gate only rejects structural damage the importer cannot repair.",
        },
      ),
    );
  }

  private async collectImportLint(
    toolName: "import_all" | "import_modules",
    params: Record<string, unknown>,
    target: VbaModulesExecutionTarget,
  ): Promise<ImportLintFinding[]> {
    const root = String(target.destinationRoot);
    const moduleNames =
      toolName === "import_modules"
        ? stringArray(params.moduleNames)
        : await discoverImportModules(target.destinationRoot);
    return collectImportLintFindings({ root, moduleNames, fileSystem: this.fileSystem });
  }

  /**
   * Issue #1865 — refuse apply:true when a form's CodeBehindForm copy
   * diverges from its sibling .cls: the .cls would win and drop the copy's edit.
   */
  private async gateCodeBehindDivergences(
    toolName: "import_all" | "import_modules",
    params: Record<string, unknown>,
  ): Promise<OperationResult<undefined>> {
    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const divergences = await this.collectImportCodeBehindDivergences(
      toolName,
      params,
      target.data,
    );
    if (divergences.length === 0) return successResult(undefined);
    const listing = divergences.map(formatCodeBehindWarning).join(" | ");
    return failureResult(
      createDysflowError(
        "FORM_CODE_BEHIND_DIVERGES",
        `Refused import: ${divergences.length} form(s) have a CodeBehindForm copy that differs from the .cls, and the .cls would overwrite that edit: ${listing}`,
        {
          details: { divergences },
          remediation: CODE_BEHIND_DIVERGES_REMEDIATION,
        },
      ),
    );
  }

  private async collectImportCodeBehindDivergences(
    toolName: "import_all" | "import_modules",
    params: Record<string, unknown>,
    target: VbaModulesExecutionTarget,
  ): Promise<FormCodeBehindDivergence[]> {
    if (params.includeForms === false) return [];
    return collectFormCodeBehindDivergences(
      {
        root: stringValue(params.sourceDir) ?? target.destinationRoot,
        moduleNames: toolName === "import_modules" ? stringArray(params.moduleNames) : [],
        sourcePath: stringValue(params.sourcePath),
      },
      this.fileSystem,
    );
  }

  private async collectImportFormDefects(
    toolName: "import_all" | "import_modules",
    params: Record<string, unknown>,
    target: VbaModulesExecutionTarget,
  ): Promise<FormSourceDefect[]> {
    // includeForms:false (#807 bulk) excludes every Form_*/Report_* source
    // from the import — nothing document-shaped will reach LoadFromText, so
    // there is nothing for the structural gate to protect.
    if (params.includeForms === false) return [];
    const moduleNames = stringArray(params.moduleNames);
    const sourceDir = stringValue(params.sourceDir);
    return collectFormSourceDefects(
      {
        root: sourceDir ?? target.destinationRoot,
        moduleNames: toolName === "import_modules" ? moduleNames : [],
        sourcePath: stringValue(params.sourcePath),
      },
      this.fileSystem,
    );
  }

  private async planImport(
    toolName: "import_all" | "import_modules",
    params: Record<string, unknown>,
    directory: boolean,
  ): Promise<OperationResult<ImportPlanResult>> {
    const startedAt = Date.now();
    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const strict = this.orchestrator.validateStrictContext(params, target.data);
    if (!strict.ok) return strict;

    const requestedModules = stringArray(params.moduleNames);
    const modulesPlanned =
      toolName === "import_modules"
        ? requestedModules
        : await discoverImportModules(target.data.destinationRoot);
    const warnings: string[] = [];
    const errors: string[] = [];
    await stat(target.data.destinationRoot).catch(() =>
      errors.push(`destinationRoot not found: ${target.data.destinationRoot}`),
    );
    // Issue #958 — surface structural form-source defects in the plan so a
    // dryRun consumer sees exactly what the real run would fail closed on.
    const emptySelection = directory && modulesPlanned.length === 0;
    const formDefects = emptySelection
      ? []
      : await this.collectImportFormDefects(toolName, params, target.data);
    for (const defect of formDefects) {
      errors.push(`FORM_SOURCE_MALFORMED: ${defect.file} — ${defect.message}`);
    }
    // Issue #1863 — preview every lint finding, warnings included.
    for (const finding of await this.collectImportLint(toolName, params, target.data)) {
      warnings.push(formatLintFinding(finding));
    }
    // Issue #1865 — preview the divergences that an apply would refuse.
    const divergences = emptySelection
      ? []
      : await this.collectImportCodeBehindDivergences(toolName, params, target.data);
    for (const divergence of divergences) {
      warnings.push(formatCodeBehindWarning(divergence));
    }
    // Issue #2018 — say that apply:true would be refused, apart from the lint warnings.
    const wouldRefuse =
      divergences.length > 0 && params.acknowledgeCodeBehindWins !== true
        ? [
            {
              code: "FORM_CODE_BEHIND_DIVERGES",
              requiredFlags: ["acknowledgeCodeBehindWins"],
              files: divergences.map((divergence) => divergence.file),
              remediation: CODE_BEHIND_DIVERGES_REMEDIATION,
            },
          ]
        : [];
    if (target.data.accessPath !== undefined) {
      await stat(target.data.accessPath).catch(() =>
        errors.push(`accessPath not found: ${target.data.accessPath}`),
      );
    }

    const effectiveParams = {
      ...params,
      importMode: normalizeImportMode(stringValue(params.importMode)),
    };

    // Issue #1866 item 3 — say what would change per module before apply:true.
    // Directory plans are disk-only. Classification would start Access on a snapshot.
    const moduleClassifications = directory
      ? undefined
      : await this.classifyPlannedModules(
          toolName,
          {
            ...params,
            timeoutMs: deriveImportPlanClassificationTimeoutMs({
              callTimeoutMs: params.timeoutMs,
              targetTimeoutMs: target.data.timeoutMs,
              elapsedMs: Date.now() - startedAt,
            }),
          },
          target.data,
          modulesPlanned,
          warnings,
        );

    return successResult(
      buildImportPlanResult({
        toolName,
        params: effectiveParams,
        target: target.data,
        modulesPlanned,
        moduleClassifications,
        wouldRefuse,
        warnings,
        errors,
      }),
    );
  }

  /**
   * Issue #1866 item 3 — classify each planned module against the binary with the
   * verify_code comparison. A failed comparison leaves the plan usable: it adds a
   * warning and omits the classifications rather than failing the dry run.
   */
  private async classifyPlannedModules(
    toolName: "import_all" | "import_modules",
    params: Record<string, unknown>,
    target: VbaModulesExecutionTarget,
    modulesPlanned: readonly string[],
    warnings: string[],
  ): Promise<readonly ImportPlanModuleClassification[] | undefined> {
    if (modulesPlanned.length === 0) return undefined;
    // Issue #1908 — the export spawns Access against a snapshot; track it like
    // any other Access run so a timeout reaps it.
    const comparison = await compareSourceAgainstBinary(
      { ...params, moduleNames: [...modulesPlanned] },
      this.getComparisonContext(`${toolName}:classification`, target),
      this.fileSystem,
    );
    if (!comparison.ok) {
      warnings.push(
        `Module classification unavailable (${comparison.error.code}); the plan lists modules without comparing them to the binary.`,
      );
      return undefined;
    }
    const data = comparison.data;
    const entries = [...(data.actionableDifferent ?? []), ...(data.nonActionableDifferent ?? [])];
    const byModule = new Map(entries.map((entry) => [entry.moduleName, entry]));
    const classifications = modulesPlanned.map((module): ImportPlanModuleClassification => {
      const entry = byModule.get(module);
      if (entry !== undefined) {
        const classification = entry.classification ?? "matched";
        if (classification === "binaryNewer" || classification === "bothChanged") {
          warnings.push(
            `Module ${module} is ${classification}: the binary has changes that an import would overwrite. Review before apply:true.`,
          );
        }
        return {
          module,
          classification,
          actionable: ACTIONABLE_PLAN_CLASSIFICATIONS.has(classification),
          recommendation: PLAN_RECOMMENDATION_BY_CLASSIFICATION[classification] ?? "no_action",
        };
      }
      if (data.missingInBinary.some((e) => e.moduleName === module)) {
        return {
          module,
          classification: "missingInBinary",
          actionable: false,
          recommendation: "import_to_binary",
        };
      }
      if (data.missingInSource.some((e) => e.moduleName === module)) {
        return {
          module,
          classification: "missingInSource",
          actionable: false,
          recommendation: "export_to_src",
        };
      }
      return { module, classification: "matched", actionable: false, recommendation: "no_action" };
    });
    return classifications;
  }

  /**
   * Round-3 Item 5 (P2) — dry-run plan helper for `delete_module`. Mirrors
   * `planImport` in shape and contract: resolve the target + strict-context
   * first, derive the module list from the request (singular `moduleName`
   * OR plural `moduleNames`, matching the `delete_module` mapping at line
   * 107), capture any pre-call path warnings/errors, then build the
   * `DeletePlanResult` so consumers see exactly which modules would have
   * been deleted without invoking the runner.
   *
   * IMPORTANT: `delete_module` is intentionally EXPLICIT-only for dryRun
   * (see the branch at execute() line 215). This helper therefore assumes
   * the caller already verified `params.dryRun === true`; it does not
   * re-check the flag.
   */
  private async planDelete(
    params: Record<string, unknown>,
  ): Promise<OperationResult<DeletePlanResult>> {
    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const strict = this.orchestrator.validateStrictContext(params, target.data);
    if (!strict.ok) return strict;

    const explicitBackendPath = stringValue(params.backendPath);
    if (explicitBackendPath !== undefined) {
      const backendExists = await stat(explicitBackendPath)
        .then((entry) => entry.isFile())
        .catch(() => false);
      if (!backendExists) {
        return failureResult(
          createDysflowError("FILE_NOT_FOUND", `backendPath not found: ${explicitBackendPath}`, {
            remediation:
              "Pass an existing .accdb/.mdb backendPath, or omit backendPath to use the configured Access target.",
            details: { backendPath: explicitBackendPath },
          }),
        );
      }
    }

    // Mirror the delete_module mapping (line 107): prefer `moduleNames`, fall
    // back to the singular `moduleName` so the plan exactly matches what the
    // runner would have received.
    const moduleNamesFromArray = stringArray(params.moduleNames);
    const moduleNameFromSingular = stringValue(params.moduleName);
    const modulesPlanned =
      moduleNamesFromArray.length > 0
        ? moduleNamesFromArray
        : moduleNameFromSingular !== undefined
          ? [moduleNameFromSingular]
          : [];

    const warnings: string[] = [];
    const errors: string[] = [];
    await stat(target.data.destinationRoot).catch(() =>
      errors.push(`destinationRoot not found: ${target.data.destinationRoot}`),
    );
    if (target.data.accessPath !== undefined) {
      await stat(target.data.accessPath).catch(() =>
        errors.push(`accessPath not found: ${target.data.accessPath}`),
      );
    }

    return successResult(
      buildDeletePlanResult({
        params,
        target: target.data,
        modulesPlanned,
        warnings,
        errors,
      }),
    );
  }

  private async planFixEncoding(
    params: Record<string, unknown>,
  ): Promise<OperationResult<unknown>> {
    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const strict = this.orchestrator.validateStrictContext(params, target.data);
    if (!strict.ok) return strict;

    const requested = new Set(stringArray(params.moduleNames).map((name) => name.toLowerCase()));
    const filesInspected: string[] = [];
    const detectedDrift: Array<{ file: string; issue: "utf8-bom" }> = [];
    const location = stringValue(params.location)?.toLowerCase() ?? "both";

    if (location !== "access") {
      for (const folder of managedFolders(target.data.destinationRoot)) {
        const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const moduleName = managedDiskModuleName(entry.name);
          if (moduleName === null) continue;
          if (requested.size > 0 && !requested.has(moduleName.toLowerCase())) continue;
          const absolutePath = join(folder, entry.name);
          const file = relative(target.data.destinationRoot, absolutePath).replaceAll("\\", "/");
          const bytes = await readFile(absolutePath);
          filesInspected.push(file);
          if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
            detectedDrift.push({ file, issue: "utf8-bom" });
          }
        }
      }
    }

    filesInspected.sort((left, right) => left.localeCompare(right));
    detectedDrift.sort((left, right) => left.file.localeCompare(right.file));
    return successResult({
      operation: "fix_encoding",
      dryRun: true,
      willExecute: false,
      willModifyAccess: false,
      willModifyFilesystem: false,
      location: stringValue(params.location),
      moduleNames: stringArray(params.moduleNames),
      filesInspected,
      detectedDrift,
    });
  }

  // Issue #807 (Feature 2) — bulk import_modules by directory. Resolves
  // the target, runs the bulk service which walks the directory, applies
  // the include/pattern filters, chunks the result, and dispatches each
  // chunk via `executeMappedTool("import_modules", …)` so the dispatch
  // policy + write-gate + per-chunk PowerShell spawn stay centralized in
  // the existing seam. Returns the merged `BulkImportResult`.
  private async runBulkImportByDirectory(
    params: Record<string, unknown>,
  ): Promise<OperationResult<unknown>> {
    const target = await this.orchestrator.resolveExecutionTarget(params);
    if (!target.ok) return target;
    const strict = this.orchestrator.validateStrictContext(params, target.data);
    if (!strict.ok) return strict;

    const sourceDir = stringValue(params.sourceDir) ?? target.data.destinationRoot;
    const recursive = params.recursive !== false;
    const filePatternValue = stringValue(params.filePattern);
    const includeTests = params.includeTests !== false;
    const includeForms = params.includeForms !== false;
    const chunkSize =
      typeof params.chunkSize === "number" && params.chunkSize > 0
        ? Math.floor(params.chunkSize)
        : 10;
    const onChunkError: "continue" | "abort" =
      params.onChunkError === "abort" ? "abort" : "continue";
    const dryRun = params.dryRun === true;
    const apply = params.apply === true;

    const mapping = MODULE_MAPPINGS.import_modules;
    if (mapping === undefined) {
      return failureResult(createDysflowError("MAPPING_ERROR", "Missing import_modules mapping."));
    }

    const prepared = await prepareBulkImport(
      {
        sourceDir,
        requireCompleteDiscovery: this.staged || params.transactional === true,
        recursive,
        filePattern: filePatternValue ?? null,
        includeTests,
        includeForms,
        chunkSize,
        onChunkError,
        dryRun,
        apply,
        target: {
          accessPath: target.data.accessPath,
          destinationRoot: target.data.destinationRoot,
          timeoutMs: target.data.timeoutMs,
        },
        mapping,
        runImportModules: async (chunkParams) => {
          if (!this.staged)
            return this.orchestrator.executeMappedTool("import_modules", chunkParams, mapping);
          // Preserve canonical strict-context inputs. Only the execution port
          // sees the staged path, and no chunk opens a second transaction.
          const result = await this.execute("import_modules", {
            ...params,
            sourceDir: undefined,
            moduleNames: chunkParams.moduleNames,
            transactional: false,
          });
          if (result.ok && stagedImportIncomplete(result.data))
            return failureResult(
              createDysflowError(
                "TRANSACTIONAL_VERIFY_FAILED",
                "A staged import did not complete successfully.",
              ),
            );
          return result;
        },
      },
      this.fileSystem,
    );
    if (!prepared.ok) return prepared;
    return this.executeWithImportLint(
      "import_modules",
      { ...params, moduleNames: [...prepared.data.names] },
      prepared.data,
    );
  }

  private async executePreparedDirectory(
    directory: PreparedBulkImport,
  ): Promise<OperationResult<unknown>> {
    const bulk = await directory.run();
    if (!this.staged || !bulk.ok) return bulk;
    const { summary, chunkFailures } = bulk.data;
    if (chunkFailures.length || summary.errors || summary.imported !== summary.total) {
      const first = chunkFailures[0]?.error;
      return failureResult(
        createDysflowError(
          first?.code ?? "TRANSACTIONAL_VERIFY_FAILED",
          "Bulk import not published. " + (first?.message ?? "Not every module was imported."),
          { details: { chunkFailures, stagedSummary: summary } },
        ),
      );
    }
    return bulk;
  }

  // #732 — compile-failure rollback helpers REMOVED in v1.19.0
  // (feat-759-no-compile). compile + rollbackOnCompileFail leave the public
  // surface; the snapshot + rollback helpers above lived only to undo a
  // failed compile, so they are gone with it.
}

function isDirectoryImport(toolName: string, params: Record<string, unknown>) {
  return (
    toolName === "import_modules" &&
    typeof params.sourceDir === "string" &&
    params.sourceDir.length > 0 &&
    stringArray(params.moduleNames).length === 0
  );
}

function normalizeImportMode(importMode: string | undefined): string | undefined {
  if (importMode === undefined) return undefined;
  switch (importMode.toLowerCase()) {
    case "auto":
    case "replace":
    // `form` is a deprecated alias for `auto`: a form/report always imports its
    // UI from the `.form.txt` and its canonical code from the sibling `.cls`,
    // so there is no separate layout-only mode. Kept as an accepted alias.
    case "form":
      return "Auto";
    case "code":
      return "Code";
    default:
      return importMode;
  }
}

async function discoverImportModules(destinationRoot: ResolvedDestinationRoot): Promise<string[]> {
  const discovered = await discoverManagedSource(destinationRoot, nodeComparisonFileSystem, {
    failOnRootReadError: false,
    failOnManagedFolderReadError: false,
  });
  return discovered.ok ? discovered.data.modules : [];
}

type ManagedSourceDiscovery = {
  modules: string[];
  protectedNames: string[];
};

async function discoverManagedSource(
  destinationRoot: ResolvedDestinationRoot,
  fileSystem: Pick<ComparisonFileSystemPort, "readdir">,
  options: { failOnRootReadError: boolean; failOnManagedFolderReadError: boolean },
): Promise<OperationResult<ManagedSourceDiscovery>> {
  const modules = new Set<string>();
  const protectedNames = new Set<string>();
  const folders = [
    { path: destinationRoot, kind: "root" },
    { path: resolve(destinationRoot, "modules"), kind: "module" },
    { path: resolve(destinationRoot, "classes"), kind: "class" },
    { path: resolve(destinationRoot, "forms"), kind: "form" },
    { path: resolve(destinationRoot, "reports"), kind: "report" },
  ] as const;

  for (const folder of folders) {
    let entries: readonly ComparisonFileSystemEntry[];
    try {
      entries = await fileSystem.readdir(folder.path);
    } catch (error) {
      if (folder.kind === "root" && options.failOnRootReadError) {
        const message = error instanceof Error ? error.message : String(error);
        return failureResult(createDysflowError("SOURCE_DISCOVERY_FAILED", message));
      }
      if (
        folder.kind !== "root" &&
        options.failOnManagedFolderReadError &&
        !isMissingDirectoryError(error)
      ) {
        const message = error instanceof Error ? error.message : String(error);
        return failureResult(
          createDysflowError(
            "SOURCE_DISCOVERY_FAILED",
            `Cannot read managed source folder ${folder.path}: ${message}`,
          ),
        );
      }
      continue;
    }

    for (const entry of entries) {
      const sourceFile = managedSourceFile(entry);
      if (sourceFile === null) continue;
      const { moduleName } = sourceFile;
      modules.add(moduleName);
      protectedNames.add(moduleName);
      if (folder.kind === "form") addDocumentAliases(protectedNames, moduleName, "Form_");
      if (folder.kind === "report") addDocumentAliases(protectedNames, moduleName, "Report_");
    }
  }

  return successResult({
    modules: [...modules].sort((a, b) => a.localeCompare(b)),
    protectedNames: [...protectedNames].sort((a, b) => a.localeCompare(b)),
  });
}

function isMissingDirectoryError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function documentAlias(moduleName: string, prefix: "Form_" | "Report_"): string {
  if (moduleName.toLowerCase().startsWith(prefix.toLowerCase())) {
    return moduleName.slice(prefix.length);
  }
  return `${prefix}${moduleName}`;
}

function addDocumentAliases(names: Set<string>, moduleName: string, prefix: "Form_" | "Report_") {
  names.add(documentAlias(moduleName, prefix));
}

/**
 * Read the running `dysflow` package version without throwing on a
 * malformed `package.json`. Returns `"v0.0.0"` when the version is
 * unavailable — callers that embed it in the deprecation note want
 * a stable, machine-readable `vX.Y.Z` shape, never an exception.
 *
 * Issue #757 (C1) — the version is the `since` claim on
 * `metadata.deprecated`. Consumers grep on it to know when the alias
 * was introduced; the contract is `vX.Y.Z`.
 */
function readRuntimeVersionSafe(): string {
  try {
    const pkg = packageJson as { version?: unknown };
    const version = typeof pkg.version === "string" ? pkg.version : "";
    return version.length > 0 ? `v${version}` : "v0.0.0";
  } catch {
    return "v0.0.0";
  }
}

/**
 * Merge two `OperationMetadata` blobs. Today both sides only carry
 * `deprecated`, but later additions (e.g. `experimental`, `featureFlag`)
 * should land here too — each top-level key is independently merged so
 * the surfaces compose without overwriting. When both sides carry the
 * same key, the right-hand side wins (later call site has more
 * context).
 */
function mergeOperationMetadata(
  base: OperationMetadata | undefined,
  overlay: OperationMetadata,
): OperationMetadata {
  if (base === undefined) return overlay;
  return {
    ...base,
    ...overlay,
    deprecated: overlay.deprecated ?? base.deprecated,
    transactional: overlay.transactional ?? base.transactional,
  };
}

function listObjectModuleNames(data: unknown): string[] {
  const record = data as Record<string, unknown> | null | undefined;
  const names = new Set<string>();
  for (const key of ["modules", "classes", "forms", "reports", "documentModules"]) {
    const value = record?.[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item === "string" && item.length > 0) names.add(item);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}
