/**
 * Issue #809 - `sync_binary` workflow tool.
 *
 * `sync_binary` composes three existing primitives into a single round-trip:
 *
 *   1. verify (pre)  - calls `verify_code` to read the current state.
 *   2. plan          - filters `actionableDifferent` + `missingInX` per the
 *                      caller's `direction` + `scope`, deriving `toImport`,
 *                      `toExport`, `skipped`, and `totalActionable`.
 *   3. execute       - calls `import_modules` / `export_modules` chunked
 *                      by `batchSize` (only when `apply: true`; default
 *                      dry-run skips this step).
 *   4. verify (post) - calls `verify_code` again to surface the post-sync
 *                      state.
 *   5. recommend     - emits `recommendation` based on the post-sync
 *                      summary: 'no_action' / 'import_to_binary' /
 *                      'export_to_source' / 'manual_merge'.
 *
 * The runtime does NOT compile. The human compiles in Access (Debug >
 * Compile) before re-running tests - exactly the contract the three
 * primitives it composes share. `compile: true` is NEVER added to any
 * inner dispatch call.
 *
 * `sync_binary` is registered in `VBA_SYNC_TOOL_NAMES` (mcp-tool-registry.ts),
 * its schema lives in `vba-sync-schemas.ts` (`sync_binary`), its route in
 * `dispatch-routes.ts` (`mutatesBinary + mutatesFilesystem`, risk
 * routine-dev-write, service-plan). That route-owned write intent keeps a
 * preview-intended call from silently writing in developer mode.
 *
 * This module is pure (no I/O). The actual calls to `verify_code`,
 * `import_modules`, and `export_modules` are made through the
 * `SyncBinaryAdapterLike` interface, which the composition root
 * (`VbaSyncAdapter.execute()`) implements by forwarding to the existing
 * `VbaModulesAdapter.execute()` sub-calls. Tests inject fakes through
 * the same seam so the compose logic is testable without touching Access.
 */

import type { DysflowError, OperationResult } from "../../core/contracts/index.js";
import { createDysflowError } from "../../core/contracts/index.js";
import { BASE_RESOLVED_DETAIL } from "../../core/services/vba-verify-base.js";

// ─── Public types ───────────────────────────────────────────────────────────

/**
 * The sync direction. `src-to-binary` maps to `import_modules` (binary
 * behind on the source tree); `binary-to-src` maps to `export_modules`
 * (binary ahead on the source tree); `both` is the union.
 */
export type SyncBinaryDirection = "src-to-binary" | "binary-to-src" | "both";

/**
 * Scope knobs. `actionableOnly:true` (default) excludes non-functional
 * diffs from the plan; `includeBothChanged:true` opts in to surfacing
 * bothChanged modules in `plan.skipped` with `reason:'bothChanged_acknowledged'`.
 */
export type SyncBinaryScope = {
  actionableOnly?: boolean;
  includeBothChanged?: boolean;
  moduleNamesOnly?: boolean;
};

/**
 * The summary projection from a `verify_code` result. Only the fields
 * `sync_binary` consumes are typed here; the full `VbaVerifyResult` carries
 * more (matched, diffs, runtime diagnostics, etc.) which are projected
 * lazily by the adapter.
 *
 * `bothChangedEntries` is ADDITIVE - it carries the bothChanged module
 * names so `buildSyncBinaryPlan` can include them in `skipped[]` when the
 * caller opts in via `scope.includeBothChanged`.
 */
export type SyncVerifySummary = {
  ok: boolean;
  missingInBinary: readonly { moduleName: string }[];
  missingInSource: readonly { moduleName: string }[];
  actionable: {
    total: number;
    sourceNewer: number;
    binaryNewer: number;
    bothChanged: number;
  };
  nonActionable: { total: number };
  hasFunctionalDifferences: boolean;
  recommendedAction: string;
  recommendation: string;
  sourceNewerEntries?: readonly { moduleName: string }[];
  binaryNewerEntries?: readonly { moduleName: string }[];
  bothChangedEntries?: readonly { moduleName: string }[];
  /**
   * Issue #1890 — modules whose direction verify_code inferred from the
   * last-synced base. They are ALSO in `bothChangedEntries` and counted as
   * bothChanged: an inferred direction is never applied without
   * `acceptBothChanged`. This list only explains why.
   */
  baseResolvedEntries?: readonly {
    moduleName: string;
    inferredDirection: "import_to_binary" | "export_to_src";
  }[];
};

