/** Runner lease renewal and failure diagnostics (#414, #620). */
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeLockFileSystem } from "../../../src/adapters/runner/node-lock-file-system.js";
import type { AccessOperationPreflightCleanup } from "../../../src/core/operations/access-operation-preflight.js";
import {
  AccessPowerShellRunner,
  CROSS_PROCESS_LOCK_STALE_MS,
  getCrossProcessLockPath,
  type PowerShellExecutor,
} from "../../../src/core/runner/access-runner.js";
import {
  evictStaleLock,
  type LockFileSystemPort,
} from "../../../src/core/runner/cross-process-lock.js";

const noOpPreflight: AccessOperationPreflightCleanup = {
  cleanup: async () => ({ cleaned: [], killed: [], orphanedKilled: [], errors: [] }),
};

/**
 * Build a unique-per-test DB path so tests don't share cross-process lock dirs.
 */
function uniqueDbPath(label: string): string {
  return join(tmpdir(), `dysflow-lock-hb-test-${label}-${Date.now()}.accdb`);
}

describe("Cross-process lock heartbeat (issue #414)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews the running operation beyond the original stale deadline", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const dbPath = uniqueDbPath("live-lock");
    const lockPath = getCrossProcessLockPath(dbPath);

    // --- Prepare a "holding" executor that we can release manually ---
    let releaseExecutor!: () => void;
    const executorRunning = new Promise<void>((resolve) => {
      releaseExecutor = resolve;
    });

    let started!: () => void;
    const executing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const executor: PowerShellExecutor = async () => {
      started();
      await executorRunning;
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT {}",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };

    let renewed!: () => void;
    const heartbeat = new Promise<void>((resolve) => {
      renewed = resolve;
    });
    const runner = new AccessPowerShellRunner({
      executor,
      lockFileSystem: {
        ...nodeLockFileSystem,
        utimes: async (...args) => {
          await nodeLockFileSystem.utimes(...args);
          renewed();
        },
      },
      preflightCleanup: noOpPreflight,
      scriptPath: "C:/tools/run.ps1",
      lockAcquireTimeoutMs: 5_000,
    });

    // Start the first operation — it will hold the lock while executor is awaiting
    const firstRunPromise = runner.run(
      // #750 — the heartbeat contract is verified here on a WRITE path
      // (`kind: "vba"` without `readOnly: true`). Read-only paths
      // (diagnostics, export_modules, export_all) intentionally skip the
      // cross-process lock and therefore do not have a heartbeat to verify.
      { kind: "vba", request: { moduleName: "Test", procedureName: "Test" } },
      {
        configSource: "explicit-request",
        allowWrites: false,
        accessDbPath: dbPath,
        timeoutMs: 10_000,
      },
    );

    try {
      await executing;
      await vi.advanceTimersByTimeAsync(CROSS_PROCESS_LOCK_STALE_MS / 2);
      await heartbeat;
      vi.setSystemTime(Date.now() + CROSS_PROCESS_LOCK_STALE_MS / 2 + 5_000);
      expect(await evictStaleLock(lockPath, CROSS_PROCESS_LOCK_STALE_MS, nodeLockFileSystem)).toBe(
        false,
      );
      await expect(stat(lockPath)).resolves.toBeDefined();
    } finally {
      releaseExecutor();
      await firstRunPromise;
    }
  });

  /**
   * After the operation completes (and the lock is released), the heartbeat timer
   * must be cleared. The lock dir is deleted on release, so a second acquirer can
   * now grab it without hitting a stale-lock eviction race.
   */
  it("heartbeat timer is cleared after the operation completes (no lingering interval)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });

    const dbPath = uniqueDbPath("timer-cleared");
    const lockPath = getCrossProcessLockPath(dbPath);

    let executorCallCount = 0;
    const executor: PowerShellExecutor = async () => {
      executorCallCount++;
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT {}",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };

    const runner = new AccessPowerShellRunner({
      lockFileSystem: nodeLockFileSystem,
      executor,
      preflightCleanup: noOpPreflight,
      scriptPath: "C:/tools/run.ps1",
      lockAcquireTimeoutMs: 5_000,
    });

    // Complete the first operation
    await runner.run(
      // #750 — write path (no `readOnly: true`) to exercise the heartbeat contract.
      { kind: "vba", request: { moduleName: "Test", procedureName: "Test" } },
      {
        configSource: "explicit-request",
        allowWrites: false,
        accessDbPath: dbPath,
        timeoutMs: 5_000,
      },
    );

    // Lock dir should be gone after release
    const infoAfterRelease = await stat(lockPath).catch(() => null);
    expect(infoAfterRelease).toBeNull();

    // Advance past many heartbeat intervals — no errors, no resurrection of the lock
    await vi.advanceTimersByTimeAsync(CROSS_PROCESS_LOCK_STALE_MS * 3);

    // Lock dir must still be absent — the cleared timer must not have re-touched it
    const infoAfterAdvance = await stat(lockPath).catch(() => null);
    expect(infoAfterAdvance).toBeNull();

    // A second run can now acquire the lock cleanly (no RUNNER_LOCK_TIMEOUT)
    const secondResult = await runner.run(
      { kind: "diagnostics", request: {} },
      {
        configSource: "explicit-request",
        allowWrites: false,
        accessDbPath: dbPath,
        timeoutMs: 5_000,
      },
    );
    expect(secondResult.ok).toBe(true);
    expect(executorCallCount).toBe(2);
  });

  // F3b (#620): heartbeat errors surface as `access.heartbeat` diagnostics.
  // Production wires an explicit `onHeartbeatError` callback to the lock that
  // collects errors. The runner drains the closure at the end of
  // `runLockedOperation` and attaches each error as a warning diagnostic on
  // the returned `OperationResult`. ENOENT (lock already released) stays silent.
  it("surfaces non-ENOENT heartbeat errors as warning Diagnostics on OperationResult (#620)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });

    // Stub filesystem that lets mkdir succeed (so we acquire the lock) but
    // throws EPERM on every utimes call (so the heartbeat fails every tick).
    const stubFs: LockFileSystemPort = {
      ...nodeLockFileSystem,
      utimes: async () => {
        const err: NodeJS.ErrnoException = new Error("operation not permitted");
        err.code = "EPERM";
        throw err;
      },
    };

    // The executor must hold the lock long enough for at least one heartbeat
    // tick to fire. With fake timers + an advance inside the executor, we
    // are deterministic: one tick fires while the work is in progress.
    const executor: PowerShellExecutor = async () => {
      await vi.advanceTimersByTimeAsync(CROSS_PROCESS_LOCK_STALE_MS / 2 + 50);
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT {}",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };

    const dbPath = uniqueDbPath("f3b-heartbeat-diagnostic");
    const runner = new AccessPowerShellRunner({
      lockFileSystem: stubFs,
      executor,
      preflightCleanup: noOpPreflight,
      scriptPath: "C:/tools/run.ps1",
      lockAcquireTimeoutMs: 5_000,
    });

    const result = await runner.run(
      // #750 — write path so the test exercises the heartbeat contract.
      // Read-only paths (diagnostics, export_modules, export_all) skip the
      // cross-process lock and therefore have no heartbeat to verify.
      { kind: "vba", request: { moduleName: "Test", procedureName: "Test" } },
      {
        configSource: "explicit-request",
        allowWrites: false,
        accessDbPath: dbPath,
        timeoutMs: 10_000,
      },
    );

    expect(result.ok).toBe(true);
    // The heartbeat failure must surface as a warning diagnostic with the
    // documented source. ENOENT would be silent; EPERM is the failure we test.
    const heartbeatDiagnostics = result.diagnostics.filter((d) => d.source === "access.heartbeat");
    expect(heartbeatDiagnostics.length).toBeGreaterThan(0);
    expect(heartbeatDiagnostics[0]?.level).toBe("warning");
    expect(heartbeatDiagnostics[0]?.message.toLowerCase()).toContain("heartbeat");
  });
});
