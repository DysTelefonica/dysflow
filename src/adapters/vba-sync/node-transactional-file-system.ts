import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import type { TransactionalFileSystemPort } from "../../core/services/transactional-write.js";

async function readFileBytes(path: string) {
  const buf = await readFile(path);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Node `fs/promises` adapter for the transactional write port.
 *
 * Production wiring for `transactionalWrite` and
 * `cleanupOrphanedTransactionalCopies`. Tests inject a fake to keep
 * the seams synchronous and deterministic. Mirrors the port verbatim —
 * no extra surface, no omitted methods.
 */
export const nodeTransactionalFileSystem: TransactionalFileSystemPort = {
  copyFile: (src, dest) => copyFile(src, dest),
  rename: (src, dest) => rename(src, dest),
  rm: (path, options) => rm(path, options),
  mkdir: (path, options) => mkdir(path, options).then(() => undefined),
  exists: async (path) =>
    await stat(path)
      .then(() => true)
      .catch(() => false),
  readFileBytes,
  async *readFileChunks(path) {
    // A spread adapter may substitute its own byte source. Never bypass it.
    if (this.readFileBytes !== readFileBytes) {
      yield await this.readFileBytes(path);
      return;
    }
    const buffer = Buffer.alloc(256 * 1024);
    const file = await open(path, "r");
    try {
      for (;;) {
        const { bytesRead } = await file.read(buffer);
        if (!bytesRead) return;
        yield buffer.subarray(0, bytesRead);
      }
    } finally {
      await file.close();
    }
  },
  statMtimeMs: async (path) => {
    const stats = await stat(path);
    return stats.mtimeMs;
  },
  readdir: async (path) => {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  },
};
