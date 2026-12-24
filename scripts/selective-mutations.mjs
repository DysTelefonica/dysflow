// Selective mutation check (#2089 A27). Each mutation runs in its own Vitest process and is
// applied in memory by scripts/selective-mutations.config.mjs; no tracked file is written.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FS_ADAPTER = "src/adapters/vba-sync/node-transactional-file-system.ts";
const RESOLVER = "src/adapters/services/node-vba-source-resolver.ts";
const IMPORT = "src/core/services/vba-import-orchestration.ts";
const TRANSACTION_TESTS = "test/adapters/vba-sync/transactional-mode.test.ts";
const IMPORT_TESTS = "test/core/services/vba-import-lock-persistence-1912.test.ts";
const ENCODING_TESTS = "test/core/services/run-vba-non-utf8-source-2026.test.ts";

/** `find` must occur exactly once in `file`; `failure` must match the detecting assertion. */
export const MUTATIONS = [
  {
    id: "copy-remove-publication",
    file: FS_ADAPTER,
    find: "rename: (src, dest) => rename(src, dest),",
    replace: "rename: async (src, dest) => { await copyFile(src, dest); await rm(src); },",
    test: TRANSACTION_TESTS,
    detector: "keeps the complete original visible during interrupted publication",
    failure: /expected '[0-9a-f]+…' to be '[0-9a-f]+…'/,
  },
  {
    id: "forced-rollback-success",
    file: IMPORT,
    find: "const applied = rollbackError === null;",
    replace: "const applied = true;",
    test: IMPORT_TESTS,
    detector: "preserves the import failure: 'reported failure'",
    failure: /to match object/,
  },
  {
    id: "cp1252-as-utf8",
    file: RESOLVER,
    find: 'new TextDecoder("utf-8", { fatal: true })',
    replace: 'new TextDecoder("utf-8", { fatal: false })',
    test: ENCODING_TESTS,
    detector: "apply:true runs a module saved as Windows-1252",
    failure: /^AssertionError: expected/,
  },
  {
    id: "removed-vb-name-protection",
    file: "src/core/services/vba-semantic-classifier.ts",
    find: "const keepVbName = oneSidedMissing || valueDifferent;",
    replace: "const keepVbName = false;",
    test: "test/core/services/vba-semantic-classifier.test.ts",
    detector: "keeps a real VB_Name VALUE change actionable despite header normalization",
    failure: /^AssertionError: expected/,
  },
  {
    id: "suppressed-publication",
    file: "src/core/services/transactional-write.ts",
    find: "await fileSystem.rename(stagingPath, binaryPath);",
    replace: "",
    test: TRANSACTION_TESTS,
    detector: "publishes the complete replacement without overwriting the previous file",
    failure: /^AssertionError: expected/,
  },
  {
    id: "utf16be-as-utf8",
    file: RESOLVER,
    find: 'new TextDecoder("utf-16be").decode(bytes.subarray(2))',
    replace: 'new TextDecoder("utf-8").decode(bytes.subarray(2))',
    test: ENCODING_TESTS,
    detector: "apply:true runs a module saved as UTF-16BE with BOM",
    failure: /^AssertionError: expected/,
  },
  {
    id: "bypassed-batch-lock",
    file: IMPORT,
    find: "if (lockFailure !== undefined) return failBatchOnLock(next, lockFailure);",
    replace: "",
    test: IMPORT_TESTS,
    detector: "fails every module of the batch when one module hits the lock",
    failure: /expected \[ 'ok', 'error' \] to deeply equal \[ 'error', 'error' \]/,
  },
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runVitest(scratch, name, args, mutation) {
  const report = join(scratch, `${name}.json`);
  const applied = join(scratch, `${name}.applied`);
  return new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      [
        join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        "--no-cache",
        "--config=scripts/selective-mutations.config.mjs",
        "--reporter=json",
        `--outputFile=${report}`,
        ...args,
      ],
      {
        cwd: root,
        stdio: "ignore",
        env: {
          ...process.env,
          DYSFLOW_MUTATION: mutation?.id ?? "",
          DYSFLOW_MUTATION_APPLIED: applied,
        },
      },
    );
    child.on("error", reject);
    child.on("close", (exitCode) => {
      const json = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : undefined;
      const tests = json?.testResults.flatMap((file) => file.assertionResults) ?? [];
      done({ exitCode, tests, applied: existsSync(applied) });
    });
  });
}

/** A kill needs the mutation applied and the named test failing on its own assertion. */
export function judge(mutation, { tests, applied }) {
  if (!applied) return { verdict: "invalid", detail: "the mutated module was never loaded" };
  const ran = tests.filter((test) => test.status === "passed" || test.status === "failed");
  if (ran.length !== 1)
    return { verdict: "invalid", detail: `expected 1 detecting test, ran ${ran.length}` };
  if (ran[0].status === "passed") return { verdict: "survived", detail: "no assertion failed" };
  const message = ran[0].failureMessages.join("\n");
  const firstLine = message.split("\n", 1)[0];
  return message.startsWith("AssertionError") && mutation.failure.test(message)
    ? { verdict: "killed", detail: firstLine }
    : { verdict: "invalid", detail: `unrelated failure: ${firstLine}` };
}

async function control(scratch, name) {
  const files = [...new Set(MUTATIONS.map((mutation) => mutation.test))];
  const { exitCode, tests } = await runVitest(scratch, name, files);
  const passed = tests.filter((test) => test.status === "passed").length;
  console.log(`${name}: ${passed}/${tests.length} passed in ${files.length} files`);
  return exitCode === 0 && passed > 0;
}

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "dysflow-mutations-"));
  try {
    if (!(await control(scratch, "baseline"))) {
      console.error("Baseline is not green; no mutation was run.");
      return 1;
    }
    const pending = [...MUTATIONS];
    const verdicts = new Map();
    // Every process holds one mutation in memory, so two can run side by side.
    await Promise.all(
      Array.from({ length: 2 }, async () => {
        for (let mutation = pending.shift(); mutation; mutation = pending.shift()) {
          const pattern = mutation.detector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const run = await runVitest(
            scratch,
            mutation.id,
            [mutation.test, `--testNamePattern=${pattern}`],
            mutation,
          );
          verdicts.set(mutation.id, judge(mutation, run));
        }
      }),
    );
    for (const { id } of MUTATIONS) {
      const { verdict, detail } = verdicts.get(id);
      console.log(`${verdict.padEnd(8)} ${id}: ${detail}`);
    }
    const green = await control(scratch, "control");
    return green && [...verdicts.values()].every(({ verdict }) => verdict === "killed") ? 0 : 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
