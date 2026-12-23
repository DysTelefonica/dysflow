import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  type TransactionalFileSystemPort,
  transactionalWrite,
} from "../../../src/core/services/transactional-write.js";

const original = Buffer.from([0, 255, 1, 128, 0]);
const digest = createHash("sha256").update(original).digest("hex");

function fixture() {
  const calls = { reads: 0, stages: 0, commits: 0, cleanups: 0 };
  const fileSystem: TransactionalFileSystemPort = {
    async readFileBytes() {
      calls.reads++;
      return original;
    },
    async copyFile() {
      calls.stages++;
    },
    async rename() {
      calls.commits++;
    },
    async rm() {
      calls.cleanups++;
    },
    async mkdir() {},
    async exists() {
      return true;
    },
    async statMtimeMs() {
      return 0;
    },
    async readdir() {
      return [];
    },
  };
  return {
    calls,
    input: {
      binaryPath: "original",
      stagingRoot: "virtual",
      guardPublication: {},
      fileSystem,
      execute: async () => ({ ok: true as const, data: 1 }),
    },
  };
}

it.each([1, 10, 50, 100])(
  "stages once and checks both digests for batch size %i",
  async (batchSize) => {
    const { calls, input } = fixture();
    input.fileSystem.readFileChunks = async function* () {
      calls.reads++;
      yield original.subarray(0, 2);
      yield original.subarray(2);
    };
    input.fileSystem.readFileBytes = async () => {
      throw new Error("whole-file read");
    };
    const result = await transactionalWrite({
      ...input,
      execute: async () => {
        let imported = 0;
        for (let i = 0; i < 100; i += batchSize) imported += batchSize;
        return { ok: true, data: imported };
      },
    });
    expect(result).toMatchObject({ ok: true, originalSha256: digest, data: 100 });
    expect(calls).toEqual({ reads: 2, stages: 1, commits: 1, cleanups: 1 });
  },
);

it("keeps the same digests for whole-read ports", async () => {
  const { calls, input } = fixture();
  expect(await transactionalWrite(input)).toMatchObject({ ok: true, originalSha256: digest });
  expect(calls.reads).toBe(2);
});

it.each(["change", "failure"])("rolls back on a late stream %s", async (problem) => {
  const { calls, input } = fixture();
  input.fileSystem.readFileChunks = async function* () {
    calls.reads++;
    yield original;
    if (calls.reads === 2) {
      if (problem === "failure") throw Object.assign(new Error("read failed"), { code: "EIO" });
      yield Buffer.of(1);
    }
  };
  expect(await transactionalWrite(input)).toMatchObject({
    ok: false,
    originalSha256: digest,
    error: { code: problem === "failure" ? "EIO" : "TRANSACTIONAL_CONFLICT" },
  });
  expect(calls).toEqual({ reads: 2, stages: 1, commits: 0, cleanups: 1 });
});