/** Alias used by tests for the import-side summary projection. */
export type VbaVerifySummary = SyncVerifySummary;

/**
 * The outcome of a single `runVerify` call. Mirrors the success / failure
 * shape `VbaModulesAdapter.execute("verify_code", ...)` returns, but
 * pre-projected to `SyncVerifySummary` so the compose logic does not have
 * to re-parse the full `VbaVerifyResult`.
 */
export type SyncBinaryVerifyOutcome =
  | { ok: true; summary: SyncVerifySummary }
  | { ok: false; error: DysflowError };

/**
 * Per-chunk dispatch parameters. Forwarded verbatim to `runImportModules` /
 * `runExportModules` by the composition root, so the adapter can thread
 * `accessPath`, `contextId`, `apply`, `importMode`, `confirmOverwriteSource`,
 * `verbose`, `dryRun`, etc. unchanged.
 */
export type SyncBinaryChunkParams = {
  moduleNames: readonly string[];
  [k: string]: unknown;
};

/**
 * The adapter seam. The composition root implements this by forwarding
 * to `VbaModulesAdapter.execute("verify_code" | "import_modules" |
 * "export_modules", ...)`. Tests inject fakes.
 */
export interface SyncBinaryAdapterLike {
  resolveDirectoryScope?(
    directory: string,
    input: SyncBinaryInput,
  ): Promise<OperationResult<{ names: string[]; destinationRoot: string }>>;
  runVerify(params: Record<string, unknown>): Promise<SyncBinaryVerifyOutcome>;
  runImportModules(params: SyncBinaryChunkParams): Promise<OperationResult<unknown>>;
  runExportModules(params: SyncBinaryChunkParams): Promise<OperationResult<unknown>>;
}

/**
 * The input surface for `runSyncBinary`. Mirrors the dispatch-side
 * input contract; the orchestrator passes `projectId`, `contextId`,
 * `accessPath`, etc. through `forward` so the inner primitives resolve
 * the project the same way the dispatch layer did.
 */
export type SyncBinaryInput = {
  direction?: SyncBinaryDirection;
  /**
   * Explicit conflict-resolution escape valve. When true, a one-way
   * direction treats bothChanged entries as owned by that direction.
   * The default remains false; direction:"both" never auto-resolves.
   */
  acceptBothChanged?: boolean;
  /**
   * Issue #1895 — the .cls wins over a diverging CodeBehindForm copy during the
   * inner import_modules calls (see FORM_CODE_BEHIND_DIVERGES). Carried into
   * every chunk's params.
   */
  acknowledgeCodeBehindWins?: boolean;
  scope?: SyncBinaryScope;
  moduleNames?: readonly string[];
  directoryPath?: string;
  recursive?: boolean;
  includeTests?: boolean;
  includeForms?: boolean;
  strict?: boolean;
  dryRun?: boolean;
  apply?: boolean;
  batchSize?: number;
  onChunkError?: "continue" | "abort";
  parallelChunks?: number;
  returnFullDiff?: boolean;
  /** Forwarded verbatim to the inner verify_code / import_modules / export_modules calls. */
  forward?: Record<string, unknown>;
};

/** A module the plan decided NOT to act on, with a typed reason. */
export type SyncBinarySkippedEntry = {
  moduleName: string;
  reason:
    | "bothChanged_acknowledged"
    | "nonActionable_excluded"
    | "direction_filtered"
    | "baseResolved_unconfirmed";
  /** Issue #1890 — why a base-resolved module was not applied. */
  detail?: string;
  /** Issue #1890 — the direction the last-synced base inferred. */
  inferredDirection?: "import_to_binary" | "export_to_src";
};

