import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nodeTransactionalFileSystem as fs } from "../../../src/adapters/vba-sync/node-transactional-file-system.js";

it("streams distinct bytes across the 256 KiB boundary and honors a byte-source override", async () => {
  const root = await mkdtemp(join(tmpdir(), "transaction-reader-"));
  try {
    const path = join(root, "fixture.bin");
    const limit = 256 * 1024;
    const bytes = Buffer.concat([Buffer.alloc(limit, 17), Buffer.of(42, 0, 255)]);
    await writeFile(path, bytes);
    const read = async (port: typeof fs) => {
      if (!port.readFileChunks) throw new Error("Node streaming reader missing");
      const chunks: Buffer[] = [];
      for await (const chunk of port.readFileChunks(path)) {
        expect(chunk.length).toBeLessThanOrEqual(limit);
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    };
    expect((await read(fs)).equals(bytes)).toBe(true);
    const replacement = Buffer.of(9, 8, 7);
    expect(await read({ ...fs, readFileBytes: async () => replacement })).toEqual(replacement);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
