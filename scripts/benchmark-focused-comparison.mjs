import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import ts from "typescript-js-api";

// Compile checkout sources in memory rather than measuring a possibly stale dist.
const src = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(id, context, next) {
    if (id.startsWith(".") && id.endsWith(".js") && context.parentURL?.startsWith(src)) {
      return next(id.replace(/\.js$/, ".ts"), context);
    }
    return next(id, context);
  },
  load(url, context, next) {
    if (!url.startsWith(src) || !url.endsWith(".ts")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { source: outputText, format: "module", shortCircuit: true };
  },
});
const { compareVbaSourceTrees } = await import("../src/core/services/vba-source-comparison.ts");

const source = resolve("generated-source");
const binary = resolve("generated-export");
function fixture(size) {
  const names = Array.from({ length: size }, (_, i) => `Module${i}`);
  const files = new Map();
  const dirs = new Map();
  for (const root of [source, binary]) {
    const entries = names.map((module, i) => {
      const name = root === source ? `renamed-${i}.bas` : `${module}.bas`;
      const text = `Attribute VB_Name = "${module}"\r\nOption Explicit\r\n'${"x".repeat(512)}\r\n`;
      files.set(join(root, name), text);
      return { name, isDirectory: () => false, isFile: () => true };
    });
    dirs.set(root, entries);
  }
  return { names, dirs, files };
}

async function sample(tree, selection) {
  const metrics = { entries: 0, headers: 0, rereads: 0, bytes: 0 };
  const seen = new Set();
  const port = {
    async readdir(dir) {
      const files = tree.dirs.get(dir);
      metrics.entries += files.length;
      return files;
    },
    async readFile(path) {
      const text = tree.files.get(path);
      metrics.bytes += Buffer.byteLength(text);
      if (seen.has(path)) metrics.rereads++;
      else metrics.headers++;
      seen.add(path);
      return text;
    },
  };
  const start = performance.now();
  const result = await compareVbaSourceTrees(source, binary, selection, false, port);
  const elapsed = performance.now() - start;
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.matched.map((entry) => entry.moduleName).sort(),
    [...(selection.length ? selection : tree.names)].sort(),
  );
  return { metrics, elapsed };
}

console.log(process.version, process.platform, process.arch);
for (const [size, count] of [
  [100, 1],
  [500, 1],
  [1000, 1],
  [5000, 1],
  [1000, 10],
  [1000, 100],
  [1000, "all"],
]) {
  const tree = fixture(size);
  const selection = count === "all" ? [] : tree.names.slice(0, count);
  const warm = await sample(tree, selection);
  const times = [];
  for (let i = 0; i < 5; i++) {
    const result = await sample(tree, selection);
    assert.deepEqual(result.metrics, warm.metrics);
    times.push(result.elapsed);
  }
  times.sort((a, b) => a - b);
  const { entries, headers, rereads, bytes } = warm.metrics;
  console.log(
    [
      size,
      count,
      entries,
      headers,
      rereads,
      bytes,
      ...[times[2], times[0], times[4]].map((ms) => ms.toFixed(2)),
      process.resourceUsage().maxRSS,
    ].join(" | "),
  );
}