/**
 * The plan surfaced by step (2). `toImport` and `toExport` are the
 * deduped, sorted module lists the orchestrator will dispatch; `skipped`
 * carries the explicit "we know about this but we are not acting on it"
 * entries (currently bothChanged); `totalActionable` is the sum.
 */
export type SyncBinaryPlan = {
  toImport: string[];
  toExport: string[];
  skipped: SyncBinarySkippedEntry[];
  totalActionable: number;
};

/** The execution envelope. `null` when `dryRun:true` (no execute happened). */
export type SyncBinaryExecution = {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  importResult: unknown | null;
  exportResult: unknown | null;
  chunksExecuted: number;
};

/** Final recommendation emitted by step (5). */
export type SyncBinaryRecommendation =
  | "no_action"
  | "import_to_binary"
  | "export_to_source"
  | "manual_merge";

/** The full result envelope (matches the issue #809 spec shape). */
export type SyncBinarySuccessResult = {
  /**
   * Inner status: true when the workflow completed AND the post-sync
   * state is fully synced (postSync.missingInBinary=[] AND
   * postSync.actionable.total=0). False when the workflow completed but
   * the post-sync state still has actionable diffs.
   *
   * NOTE: this is the spec's `ok` field per the issue. The OUTER
   * success / failure discriminator is the absence of the `error` field
   * (the failure branch has `ok: false` literal and carries `error`).
   * The internal `ok` is `boolean` (true OR false) per the spec.
   *
   * TypeScript callers narrow via `"error" in result` (see
   * `VbaSyncAdapter.executeSyncBinary`).
   */
  ok: boolean;
  dryRun: boolean;
  preSync: SyncVerifySummary;
  plan: SyncBinaryPlan;
  execution: SyncBinaryExecution | null;
  postSync: SyncVerifySummary | null;
  recommendation: SyncBinaryRecommendation;
};

/** Failure envelope - any of pre-verify, post-verify, or chunk dispatch can fail. */
export type SyncBinaryFailureResult = {
  ok: false;
  dryRun: boolean;
  error: DysflowError;
};

/** Union of success / failure. */
export type SyncBinaryResult = SyncBinarySuccessResult | SyncBinaryFailureResult;

// ─── Constants ──────────────────────────────────────────────────────────────

/** Default batch size when `batchSize` is omitted (10 mirrors import_modules #807 conservative default). */
const DEFAULT_BATCH_SIZE = 10;

/** Resolve the effective batch size with bounds (1..200; clamps out-of-range input). */
function effectiveBatchSize(input: SyncBinaryInput): number {
  const raw = input.batchSize ?? DEFAULT_BATCH_SIZE;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_BATCH_SIZE;
  if (raw < 1) return 1;
  if (raw > 200) return 200;
  return Math.floor(raw);
}

/** Slice an array into chunks of `size` (last chunk may be shorter). */
function chunk<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** Resolve the effective direction (defaults to 'both'). */
function effectiveDirection(input: SyncBinaryInput): SyncBinaryDirection {
  const direction = input.direction;
  if (direction === "src-to-binary" || direction === "binary-to-src" || direction === "both") {
    return direction;
  }
  return "both";
}

/** Resolve the effective scope (defaults: actionableOnly:true, includeBothChanged:false). */
function effectiveScope(input: SyncBinaryInput): Required<SyncBinaryScope> {
  const scope = input.scope;
  return {
    actionableOnly: scope?.actionableOnly !== false,
    includeBothChanged: scope?.includeBothChanged === true,
    moduleNamesOnly: scope?.moduleNamesOnly === true,
  };
}

