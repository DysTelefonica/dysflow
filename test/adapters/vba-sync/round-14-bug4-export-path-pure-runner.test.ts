/** Exercise the real export port, not a second routing implementation (#185, #1228, #2089). */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type VbaManagerExecutionRequest,
  VbaSyncAdapter,
} from "../../../src/adapters/vba-sync/vba-sync-adapter.js";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup.js";

describe.each(["export_modules", "export_all"])("%s export destination", (tool) => {
  let root: string;
  let runtime: string;
  let service: VbaSyncAdapter;
  let calls: VbaManagerExecutionRequest[];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dysflow-export-route-"));
    runtime = join(root, "runtime");
    for (const dir of ["configured-src", "explicit", "override", "runtime"])
      await mkdir(join(root, dir));
    const accessPath = join(root, "front.accdb");
    await writeFile(accessPath, "fixture", "utf8");
    calls = [];
    service = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      cwd: root,
      accessPath,
      destinationRoot: join(root, "configured-src"),
      env: { DYSFLOW_HOME: runtime },
      executor: async (request) => {
        calls.push(request);
        return {
          exitCode: 0,
          stdout: 'DYSFLOW_RESULT {"ok":true,"exported":["Module1"]}',
          stderr: "",
          durationMs: 1,
          timedOut: false,
        };
      },
    });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function run(params: Record<string, unknown>, apply: boolean) {
    return service.execute(tool, {
      ...(tool === "export_modules" ? { moduleNames: ["Module1"] } : {}),
      ...params,
      apply,
    });
  }

  it.each([
    [false, false, "configured-src"],
    [true, false, "explicit"],
    [false, true, "override"],
    [true, true, "override"],
  ] as const)(
    "plans and executes destinationRoot=%s exportPath=%s",
    async (explicit, override, dir) => {
      const params = {
        ...(explicit ? { destinationRoot: join(root, "explicit") } : {}),
        ...(override ? { exportPath: join(root, "override") } : {}),
      };
      const destinationRoot = join(root, dir);
      expect(await run(params, false)).toMatchObject({
        ok: true,
        data: { destinationRoot, willExecute: false },
      });
      expect(calls).toEqual([]);
      expect(await run(params, true)).toMatchObject({
        ok: true,
        data: { resolvedDestinationRoot: destinationRoot },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.destinationRoot).toBe(destinationRoot);
    },
  );

  it("anchors a relative exportPath to the selected project, not to the server directory", async () => {
    const project = join(root, "project");
    for (const dir of [join(root, "exported"), join(project, "exported")])
      await mkdir(dir, { recursive: true });
    const accessPath = join(project, "front.accdb");
    await writeFile(accessPath, "fixture", "utf8");
    const params = { accessPath, projectRoot: project, exportPath: "exported" };
    const destinationRoot = join(project, "exported");
    expect(await run(params, false)).toMatchObject({
      ok: true,
      data: { destinationRoot, willExecute: false },
    });
    expect(calls).toEqual([]);
    expect(await run(params, true)).toMatchObject({
      ok: true,
      data: { resolvedDestinationRoot: destinationRoot },
    });
    expect(calls.map((call) => call.destinationRoot)).toEqual([destinationRoot]);
  });

  it.each(["absolute", "relative"])(
    "refuses a %s runtime override before any write",
    async (kind) => {
      const params = {
        destinationRoot: join(root, "explicit"),
        exportPath: kind === "absolute" ? runtime : "runtime",
      };
      for (const apply of [false, true]) {
        expect(await run(params, apply)).toMatchObject({
          ok: false,
          error: { code: "INVALID_INPUT" },
        });
        expect(calls).toEqual([]);
        expect(await readdir(runtime)).toEqual([]);
      }
    },
  );
});
