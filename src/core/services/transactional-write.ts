import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { DysflowError } from "../contracts/index.js";

/**
 * Issue #975 — transactional write wrapper.
 *
 * When a caller invokes a write-tool (`import_modules`, `export_modules`,
 * `sync_binary`) with `transactional: true`, the binary is copied to a
 * staging directory under `<binaryDir>/.dysflow-transactional/<uuid>/`,
 * the actual write runs against the copy, a post-write verification step
 * runs (if supplied), and on success the copy is atomically renamed back
 * to the original binary. A failed replacement retains the staged copy
 * for recovery instead of deleting it.
 *
 * Invariants (pinned by `test/adapters/vba-sync/transactional-mode.test.ts`):
 *
 *   - The original binary's SHA-256 is recorded BEFORE the staging copy
 *     is taken. It is reported on both success and failure so the caller
 *     can verify the rollback invariant byte-for-byte.
 *   - The atomic commit is a single `rename(2)` syscall (Windows
 *     `MoveFileEx` / POSIX `rename`). No intermediate state where the
 *     original is partially updated is observable.
 *   - A failed transaction does not overwrite the original. Other writers
 *     can still change it: guardPublication checks for drift before rename,
 *     but does not lock the target or make the check and rename indivisible.
 *
 * The function is pure with respect to I/O — all filesystem operations
 * go through `TransactionalFileSystemPort`. The production wiring injects
 * `nodeTransactionalFileSystem`; tests inject a fake.
 *
 * Boundary: this module is in `src/core` because it has no dependency on
 * the dysflow adapter stack (MCP, COM, PowerShell). It composes with the
 * adapter layer through the `execute` callback, which receives the staging
 * path and runs the actual mutation against it.
 */

export type TransactionalFileSystemPort = {
  /** Copy a single file. Mirrors `fs/promises.copyFile`. */
  copyFile(src: string, dest: string): Promise<void>;
  /** Atomic rename. Mirrors `fs/promises.rename`. */
  rename(src: string, dest: string): Promise<void>;
  /** Recursive delete. Mirrors `fs/promises.rm`. */
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
  /** Recursive mkdir. Mirrors `fs/promises.mkdir`. */
  mkdir(path: string, options: { recursive: boolean }): Promise<void>;
  /** Existence probe (no throw). */
  exists(path: string): Promise<boolean>;
  /** Read raw bytes — used to compute SHA-256 of the original binary. */
  readFileBytes(path: string): Promise<Uint8Array>;
  /** Optional bounded reader. Consume each chunk before advancing the iterator. */
  readFileChunks?(path: string): AsyncIterable<Uint8Array>;
  /** File/directory mtime in milliseconds since epoch. */
  statMtimeMs(path: string): Promise<number>;
  /** List subdirectory names. Used by orphan cleanup. */
  readdir(path: string): Promise<readonly string[]>;
};

export type TransactionalExecuteResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: DysflowError };

export type TransactionalVerifyResult = { ok: true } | { ok: false; error: DysflowError };

export type TransactionalWriteInput<T> = {
  fileSystem: TransactionalFileSystemPort;
  /**
   * Directory under which staging subdirectories are created, e.g.
   * `<binaryDir>/.dysflow-transactional`. Must already exist
   * or be creatable via `mkdir({ recursive: true })`.
   */
  stagingRoot: string;
  /** Absolute path to the original binary. */
  binaryPath: string;
  /**
   * The write operation. Receives the staging copy's absolute path. The
   * caller is responsible for whatever mutation semantics it needs
   * (import / export / etc.); the wrapper does not interpret the data.
   */
  execute: (stagingBinaryPath: string) => Promise<TransactionalExecuteResult<T>>;
  /** A composed operation can discover an empty plan on the snapshot. */
  shouldPublish?: (data: T) => boolean;
  /** Recheck the live target and cancellation immediately before publishing. */
  guardPublication?: { signal?: AbortSignal };
  /**
   * Optional post-write verification hook (e.g. `verify_code`). When
   * supplied, the wrapper invokes it against the staging copy AFTER
   * `execute` succeeds and BEFORE the atomic commit. A failure here
   * triggers the same rollback path as an `execute` failure.
   */
  verify?: (stagingBinaryPath: string) => Promise<TransactionalVerifyResult>;
  /** Random UUID generator; defaults to `crypto.randomUUID()`. */
  generateId?: () => string;
};

