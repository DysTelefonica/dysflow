import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDysflowMcpTools } from "../../../src/adapters/mcp/tools.js";
import { VbaSyncAdapter } from "../../../src/adapters/vba-sync/vba-sync-adapter.js";
import { successResult } from "../../../src/core/contracts/index.js";
import { resolveSyncSelection } from "../../../src/core/services/sync-directory-selection.js";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "sync-scope-")));
  roots.push(cwd);
  const source = join(cwd, "src");
  const directoryPath = join(source, "target");
  const accessPath = join(cwd, "Fixture.accdb");
  writeFileSync(accessPath, "{}");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const code = (name: string) =>
    'Attribute VB_Name = "' + name + '"\nOption Explicit\nPublic Sub Demo()\nEnd Sub\n';
  const files = new Map<string, string>();
  const layouts = new Map<string, string>();
  for (const [dir, name] of [
    ["target", "Inside"],
    ["target", "Test_Demo"],
    ["target/nested", "Nested"],
    ["other", "Outside"],
  ] as const) {
    const path = join(source, dir, name + ".bas");
    put(path, code(name));
    files.set(name, path);
  }
  const readBinary = (path = accessPath): Record<string, string> =>
    JSON.parse(readFileSync(path, "utf8"));
  const writes: string[] = [];
  const adapter = new VbaSyncAdapter({
    cwd,
    accessPath,
    destinationRoot: source,
    env: {},
    scriptPath: join(cwd, "stub.ps1"),
    preflightCleanup: noopPreflightCleanup(),
    executor: async (request) => {
      const binary = readBinary(String(request.accessPath));
      const names = request.moduleNames ?? [];
      let payload: unknown;
      if (request.action === "Export") {
        for (const [name, text] of Object.entries(binary)) {
          if (names.length && !names.includes(name)) continue;
          const destination = String(request.destinationRoot);
          if (destination === source) writes.push(name);
          const layout = layouts.get(name);
          if (layout) {
            const dir = dirname(layout);
            const out =
              destination === source
                ? dir
                : join(destination, dir.endsWith("forms") ? "forms" : "reports");
            put(join(out, name + ".cls"), text);
            put(
              join(out, name + (dir.endsWith("forms") ? ".form.txt" : ".report.txt")),
              readFileSync(layout, "utf8"),
            );
            continue;
          }
          put(
            destination === source
              ? String(files.get(name))
              : join(destination, "modules", name + ".bas"),
            text,
          );
        }
        payload = { ok: true, exported: names, warnings: [] };
      } else if (request.action === "Import") {
        for (const name of names) {
          writes.push(name);
          binary[name] = readFileSync(String(files.get(name)), "utf8");
        }
        writeFileSync(String(request.accessPath), JSON.stringify(binary));
        payload = { ok: true, modules: names.map((module) => ({ module, status: "ok" })) };
      } else throw new Error(request.action);
      return {
        exitCode: 0,
        stdout: "DYSFLOW_RESULT " + JSON.stringify(payload),
        stderr: "",
        durationMs: 1,
        timedOut: false,
      };
    },
  });
  return {
    adapter,
    directoryPath,
    writes,
    readBinary,
    put,
    code,
    accessPath,
    source,
    files,
    layouts,
  };
}

it("exports only the selected module, leaving the other source bytes intact", async () => {
  const f = fixture();
  const newer = (name: string) => f.code(name) + "Public Const Added = 1\n";
  const outside = join(f.source, "other", "Outside.bas");
  const original = statSync(outside, { bigint: true });
  f.put(f.accessPath, JSON.stringify({ Inside: newer("Inside"), Outside: newer("Outside") }));
  const result = await f.adapter.execute("sync_binary", {
    directoryPath: f.directoryPath,
    recursive: false,
    includeTests: false,
    apply: true,
    direction: "binary-to-src",
  });
  expect(f.writes).toEqual(["Inside"]);
  expect(readFileSync(join(f.directoryPath, "Inside.bas"), "utf8")).toBe(newer("Inside"));
  expect(result).toMatchObject({
    ok: true,
    data: { ok: true, plan: { toExport: ["Inside"] } },
  });
  expect(readFileSync(join(f.source, "other", "Outside.bas"), "utf8")).toBe(f.code("Outside"));
  const after = statSync(outside, { bigint: true });
  expect([after.ino, after.mtimeNs, after.size]).toEqual([
    original.ino,
    original.mtimeNs,
    original.size,
  ]);
});

it.each(["src-to-binary", "binary-to-src"])(
  "keeps document pairs together in %s",
  async (direction) => {
    const f = fixture();
    for (const [kind, name] of [
      ["form", "Orders"],
      ["report", "Sales"],
    ] as const) {
      const dir = join(f.directoryPath, kind + "s");
      const layout = join(dir, `${name}.${kind}.txt`);
      f.layouts.set(name, layout);
      f.files.set(name, join(dir, `${name}.cls`));
      f.put(layout, "Version =20\nBegin " + (kind === "form" ? "Form" : "Report") + "\nEnd\n");
      f.put(join(dir, name + ".cls"), f.code((kind === "form" ? "Form_" : "Report_") + name));
    }
    if (direction === "binary-to-src") {
      f.put(
        f.accessPath,
        JSON.stringify(
          Object.fromEntries(
            ["Orders", "Sales", "Inside", "Outside", "Test_Demo", "Nested"].map((name) => [
              name,
              readFileSync(String(f.files.get(name)), "utf8") + "Public Const Added = 1\n",
            ]),
          ),
        ),
      );
    }
    for (const includeForms of [false, true]) {
      const result = await f.adapter.execute("sync_binary", {
        directoryPath: f.directoryPath,
        direction,
        includeTests: false,
        includeForms,
        apply: includeForms,
        onChunkError: "abort",
      });
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      const expected = ["Inside", "Nested", ...(includeForms ? ["Orders", "Sales"] : [])].sort();
      const data = result.data as { plan: { toImport: string[]; toExport: string[] } };
      expect(
        (direction === "src-to-binary" ? data.plan.toImport : data.plan.toExport).sort(),
      ).toEqual(expected);
      expect(f.writes.slice().sort()).toEqual(includeForms ? expected : []);
    }
  },
);

