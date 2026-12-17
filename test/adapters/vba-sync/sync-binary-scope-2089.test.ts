import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

function fixture(
  options: { failAt?: number; problem?: string; controller?: AbortController } = {},
) {
  const observed: Record<string, string>[] = [];
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "sync-scope-")));
  roots.push(cwd);
  const source = join(cwd, "src");
  const directoryPath = join(source, "target");
  const accessPath = join(cwd, "Fixture.accdb");
  mkdirSync(join(cwd, ".dysflow"));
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
        if (options.problem === "verification" && writes.length)
          throw new Error("failed verification");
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
        observed.push(readBinary());
        for (const name of names) {
          writes.push(name);
          binary[name] = readFileSync(String(files.get(name)), "utf8");
        }
        if (options.problem !== "residual")
          writeFileSync(String(request.accessPath), JSON.stringify(binary));
        if (options.problem === "concurrent")
          writeFileSync(accessPath, JSON.stringify({ external: "change" }));
        if (options.problem === "cancel") options.controller?.abort();
        if (options.failAt === observed.length)
          return {
            exitCode: 1,
            stdout: 'DYSFLOW_RESULT {"ok":false,"error":"failed batch"}',
            stderr: "",
            durationMs: 1,
            timedOut: false,
          };
        payload = { ok: true, modules: names.map((module) => ({ module, status: "ok" })) };
        if (options.problem === "module-error" && observed.length === 2)
          payload = { ok: true, modules: names.map((module) => ({ module, status: "error" })) };
        if (options.problem === "plan-only" && observed.length === 1)
          payload = { ok: true, mode: "plan", dryRun: true };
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
    observed,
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

const txParams = {
  direction: "src-to-binary",
  moduleNames: ["Inside", "Nested", "Outside"],
  batchSize: 1,
  transactional: true,
  onChunkError: "abort",
  apply: true,
};
function snapshotBase(accessPath: string) {
  const dir = join(dirname(accessPath), ".dysflow", "runtime", "verify-base");
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((item) => item.isFile())
      .map((item) => [item.name, readFileSync(join(item.parentPath, item.name), "utf8")]),
  );
}
function transactionFixture(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options);
  const initial: Record<string, string> = {};
  for (const name of txParams.moduleNames) {
    initial[name] = f.code(name);
    f.put(String(f.files.get(name)), f.code(name) + "Public Const Added = 1\n");
  }
  f.put(f.accessPath, JSON.stringify(initial));
  return { ...f, initial };
}

it.each([
  [1, "abort"],
  [2, "abort"],
  [3, "abort"],
  [1, "continue"],
] as const)("rolls back all staged imports on failure %i (%s)", async (failAt, onChunkError) => {
  const f = transactionFixture({ failAt });
  const before = readFileSync(f.accessPath);
  const base = snapshotBase(f.accessPath);
  const result = await f.adapter.execute("sync_binary", { ...txParams, onChunkError });
  expect(readFileSync(f.accessPath)).toEqual(before);
  expect(snapshotBase(f.accessPath)).toEqual(base);
  expect(result.ok).toBe(false);
  expect(f.writes).toHaveLength(onChunkError === "continue" ? 3 : failAt);
  expect(existsSync(join(dirname(f.accessPath), ".dysflow-transactional"))).toBe(false);
});

it("preserves the original and baseline on a module-level failure under continue", async () => {
  const f = transactionFixture({ problem: "module-error" });
  const before = readFileSync(f.accessPath);
  const base = snapshotBase(f.accessPath);
  const result = await f.adapter.execute("sync_binary", { ...txParams, onChunkError: "continue" });
  expect(result.ok).toBe(false);
  expect(readFileSync(f.accessPath)).toEqual(before);
  expect(snapshotBase(f.accessPath)).toEqual(base);
});

it("publishes the whole verified batch only once and keeps strict context pinned", async () => {
  const f = transactionFixture();
  const result = await f.adapter.execute("sync_binary", {
    ...txParams,
    strictContext: true,
    expectedAccessPath: f.accessPath,
  });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { ok: true } });
  expect(f.observed).toEqual([f.initial, f.initial, f.initial]);
  const committedBase = snapshotBase(f.accessPath);
  expect(Object.keys(committedBase).length).toBeGreaterThan(0);
  expect(JSON.stringify(committedBase)).not.toContain(".dysflow-transactional");
  for (const name of txParams.moduleNames)
    expect(f.readBinary()[name]).toBe(f.code(name) + "Public Const Added = 1\n");
});

it.each(["verification", "concurrent", "cancel", "plan-only", "residual"] as const)(
  "does not publish after %s",
  async (problem) => {
    const controller = new AbortController();
    const f = transactionFixture({ problem, controller });
    const result = await f.adapter.execute("sync_binary", txParams, { signal: controller.signal });
    expect(f.readBinary()).toEqual(problem === "concurrent" ? { external: "change" } : f.initial);
    expect(result.ok).toBe(false);
  },
);

function bulkFixture(options: Parameters<typeof fixture>[0] = {}) {
  const f = transactionFixture(options);
  const params = {
    sourceDir: f.directoryPath,
    transactional: true,
    apply: true,
    chunkSize: 1,
  };
  return { ...f, params };
}

