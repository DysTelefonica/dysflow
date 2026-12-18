import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { isLockAlreadyExistsError, isTransientLockContentionError } from "../utils/lock-errors.js";
import { logSwallowedIoError } from "../utils/log-swallowed-io-error.js";

export const CROSS_PROCESS_LOCK_STALE_MS = 30_000;

/**
 * Age past which an eviction claim is reclaimed even when its recorded owner pid
 * still resolves to a live process (#1134).
 *
 * Liveness alone cannot decide the question, because pids are recycled: an unrelated
 * process can inherit the pid of the evictor that died holding the claim, making a
 * leaked claim look permanently legitimate. A real eviction is a handful of filesystem
 * calls, so any claim that outlives twice the stale window is leaked by definition.
 * This ceiling is what guarantees eviction can never be disabled permanently.
 */
export const EVICTION_CLAIM_RECOVERY_CEILING_MS = CROSS_PROCESS_LOCK_STALE_MS * 2;

/** Identity of the process that created a lock or an eviction claim. */
type LockOwner = { pid: number; startedAt: string };

const OWNER_RECORD_FILE = "owner.json";
const MARKER_NAME = /^owner-[a-f0-9-]{36}\.json$/;
type LeaseMarker = `${string}owner-${string}.json`;

export class RunnerLockTimeoutError extends Error {
  constructor(
    public readonly lockPath: string,
    public readonly timeoutMs: number,
  ) {
    super(`Could not acquire cross-process lock for ${lockPath} within ${timeoutMs}ms`);
    this.name = "RunnerLockTimeoutError";
  }
}

export interface LockFileSystemPort {
  mkdir(path: string, options?: { recursive: boolean }): Promise<string | undefined>;
  readdir(path: string): Promise<string[]>;
  /** Remove the directory only if empty, in one filesystem operation. */
  rmdir(path: string): Promise<void>;
  rm(path: string, options: { recursive: false; force: boolean }): Promise<void>;
  stat(path: string): Promise<{ mtimeMs: number } | null>;
  utimes(path: string, atime: Date, mtime: Date): Promise<void>;
  /** Create a new marker exclusively, without replacing an existing entry. */
  writeFile(path: string, data: string, encoding: "utf8"): Promise<void>;
  /** Reads an owner record; resolves `null` when the file is absent or unreadable. */
  readFile(path: string): Promise<string | null>;
  /**
   * Reports whether `pid` currently resolves to a live process. Production uses
   * `process.kill(pid, 0)`, which signals nothing and only probes existence.
   */
  isProcessAlive(pid: number): boolean;
  tmpdir(): string;
}

/**
 * Produce one host-independent identity for an Access database path.
 *
 * Windows drive and UNC paths always use win32 semantics, even on Linux CI.
 * POSIX paths are normalized lexically. Relative inputs are deliberately kept
 * in their own namespace instead of being resolved against an implicit CWD;
 * callers that need filesystem equivalence must supply an absolute path.
 */
export function canonicalizeAccessLockIdentity(accessPath: string): string {
  const isUncPath = /^[\\/]{2}[^\\/]/.test(accessPath);
  if (isUncPath) {
    return `unc:${win32.normalize(accessPath).replace(/\\/g, "/").toLowerCase()}`;
  }

  const isWindowsDrivePath = /^[A-Za-z]:[\\/]/.test(accessPath);
  if (isWindowsDrivePath) {
    return `windows:${win32.normalize(accessPath).replace(/\\/g, "/").toLowerCase()}`;
  }

  const normalizedSeparators = accessPath.replace(/\\/g, "/");
  const namespace = normalizedSeparators.startsWith("/") ? "posix" : "relative";
  return `${namespace}:${posix.normalize(normalizedSeparators).toLowerCase()}`;
}

export function getCrossProcessLockPath(accessPath: string): string {
  const hash = createHash("sha256")
    .update(canonicalizeAccessLockIdentity(accessPath))
    .digest("hex")
    .slice(0, 16);
  return join(tmpdir(), "dysflow-locks", `${hash}.lock`);
}

/** Serialize this process's identity for a lock or eviction-claim owner record. */
function currentOwnerRecord(): string {
  return JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
}

/**
 * Read the owner record of a lock or claim directory.
 *
 * Resolves `null` when the record is absent, unreadable, or malformed. Callers must
 * treat `null` as "identity unknown", never as "no owner" — the record write is
 * best-effort in older runtimes, so a legacy lock can exist without one.
 */
async function readOwnerRecord(
  markerPath: string,
  fileSystem: LockFileSystemPort,
): Promise<LockOwner | null> {
  const raw = await fileSystem.readFile(markerPath).catch(() => null);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { pid, startedAt } = parsed as { pid?: unknown; startedAt?: unknown };
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    return { pid, startedAt: typeof startedAt === "string" ? startedAt : "" };
  } catch {
    return null;
  }
}

