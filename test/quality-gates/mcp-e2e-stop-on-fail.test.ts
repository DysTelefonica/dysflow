// Regression test for the stop-on-fail rule against the REAL extracted
// `record()` driver from `E2E_testing/_helpers/mcp-e2e-record.mjs`.
//
// History: the previous version of this file re-implemented the
// stop-on-fail loop in-memory and called it a regression test. That is
// not a regression test — it is a copy of the rule that drifts as soon
// as the real driver changes. The user observed MSACCESS.EXE orphans
// from `pnpm test:e2e:mcp` and the in-memory simulation happily stayed
// green, hiding the drift.
//
// This file pins the contract at the extracted helper: we IMPORT the
// real `record()` and inject fakes for its dependencies. The hard rules
// are:
//
//   H3a — `expected: "error"` + harness `isError: false` records FAIL
//         and returns so the battery can continue.
//   H3b — `expected: "error"` + harness `isError: true` must continue
//         and push a PASS row.
//   H3c — `expected: "success"` + harness `isError: true` records FAIL
//         and returns so the battery can continue.
//   H7  — post-tool zombie check pushes a `${tool}:zombie-check` row
//         whose pass reflects `isOwnPidAlive(result.childPid)`. A live
//         child triggers UNSAFE-STOP; a dead child removes the PID
//         from `suiteOwnPids` so the next preflight does not wait on a
//         dead PID.

// @ts-nocheck — the imported `record` helper has no .d.mts yet; the
// runtime contract is exercised by vitest and pinned by these tests.
import { describe, expect, it, vi } from "vitest";
import {
  isPidOrDescendantAlive,
  record,
  resetDescendantWalkDiagnostics,
} from "../../E2E_testing/_helpers/mcp-e2e-record.mjs";

// The optional diagnostic snapshot is a separate process from the liveness probe.
const processTable = vi.hoisted(() => vi.fn(() => ({ status: 0, stdout: "[]", stderr: "" })));
vi.mock("node:child_process", () => ({ spawnSync: processTable }));

interface FakeOptions {
  childPid?: number;
  isError?: boolean;
  timedOut?: boolean;
  text?: string;
  stderr?: string;
  exit?: unknown;
}

function makeCtx(
  opts: {
    harness?: FakeOptions;
    preflight?: { found: boolean; pids?: number[] };
    childAlive?: boolean;
  } = {},
) {
  const harness = {
    childPid: opts.harness?.childPid ?? 0,
    timedOut: opts.harness?.timedOut ?? false,
    isError: opts.harness?.isError ?? false,
    text: opts.harness?.text ?? "{}",
    stderr: opts.harness?.stderr ?? "",
    exit: opts.harness?.exit ?? 0,
  };
  const rows: Array<{
    area: string;
    tool: string;
    pass: boolean;
    expected: string;
    ms: number;
    summary: string;
  }> = [];
  const suiteOwnPids = new Set<number>();
  const processObj = { exitCode: null as number | null };
  const logs: string[] = [];
  const errors: string[] = [];
  const preflightResult = opts.preflight ?? { found: false };
  const postToolZombie = { found: false, elapsed: 0 };

  const ctx = {
    callMcp: async () => harness,
    suiteOwnPids,
    rows,
    waitForNoOwnPids: async (_timeoutMs?: number, _pollMs?: number) => {
      // First call (preflight) returns preflightResult; subsequent calls
      // (post-tool zombie check) return found:false so the row is pushed.
      if (
        rows.filter((r) => r.tool.endsWith(":zombie-check") || r.tool.endsWith(":preflight"))
          .length === 0
      ) {
        return { found: preflightResult.found, pids: preflightResult.pids ?? [], elapsed: 0 };
      }
      return postToolZombie;
    },
    isOwnPidAlive: (_pid: number) => opts.childAlive ?? false,
    processObj,
    consoleLog: (msg: string) => {
      logs.push(String(msg));
    },
    consoleError: (msg: string) => {
      errors.push(String(msg));
    },
    DateNow: () => 0,
  };

  return { ctx, rows, suiteOwnPids, processObj, logs, errors, harness };
}

