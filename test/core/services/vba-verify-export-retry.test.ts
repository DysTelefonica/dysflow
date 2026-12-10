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

  it("reaps orphaned Access and retries once when Attempt 1 of a focused 240s verify_code times out", async () => {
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
        if (exportCalls === 1) {
          return {
            exitCode: null,
            stdout: "",
            stderr: "",
            durationMs: req.timeoutMs,
            timedOut: true,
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

    expect(exportCalls).toBe(2);
    // Initial preflight + orphan reap after Attempt 1 timed out
    expect(preflightCalls).toBe(2);
    // Attempt 1 leaves headroom for Attempt 2 instead of consuming the entire 240s budget
    expect(timeoutsObserved[0]).toBeLessThanOrEqual(135_000);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.actionableOk).toBe(true);
    }
  });
});
