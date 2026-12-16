import { basename, dirname, isAbsolute, relative } from "node:path";
import {
  createDysflowError,
  failureResult,
  type OperationResult,
  successResult,
} from "../contracts/index.js";
import {
  type ComparisonFileSystemPort,
  collectVbaSourceFiles,
  type VbaSourceComparisonFile,
} from "./vba-source-comparison.js";

function within(root: string, path: string) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && !/^\.\.(?:[\\/]|$)/.test(suffix);
}

function selected(file: VbaSourceComparisonFile, directory: string, filters: DirectoryFilters) {
  if (
    !within(directory, dirname(file.path)) ||
    (filters.recursive === false && relative(directory, dirname(file.path)) !== "")
  )
    return false;
  const name = basename(file.path);
  if (file.fileType === "frm") return false;
  if (filters.includeTests === false && /^test_.*\.bas$/i.test(name)) return false;
  if (
    filters.includeForms === false &&
    (file.documentKey || /^(form|report)_.*\.cls$|\.(form|report)\.txt$/i.test(name))
  )
    return false;
  return true;
}

type DirectoryFilters = { recursive?: boolean; includeTests?: boolean; includeForms?: boolean };

/** A path selects logical identities, not an alternate source root. The runner
 * accepts names only, so reject identities that also match excluded files. */
export async function resolveSyncSelection(
  root: string,
  directory: string,
  filters: DirectoryFilters,
  fs: ComparisonFileSystemPort,
): Promise<OperationResult<string[]>> {
  const invalid = (message: string) => failureResult(createDysflowError("INVALID_INPUT", message));
  if (!within(root, directory))
    return invalid("directoryPath must be inside the resolved source root.");
  let files: VbaSourceComparisonFile[];
  try {
    files = await collectVbaSourceFiles(root, new Set(), fs, true);
  } catch {
    return invalid("Cannot safely resolve directoryPath: the source tree is not fully readable.");
  }
  const key = (file: VbaSourceComparisonFile) =>
    file.moduleName.replace(/^(Form_|Report_)/i, "").toLowerCase();
  const names = new Map<string, VbaSourceComparisonFile>();
  const excluded = new Set<string>();
  const representations = new Set<string>();
  for (const file of files) {
    const id = key(file);
    if (!selected(file, directory, filters)) {
      excluded.add(id);
      continue;
    }
    const previous = names.get(id);
    if (
      previous &&
      (!file.documentKey ||
        previous.documentKey !== file.documentKey ||
        representations.has(file.identityKey))
    ) {
      return invalid("directoryPath selects ambiguous module identities.");
    }
    representations.add(file.identityKey);
    if (!previous || file.fileType.endsWith(".txt")) names.set(id, file);
  }
  for (const id of names.keys()) {
    if (excluded.has(id))
      return invalid("A selected module also matches files outside directoryPath or its filters.");
  }
  return successResult([...names.values()].map((file) => file.moduleName).sort());
}