describe("mcp-e2e record() — extracted helper exercises the real driver", () => {
  it("dispatches a scenario label through the canonical tool name", async () => {
    const { ctx, harness } = makeCtx();
    let dispatched: unknown;
    ctx.callMcp = async (_method: string, params: unknown) => {
      dispatched = params;
      return harness;
    };

    await record(ctx, {
      area: "operations",
      tool: "access_force_cleanup_orphaned:pid-no-confirm-refused",
      args: { pid: 999_999 },
      options: { expected: "success" },
    });

    expect(dispatched).toEqual({
      name: "access_force_cleanup_orphaned",
      arguments: { pid: 999_999 },
    });
  });

  it("dispatches an explicit scenario alias through its advertised tool", async () => {
    const { ctx, harness } = makeCtx();
    let dispatched: unknown;
    ctx.callMcp = async (_method: string, params: unknown) => {
      dispatched = params;
      return harness;
    };

    await record(ctx, {
      area: "protocol",
      tool: "dysflow_resolve_project_no_dysflow_field_guidance",
      args: { cwd: "C:/fixture" },
      options: { expected: "success" },
    });

    expect(dispatched).toEqual({
      name: "resolve_project",
      arguments: { cwd: "C:/fixture" },
    });
  });

  it("H3a — expected:'error' + isError:false records FAIL and continues", async () => {
    const { ctx, rows, processObj, errors } = makeCtx({
      harness: { childPid: 0, isError: false, timedOut: false, text: "ok-but-expected-error" },
    });

    await expect(
      record(ctx, {
        area: "diagnostics",
        tool: "query_sql",
        args: { sql: "DROP TABLE TbConfiguracion" },
        options: { expected: "error" },
      }),
    ).resolves.toMatchObject({ isError: false });

    // The harness returned ok:true but we expected error. The mismatch is
    // evidence, not an unsafe harness state, so the next record remains eligible.
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]?.pass).toBe(false);
    expect(rows[0]?.tool).toBe("query_sql");
    expect(rows[0]?.expected).toBe("error");
    expect(processObj.exitCode).toBe(1);
    expect(errors.some((e) => e.includes("continuing after ordinary failure"))).toBe(true);
  });

  it("H3b — expected:'error' + isError:true resolves and pushes a PASS row", async () => {
    const { ctx, rows, processObj } = makeCtx({
      harness: { childPid: 0, isError: true, timedOut: false, text: "permission denied" },
    });

    const result = await record(ctx, {
      area: "diagnostics",
      tool: "query_sql",
      args: { sql: "DROP TABLE TbConfiguracion" },
      options: { expected: "error" },
    });

    // expected:error + isError:true → pass=true, the tool row is PASS, no STOP-ON-FAIL.
    expect(result.isError).toBe(true);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.pass).toBe(true);
    expect(rows[0]?.tool).toBe("query_sql");
    expect(rows[0]?.expected).toBe("error");
    expect(rows[1]?.tool).toBe("query_sql:zombie-check");
    expect(processObj.exitCode).toBeNull();
  });

  it("H3c — expected:'success' + isError:true records FAIL and continues", async () => {
    const { ctx, rows, processObj } = makeCtx({
      harness: { childPid: 0, isError: true, timedOut: false, text: "unexpected error" },
    });

    await expect(
      record(ctx, {
        area: "diagnostics",
        tool: "tools/list",
        args: {},
        options: { expected: "success" },
      }),
    ).resolves.toMatchObject({ isError: true });

    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]?.pass).toBe(false);
    expect(rows[0]?.tool).toBe("tools/list");
    expect(processObj.exitCode).toBe(1);
  });

  it("aggregates multiple ordinary mismatches in one run", async () => {
    const { ctx, rows } = makeCtx({
      harness: { childPid: 0, isError: true, timedOut: false, text: "unexpected error" },
    });

    await record(ctx, { area: "diagnostics", tool: "first", options: { expected: "success" } });
    await record(ctx, { area: "diagnostics", tool: "second", options: { expected: "success" } });

    expect(rows.filter((row) => !row.pass).map((row) => row.tool)).toEqual(["first", "second"]);
  });

  it("H7a — child exits cleanly: pushes PASS zombie-check row and removes PID from suiteOwnPids", async () => {
    const { ctx, rows, suiteOwnPids } = makeCtx({
      harness: { childPid: 4242, isError: false, timedOut: false, text: "ok" },
      childAlive: false,
    });

    const result = await record(ctx, {
      area: "operations",
      tool: "list_access_operations",
      args: {},
      options: { expected: "success" },
    });

    expect(result.childPid).toBe(4242);
    expect(suiteOwnPids.has(4242)).toBe(false);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.tool).toBe("list_access_operations:zombie-check");
    expect(rows[1]?.pass).toBe(true);
  });

  it("H7b — child lingers after the tool: throws UNSAFE-STOP and leaves PID in suiteOwnPids", async () => {
    processTable.mockReturnValueOnce({
      status: 0,
      stdout: '[{"CommandLine":"private-sentinel\ntruncated"}]',
      stderr: "",
    });
    const { ctx, rows, suiteOwnPids, processObj, errors, logs } = makeCtx({
      harness: { childPid: 9999, isError: false, timedOut: false, text: "ok" },
      childAlive: true,
    });

    await expect(
      record(ctx, {
        area: "operations",
        tool: "list_access_operations",
        args: {},
        options: { expected: "success" },
      }),
    ).rejects.toThrow(/UNSAFE-STOP/);

    // The child lingered, so the zombie-check row must be FAIL and the
    // PID must remain in the watchlist (the next preflight will retry).
    expect(suiteOwnPids.has(9999)).toBe(true);
    expect(processObj.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("process-table-unavailable");
    expect([...errors, ...logs].join("\n")).not.toContain("private-sentinel");
    expect(rows[1]?.tool).toBe("list_access_operations:zombie-check");
    expect(rows[1]?.pass).toBe(false);
  });

  it.each(["ENOENT", "ETIMEDOUT"])(
    "keeps the snapshot error code %s on UNSAFE-STOP",
    async (code) => {
      processTable.mockReturnValueOnce({
        status: null,
        error: Object.assign(new Error("private-sentinel"), { code }),
        stderr: "private-sentinel",
      });
      const { ctx, rows, suiteOwnPids, processObj, errors, logs } = makeCtx({
        harness: { childPid: 9999, text: "ok" },
        childAlive: true,
      });

      await expect(
        record(ctx, { area: "operations", tool: "list_access_operations" }),
      ).rejects.toThrow(/UNSAFE-STOP/);

      expect(processObj.exitCode).toBe(1);
      expect(suiteOwnPids.has(9999)).toBe(true);
      expect(rows[1]).toMatchObject({ tool: "list_access_operations:zombie-check", pass: false });
      expect([...errors, ...logs].join("\n")).not.toContain("private-sentinel");
      expect(logs.join("\n")).toContain(`process-table-unavailable status=null error=${code}`);
    },
  );

  // #1899 (run 40286564767): the call's wrapper exited and Windows handed its PID to a later
  // process, so `kill(pid, 0)` kept answering for the whole sampling window. Only the process
  // table is faked here; the PID answers for real (it is this test process).
  describe("H7d — a reused child PID is judged by its identity (#1899)", () => {
    const spawnedAtMs = 1_700_000_000_000;
    const tableWith = (creationMs: number) =>
      [
        '"ProcessId","ParentProcessId","Name","CreationMs"',
        `"${process.pid}","1","node.exe","${creationMs}"`,
      ].join("\r\n");
    const identityAwareCtx = (creationMs: number) => {
      resetDescendantWalkDiagnostics();
      const made = makeCtx({ harness: { childPid: process.pid, text: "ok" } });
      made.ctx.callMcp = async () => ({ ...made.harness, spawnedAtMs });
      made.ctx.isOwnPidAlive = (pid: number, options: Record<string, unknown> = {}) =>
        isPidOrDescendantAlive(pid, undefined, {
          ...options,
          probeFn: () => tableWith(creationMs),
        });
      return made;
    };

    it("passes clean when the answering PID was created after the spawn", async () => {
      const { ctx, rows } = identityAwareCtx(spawnedAtMs + 60_000);

      await record(ctx, { area: "operations", tool: "list_access_operations" });

      expect(rows[1]?.tool).toBe("list_access_operations:zombie-check");
      expect(rows[1]?.pass).toBe(true);
      expect(rows[1]?.summary).toBe("clean");
    });

    it("still stops when the answering PID is the call's own child", async () => {
      const { ctx, rows, processObj, logs } = identityAwareCtx(spawnedAtMs - 10);

      await expect(
        record(ctx, { area: "operations", tool: "list_access_operations" }),
      ).rejects.toThrow(/UNSAFE-STOP/);
      expect(rows[1]?.pass).toBe(false);
      expect(processObj.exitCode).toBe(1);
      expect(logs.join("\n")).toContain(`childPid=${process.pid} rows=0`);
    }, 15_000);
  });

  it("H7c — leaked PID detected at preflight throws REFUSE-START before any tool runs", async () => {
    const { ctx, rows } = makeCtx({
      preflight: { found: true, pids: [4242] },
      harness: { childPid: 0, isError: false, timedOut: false, text: "ok" },
    });

    await expect(
      record(ctx, {
        area: "operations",
        tool: "list_access_operations",
        args: {},
        options: { expected: "success" },
      }),
    ).rejects.toThrow(/REFUSE-START before list_access_operations/);

    // Preflight emitted exactly one FAIL row; the tool itself never ran,
    // so the rows array has the preflight row only.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tool).toBe("list_access_operations:preflight");
    expect(rows[0]?.pass).toBe(false);
  });
});