it.each([
  [{ recursive: false, includeTests: false }, ["Inside"]],
  [{ includeTests: false }, ["Inside", "Nested"]],
  [{ recursive: false }, ["Inside", "Test_Demo"]],
  [{}, ["Inside", "Nested", "Test_Demo"]],
] as const)("limits preview to selected identities: %j", async (filters, expected) => {
  const f = fixture();
  const result = await f.adapter.execute("sync_binary", {
    directoryPath: f.directoryPath,
    ...filters,
    dryRun: true,
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect((result.data as { plan: { toImport: string[] } }).plan.toImport.sort()).toEqual(expected);
  expect(f.writes).toEqual([]);
  expect(f.readBinary()).toEqual({});
});

it("limits writes and post-verification to the same selection", async () => {
  const f = fixture();
  const result = await f.adapter.execute("sync_binary", {
    directoryPath: f.directoryPath,
    recursive: false,
    includeTests: false,
    apply: true,
    direction: "src-to-binary",
  });
  expect(result).toMatchObject({
    ok: true,
    data: { ok: true, plan: { toImport: ["Inside"] }, postSync: { missingInBinary: [] } },
  });
  expect(f.readBinary()).toEqual({ Inside: f.code("Inside") });
});

it("preserves explicit and omitted selectors", async () => {
  const f = fixture();
  const preview = await f.adapter.execute("sync_binary", {
    direction: "src-to-binary",
    dryRun: true,
  });
  if (!preview.ok) throw new Error(preview.error.message);
  expect((preview.data as { plan: { toImport: string[] } }).plan.toImport.sort()).toEqual([
    "Inside",
    "Nested",
    "Outside",
    "Test_Demo",
  ]);
  const result = await f.adapter.execute("sync_binary", {
    moduleNames: ["Outside"],
    direction: "src-to-binary",
    apply: true,
  });
  expect(result.ok).toBe(true);
  expect(f.readBinary()).toEqual({ Outside: f.code("Outside") });
});

it("rejects selections outside the source root before writes", async () => {
  const f = fixture();
  const before = readFileSync(f.accessPath);
  const result = await f.adapter.execute("sync_binary", {
    directoryPath: dirname(f.source),
    apply: true,
  });
  expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
  expect(readFileSync(f.accessPath)).toEqual(before);
  expect(f.writes).toEqual([]);
});

it("refuses an unreadable scope rather than returning a partial selection", async () => {
  const root = tmpdir();
  const result = await resolveSyncSelection(
    root,
    root,
    {},
    {
      readdir: async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
      tmpdir,
      readFile: async () => "",
      mkdtemp: async () => root,
      rm: async () => {},
    },
  );
  expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
});

it("honors the selection through the registered MCP handler", async () => {
  const f = fixture();
  const tools = createDysflowMcpTools({
    writes: false,
    writeExecutionPolicy: "safe-by-default",
    services: {
      vbaSyncToolService: f.adapter,
      queryService: { execute: async () => successResult({ rows: [] }) },
      vbaService: { execute: async () => successResult({ returnValue: "ok" }) },
      diagnosticsService: { run: async () => successResult({ checks: [] }) },
    },
  });
  const tool = tools.find((t) => t.name === "sync_binary");
  if (!tool) throw new Error("sync_binary missing");
  const response = await tool.handler({
    directoryPath: f.directoryPath,
    recursive: false,
    includeTests: false,
    apply: false,
  });
  expect(response.isError, JSON.stringify(response.content)).toBe(false);
  expect(JSON.stringify(response.structuredContent ?? response.content)).toContain("Inside");
  expect(JSON.stringify(response.structuredContent ?? response.content)).not.toMatch(
    /Outside|Nested|Test_Demo/,
  );
  expect(f.writes).toEqual([]);
});

it.each(["blank", "missing", "empty", "ambiguous", "collision", "file"])(
  "rejects %s scope without writes",
  async (kind) => {
    const f = fixture();
    const empty = join(f.directoryPath, "empty");
    mkdirSync(empty);
    if (kind === "collision") f.put(join(f.source, "other", "Alias.bas"), f.code("Inside"));
    const directoryPath =
      kind === "blank"
        ? "  "
        : kind === "missing"
          ? join(empty, "absent")
          : kind === "empty"
            ? empty
            : kind === "file"
              ? join(f.directoryPath, "Inside.bas")
              : f.directoryPath;
    const result = await f.adapter.execute("sync_binary", {
      directoryPath,
      apply: true,
      ...(kind === "ambiguous" ? { moduleNames: ["Outside"] } : {}),
    });
    expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    expect(f.writes).toEqual([]);
    expect(f.readBinary()).toEqual({});
  },
);