/**
 * The filename, not the PID or timestamp, identifies this acquisition. Even if a
 * stale releaser resumes after replacement, its unlink and utimes cannot name
 * the new lease. The shared directory is never removed recursively.
 */
async function createLease(directory: string, fs: LockFileSystemPort): Promise<LeaseMarker> {
  const name = `owner-${randomUUID()}.json`;
  const marker = join(directory, name) as LeaseMarker;
  await fs.mkdir(directory, { recursive: false });
  let published = false;
  try {
    await fs.writeFile(marker, currentOwnerRecord(), "utf8");
    published = true;
    // A delayed rmdir may have removed our still-empty directory. If this
    // write landed in a replacement, never enter alongside its owner.
    const entries = await fs.readdir(directory);
    if (entries.length === 1 && entries[0] === name) return marker;
    throw Object.assign(new Error("Lock changed during acquisition"), { code: "EEXIST" });
  } catch (error) {
    // Exclusive create may have succeeded before writing the contents failed.
    // EEXIST before publication belongs to another acquisition.
    if (published || !isLockAlreadyExistsError(error)) {
      await fs.rm(marker, { recursive: false, force: true }).catch(() => {});
    }
    await releaseCrossProcessAccessLock(directory, fs);
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw Object.assign(new Error("Lock disappeared during acquisition"), { code: "EEXIST" });
    }
    throw error;
  }
}

type StaleLease = { markers: string[]; owner: LockOwner | null };

/** Empty and owner.json-only directories are recoverable legacy locks. */
async function staleLease(
  directory: string,
  staleMs: number,
  fs: LockFileSystemPort,
  claim = false,
): Promise<StaleLease | null> {
  const names = await fs.readdir(directory).catch(() => null);
  if (!names) return null;
  const legacy = !names.length || names.includes(OWNER_RECORD_FILE);
  const info = legacy ? await fs.stat(directory) : null;
  if (legacy && (!info || Date.now() - info.mtimeMs <= staleMs)) return null;
  const markers: string[] = [];
  let owner: LockOwner | null = null;
  // Multiple markers can remain if publishers crashed before checking exclusivity.
  for (const name of names.sort()) {
    const marker = join(directory, name);
    if (name !== OWNER_RECORD_FILE && !MARKER_NAME.test(name)) return null;
    const lease = name === OWNER_RECORD_FILE ? info : await fs.stat(marker);
    if (!lease || Date.now() - lease.mtimeMs <= staleMs) return null;
    markers.push(marker);
    if (claim || name === OWNER_RECORD_FILE) owner = await readOwnerRecord(marker, fs);
    if (
      claim &&
      owner &&
      Date.now() - lease.mtimeMs <= EVICTION_CLAIM_RECOVERY_CEILING_MS &&
      fs.isProcessAlive(owner.pid)
    ) {
      return null;
    }
  }
  return { markers, owner };
}

async function removeLease(directory: string, markers: string[], fs: LockFileSystemPort) {
  for (const marker of markers) await fs.rm(marker, { recursive: false, force: false });
  await fs.rmdir(directory);
}

/** Reclaim leaked claims without trusting a recycled PID indefinitely (#1134). */
async function takeEvictionClaim(
  claimPath: string,
  staleMs: number,
  fs: LockFileSystemPort,
): Promise<string | null> {
  try {
    return await createLease(claimPath, fs);
  } catch (error) {
    if (!isLockAlreadyExistsError(error)) return null;
  }
  const leaked = await staleLease(claimPath, staleMs, fs, true);
  if (!leaked) return null;
  try {
    await removeLease(claimPath, leaked.markers, fs);
    return await createLease(claimPath, fs);
  } catch (error) {
    if (!isLockAlreadyExistsError(error)) {
      logSwallowedIoError("cross-process-lock:claim-recovery-failed", error);
    }
    return null;
  }
}

/** Recheck freshness under the sibling claim; only remove the observed generation. */
export async function evictStaleLock(
  lockPath: string,
  staleMs: number,
  fileSystem: LockFileSystemPort,
): Promise<boolean> {
  const observed = await staleLease(lockPath, staleMs, fileSystem);
  if (!observed) return false;
  const claimPath = `${lockPath}.evicting`;
  const claim = await takeEvictionClaim(claimPath, staleMs, fileSystem);
  if (!claim) return false;
  try {
    const current = await staleLease(lockPath, staleMs, fileSystem);
    if (
      !current ||
      current.markers.length !== observed.markers.length ||
      current.markers.some((path, i) => path !== observed.markers[i]) ||
      current.owner?.pid !== observed.owner?.pid ||
      current.owner?.startedAt !== observed.owner?.startedAt
    ) {
      return false;
    }
    await removeLease(lockPath, observed.markers, fileSystem);
    return true;
  } catch {
    return false;
  } finally {
    await removeLease(claimPath, [claim], fileSystem).catch((err: unknown) => {
      logSwallowedIoError("cross-process-lock:claim-release-failed", err);
    });
  }
}