function filterSummaryToModuleNames(
  summary: SyncVerifySummary,
  moduleNames: readonly string[] | undefined,
  enabled: boolean,
): SyncVerifySummary {
  if (!enabled || moduleNames === undefined || moduleNames.length === 0) return summary;

  // A form/report is reported under one of its file names (`frmX`,
  // `Form_Clientes`) and may be requested with or without the Access
  // `Form_`/`Report_` prefix; compare both sides without it. The pre-verify was
  // already focused on the requested names, so this never widens the scope to
  // an unrelated standard module.
  const unprefixed = (name: string) => name.replace(/^(Form_|Report_)/i, "").toLowerCase();
  const selected = new Set(moduleNames.map(unprefixed));
  const inScope = (entry: { moduleName: string }) => selected.has(unprefixed(entry.moduleName));
  const missingInBinary = summary.missingInBinary.filter(inScope);
  const missingInSource = summary.missingInSource.filter(inScope);
  const sourceNewerEntries = (summary.sourceNewerEntries ?? []).filter(inScope);
  const binaryNewerEntries = (summary.binaryNewerEntries ?? []).filter(inScope);
  const bothChangedEntries = (summary.bothChangedEntries ?? []).filter(inScope);
  const baseResolvedEntries = (summary.baseResolvedEntries ?? []).filter(inScope);
  const sourceNewer = sourceNewerEntries.length;
  const binaryNewer = binaryNewerEntries.length;
  const bothChanged = bothChangedEntries.length;
  const actionable = {
    ...summary.actionable,
    sourceNewer,
    binaryNewer,
    bothChanged,
    total: sourceNewer + binaryNewer + bothChanged,
  };
  const hasFunctionalDifferences =
    missingInBinary.length > 0 || missingInSource.length > 0 || actionable.total > 0;
  const filtered = {
    ...summary,
    missingInBinary,
    missingInSource,
    actionable,
    sourceNewerEntries,
    binaryNewerEntries,
    bothChangedEntries,
    baseResolvedEntries,
    hasFunctionalDifferences,
  };
  const recommendation = deriveSyncBinaryRecommendation(filtered);

  return {
    ...filtered,
    recommendedAction: recommendation,
    recommendation: scopedRecommendationMessage(recommendation),
  };
}

function scopedRecommendationMessage(recommendation: SyncBinaryRecommendation): string {
  switch (recommendation) {
    case "no_action":
      return "No actionable differences remain in the selected module scope.";
    case "import_to_binary":
      return "Import the selected source modules into the binary.";
    case "export_to_source":
      return "Export the selected binary modules to the source tree.";
    case "manual_merge":
      return "The selected module scope contains conflicts that require a manual merge.";
  }
}

// ─── Pure helpers (exported for tests + reuse from VbaSyncAdapter) ──────────

/**
 * Derive the { toImport, toExport, skipped, totalActionable } plan from a
 * `verify_code` summary. No I/O - the same shape powers the dryRun
 * preview AND the apply:true execution path.
 *
 * Direction filtering rules:
 *   - 'src-to-binary' -> toImport=missingInBinary+sourceNewer; toExport=[]
 *   - 'binary-to-src' -> toImport=[]; toExport=missingInSource+binaryNewer
 *   - 'both'          -> toImport=missingInBinary+sourceNewer; toExport=missingInSource+binaryNewer
 *
 * `skipped` carries entries the plan KNOWS about but does NOT act on,
 * with a typed reason. Currently that is only `bothChanged_acknowledged`
 * (when `scope.includeBothChanged:true`). Future follow-ups may add
 * `nonActionable_excluded` and `direction_filtered` if the scope filter
 * grows.
 */
