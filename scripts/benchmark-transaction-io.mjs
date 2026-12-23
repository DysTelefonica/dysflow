// Run from the repository root with Node 24+ and the local A02 history.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeTransactionalFileSystem as disk } from "../src/adapters/vba-sync/node-transactional-file-system.ts";
import { transactionalWrite } from "../src/core/services/transactional-write.ts";

const revisions = ["bf7b1c1c", "73eaf756", "88c974c9", "working"];
const changes = Array.from({ length: 100 }, (_, i) => i);

async function service(revision) {
  if (revision === "working") return transactionalWrite;
  const source = execFileSync(
    "git",
    ["show", `${revision}:src/core/services/transactional-write.ts`],
    { encoding: "utf8" },
  );
  const js = stripTypeScriptTypes(source);
  return (await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`))
    .transactionalWrite;
}

// Replay transaction ownership, not the Access executor. A token stands for a
// full binary in count mode. Disk mode exercises actual hashing, not copies.
async function run(write, revision, batch, mb, binaryPath) {
  let live = Buffer.alloc(changes.length);
  let staged;
  let stages = 0;
  let reads = 0;
  let commits = 0;
  let imports = 0;
  const fileSystem = {
    async readFileBytes() {
      reads++;
      return binaryPath ? disk.readFileBytes(binaryPath) : live;
    },
    async *readFileChunks() {
      reads++;
      if (binaryPath) yield* disk.readFileChunks(binaryPath);
      else yield live;
    },
    mkdir: async () => {},
    rm: async () => {},
    copyFile: async () => {
      stages++;
      staged = Buffer.from(live);
    },
    rename: async () => {
      commits++;
      live = staged;
    },
  };
  const batches = [];
  for (let i = 0; i < changes.length; i += batch) batches.push(changes.slice(i, i + batch));
  const perBatch = revision === "bf7b1c1c";
  for (const group of perBatch ? batches.map((part) => [part]) : [batches]) {
    const result = await write({
      binaryPath: binaryPath ?? "token",
      stagingRoot: "virtual",
      fileSystem,
      guardPublication: perBatch ? undefined : {},
      execute: async () => {
        for (const part of group) {
          imports++;
          for (const index of part) staged[index] = 1;
        }
        return { ok: true };
      },
    });
    assert.equal(result.ok, true);
    if (binaryPath) {
      // SHA-256 of exactly 50,000,000 bytes of 0x5a, computed in one update.
      assert.equal(
        result.originalSha256,
        "bb8ce6f7c2111729b166d4bbedc1fadb73af1e86c199c1dac2b97f4ce50a054e",
      );
    }
  }
  assert.deepEqual(live, Buffer.alloc(100, 1));
  return {
    stages,
    reads,
    commits,
    imports,
    readMB: (reads + stages) * mb,
    writeMB: stages * mb,
  };
}

async function measure(revision, batch, mb, path) {
  const write = await service(revision);
  const once = () => run(write, revision, batch, mb, path);
  const counts = await once();
  const times = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const result = await once();
    times.push(performance.now() - start);
    assert.deepEqual(result, counts);
  }
  times.sort((a, b) => a - b);
  const ms = [times[2], times[0], times[4]].map((v) => v.toFixed(3)).join("/");
  const rssMiB = Math.ceil(process.resourceUsage().maxRSS / 1024);
  console.log(
    revision,
    path ? "disk-hash" : "model",
    batch,
    mb,
    ...Object.values(counts),
    ms,
    rssMiB,
  );
}

const [, script, revision, batch, mb, path] = process.argv;
if (revision) {
  assert(revisions.includes(revision));
  assert([1, 10, 50, 100].includes(Number(batch)));
  await measure(revision, Number(batch), Number(mb), path);
} else {
  const root = await mkdtemp(join(tmpdir(), "dysflow-a16-"));
  console.log(process.version, process.platform, process.arch, root);
  const fixture = join(root, "fixture.bin");
  await writeFile(fixture, Buffer.alloc(50_000_000, 0x5a));
  console.log(
    "revision mode batch MB stages hashes commits imports readMB writeMB median/min/max(ms) peakMiB",
  );
  for (const ref of revisions) {
    const cases = [
      [1, 50],
      [10, 50],
      [50, 50],
      [100, 50],
      [100, 250],
      [100, 1000],
      [100, 50, fixture],
    ];
    for (const args of cases) {
      execFileSync(process.execPath, [script, ref, ...args.map(String)], { stdio: "inherit" });
    }
  }
}