/**
 * Poll a lock directory until acquired, or throw `RunnerLockTimeoutError`.
 * If the existing lock is older than CROSS_PROCESS_LOCK_STALE_MS it is considered
 * stale and evicted so a new acquirer can take over.
 *
 * The release closure and its heartbeat target belong to this acquisition only.
 */
export async function acquireCrossProcessAccessLock(
  lockPath: string,
  timeoutMs: number,
  sleepMs: number,
  fileSystem: LockFileSystemPort,
): Promise<(() => Promise<void>) & { readonly marker: LeaseMarker }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const marker = await createLease(lockPath, fileSystem);
      // An unlink can succeed before a transient rmdir failure. Only the owner
      // can retry with a missing marker; eviction still requires every marker.
      let released = false;
      const release = async () => {
        if (released) return;
        try {
          await fileSystem.rm(marker, { recursive: false, force: true }).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
          });
          await fileSystem.rmdir(lockPath);
          released = true;
        } catch {
          // Best effort: leave the handle retryable, never remove a populated directory.
        }
      };
      return Object.assign(release, { marker });
    } catch (err) {
      if (!isTransientLockContentionError(err)) throw err;
      // EEXIST: the lock dir exists and may be stale and evictable. EACCES/EPERM: a concurrent
      // release left the dir in Windows DELETE_PENDING state — eviction is pointless mid-delete,
      // so just back off and retry. A genuinely permanent permission error is bounded by the
      // acquire deadline (surfaces as RunnerLockTimeoutError).
      if (isLockAlreadyExistsError(err)) {
        if (await evictStaleLock(lockPath, CROSS_PROCESS_LOCK_STALE_MS, fileSystem)) continue;
      } else {
        logSwallowedIoError("cross-process-lock:acquire-transient", err);
      }
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }
  throw new RunnerLockTimeoutError(lockPath, timeoutMs);
}

/** A path alone permits only an empty-directory cleanup, never a lease unlink. */
export async function releaseCrossProcessAccessLock(
  lockPath: string,
  fileSystem: LockFileSystemPort,
): Promise<void> {
  await fileSystem.rmdir(lockPath).catch(() => {});
}

/**
 * While a process holds the cross-process lock it must periodically refresh its own lease
 * mtime so that a concurrent acquirer never sees it as stale.  The interval is half the
 * stale threshold so at least one heartbeat always falls inside a legitimate hold window.
 *
 * When `stopSignal` is supplied the interval is stopped automatically when it fires;
 * otherwise callers must invoke the returned cleanup function to stop the interval.
 * The returned handle allows callers to call `unref()` when needed.
 */
export function startLockHeartbeat(
  marker: LeaseMarker,
  fileSystem: LockFileSystemPort,
  stopSignal?: AbortSignal,
  // F3b (#620): the default is a silent no-op so callers that do not care about
  // heartbeat failures (e.g. tests, ad-hoc scripts) do not get noisy debug logs.
  // Production wiring (`AccessPowerShellRunner.run`) supplies an explicit sink
  // that collects errors and surfaces them as warning diagnostics on the
  // returned `OperationResult`. The default change does not affect callers who
  // already pass `onHeartbeatError` explicitly.
  onHeartbeatError: (error: unknown) => void = () => {
    /* F3b: silent no-op when no caller-supplied sink */
  },
): NodeJS.Timeout {
  if (!MARKER_NAME.test(basename(marker))) {
    throw new TypeError("Heartbeat requires the marker returned by lock acquisition");
  }
  const intervalMs = CROSS_PROCESS_LOCK_STALE_MS / 2;
  const handle = setInterval(() => {
    const now = new Date();
    fileSystem.utimes(marker, now, now).catch((error: unknown) => {
      // ENOENT means this lease is gone — the lock has already been released, which is the
      // normal teardown race, not a failure. Any other error means the heartbeat could not
      // refresh the mtime; left unobserved, a persistent failure lets a concurrent acquirer
      // declare this live lock stale and steal it, breaking mutual exclusion. Surface it.
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
      onHeartbeatError(error);
    });
  }, intervalMs);
  // Allow the Node.js event loop to exit even if the interval is somehow not cleared.
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as NodeJS.Timeout).unref();
  }
  if (stopSignal) {
    const cleanup = () => clearInterval(handle);
    stopSignal.addEventListener("abort", cleanup, { once: true });
  }
  return handle;
}