export type TransactionalWriteSuccess<T> = {
  ok: true;
  data: T;
  cleanupPending?: boolean;
  stagingPath: string;
  /** SHA-256 of the original binary BEFORE the staging copy was taken. */
  originalSha256: string;
};

export type TransactionalWriteFailure = {
  ok: false;
  error: DysflowError;
  stagingPath: string | undefined;
  /** SHA-256 before staging, not a claim about external changes since then. */
  originalSha256: string;
};

export type TransactionalWriteResult<T> = TransactionalWriteSuccess<T> | TransactionalWriteFailure;

const TRANSACTIONAL_FAILED_COPY: DysflowError = {
  code: "TRANSACTIONAL_COPY_FAILED",
  message: "Failed to copy the binary into the transactional staging directory.",
  retryable: true,
};

const TRANSACTIONAL_VERIFY_FAILED: DysflowError = {
  code: "TRANSACTIONAL_VERIFY_FAILED",
  message:
    "Post-write verification failed; the staging copy was discarded and the original binary is untouched.",
  retryable: false,
};

const TRANSACTIONAL_COMMIT_FAILED: DysflowError = {
  code: "TRANSACTIONAL_COMMIT_FAILED",
  message: "Atomic commit (rename) failed; the staging copy was retained for diagnostics.",
  retryable: true,
};

const TRANSACTIONAL_ROLLBACK_FAILED: DysflowError = {
  code: "TRANSACTIONAL_ROLLBACK_FAILED",
  message:
    "Transactional write failed AND the rollback delete failed. The staging copy is preserved on disk for manual inspection.",
  retryable: false,
};

function toErrorLike(err: unknown): DysflowError {
  if (
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code: unknown }).code === "string"
  ) {
    const e = err as DysflowError & { code: string };
    return {
      code: e.code ?? "TRANSACTIONAL_IO_ERROR",
      message:
        typeof e.message === "string" && e.message.length > 0
          ? e.message
          : "Filesystem operation failed.",
      retryable: typeof e.retryable === "boolean" ? e.retryable : false,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: "TRANSACTIONAL_IO_ERROR",
    message: message.length > 0 ? message : "Filesystem operation failed.",
    retryable: false,
  };
}

function rollbackFailure(originalError: DysflowError, rollbackError: unknown): DysflowError {
  return {
    ...TRANSACTIONAL_ROLLBACK_FAILED,
    details: {
      originalError,
      rollbackError: toErrorLike(rollbackError),
    },
  };
}

async function errorAfterRollback(
  fileSystem: TransactionalFileSystemPort,
  stagingDir: string,
  originalError: DysflowError,
): Promise<DysflowError> {
  const rollbackError = await rollback(fileSystem, stagingDir);
  return rollbackError === undefined
    ? originalError
    : rollbackFailure(originalError, rollbackError);
}

async function sha256OfFile(fs: TransactionalFileSystemPort, path: string): Promise<string> {
  const hash = createHash("sha256");
  if (fs.readFileChunks) {
    for await (const chunk of fs.readFileChunks(path)) hash.update(chunk);
  } else {
    hash.update(await fs.readFileBytes(path));
  }
  return hash.digest("hex");
}

