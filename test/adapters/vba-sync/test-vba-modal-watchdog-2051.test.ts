import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VBA_SYNC_TOOL_SCHEMAS } from "../../../src/adapters/mcp/schemas/vba-sync-schemas";
import {
  type VbaManagerExecutionRequest,
  VbaSyncAdapter,
} from "../../../src/adapters/vba-sync/vba-sync-adapter";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup.js";

/**
 * #2051 — the PowerShell runner's modal watcher turns a blocking dialog (or a
 * stall) into a typed failure envelope. The adapter must pass that code and its
 * evidence through unchanged, and forward the optional `stallTimeoutMs`.
 *
 * The VBA-manager executor is faked (the PowerShell/Access boundary).
 */
async function runTestVba(
  params: Record<string, unknown>,
  envelope: Record<string, unknown> | undefined,
) {
  const root = await mkdtemp(join(tmpdir(), "dysflow-2051-"));
  const requests: VbaManagerExecutionRequest[] = [];
  const adapter = new VbaSyncAdapter({
    accessPath: join(root, "front.accdb"),
    destinationRoot: root,
    preflightCleanup: noopPreflightCleanup(),
    env: {},
    executor: async (request: VbaManagerExecutionRequest) => {
      requests.push(request);
      return envelope === undefined
        ? {
            exitCode: 0,
            stdout: `DYSFLOW_RESULT ${JSON.stringify({ tests: [{ procedure: "Test_Foo", ok: true }] })}`,
            stderr: "",
            durationMs: 1,
            timedOut: false,
          }
        : {
            exitCode: 1,
            stdout: `DYSFLOW_RESULT ${JSON.stringify(envelope)}`,
            stderr: "",
            durationMs: 1,
            timedOut: false,
          };
    },
  });
  const result = await adapter.execute("test_vba", {
    proceduresJson: JSON.stringify(["Test_Foo"]),
    apply: true,
    ...params,
  });
  return { result, requests };
}

const dialog = { title: "Microsoft Access", text: "¿Guardar los cambios?", buttons: ["Sí", "No"] };

describe("test_vba modal watchdog (#2051)", () => {
  it.each([
    ["VBA_RUNTIME_ERROR_DIALOG", { currentTest: "Test_Foo", action: "pressed", dialog }],
    ["VBA_MODAL_BLOCKED", { currentTest: "Test_Foo", action: "terminated", dialog }],
    ["VBA_TEST_STALLED", { currentTest: "Test_Foo", action: "terminated", stallTimeoutMs: 900 }],
  ])("surfaces %s with its evidence and a remediation", async (code, details) => {
    const { result } = await runTestVba(
      {},
      { ok: false, phase: "test", error: { code, message: "blocked", details } },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe(code);
    expect(result.error.details).toMatchObject(details);
    expect(result.error.remediation).not.toMatch(/Review the error message and correct/);
  });

  it("reports a dismissed compile dialog as VBA_COMPILE_ERROR with module, line and dialog", async () => {
    const { result } = await runTestVba(
      {},
      {
        ok: false,
        phase: "test",
        error: {
          code: "VBA_COMPILE_ERROR",
          message: "A VBA compile-error dialog blocked test 'Test_Foo'",
          details: { currentTest: "Test_Foo", action: "pressed", dialog },
        },
        component: "modBroken",
        line: 17,
      },
    );
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("VBA_COMPILE_ERROR");
    expect(result.error.details).toMatchObject({
      firstError: { module: "modBroken", line: 17 },
      dialog,
      currentTest: "Test_Foo",
    });
  });

  it("forwards explicit stallTimeoutMs and defaults omitted stallTimeoutMs to project timeoutMs (#2046)", async () => {
    const withStall = await runTestVba({ stallTimeoutMs: 900 }, undefined);
    expect(withStall.requests[0]?.extra.stallTimeoutMs).toBe(900);

    const without = await runTestVba({}, undefined);
    expect(without.requests[0]?.extra.stallTimeoutMs).toBe(30_000);
  });

  it("advertises stallTimeoutMs as an optional positive number on the test_vba schema", () => {
    const properties = VBA_SYNC_TOOL_SCHEMAS.test_vba.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.stallTimeoutMs).toMatchObject({ type: "number", minimum: 1 });
    expect(VBA_SYNC_TOOL_SCHEMAS.test_vba.required ?? []).not.toContain("stallTimeoutMs");
  });
});