// ---------------------------------------------------------------------------
// In-process serialized execution map
// ---------------------------------------------------------------------------

/**
 * Default in-process execution lock map — a module-level singleton that ensures
 * concurrent calls for the same key are serialized. Exported so callers of
 * `runWithAccessExecutionLock` can pass it explicitly for test isolation.
//
 */
export const defaultAccessExecutionLocks = new Map<string, Promise<void>>();

// ---------------------------------------------------------------------------
// runWithAccessExecutionLock
// ---------------------------------------------------------------------------

/**
 * Wraps `work` with both an in-process serialized queue (via `lockState`) and a
 * cross-process file-system lock.
 *
 * @param key           - The access path to lock on (canonicalized independently of host OS).
 * @param work          - The async unit of work to execute while holding the lock.
 * @param timeoutMs     - Max time to wait for the cross-process lock.
 * @param fileSystem    - Injected filesystem port. Production injects `nodeLockFileSystem`
 *                        (src/adapters/runner/node-lock-file-system.ts); tests inject a fake.
 * @param lockState     - Optional in-process lock map. Defaults to the module-level
 *                        `defaultAccessExecutionLocks` singleton so production code
 *                        gets the original serialized behaviour without passing anything.
 * @param onHeartbeatError - Optional callback for non-ENOENT heartbeat failures
 *                           (F3b, #620). When omitted, the heartbeat fails silently
 *                           per the new default in `startLockHeartbeat`. Production
 *                           wiring in `AccessPowerShellRunner.run` supplies an explicit
 *                           sink that drains into the returned `OperationResult.diagnostics`.
 */
/**
 * #750 — read-only variant of `runWithAccessExecutionLock`.
 *
 * Serializes work in-process via the same `lockState` map, but DOES NOT acquire
 * the cross-process file lock and DOES NOT start a heartbeat. Used by the
 * `AccessPowerShellRunner` for `kind: "diagnostics"` and for any
 * `kind: "vba"` request that opts into `readOnly: true` (export_modules,
 * export_all). Those paths are read-only and acquiring the cross-process
 * lock would tell Access "another process is editing", causing Access to
 * rewrite metadata on the .accdb even though the runner doesn't write.
 */
export async function runWithAccessExecutionReadLock<T>(
  key: string,
  work: () => T | Promise<T>,
  lockState: Map<string, Promise<void>> = defaultAccessExecutionLocks,
): Promise<T> {
  const normalizedKey = canonicalizeAccessLockIdentity(key);
  const previous = lockState.get(normalizedKey) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = previous.then(
    () =>
      new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      }),
  );
  lockState.set(normalizedKey, current);

  await previous;

  // No cross-process file lock, no heartbeat. The in-process release still
  // runs even if `work` throws — same invariant as the write variant.
  try {
    return await work();
  } finally {
    releaseCurrent();
    if (lockState.get(normalizedKey) === current) lockState.delete(normalizedKey);
  }
}

export async function runWithAccessExecutionLock<T>(
  key: string,
  work: () => T | Promise<T>,
  timeoutMs: number,
  fileSystem: LockFileSystemPort,
  lockState: Map<string, Promise<void>> = defaultAccessExecutionLocks,
  onHeartbeatError: (error: unknown) => void = () => {
    /* F3b: silent no-op — see startLockHeartbeat default */
  },
): Promise<T> {
  const normalizedKey = canonicalizeAccessLockIdentity(key);
  const previous = lockState.get(normalizedKey) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = previous.then(
    () =>
      new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      }),
  );
  lockState.set(normalizedKey, current);

  await previous;

  // The in-process release (releaseCurrent + map cleanup) MUST run even if acquiring the
  // cross-process lock throws (e.g. RunnerLockTimeoutError). If it doesn't, `current` stays
  // pending forever and every later same-key call deadlocks on `await previous`. So the
  // cross-process acquisition lives INSIDE this try/finally, not before it.
  try {
    const lockPath = getCrossProcessLockPath(key);
    await fileSystem.mkdir(join(lockPath, ".."), { recursive: true }).catch(() => {});
    const releaseCrossProcessLock = await acquireCrossProcessAccessLock(
      lockPath,
      timeoutMs,
      50,
      fileSystem,
    );
    // F3b (#620): thread the optional heartbeat error sink through to the heartbeat.
    const stopHeartbeat = startLockHeartbeat(
      releaseCrossProcessLock.marker,
      fileSystem,
      undefined,
      onHeartbeatError,
    );
    try {
      return await work();
    } finally {
      clearInterval(stopHeartbeat);
      await releaseCrossProcessLock();
    }
  } finally {
    releaseCurrent();
    if (lockState.get(normalizedKey) === current) lockState.delete(normalizedKey);
  }
}
