/**
 * #2026 — `run_vba apply:true` answered PROCEDURE_NOT_FOUND for a module that
 * `import_modules` had just imported, while the dry run (which never reads
 * source) "resolved" it. The source preflight read every module file as UTF-8,
 * so a module saved as UTF-16 (PowerShell 5 `Out-File` default) or Windows-1252
 * (Access/VBE export default) decoded to text with no declarations.
 *
 * Production wiring on a real temp tree: disk file -> node resolver ->
 * AccessVbaService preflight. Only the Access runner is a test double.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeVbaSourceResolver } from "../../../src/adapters/services/node-vba-source-resolver.js";
import type { DysflowConfig } from "../../../src/core/config/dysflow-config.js";
import type { OperationResult } from "../../../src/core/contracts/index.js";
import type {
  AccessRunner,
  AccessRunnerOperation,
} from "../../../src/core/runner/access-runner.js";
import { AccessVbaService } from "../../../src/core/services/vba-service.js";

const config: DysflowConfig = {
  configSource: "explicit-request",
  allowWrites: true,
  accessDbPath: "C:/data/proj.accdb",
  timeoutMs: 30_000,
};

const probeSource = [
  'Attribute VB_Name = "zzTmpProbe"',
  "Option Compare Database",
  "Option Explicit",
  "",
  "Public Function ProbeFn() As String",
  '    MsgBox "acción"',
  '    ProbeFn = "OK"',
  "End Function",
  "",
].join("\r\n");

class RecordingRunner implements AccessRunner {
  public callCount = 0;
  async run<TData>(_operation: AccessRunnerOperation): Promise<OperationResult<TData>> {
    this.callCount += 1;
    return {
      ok: true,
      data: { returnValue: "OK" },
      diagnostics: [],
      durationMs: 1,
    } as unknown as OperationResult<TData>;
  }
  async runProbe<TData>(): Promise<OperationResult<TData>> {
    throw new Error("not used");
  }
}

function utf16le(text: string, bom: boolean): Buffer {
  const body = Buffer.from(text, "utf16le");
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

describe("#2026 — preflight reads module source in the encoding it was written in", () => {
  let root: string;
  let runner: RecordingRunner;
  let service: AccessVbaService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dysflow-2026-"));
    await mkdir(join(root, "modules"), { recursive: true });
    runner = new RecordingRunner();
    service = new AccessVbaService({
      runner,
      config: { ...config, destinationRoot: root },
      sourceResolver: createNodeVbaSourceResolver(root),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const write = (data: Buffer | string) => writeFile(join(root, "modules", "zzTmpProbe.bas"), data);

  it.each([
    ["UTF-16LE with BOM", () => utf16le(probeSource, true)],
    ["UTF-16LE without BOM", () => utf16le(probeSource, false)],
    [
      "UTF-16BE with BOM",
      () =>
        Buffer.concat([
          Buffer.from([0xfe, 0xff]),
          Buffer.from(utf16le(probeSource, false)).swap16(),
        ]),
    ],
    [
      "UTF-8 with BOM",
      () => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(probeSource, "utf8")]),
    ],
    ["UTF-8 without BOM", () => Buffer.from(probeSource, "utf8")],
    ["Windows-1252", () => Buffer.from(probeSource, "latin1")],
  ])("apply:true runs a module saved as %s", async (_label, make) => {
    await write(make());
    const resolver = createNodeVbaSourceResolver(root);
    expect(await resolver.resolveModuleSource("zzTmpProbe")).toBe(probeSource);
    expect(await resolver.resolveAllModuleSources()).toEqual({ zzTmpProbe: probeSource });
    const result = await service.execute({ moduleName: "", procedureName: "zzTmpProbe.ProbeFn" });
    expect(result.ok).toBe(true);
    expect(runner.callCount).toBe(1);
  });

  it("falls back to Windows-1252 for an invalid UTF-8 continuation", async () => {
    const [before, after] = probeSource.split("acción");
    await write(
      Buffer.concat([
        Buffer.from(before ?? ""),
        Buffer.from([0xc3, 0x28]),
        Buffer.from(after ?? ""),
      ]),
    );
    expect(await createNodeVbaSourceResolver(root).resolveModuleSource("zzTmpProbe")).toBe(
      probeSource.replace("acción", "Ã("),
    );
  });

  it("a module that really lacks the procedure is still PROCEDURE_NOT_FOUND", async () => {
    await write(utf16le(probeSource, true));
    const result = await service.execute({ moduleName: "", procedureName: "zzTmpProbe.Missing" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("PROCEDURE_NOT_FOUND");
    expect(runner.callCount).toBe(0);
  });

  it("the dry run still resolves module and procedure", async () => {
    await write(utf16le(probeSource, true));
    const result = await service.execute({
      moduleName: "",
      procedureName: "zzTmpProbe.ProbeFn",
      dryRun: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toMatchObject({
        dryRun: true,
        willExecute: false,
        moduleName: "zzTmpProbe",
        procedureName: "zzTmpProbe.ProbeFn",
      });
    }
    expect(runner.callCount).toBe(0);
  });
});
