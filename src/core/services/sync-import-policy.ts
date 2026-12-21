import { createDysflowError, type DysflowError, type OperationResult } from "../contracts/index.js";

/** Only explicit apply authorizes sync. A dry run always vetoes it. */
export function willApplySync(input: { apply?: unknown; dryRun?: unknown }): boolean {
  return input.apply === true && input.dryRun !== true;
}

/** One outer transaction for sync or a directory import, never one per chunk. */
export function needsImportStage(params: Record<string, unknown>): boolean {
  return params.transactional === true && willApplySync(params);
}

export function stagedImportFailure(result: OperationResult<unknown>): DysflowError | undefined {
  if (!result.ok) return result.error;
  if (!stagedImportIncomplete(result.data)) return undefined;
  return createDysflowError(
    "TRANSACTIONAL_VERIFY_FAILED",
    "A staged import did not complete successfully.",
  );
}

export function stagedSyncFailure(
  transactional: unknown,
  result: { ok: boolean; execution: unknown },
): DysflowError | undefined {
  if (transactional !== true || !result.execution || result.ok) return undefined;
  return createDysflowError(
    "TRANSACTIONAL_VERIFY_FAILED",
    "Staged sync has unresolved differences; no binary changes were published.",
  );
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