export function buildSyncBinaryPlan(args: {
  summary: SyncVerifySummary;
  direction: SyncBinaryDirection;
  scope: Required<SyncBinaryScope>;
  acceptBothChanged?: boolean;
}): SyncBinaryPlan {
  const { summary, direction, scope, acceptBothChanged = false } = args;
  // Module names are case-insensitive, as in VBA: every set is keyed by the
  // case-folded name and keeps the reported name as its value.
  const keyOf = (entry: { moduleName: string }) => entry.moduleName.toLowerCase();
  const importSet = new Map<string, string>();
  const exportSet = new Map<string, string>();
  const add = (target: Map<string, string>, entry: { moduleName: string }) =>
    target.set(keyOf(entry), entry.moduleName);
  const skipped: SyncBinarySkippedEntry[] = [];

  const wantsImport = [...summary.missingInBinary, ...(summary.sourceNewerEntries ?? [])];
  const wantsExport = [...summary.missingInSource, ...(summary.binaryNewerEntries ?? [])];
  // Direction:'src-to-binary' OR 'both' -> toImport = missingInBinary + sourceNewer
  // Named semantic entries come from the adapter's actionableDifferent
  // projection, while missing modules retain their dedicated lists.
  if (direction === "src-to-binary" || direction === "both") {
    for (const entry of wantsImport) add(importSet, entry);
  }
  if (direction === "binary-to-src" || direction === "both") {
    for (const entry of wantsExport) add(exportSet, entry);
  }

  // Issue #1890 — a module whose direction was inferred from the last-synced
  // base is never applied automatically, not even through another of its files:
  // an import or export moves the whole module.
  const baseResolved = new Map(
    (summary.baseResolvedEntries ?? []).map((entry) => [keyOf(entry), entry]),
  );
  for (const key of baseResolved.keys()) {
    importSet.delete(key);
    exportSet.delete(key);
  }

  // A module whose files point in opposite directions (a `sourceNewer`
  // `.form.txt` with a `binaryNewer` `.cls`) is a conflict: importing it loads
  // the stale source `.cls` over the binary's newer code, and exporting it then
  // writes that stale code back, so the edit is lost on both sides.
  const exportKeys = new Set(wantsExport.map(keyOf));
  const listedConflicts = new Set((summary.bothChangedEntries ?? []).map(keyOf));
  const bothChangedEntries = [
    ...(summary.bothChangedEntries ?? []),
    ...wantsImport.filter(
      (entry, index) =>
        exportKeys.has(keyOf(entry)) &&
        !listedConflicts.has(keyOf(entry)) &&
        !baseResolved.has(keyOf(entry)) &&
        wantsImport.findIndex((other) => keyOf(other) === keyOf(entry)) === index,
    ),
  ];
  const acceptsConflictDirection =
    acceptBothChanged && (direction === "src-to-binary" || direction === "binary-to-src");
  // The same holds for a module with a conflicted file: importing a form also
  // loads its code-behind `.cls`, so a `sourceNewer` `.form.txt` must not carry
  // a conflicted `.cls` into the binary unless the caller accepted the conflict.
  if (acceptsConflictDirection) {
    const target = direction === "src-to-binary" ? importSet : exportSet;
    for (const entry of bothChangedEntries) add(target, entry);
  } else {
    for (const entry of bothChangedEntries) {
      importSet.delete(keyOf(entry));
      exportSet.delete(keyOf(entry));
      const inferred = baseResolved.get(keyOf(entry));
      if (inferred !== undefined) {
        skipped.push({
          moduleName: entry.moduleName,
          reason: "baseResolved_unconfirmed",
          detail: BASE_RESOLVED_DETAIL,
          inferredDirection: inferred.inferredDirection,
        });
      } else if (scope.includeBothChanged) {
        skipped.push({ moduleName: entry.moduleName, reason: "bothChanged_acknowledged" });
      }
    }
  }

  const toImport = [...importSet.values()].sort();
  const toExport = [...exportSet.values()].sort();
  // totalActionable is the union of dispatched lists (the actionable counts
  // a caller can act on in a single sync run).
  const totalActionable = toImport.length + toExport.length;

  return { toImport, toExport, skipped, totalActionable };
}

/**
 * Derive the final recommendation from a `verify_code` summary. Pure -
 * mirrors `aggregateRecommendation` from `vba-source-comparison.ts` but
 * renames `export_to_src` to `export_to_source` to match the spec's enum
 * vocabulary.
 *
 * Rules (lockstep with `aggregateRecommendation`):
 *   - !hasFunctionalDifferences                  -> 'no_action'
 *   - actionable.bothChanged > 0                 -> 'manual_merge'
 *   - both missingInBinary > 0 AND missingInSource > 0 -> 'manual_merge'
 *   - missingInBinary > 0 (or sourceNewer > 0)   -> 'import_to_binary'
 *   - missingInSource > 0 (or binaryNewer > 0)   -> 'export_to_source'
 *   - otherwise                                  -> 'no_action'
 */
