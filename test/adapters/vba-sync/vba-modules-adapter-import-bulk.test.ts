import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeTransactionalFileSystem } from "../../../src/adapters/vba-sync/node-transactional-file-system";
import { VbaModulesAdapter } from "../../../src/adapters/vba-sync/vba-modules-adapter";
import {
  type VbaManagerExecutor,
  VbaSyncAdapter,
} from "../../../src/adapters/vba-sync/vba-sync-adapter";
import { successResult } from "../../../src/core/contracts/index";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup.js";

const validModule = "Option Compare Database\r\nOption Explicit\r\n";

interface CapturedChunkCall {
  moduleNames: string[];
}

function buildAdapter(executor: VbaManagerExecutor, accessPath = "C:/db/front.accdb") {
  return new VbaSyncAdapter({
    preflightCleanup: noopPreflightCleanup(),
    executor,
    scriptPath: "scripts/dysflow-vba-manager.ps1",
    accessPath,
    destinationRoot: "C:/repo/src",
    env: {},
  });
}

describe("VbaModulesAdapter — import_modules bulk by directory (#807 Feature 2)", () => {
  let tmpRoot: string;
  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), "dysflow-bulk-impl-"));
  });
  afterEach(async () => {
    if (tmpRoot) {
      const { rm } = await import("node:fs/promises");
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { files: [], options: {}, expected: [] },
    { files: ["Main.bas", "sub/Helper.cls"], options: {}, expected: ["Helper", "Main"] },
    { files: ["Main.bas", "sub/Helper.cls"], options: { recursive: false }, expected: ["Main"] },
    {
      files: ["Test_One.bas", "Main.bas", "Form_Bad.form.txt"],
      options: { includeTests: false, filePattern: "*.bas" },
      expected: ["Main"],
    },
    { files: ["Form_Bad.form.txt"], options: { includeForms: false }, expected: [] },
    { files: ["Form_Bad.form.txt"], options: { filePattern: "*.bas" }, expected: [] },
  ])(
    "previews exactly the applied directory selection: %j",
    async ({ files, options, expected }) => {
      const calls: string[][] = [];
      const run = async (apply: boolean) => {
        const root = join(tmpRoot, apply ? "apply" : "preview");
        await mkdir(join(root, "sub"), { recursive: true });
        for (const file of files)
          await writeFile(
            join(root, file),
            file.endsWith(".txt") ? "Begin Form\r\nBegin Section" : validModule,
          );
        const accessPath = join(root, "front.accdb");
        await writeFile(accessPath, "");
        const adapter = new VbaSyncAdapter({
          preflightCleanup: noopPreflightCleanup(),
          executor: async (request) => {
            calls.push([...(request.moduleNames ?? [])]);
            return {
              exitCode: 0,
              stdout: "DYSFLOW_RESULT []",
              stderr: "",
              durationMs: 1,
              timedOut: false,
            };
          },
          scriptPath: "scripts/dysflow-vba-manager.ps1",
          accessPath,
          destinationRoot: root,
          env: {},
        });
        return adapter.execute("import_modules", {
          sourceDir: root,
          apply,
          chunkSize: 1,
          ...options,
        });
      };
      expect(await run(false)).toMatchObject({
        ok: true,
        data: { modulesPlanned: expected, modulesCount: expected.length, errors: [] },
      });
      expect(calls).toEqual([]);
      const applied = await run(true);
      if (!applied.ok) throw new Error(applied.error.message);
      expect(applied.data).toMatchObject({ summary: { total: expected.length } });
      expect(calls.flat()).toEqual(expected);
    },
  );

  it("reports selected lint errors before refusing to write", async () => {
    await writeFile(join(tmpRoot, "Broken.bas"), "");
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor: async () => {
        throw new Error("unexpected Access call");
      },
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: join(tmpRoot, "front.accdb"),
      destinationRoot: tmpRoot,
      env: {},
    });
    const params = { sourceDir: tmpRoot };
    expect(await adapter.execute("import_modules", { ...params, apply: false })).toMatchObject({
      ok: true,
      data: { warnings: expect.arrayContaining([expect.stringContaining("option-declaration")]) },
    });
    expect(await adapter.execute("import_modules", { ...params, apply: true })).toMatchObject({
      ok: false,
      error: { code: "LINT_FINDINGS_ERROR" },
    });
  });

  it("rechecks malformed forms added after a directory preview", async () => {
    const adapter = buildAdapter(async () => {
      throw new Error("unexpected Access call");
    });
    const params = { sourceDir: tmpRoot, apply: true };
    expect(await adapter.execute("import_modules", { ...params, dryRun: true })).toMatchObject({
      ok: true,
      data: { modulesCount: 0 },
    });
    await writeFile(join(tmpRoot, "Form_Bad.form.txt"), "Begin Form\r\nBegin Section");
    expect(await adapter.execute("import_modules", params)).toMatchObject({
      ok: false,
      error: { code: "FORM_SOURCE_MALFORMED" },
    });
    expect(await adapter.execute("import_modules", { ...params, dryRun: true })).toMatchObject({
      ok: true,
      data: {
        modulesPlanned: ["Form_Bad"],
        errors: expect.arrayContaining([expect.stringContaining("FORM_SOURCE_MALFORMED")]),
      },
    });
  });

  it("moduleNames provided — current path, no behavior change", async () => {
    const captured: CapturedChunkCall[] = [];
    const executor: VbaManagerExecutor = async (request) => {
      captured.push({ moduleNames: [...(request.moduleNames ?? [])] });
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = buildAdapter(executor);
    const result = await adapter.execute("import_modules", {
      moduleNames: ["ModA", "ModB"],
      apply: true,
    });
    expect(result.ok).toBe(true);
    expect(captured).toHaveLength(1);
    const firstCall = captured[0];
    expect(firstCall?.moduleNames).toEqual(["ModA", "ModB"]);
  });

  it("sourceDir + no moduleNames — walks the directory and dispatches chunks", async () => {
    await mkdir(tmpRoot, { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      await writeFile(join(tmpRoot, `Mod${i}.bas`), validModule);
    }
    const captured: CapturedChunkCall[] = [];
    const executor: VbaManagerExecutor = async (request) => {
      captured.push({ moduleNames: [...(request.moduleNames ?? [])] });
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as { summary: { total: number; chunks: { planned: number } } };
    expect(data.summary.total).toBe(4);
    expect(captured.length).toBeGreaterThanOrEqual(1);
    const allNames = [...captured.flatMap((c) => c.moduleNames)].sort();
    expect(allNames).toEqual(["Mod0", "Mod1", "Mod2", "Mod3"]);
  });

  it("recursive: false — only top-level files (no subdirs)", async () => {
    await mkdir(join(tmpRoot, "sub"), { recursive: true });
    await writeFile(join(tmpRoot, "TopMod.bas"), validModule);
    await writeFile(join(tmpRoot, "sub", "NestedMod.bas"), validModule);
    const captured: CapturedChunkCall[] = [];
    const executor: VbaManagerExecutor = async (request) => {
      captured.push({ moduleNames: [...(request.moduleNames ?? [])] });
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      recursive: false,
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as { summary: { total: number } };
    expect(data.summary.total).toBe(1);
    const allNames = captured.flatMap((c) => c.moduleNames);
    expect(allNames).toEqual(["TopMod"]);
  });

  it("filePattern: 'Test_*' — only matching files", async () => {
    await mkdir(tmpRoot, { recursive: true });
    await writeFile(join(tmpRoot, "Test_One.bas"), validModule);
    await writeFile(join(tmpRoot, "Test_Two.bas"), validModule);
    await writeFile(join(tmpRoot, "Production.bas"), validModule);
    const captured: CapturedChunkCall[] = [];
    const executor: VbaManagerExecutor = async (request) => {
      captured.push({ moduleNames: [...(request.moduleNames ?? [])] });
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      filePattern: "Test_*",
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as { summary: { total: number } };
    expect(data.summary.total).toBe(2);
    const allNames = captured.flatMap((c) => c.moduleNames).sort();
    expect(allNames).toEqual(["Test_One", "Test_Two"]);
  });

  it("includeTests: false — Test_*.bas excluded", async () => {
    await mkdir(tmpRoot, { recursive: true });
    await writeFile(join(tmpRoot, "Test_One.bas"), validModule);
    await writeFile(join(tmpRoot, "Production.bas"), validModule);
    const captured: CapturedChunkCall[] = [];
    const executor: VbaManagerExecutor = async (request) => {
      captured.push({ moduleNames: [...(request.moduleNames ?? [])] });
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      includeTests: false,
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as { summary: { total: number } };
    expect(data.summary.total).toBe(1);
    const allNames = captured.flatMap((c) => c.moduleNames);
    expect(allNames).toEqual(["Production"]);
  });

  it("includeForms: false — Form_*/Report_* excluded", async () => {
    await mkdir(tmpRoot, { recursive: true });
    await writeFile(join(tmpRoot, "Production.bas"), validModule);
    await writeFile(join(tmpRoot, "Form_Main.cls"), validModule);
    await writeFile(join(tmpRoot, "Form_Main.form.txt"), "");
    await writeFile(join(tmpRoot, "Report_Run.cls"), validModule);
    const captured: CapturedChunkCall[] = [];
    const executor: VbaManagerExecutor = async (request) => {
      captured.push({ moduleNames: [...(request.moduleNames ?? [])] });
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      includeForms: false,
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as { summary: { total: number } };
    expect(data.summary.total).toBe(1);
    const allNames = captured.flatMap((c) => c.moduleNames);
    expect(allNames).toEqual(["Production"]);
  });

  it("chunkSize: 5 — modules chunked into groups of 5", async () => {
    await mkdir(tmpRoot, { recursive: true });
    for (let i = 0; i < 12; i += 1) {
      await writeFile(join(tmpRoot, `Mod${i}.bas`), validModule);
    }
    const captured: CapturedChunkCall[] = [];
    const executor: VbaManagerExecutor = async (request) => {
      captured.push({ moduleNames: [...(request.moduleNames ?? [])] });
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      chunkSize: 5,
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as { summary: { chunks: { planned: number } } };
    expect(data.summary.chunks.planned).toBe(3);
    const sizes = captured.map((c) => c.moduleNames.length);
    expect(sizes.sort()).toEqual([2, 5, 5]);
  });

  it("reports the recoverable candidate and both failures when bulk rollback is blocked", async () => {
    const accessPath = join(tmpRoot, "front.accdb");
    await writeFile(accessPath, "original");
    await writeFile(join(tmpRoot, "Main.bas"), validModule);
    let candidate: string | undefined;
    const adapter = buildAdapter(async (request) => {
      candidate = request.accessPath;
      if (!candidate || candidate === accessPath) throw new Error("Expected staged import");
      await writeFile(candidate, "partial import");
      return {
        exitCode: 1,
        stdout:
          'DYSFLOW_RESULT {"ok":false,"error":{"code":"VBA_MODULE_NOT_FOUND","message":"Main missing"}}',
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    }, accessPath);
    const cleanup = vi
      .spyOn(nodeTransactionalFileSystem, "rm")
      .mockRejectedValue(Object.assign(new Error("snapshot locked"), { code: "EBUSY" }));
    try {
      const result = await adapter.execute("import_modules", {
        sourceDir: tmpRoot,
        apply: true,
        transactional: true,
      });
      const digest = createHash("sha256").update("original").digest("hex");
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "TRANSACTIONAL_ROLLBACK_FAILED",
          details: {
            stagingPath: candidate,
            originalError: {
              code: "VBA_MODULE_NOT_FOUND",
              message: expect.stringContaining("Main missing"),
            },
            rollbackError: { code: "EBUSY", message: "snapshot locked" },
          },
        },
        diagnostics: [{ source: "transactional", message: expect.stringContaining(digest) }],
      });
      expect(await readFile(accessPath, "utf8")).toBe("original");
      if (!candidate) throw new Error("Expected recovery path");
      expect(await readFile(candidate, "utf8")).toBe("partial import");
    } finally {
      cleanup.mockRestore();
    }
  });

  it("onChunkError: abort — first chunk failure aborts all", async () => {
    await mkdir(tmpRoot, { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      await writeFile(join(tmpRoot, `Mod${i}.bas`), validModule);
    }
    let chunkIndex = 0;
    const executor: VbaManagerExecutor = async (_request) => {
      const ci = chunkIndex;
      chunkIndex += 1;
      if (ci === 0) {
        return {
          exitCode: 1,
          stdout:
            'DYSFLOW_RESULT {"ok":false,"error":{"code":"VBA_MODULE_NOT_FOUND","message":"synthetic"}}',
          stderr: "",
          durationMs: 1,
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      chunkSize: 2,
      onChunkError: "abort",
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as {
      chunkFailures: unknown[];
      summary: { chunks: { failed: number } };
    };
    expect(data.chunkFailures.length).toBe(1);
    expect(data.summary.chunks.failed).toBe(1);
  });

  it("onChunkError: continue (default) — first chunk failure continues with remaining chunks", async () => {
    await mkdir(tmpRoot, { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      await writeFile(join(tmpRoot, `Mod${i}.bas`), validModule);
    }
    let chunkIndex = 0;
    const executor: VbaManagerExecutor = async () => {
      const ci = chunkIndex;
      chunkIndex += 1;
      if (ci === 0) {
        return {
          exitCode: 1,
          stdout:
            'DYSFLOW_RESULT {"ok":false,"error":{"code":"VBA_MODULE_NOT_FOUND","message":"synthetic"}}',
          stderr: "",
          durationMs: 1,
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      chunkSize: 2,
      apply: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const data = result.data as {
      chunkFailures: unknown[];
      summary: { chunks: { failed: number; applied: number } };
    };
    expect(data.summary.chunks.failed).toBe(1);
    expect(data.summary.chunks.applied).toBeGreaterThanOrEqual(1);
  });

  it("dryRun: true — returns plan without writing", async () => {
    await mkdir(tmpRoot, { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      await writeFile(join(tmpRoot, `Mod${i}.bas`), validModule);
    }
    let called = 0;
    const executor: VbaManagerExecutor = async () => {
      called += 1;
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      dryRun: true,
      apply: true,
    });
    expect(result.ok).toBe(true);
    expect(called).toBe(0);
  });

  it("apply: true — executes the imports", async () => {
    await mkdir(tmpRoot, { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      await writeFile(join(tmpRoot, `Mod${i}.bas`), validModule);
    }
    let called = 0;
    const executor: VbaManagerExecutor = async () => {
      called += 1;
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT []",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    };
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor,
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath: "C:/db/front.accdb",
      destinationRoot: tmpRoot,
      env: {},
    });
    const result = await adapter.execute("import_modules", {
      sourceDir: tmpRoot,
      apply: true,
    });
    expect(result.ok).toBe(true);
    expect(called).toBeGreaterThanOrEqual(1);
  });
});

describe("VbaModulesAdapter — handles() (#807 Feature 2)", () => {
  it("handles import_modules", () => {
    expect(VbaModulesAdapter.handles("import_modules")).toBe(true);
  });
});

// Suppress unused import lint warnings for re-exported helpers used by callers.
void successResult;
