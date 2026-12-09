import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDysflowMcpTools } from "../../../src/adapters/mcp/tools.js";
import {
  type VbaManagerExecutionRequest,
  VbaSyncAdapter,
} from "../../../src/adapters/vba-sync/vba-sync-adapter.js";
import { successResult } from "../../../src/core/contracts/index.js";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup.js";

/**
 * Issue #2053 — opt-in compile of the user's binary through a verified copy and backup.
 *
 * Tests exercise the real MCP dispatch + VbaSyncAdapter ports with only the
 * PowerShell/Access runner boundary faked.
 */
async function createCompileBinaryHarness(options?: {
  writesEnabled?: boolean;
  writeExecutionPolicy?: "safe-by-default" | "developer";
  runnerOutcome?: (request: VbaManagerExecutionRequest) => {
    exitCode: number;
    envelope: Record<string, unknown>;
  };
}) {
  const root = await mkdtemp(join(tmpdir(), "dysflow-2053-"));
  const srcDir = join(root, "src");
  await mkdir(srcDir, { recursive: true });
  const accessPath = join(root, "front.accdb");
  const originalBytes = Buffer.from("ORIGINAL-ACCDB-BYTES", "utf8");
  await writeFile(accessPath, originalBytes);

  const requests: VbaManagerExecutionRequest[] = [];
  const vbaAdapter = new VbaSyncAdapter({
    cwd: root,
    accessPath,
    destinationRoot: srcDir,
    preflightCleanup: noopPreflightCleanup(),
    env: {},
    executor: async (request: VbaManagerExecutionRequest) => {
      requests.push(request);
      const scripted = options?.runnerOutcome?.(request) ?? {
        exitCode: 0,
        envelope:
          request.extra.readOnly === true
            ? {
                dryRun: true,
                willExecute: false,
                targetPath: accessPath,
                backupPath: join(root, "front.pre-compile-20261208-100000000.accdb"),
                currentlyCompiled: false,
              }
            : {
                dryRun: false,
                compiled: true,
                verified: true,
                targetPath: accessPath,
                backupPath: join(root, "front.pre-compile-20261208-100000000.accdb"),
              },
      };
      return {
        exitCode: scripted.exitCode,
        stdout: `DYSFLOW_RESULT ${JSON.stringify(scripted.envelope)}`,
        stderr: "",
        durationMs: 2,
        timedOut: false,
      };
    },
  });

  const tools = createDysflowMcpTools({
    writes: options?.writesEnabled ?? true,
    writeExecutionPolicy: options?.writeExecutionPolicy ?? "safe-by-default",
    services: {
      vbaService: { execute: async () => successResult({ returnValue: "ok" }) },
      vbaSyncToolService: vbaAdapter,
      queryService: { execute: async () => successResult({ rows: [] }) },
      diagnosticsService: { run: async () => successResult({ checks: [] }) },
    },
  });

  const compileTool = tools.find((candidate) => candidate.name === "compile_binary");
  if (compileTool === undefined) {
    throw new Error("Expected compile_binary tool to be registered");
  }
  return { root, accessPath, originalBytes, requests, vbaAdapter, compileTool };
}

function readEnvelope(response: {
  structuredContent?: unknown;
  content: ReadonlyArray<{ text: string }>;
}): Record<string, unknown> {
  if (response.structuredContent !== undefined && response.structuredContent !== null) {
    return response.structuredContent as Record<string, unknown>;
  }
  return JSON.parse(response.content.map((item) => item.text).join("\n")) as Record<
    string,
    unknown
  >;
}