export function deriveSyncBinaryRecommendation(
  summary: SyncVerifySummary,
): SyncBinaryRecommendation {
  if (!summary.hasFunctionalDifferences) return "no_action";

  const missingInBinary = summary.missingInBinary.length;
  const missingInSource = summary.missingInSource.length;
  const sourceNewer = summary.actionable.sourceNewer;
  const binaryNewer = summary.actionable.binaryNewer;
  const bothChanged = summary.actionable.bothChanged;

  // any bothChanged -> manual_merge (a real merge needs human review)
  if (bothChanged > 0) return "manual_merge";

  const wantsImport = sourceNewer > 0 || missingInBinary > 0;
  const wantsExport = binaryNewer > 0 || missingInSource > 0;

  if (wantsImport && wantsExport) return "manual_merge";
  if (wantsImport) return "import_to_binary";
  if (wantsExport) return "export_to_source";
  return "no_action";
}

// ─── Compose orchestrator ──────────────────────────────────────────────────

/**
 * Run the five-step sync_binary compose. Returns the full SyncBinaryResult
 * envelope on success; returns a DysflowError on pre-verify / post-verify
 * / chunk failure (depending on `onChunkError`).
 *
 * Pure orchestration: every I/O call goes through the injected adapter,
 * so this function is testable without Access COM / PowerShell.
 */
