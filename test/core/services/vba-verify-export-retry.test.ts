import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ComparisonFileSystemPort,
  compareSourceAgainstBinary,
  type VbaComparisonContext,
} from "../../../src/core/services/vba-source-comparison";
import { resolveDestinationRootForTest } from "../../_helpers/resolve-destination-root.js";

const realFs: ComparisonFileSystemPort = {
  copyFile,
  mkdtemp,
  readdir: (p) => readdir(p, { withFileTypes: true }),
  readFile: (p, enc) => readFile(p, enc),
  rm,
  tmpdir,
  writeFile,
};

describe("compareSourceAgainstBinary transient DCOM/CLR retry on focused high-budget verify_code", () => {
  const createdDirs: string[] = [];

  afterEach(async () => {
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  const cases = [null, -65536, 4294901760].flatMap((exitCode) => [
    { exitCode, recover: true, attempts: 2 },
    { exitCode, recover: false, attempts: 2 },
  ]);
  cases.push({ exitCode: 1, recover: false, attempts: 1 });

  it.each(cases)("isolates focused exports: %j", async ({ exitCode, recover, attempts }) => {
    const root = await mkdtemp(join(tmpdir(), "dysflow-verify-retry-"));
    createdDirs.push(root);
    const srcRoot = join(root, "src");
    await mkdir(join(srcRoot, "classes"), { recursive: true });
    await writeFile(
      join(srcRoot, "classes", "Issue1817Class.cls"),
      'Attribute VB_Name = "Issue1817Class"\r\nPublic Const Marker As String = "OK"\r\n',
      "utf8",
    );
    const accessPath = join(root, "Fixture.accdb");
    await writeFile(accessPath, "fake-accdb-bytes", "utf8");

    let exportCalls = 0;
    let preflightCalls = 0;
    const timeoutsObserved: number[] = [];
    const snapshots = new Set<string>();
    const destinations = new Set<string>();

    const resolvedDestinationRoot = await resolveDestinationRootForTest(srcRoot);
    const ctx: VbaComparisonContext = {
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      resolveExecutionTarget: async () => ({
        ok: true,
        data: {
          accessPath,
          destinationRoot: resolvedDestinationRoot,
          projectRoot: root,
          timeoutMs: 240_000,
        },
        diagnostics: [],
        durationMs: 0,
      }),
      validateStrictContext: () => ({
        ok: true,
        data: undefined,
        diagnostics: [],
        durationMs: 0,
      }),
      runPreflightCleanup: async () => {
        preflightCalls += 1;
        return { cleaned: [], killed: [], orphanedKilled: [], errors: [] };
      },
      runVbaManager: async (req) => {
        exportCalls += 1;
        timeoutsObserved.push(req.timeoutMs);
        if (!req.accessPath || req.accessPath === accessPath) throw new Error("Expected a copy");
        snapshots.add(req.accessPath);
        destinations.add(req.destinationRoot);
        expect(await readFile(req.accessPath, "utf8")).toBe("fake-accdb-bytes");
        await writeFile(req.accessPath, "runner mutation");
        if (exportCalls === 1 || !recover) {
          return {
            exitCode,
            stdout: "",
            stderr: `export failure ${exportCalls}`,
            durationMs: exitCode === null ? req.timeoutMs : 40,
            timedOut: exitCode === null,
          };
        }
        await mkdir(join(req.destinationRoot, "classes"), { recursive: true });
        await writeFile(
          join(req.destinationRoot, "classes", "Issue1817Class.cls"),
          'Attribute VB_Name = "Issue1817Class"\r\nPublic Const Marker As String = "OK"\r\n',
          "utf8",
        );
        return {
          exitCode: 0,
          stdout: 'DYSFLOW_RESULT {"ok":true,"exported":["Issue1817Class"]}\n',
          stderr: "",
          durationMs: 1200,
          timedOut: false,
        };
      },
    };

    const result = await compareSourceAgainstBinary(
      { moduleNames: ["Issue1817Class"], timeoutMs: 240_000 },
      ctx,
      realFs,
    );

    expect(exportCalls).toBe(attempts);
    expect(snapshots.size).toBe(attempts);
    expect(destinations.size).toBe(attempts);
    expect(await readFile(accessPath, "utf8")).toBe("fake-accdb-bytes");
    for (const path of [...snapshots, ...destinations]) {
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(preflightCalls).toBe(attempts + Number(!recover && exitCode === null));
    // Attempt 1 leaves headroom for Attempt 2 instead of consuming the entire 240s budget
    expect(timeoutsObserved[0]).toBeLessThanOrEqual(135_000);
    expect(result.ok).toBe(recover);
    if (result.ok) {
      expect(result.data.actionableOk).toBe(true);
    } else if (exitCode === null) {
      expect(result.error).toMatchObject({
        code: "VBA_MANAGER_TIMEOUT",
        retryable: true,
        details: { phase: "export", moduleNames: ["Issue1817Class"] },
      });
    } else {
      expect(result.error.code).toBe("VBA_MANAGER_FAILED");
      expect(result.error.message).toContain(`exit code ${exitCode}: export failure ${attempts}`);
    }
  });
});