describe("compile_binary MCP tool (#2053)", () => {
  it("is advertised, plan-first by default even under developer write policy, and writes nothing", async () => {
    const harness = await createCompileBinaryHarness({ writeExecutionPolicy: "developer" });
    expect(harness.compileTool).toBeDefined();

    const response = await harness.compileTool.handler({ cwd: harness.root });
    expect(response.isError).not.toBe(true);
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.action).toBe("Compile-Binary");
    expect(harness.requests[0]?.extra.readOnly).toBe(true);

    const structured = readEnvelope(response);
    expect(structured).toMatchObject({
      dryRun: true,
      willExecute: false,
      targetPath: harness.accessPath,
      currentlyCompiled: false,
    });
    expect(String(structured.backupPath)).toContain(".pre-compile-");

    expect(await readFile(harness.accessPath)).toEqual(harness.originalBytes);
    expect(await readdir(harness.root)).toEqual(["front.accdb", "src"]);
  });

  it("allows plan mode when writes are disabled and blocks apply:true with MCP_WRITES_DISABLED", async () => {
    const harness = await createCompileBinaryHarness({ writesEnabled: false });
    expect(harness.compileTool).toBeDefined();

    const plan = await harness.compileTool.handler({ cwd: harness.root });
    expect(plan.isError).not.toBe(true);
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.extra.readOnly).toBe(true);

    const blocked = await harness.compileTool.handler({ cwd: harness.root, apply: true });
    expect(blocked.isError).toBe(true);
    expect(blocked.error?.code).toBe("MCP_WRITES_DISABLED");
    expect(harness.requests).toHaveLength(1);
  });

  it("returns VBA_COMPILE_ERROR with #2051 dialog and module/line evidence on compile failure without touching the original", async () => {
    const dialog = {
      title: "Microsoft Visual Basic for Applications",
      text: "Compile error:\nVariable not defined",
      buttons: ["OK", "Help"],
    };
    const harness = await createCompileBinaryHarness({
      runnerOutcome: () => ({
        exitCode: 1,
        envelope: {
          ok: false,
          phase: "compile",
          error: {
            code: "VBA_COMPILE_ERROR",
            message: "A VBA compile-error dialog blocked binary compilation",
            details: { action: "pressed", dialog },
          },
          component: "modBroken",
          line: 23,
        },
      }),
    });

    const response = await harness.compileTool.handler({ cwd: harness.root, apply: true });
    expect(response.isError).toBe(true);
    expect(response.error?.code).toBe("VBA_COMPILE_ERROR");
    expect(response.error?.details).toMatchObject({
      dialog,
      firstError: { module: "modBroken", line: 23 },
    });
    expect(await readFile(harness.accessPath)).toEqual(harness.originalBytes);
  });

  it("refuses a locked .accdb with ACCESS_DATABASE_LOCKED", async () => {
    const harness = await createCompileBinaryHarness({
      runnerOutcome: () => ({
        exitCode: 1,
        envelope: {
          ok: false,
          error: {
            code: "ACCESS_DATABASE_LOCKED",
            message: "Database is locked by machine 'DEVBOX', user 'alice'.",
            machine: "DEVBOX",
            user: "alice",
            remediation: "Close the interactive Access session that holds the lock, then retry.",
          },
        },
      }),
    });

    const response = await harness.compileTool.handler({ cwd: harness.root, apply: true });
    expect(response.isError).toBe(true);
    expect(response.error?.code).toBe("ACCESS_DATABASE_LOCKED");
    expect(response.error?.details).toMatchObject({ machine: "DEVBOX", user: "alice" });
  });

  it("returns compiled:true and backupPath when apply:true succeeds", async () => {
    const harness = await createCompileBinaryHarness();

    const response = await harness.compileTool.handler({ cwd: harness.root, apply: true });
    expect(response.isError).not.toBe(true);
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.action).toBe("Compile-Binary");
    expect(harness.requests[0]?.extra.readOnly).not.toBe(true);

    const payload = readEnvelope(response);
    expect(payload).toMatchObject({
      dryRun: false,
      compiled: true,
      verified: true,
      targetPath: harness.accessPath,
    });
    expect(String(payload.backupPath)).toContain(".pre-compile-");
  });

  it("reports compiled:false and verified:false without error when document modules cannot reach IsCompiled headlessly (#543/#547)", async () => {
    const harness = await createCompileBinaryHarness({
      runnerOutcome: () => ({
        exitCode: 0,
        envelope: {
          dryRun: false,
          compiled: false,
          verified: false,
          targetPath: "C:\\proj\\front.accdb",
          backupPath: null,
          reason:
            "The project contains form or report code-behind that Access cannot verify as compiled headlessly (#543/#547); the original binary was left untouched.",
        },
      }),
    });

    const response = await harness.compileTool.handler({ cwd: harness.root, apply: true });
    expect(response.isError).not.toBe(true);
    expect(readEnvelope(response)).toMatchObject({
      dryRun: false,
      compiled: false,
      verified: false,
      backupPath: null,
    });
  });

  it("surfaces BINARY_REPLACE_LOCKED as retryable with replacement details and actionable remediation", async () => {
    const harness = await createCompileBinaryHarness({
      runnerOutcome: () => ({
        exitCode: 1,
        envelope: {
          ok: false,
          phase: "replace",
          error: {
            code: "BINARY_REPLACE_LOCKED",
            message:
              "BINARY_REPLACE_LOCKED: Target binary remained locked across 8 swap attempts; the original binary was left untouched.",
            details: {
              targetPath: harness.accessPath,
              originalUntouched: true,
              restoredFromBackup: false,
              backupPath: null,
              backupFileName: null,
              attempts: 8,
            },
          },
        },
      }),
    });

    const coreResult = await harness.vbaAdapter.execute("compile_binary", {
      cwd: harness.root,
      apply: true,
    });
    expect(coreResult.ok).toBe(false);
    if (!coreResult.ok) {
      expect(coreResult.error.code).toBe("BINARY_REPLACE_LOCKED");
      expect(coreResult.error.retryable).toBe(true);
      expect(coreResult.error.details).toMatchObject({
        targetPath: harness.accessPath,
        originalUntouched: true,
        restoredFromBackup: false,
        backupPath: null,
        backupFileName: null,
        attempts: 8,
      });
    }

    const response = await harness.compileTool.handler({ cwd: harness.root, apply: true });
    expect(response.isError).toBe(true);
    expect(response.error?.code).toBe("BINARY_REPLACE_LOCKED");
    expect(response.error?.remediation).toMatch(/list_access_operations/);
    expect(response.error?.details).toMatchObject({
      targetPath: "[PATH]",
      originalUntouched: true,
      restoredFromBackup: false,
      backupPath: null,
      backupFileName: null,
      attempts: 8,
    });
  });
});