export async function runSyncBinary(args: {
  adapter: SyncBinaryAdapterLike;
  input: SyncBinaryInput;
}): Promise<SyncBinaryResult> {
  const { adapter, input } = args;
  const direction = effectiveDirection(input);
  const scope = effectiveScope(input);
  const batchSize = effectiveBatchSize(input);
  const onChunkError = input.onChunkError ?? "continue";
  // Derive mutation and the reported mode from one decision. `apply:true`
  // is the only commit signal, while an explicit `dryRun:true` remains a
  // defensive veto. Omitted or false `apply` therefore stays fail-closed.
  const willExecute = input.apply === true && input.dryRun !== true;
  const isDryRun = !willExecute;

  const forward: Record<string, unknown> = { ...(input.forward ?? {}) };
  if (input.acknowledgeCodeBehindWins === true) forward.acknowledgeCodeBehindWins = true;
  let focusedModuleNames =
    input.moduleNames !== undefined && input.moduleNames.length > 0
      ? [...input.moduleNames]
      : undefined;
  if (input.directoryPath !== undefined) {
    if (!input.directoryPath.trim() || focusedModuleNames || !adapter.resolveDirectoryScope) {
      return {
        ok: false,
        dryRun: isDryRun,
        error: createDysflowError(
          "INVALID_INPUT",
          "Provide a readable directoryPath without explicit moduleNames.",
        ),
      };
    }
    const selection = await adapter.resolveDirectoryScope(input.directoryPath, input);
    if (!selection.ok) return { ok: false, dryRun: isDryRun, error: selection.error };
    if (!selection.data.names.length)
      return {
        ok: false,
        dryRun: isDryRun,
        error: createDysflowError(
          "INVALID_INPUT",
          "directoryPath selected no modules. Check the directory and inclusion filters.",
        ),
      };
    focusedModuleNames = selection.data.names;
    // Export isolation changes accessPath; don't let re-resolution pick a
    // different source root when the original was provided by configuration.
    forward.destinationRoot = selection.data.destinationRoot;
    scope.moduleNamesOnly = true;
  }

  // Step 1: pre-verify
  const verifyParams = {
    ...forward,
    ...(focusedModuleNames !== undefined ? { moduleNames: focusedModuleNames } : {}),
    ...(input.strict !== undefined ? { strict: input.strict } : {}),
  };
  const preOutcome = await adapter.runVerify(verifyParams);
  if (!preOutcome.ok) {
    return { ok: false, dryRun: isDryRun, error: preOutcome.error };
  }
  const preSync = filterSummaryToModuleNames(
    preOutcome.summary,
    focusedModuleNames,
    scope.moduleNamesOnly,
  );

  // Step 2: plan
  const plan = buildSyncBinaryPlan({
    summary: preSync,
    direction,
    scope,
    acceptBothChanged: input.acceptBothChanged,
  });
  if (willExecute && forward.transactional === true && plan.toExport.length) {
    return {
      ok: false,
      dryRun: false,
      error: createDysflowError(
        "INVALID_INPUT",
        "Transactional sync cannot atomically publish exported source files. Preview and separate the export before applying imports.",
      ),
    };
  }

  // Step 3: execute (only when willExecute AND there is something to dispatch)
  let execution: SyncBinaryExecution | null = null;
  if (willExecute && (plan.toImport.length > 0 || plan.toExport.length > 0)) {
    const startedAt = new Date();
    let lastImport: OperationResult<unknown> | null = null;
    let lastExport: OperationResult<unknown> | null = null;
    let chunksExecuted = 0;
    const importChunks = chunk(plan.toImport, batchSize);
    const exportChunks = chunk(plan.toExport, batchSize);

    // For direction:'src-to-binary' we skip exportChunks; for
    // 'binary-to-src' we skip importChunks; for 'both' we run both.
    const runImport = direction === "src-to-binary" || direction === "both";
    const runExport = direction === "binary-to-src" || direction === "both";

    // Local helpers - extract OperationResult<unknown> data so the success-branch
    // shape stays narrow and TypeScript can verify the field accesses.
    const dataOf = (r: OperationResult<unknown> | null): unknown => (r?.ok ? r.data : null);
    const startedAtMs = startedAt.getTime();
    let failedImport: DysflowError | undefined;

    if (runImport) {
      for (const names of importChunks) {
        chunksExecuted += 1;
        const params: SyncBinaryChunkParams = {
          ...forward,
          moduleNames: names,
          // Issue #1733 — propagate the apply intent into every chunk. The
          // bridge strips sync-binary-owned keys from `forward` so `apply`
          // is NOT carried via `forward`; the orchestrator is the source of
          // truth for the apply decision (`willExecute`), so each chunk
          // receives the literal boolean here.
          apply: willExecute,
          // sync_binary never threads `compile` - the runtime does not
          // compile (v1.19.0 / feat-759-no-compile). The human compiles
          // in Access (Debug > Compile) before re-running tests.
        };
        const result = await adapter.runImportModules(params);
        lastImport = result;
        if (forward.transactional === true) {
          if (!result.ok) failedImport ??= result.error;
          else if (result.data && typeof result.data === "object") {
            if (stagedImportIncomplete(result.data)) {
              failedImport ??= createDysflowError(
                "TRANSACTIONAL_VERIFY_FAILED",
                "A staged import did not complete successfully.",
              );
              if (onChunkError === "abort")
                return { ok: false, dryRun: false, error: failedImport };
            }
          }
        }
        if (!result.ok) {
          if (onChunkError === "abort") {
            const finishedAt = new Date();
            execution = {
              startedAt: startedAt.toISOString(),
              finishedAt: finishedAt.toISOString(),
              durationMs: finishedAt.getTime() - startedAtMs,
              importResult: null,
              exportResult: dataOf(lastExport),
              chunksExecuted,
            };
            return { ok: false, dryRun: false, error: result.error };
          }
          // 'continue' -> log the chunk failure and proceed with the next
          // chunk (mirrors import_modules #807 chunked path). The error
          // stays on the chunk result; the final post-verify surfaces
          // the real state.
        }
      }
    }
    if (failedImport) return { ok: false, dryRun: false, error: failedImport };
    if (runExport) {
      for (const names of exportChunks) {
        chunksExecuted += 1;
        const params: SyncBinaryChunkParams = {
          ...forward,
          moduleNames: names,
          // Issue #1733 — see the import loop above. Propagate apply so
          // every export chunk receives `apply:true` when sync_binary was
          // invoked with apply:true.
          apply: willExecute,
        };
        const result = await adapter.runExportModules(params);
        lastExport = result;
        if (!result.ok) {
          if (onChunkError === "abort") {
            const finishedAt = new Date();
            execution = {
              startedAt: startedAt.toISOString(),
              finishedAt: finishedAt.toISOString(),
              durationMs: finishedAt.getTime() - startedAtMs,
              importResult: dataOf(lastImport),
              exportResult: null,
              chunksExecuted,
            };
            return { ok: false, dryRun: false, error: result.error };
          }
        }
      }
    }

    // Issue #1733 — defence: when willExecute is true, every chunk must
    // produce an executed envelope (mode="execute" / dryRun=false /
    // willExecute=true). A nested chunk that returns plan-only means the
    // apply intent was lost between the orchestrator and the inner
    // primitive; surface it as a typed failure instead of aggregating it
    // into ok:true.
    if (willExecute) {
      const chunkRemainedPlan = (
        data: OperationResult<unknown> | null,
        direction: "import" | "export",
      ): DysflowError | null => {
        if (data === null || !data.ok) return null;
        const obj = data.data;
        if (obj === null || typeof obj !== "object") return null;
        const envelope = obj as Record<string, unknown>;
        const mode = envelope.mode;
        const dryRun = envelope.dryRun;
        const will = envelope.willExecute;
        if (mode !== "plan" && dryRun !== true && will !== false) return null;
        return createDysflowError(
          "SYNC_BINARY_CHUNK_REMAINED_PLAN",
          `sync_binary dispatched an apply chunk but ${direction}_modules returned a plan-only envelope (mode=${String(
            mode,
          )}, dryRun=${String(dryRun)}, willExecute=${String(will)}). The apply intent was lost between the orchestrator and the nested ${direction} primitive.`,
          { retryable: false },
        );
      };
      const planFailure =
        chunkRemainedPlan(lastImport, "import") ?? chunkRemainedPlan(lastExport, "export");
      if (planFailure !== null) {
        const finishedAt = new Date();
        execution = {
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          durationMs: finishedAt.getTime() - startedAtMs,
          importResult: dataOf(lastImport),
          exportResult: dataOf(lastExport),
          chunksExecuted,
        };
        return { ok: false, dryRun: false, error: planFailure };
      }
    }

    const finishedAt = new Date();
    execution = {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAtMs,
      importResult: dataOf(lastImport),
      exportResult: dataOf(lastExport),
      chunksExecuted,
    };
  }

  // Step 4: post-verify (only when we executed; in dryRun the consumer
  // already has preSync and the plan)
  let postSync: SyncVerifySummary | null = null;
  if (willExecute) {
    const postOutcome = await adapter.runVerify(verifyParams);
    if (!postOutcome.ok) {
      return { ok: false, dryRun: false, error: postOutcome.error };
    }
    postSync = filterSummaryToModuleNames(
      postOutcome.summary,
      focusedModuleNames,
      scope.moduleNamesOnly,
    );
  }

  // Step 5: recommend. The recommendation is derived from postSync when
  // the workflow executed; otherwise it is derived from preSync (which
  // is also the plan source).
  const recommendationSource = postSync ?? preSync;
  const recommendation = deriveSyncBinaryRecommendation(recommendationSource);

  // Final ok calculation. The spec says: `ok:true if postSync.missingInBinary=[] &&
  // postSync.actionable.total=0`. In dryRun there is no postSync; the
  // workflow has not yet mutated anything, so `ok` means "the workflow
  // completed without error" (the plan is ready for the caller to act on).
  // The post-apply `ok` reflects whether the binary is fully synced.
  // `ok` reflects the issue-spec contract: true iff postSync.missingInBinary
  // is empty AND postSync.actionable.total is 0 (after a successful apply).
  // In dryRun there is no postSync; we treat the workflow as completed
  // successfully (ok=true) because the plan is ready for the caller to act on.
  const ok = postSync
    ? postSync.missingInBinary.length === 0 && postSync.actionable.total === 0
    : true;

  const successResult: SyncBinarySuccessResult = {
    ok,
    dryRun: isDryRun,
    preSync,
    plan,
    execution,
    postSync,
    recommendation,
  };
  return successResult;
}

export function stagedImportIncomplete(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const { result } = value as Record<string, unknown>;
  return [value, result].some(notExecuted);
}

function notExecuted(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  const modules = Array.isArray(value) ? value : data.modules;
  return (
    (Array.isArray(modules) &&
      modules.some((entry) => entry?.status === "error" || entry?.ok === false)) ||
    data.mode === "plan" ||
    data.dryRun === true ||
    data.willExecute === false ||
    data.ok === false
  );
}
