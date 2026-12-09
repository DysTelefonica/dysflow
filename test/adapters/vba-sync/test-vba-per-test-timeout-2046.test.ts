import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TEST_SANDBOX_PREP_TIMEOUT_MS,
  type VbaManagerExecutionRequest,
  VbaSyncAdapter,
} from "../../../src/adapters/vba-sync/vba-sync-adapter.js";
import { InMemoryAccessOperationRegistry } from "../../../src/core/operations/access-operation-registry.js";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup.js";

/**
 * Issue #2046 — project `timeoutMs` bounds each test (starting after sandbox
 * copy and compile finish), while the outer PowerShell process backstop scales
 * with the planned test count plus a dedicated sandbox preparation budget.
 */
describe("test_vba per-test vs run-level timeout bounds and phase evidence (#2046)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dysflow-2046-"));
    await mkdir(join(root, ".dysflow"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "front.accdb"), "fake-accdb");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("uses project timeoutMs as the per-test stall bound and scales the outer run backstop across a multi-test battery", async () => {
    await writeFile(
      join(root, ".dysflow", "project.json"),
      JSON.stringify({
        id: "expedientes",
        accessPath: "front.accdb",
        destinationRoot: "src",
        timeoutMs: 300_000,
        capabilities: { allowWrites: true },
      }),
    );

    const captured: VbaManagerExecutionRequest[] = [];
    const tests = ["Test_One", "Test_Two", "Test_Three", "Test_Four", "Test_Five"];
    const adapter = new VbaSyncAdapter({
      cwd: root,
      preflightCleanup: noopPreflightCleanup(),
      env: {},
      executor: async (request) => {
        captured.push(request);
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${JSON.stringify({
            tests: tests.map((procedure) => ({ procedure, ok: true })),
          })}`,
          stderr: "",
          durationMs: 10,
          timedOut: false,
        };
      },
    });

    const result = await adapter.execute("test_vba", {
      cwd: root,
      proceduresJson: JSON.stringify(tests),
      apply: true,
    });

    expect(result.ok).toBe(true);
    expect(captured).toHaveLength(1);
    const [request] = captured;
    // Project timeoutMs (300 s) bounds each individual test via stallTimeoutMs.
    expect(request?.extra.stallTimeoutMs).toBe(300_000);
    // Outer run backstop reserves sandbox preparation + 5 * 300 s so neither a
    // 3-minute sandbox copy nor a multi-test battery is cut off at 300 s.
    expect(request?.timeoutMs).toBeGreaterThanOrEqual(
      Math.max(300_000, DEFAULT_TEST_SANDBOX_PREP_TIMEOUT_MS) + tests.length * 300_000 - 1_000,
    );
  });

  it("preserves sandbox preparation budget when an explicit short stallTimeoutMs probes a single test", async () => {
    const captured: VbaManagerExecutionRequest[] = [];
    const adapter = new VbaSyncAdapter({
      cwd: root,
      accessPath: join(root, "front.accdb"),
      destinationRoot: join(root, "src"),
      timeoutMs: 300_000,
      preflightCleanup: noopPreflightCleanup(),
      env: {},
      executor: async (request) => {
        captured.push(request);
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${JSON.stringify({
            tests: [{ procedure: "Test_StartupProbe", ok: true }],
          })}`,
          stderr: "",
          durationMs: 10,
          timedOut: false,
        };
      },
    });

    const result = await adapter.execute("test_vba", {
      proceduresJson: JSON.stringify(["Test_StartupProbe"]),
      stallTimeoutMs: 15_000,
      apply: true,
    });

    expect(result.ok).toBe(true);
    expect(captured[0]?.extra.stallTimeoutMs).toBe(15_000);
    // The 15 s per-test probe must NOT shrink the outer budget below the 300 s
    // sandbox preparation budget.
    expect(captured[0]?.timeoutMs).toBeGreaterThanOrEqual(300_000 + 15_000 - 1_000);
  });

  it("honors an explicit per-call timeoutMs as a strict run-level cap", async () => {
    const captured: VbaManagerExecutionRequest[] = [];
    const adapter = new VbaSyncAdapter({
      cwd: root,
      accessPath: join(root, "front.accdb"),
      destinationRoot: join(root, "src"),
      timeoutMs: 300_000,
      preflightCleanup: noopPreflightCleanup(),
      env: {},
      executor: async (request) => {
        captured.push(request);
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${JSON.stringify({
            tests: [
              { procedure: "Test_A", ok: true },
              { procedure: "Test_B", ok: true },
            ],
          })}`,
          stderr: "",
          durationMs: 10,
          timedOut: false,
        };
      },
    });

    const result = await adapter.execute("test_vba", {
      proceduresJson: JSON.stringify(["Test_A", "Test_B"]),
      timeoutMs: 90_000,
      apply: true,
    });

    expect(result.ok).toBe(true);
    expect(captured[0]?.timeoutMs).toBe(90_000);
  });

  it("reports phase:'preparing_sandbox' with currentTest:null when a run times out during sandbox copy", async () => {
    const registry = new InMemoryAccessOperationRegistry();
    const adapter = new VbaSyncAdapter({
      cwd: root,
      accessPath: join(root, "front.accdb"),
      destinationRoot: join(root, "src"),
      operationRegistry: registry,
      preflightCleanup: noopPreflightCleanup(),
      runOwnedAccessProcesses: {
        processInspector: { getProcess: async () => undefined },
        processKiller: { kill: async () => undefined },
      },
      env: {},
      executor: async (request) => {
        if (request.operationFile !== undefined) {
          await mkdir(dirname(request.operationFile), { recursive: true });
          await writeFile(
            request.operationFile,
            `\uFEFF${JSON.stringify({
              operationId: request.operationId,
              action: "Run-Tests",
              status: "running",
              progress: {
                phase: "preparing_sandbox",
                total: 2,
                completed: 0,
                passed: 0,
                failed: 0,
                currentTest: null,
                results: [],
              },
            })}`,
            "utf8",
          );
        }
        return {
          exitCode: null,
          stdout: "",
          stderr: "",
          durationMs: request.timeoutMs,
          timedOut: true,
        };
      },
    });

    const result = await adapter.execute("test_vba", {
      proceduresJson: JSON.stringify(["Test_First", "Test_Second"]),
      timeoutMs: 10_000,
      apply: true,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected timeout failure");
    expect(result.error.code).toBe("VBA_MANAGER_TIMEOUT");
    expect(result.error.details).toMatchObject({
      testProgress: {
        phase: "preparing_sandbox",
        total: 2,
        completed: 0,
        currentTest: null,
      },
    });
  });
});