export async function transactionalWrite<T>(
  input: TransactionalWriteInput<T>,
): Promise<TransactionalWriteResult<T>> {
  const {
    fileSystem,
    stagingRoot,
    binaryPath,
    execute,
    verify,
    generateId = () => randomUUID(),
  } = input;

  // 1. Record the original binary's SHA-256 BEFORE any mutation. This is
  //    the evidence the rollback path will be measured against.
  const originalSha256 = await sha256OfFile(fileSystem, binaryPath).catch((err: unknown) => {
    throw toErrorLike(err);
  });

  // 2. Create the staging directory `<stagingRoot>/<uuid>/`.
  const txId = generateId();
  const stagingDir = join(stagingRoot, txId);
  const stagingPath = join(stagingDir, basename(binaryPath));

  try {
    await fileSystem.mkdir(stagingDir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: toErrorLike(err),
      stagingPath: undefined,
      originalSha256,
    };
  }

  // 3. Copy the binary to the staging path.
  try {
    await fileSystem.copyFile(binaryPath, stagingPath);
  } catch (_err) {
    const rollbackError = await rollback(fileSystem, stagingDir);
    return {
      ok: false,
      error:
        rollbackError === undefined
          ? TRANSACTIONAL_FAILED_COPY
          : rollbackFailure(TRANSACTIONAL_FAILED_COPY, rollbackError),
      stagingPath: rollbackError === undefined ? undefined : stagingPath,
      originalSha256,
    };
  }

  // 4. Run the caller's write against the staging copy.
  let executeResult: TransactionalExecuteResult<T>;
  try {
    executeResult = await execute(stagingPath);
  } catch (err) {
    const executeError = toErrorLike(err);
    return {
      ok: false,
      error: await errorAfterRollback(fileSystem, stagingDir, executeError),
      stagingPath,
      originalSha256,
    };
  }

  if (!executeResult.ok) {
    return {
      ok: false,
      error: await errorAfterRollback(fileSystem, stagingDir, executeResult.error),
      stagingPath,
      originalSha256,
    };
  }

  // 5. Optional post-write verification.
  if (verify !== undefined) {
    let verifyResult: TransactionalVerifyResult;
    try {
      verifyResult = await verify(stagingPath);
    } catch (err) {
      const verificationError = toErrorLike(err);
      return {
        ok: false,
        error: await errorAfterRollback(fileSystem, stagingDir, verificationError),
        stagingPath,
        originalSha256,
      };
    }
    if (!verifyResult.ok) {
      const verificationError: DysflowError = {
        code: verifyResult.error.code,
        message: `${verifyResult.error.message} ${TRANSACTIONAL_VERIFY_FAILED.message}`,
        retryable: verifyResult.error.retryable,
        ...(verifyResult.error.details !== undefined
          ? { details: verifyResult.error.details }
          : {}),
      };
      return {
        ok: false,
        error: await errorAfterRollback(fileSystem, stagingDir, verificationError),
        stagingPath,
        originalSha256,
      };
    }
  }

  if (input.shouldPublish && !input.shouldPublish(executeResult.data)) {
    const cleanup = await rollback(fileSystem, stagingDir);
    if (cleanup !== undefined)
      return {
        ok: false,
        error: rollbackFailure(
          {
            code: "TEMP_CLEANUP_FAILED",
            message: "Could not discard the unused transaction snapshot.",
            retryable: true,
          },
          cleanup,
        ),
        stagingPath,
        originalSha256,
      };
    return { ok: true, data: executeResult.data, stagingPath, originalSha256 };
  }
  if (input.guardPublication) {
    try {
      const current = await sha256OfFile(fileSystem, binaryPath);
      if (current !== originalSha256)
        throw {
          code: "TRANSACTIONAL_CONFLICT",
          message: "The original binary changed during staging. Re-plan before retrying.",
          retryable: false,
        };
      if (input.guardPublication.signal?.aborted)
        throw {
          code: "VBA_MANAGER_ABORTED",
          message: "The transaction was cancelled before publication.",
          retryable: false,
        };
    } catch (error) {
      return {
        ok: false,
        error: await errorAfterRollback(fileSystem, stagingDir, toErrorLike(error)),
        stagingPath,
        originalSha256,
      };
    }
  }

  // 6. Atomic commit: rename the staging copy back to the original path.
  //    `rename(2)` is atomic on the same filesystem, so the original is
  //    either the pre-call bytes or the post-execute bytes — never half-
  //    updated. On Windows the rename is implemented via `MoveFileEx`
  //    which preserves the atomicity contract.
  try {
    await fileSystem.rename(stagingPath, binaryPath);
  } catch (err) {
    // The rename failed; we deliberately do NOT delete the staging copy
    // so a human can recover the data from `<stagingRoot>/<uuid>/`.
    return {
      ok: false,
      error: {
        ...TRANSACTIONAL_COMMIT_FAILED,
        // A Node filesystem error message may include both absolute paths.
        details: { causeCode: toErrorLike(err).code },
      },
      stagingPath,
      originalSha256,
    };
  }

  // Best-effort cleanup of the now-empty staging directory.
  const cleanupError = await rollback(fileSystem, stagingDir);

  return {
    ok: true,
    data: executeResult.data,
    ...(cleanupError === undefined ? {} : { cleanupPending: true }),
    stagingPath,
    originalSha256,
  };
}