it.each([
  [1, "abort"],
  [2, "abort"],
  [3, "abort"],
  [2, "continue"],
  [3, "continue"],
] as const)(
  "discards the entire sourceDir transaction on chunk %i (%s)",
  async (failAt, onChunkError) => {
    const f = bulkFixture({ failAt });
    const before = readFileSync(f.accessPath);
    const base = snapshotBase(f.accessPath);
    const result = await f.adapter.execute("import_modules", { ...f.params, onChunkError });
    expect(f.writes).toHaveLength(onChunkError === "abort" ? failAt : 3);
    expect(readFileSync(f.accessPath)).toEqual(before);
    expect(snapshotBase(f.accessPath)).toEqual(base);
    expect(result).toMatchObject({
      ok: false,
      error: { details: { chunkFailures: [{ chunkIndex: failAt - 1 }] } },
    });
    expect(existsSync(join(dirname(f.accessPath), ".dysflow-transactional"))).toBe(false);
  },
);

it("publishes all sourceDir chunks together under strict context", async () => {
  const f = bulkFixture();
  const result = await f.adapter.execute("import_modules", {
    ...f.params,
    strictContext: true,
    expectedAccessPath: f.accessPath,
  });
  expect(f.observed).toEqual([f.initial, f.initial, f.initial]);
  expect(result).toMatchObject({
    ok: true,
    data: { summary: { imported: 3, errors: 0 } },
    metadata: { transactional: { originalSha256: expect.any(String) } },
  });
  expect(f.readBinary()).toEqual({
    Outside: f.initial.Outside,
    Inside: f.code("Inside") + "Public Const Added = 1\n",
    Nested: f.code("Nested") + "Public Const Added = 1\n",
    Test_Demo: f.code("Test_Demo"),
  });
  expect(existsSync(join(dirname(f.accessPath), ".dysflow-transactional"))).toBe(false);
});

it.each(["plan-only", "module-error", "cancel", "concurrent"])(
  "refuses publication of a sourceDir import after %s",
  async (problem) => {
    const controller = new AbortController();
    const f = bulkFixture({ problem, controller });
    const result = await f.adapter.execute("import_modules", f.params, {
      signal: controller.signal,
    });
    expect(f.readBinary()).toEqual(problem === "concurrent" ? { external: "change" } : f.initial);
    expect(result.ok).toBe(false);
  },
);

it("fails closed on unreadable transactional discovery", async () => {
  const f = bulkFixture();
  const result = await f.adapter.execute("import_modules", {
    ...f.params,
    sourceDir: join(f.directoryPath, "Inside.bas"),
  });
  expect(result).toMatchObject({ ok: false, error: { code: "BULK_IMPORT_SOURCE_MISSING" } });
  expect(f.writes).toEqual([]);
  expect(f.readBinary()).toEqual(f.initial);
});

it("never falls back to direct imports when sourceDir staging fails", async () => {
  const f = bulkFixture();
  f.put(join(dirname(f.accessPath), ".dysflow-transactional"), "not a directory");
  const result = await f.adapter.execute("import_modules", f.params);
  expect(f.writes).toEqual([]);
  expect(f.readBinary()).toEqual(f.initial);
  expect(result.ok).toBe(false);
});

it("does not publish a preview or an empty sourceDir import", async () => {
  const f = bulkFixture();
  const inode = statSync(f.accessPath).ino;
  for (const flags of [{ apply: false }, { filePattern: "*.missing" }]) {
    const result = await f.adapter.execute("import_modules", { ...f.params, ...flags });
    expect(result.ok).toBe(true);
    expect(statSync(f.accessPath).ino).toBe(inode);
    expect(f.writes).toEqual([]);
    expect(f.readBinary()).toEqual(f.initial);
  }
});

it("preserves partial progress reporting for nontransactional sourceDir imports", async () => {
  const f = bulkFixture({ failAt: 2 });
  const result = await f.adapter.execute("import_modules", {
    ...f.params,
    transactional: false,
    onChunkError: "abort",
  });
  expect(result).toMatchObject({ ok: true, data: { summary: { imported: 1, errors: 1 } } });
  expect(f.writes).toHaveLength(2);
  expect(f.readBinary()).not.toEqual(f.initial);
});

it("rejects a mixed transactional plan before either side is modified", async () => {
  const f = transactionFixture();
  const binary = { ...f.initial, Outside: f.initial.Outside + "Public Const More = 1\n" };
  f.put(String(f.files.get("Outside")), f.code("Outside"));
  f.put(f.accessPath, JSON.stringify(binary));
  const result = await f.adapter.execute("sync_binary", { ...txParams, direction: "both" });
  expect(f.writes).toEqual([]);
  expect(f.readBinary()).toEqual(binary);
  expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
});

it("does not replace the original for a preview or an empty transactional plan", async () => {
  const f = transactionFixture();
  const ino = statSync(f.accessPath).ino;
  for (const apply of [false, true]) {
    if (apply)
      for (const name of txParams.moduleNames) f.put(String(f.files.get(name)), f.code(name));
    const result = await f.adapter.execute("sync_binary", { ...txParams, apply });
    expect(result.ok).toBe(true);
    expect(statSync(f.accessPath).ino).toBe(ino);
    expect(f.writes).toEqual([]);
  }
});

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