async function rollback(
  fileSystem: TransactionalFileSystemPort,
  stagingDir: string,
): Promise<unknown | undefined> {
  try {
    await fileSystem.rm(stagingDir, { recursive: true, force: true });
    return undefined;
  } catch (err) {
    return err;
  }
}

// ─── Orphan cleanup ────────────────────────────────────────────────────────

export type CleanupOrphanedTransactionalOptions = {
  fileSystem: TransactionalFileSystemPort;
  stagingRoot: string;
  /** Threshold in milliseconds (default 1 hour). */
  thresholdMs?: number;
  /** Wall-clock injection for deterministic tests. */
  nowMs?: number;
};

export type CleanupOrphanedTransactionalError = {
  directory: string;
  message: string;
};

export type CleanupOrphanedTransactionalResult = {
  cleaned: string[];
  errors: CleanupOrphanedTransactionalError[];
};

export const DEFAULT_ORPHAN_THRESHOLD_MS = 60 * 60 * 1000;

/**
 * Sweep `<stagingRoot>/<uuid>/` directories and recursively delete any
 * whose `mtimeMs` is older than `thresholdMs`. Best-effort: a single
 * failed delete surfaces in `errors[]` but does not stop the sweep. A
 * missing `stagingRoot` is the idle case (returns an empty result with
 * no errors).
 *
 * Called on every dysflow operation startup so a process killed mid-
 * transaction (SIGKILL / power loss) cannot leak `<uuid>/App.accdb`
 * copies indefinitely.
 */
export async function cleanupOrphanedTransactionalCopies(
  options: CleanupOrphanedTransactionalOptions,
): Promise<CleanupOrphanedTransactionalResult> {
  const { fileSystem, stagingRoot } = options;
  const thresholdMs = options.thresholdMs ?? DEFAULT_ORPHAN_THRESHOLD_MS;
  const nowMs = options.nowMs ?? Date.now();
  const result: CleanupOrphanedTransactionalResult = { cleaned: [], errors: [] };

  let entries: readonly string[];
  try {
    entries = await fileSystem.readdir(stagingRoot);
  } catch {
    // Missing directory is the normal idle case.
    return result;
  }

  for (const entry of entries) {
    const dirPath = join(stagingRoot, entry);
    let mtimeMs: number;
    try {
      mtimeMs = await fileSystem.statMtimeMs(dirPath);
    } catch (err) {
      result.errors.push({
        directory: dirPath,
        message: `stat failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (nowMs - mtimeMs < thresholdMs) continue;
    try {
      await fileSystem.rm(dirPath, { recursive: true, force: true });
      result.cleaned.push(entry);
    } catch (err) {
      result.errors.push({
        directory: dirPath,
        message: `rm failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return result;
}
