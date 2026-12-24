import { execFile } from "node:child_process";
import {
  lstat,
  mkdir as nodeMkdir,
  readdir as nodeReaddir,
  readFile as nodeReadFile,
  rmdir as nodeRmdir,
  utimes as nodeUtimes,
  writeFile as nodeWriteFile,
} from "node:fs/promises";
import { tmpdir as nodeTmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type { LockFileSystemPort } from "../../core/runner/cross-process-lock.js";

async function requireDirectory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error("Unsafe lock directory");
}

// Node has no unlinkat. Give a short-lived child its own current directory:
// POSIX resolves the leaf relative to the pinned directory, and Windows holds
// the current directory against rename. Never change the runner's shared cwd.
const unlinkFromCwd = `
  const { lstatSync, unlinkSync } = require("node:fs");
  const [directory, dev, ino, leaf, force] = process.argv.slice(1);
  process.chdir(directory);
  for (const path of [".", directory]) {
    const entry = lstatSync(path, { bigint: true });
    if (!entry.isDirectory() || String(entry.dev) !== dev || String(entry.ino) !== ino) {
      throw new Error("Lock directory changed during cleanup");
    }
  }
  try {
    unlinkSync(leaf);
  } catch (error) {
    if (error.code !== "ENOENT" || force !== "true") throw error;
  }
`;

async function unlinkMarker(path: string, force: boolean) {
  const directory = resolve(dirname(path));
  const leaf = basename(path);
  if (!/^owner(?:-[a-f0-9-]{36})?\.json$/.test(leaf)) throw new Error("Invalid lease marker");
  const entry = await lstat(directory, { bigint: true });
  if (!entry.isDirectory() || !entry.ino) throw new Error("Unsafe lock directory");
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=commonjs",
      "-e",
      unlinkFromCwd,
      "--",
      directory,
      String(entry.dev),
      String(entry.ino),
      leaf,
      String(force),
    ],
    { windowsHide: true, timeout: 5000 },
  );
}

/**
 * Node-backed {@link LockFileSystemPort}. This is the production filesystem adapter for the
 * cross-process Access execution lock. It lives in the adapter layer (not `src/core`) so the
 * domain lock logic stays free of direct `node:fs` imports and is testable purely at the port
 * — the composition roots inject this into `AccessPowerShellRunner`. Mirrors the config
 * migration (`dysflow-config-node.ts`).
 */
export const nodeLockFileSystem: LockFileSystemPort = {
  mkdir: (path, options) => nodeMkdir(path, options),
  readdir: async (path) => {
    await requireDirectory(path);
    return nodeReaddir(path);
  },
  rmdir: async (path) => {
    await requireDirectory(path);
    return nodeRmdir(path);
  },
  rm: (path, options) => unlinkMarker(path, options.force),
  stat: async (path) => {
    try {
      const s = await lstat(path);
      if (s.isSymbolicLink()) return null;
      return { mtimeMs: s.mtimeMs };
    } catch {
      return null;
    }
  },
  utimes: async (path, atime, mtime) => {
    await requireDirectory(dirname(path));
    if (!(await lstat(path)).isFile()) throw new Error("Unsafe lease marker");
    await nodeUtimes(path, atime, mtime);
  },
  writeFile: async (path, data, encoding) => {
    await requireDirectory(dirname(path));
    await nodeWriteFile(path, data, { encoding, flag: "wx" });
  },
  readFile: async (path) => {
    try {
      await requireDirectory(dirname(path));
      if (!(await lstat(path)).isFile()) return null;
      return await nodeReadFile(path, "utf8");
    } catch {
      return null;
    }
  },
  /**
   * Signal 0 performs the permission and existence checks without delivering a signal,
   * so this probes liveness without touching the target process. `EPERM` means the
   * process exists under a different account — still alive for our purposes; any other
   * error (`ESRCH`) means it is gone.
   */
  isProcessAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
    }
  },
  tmpdir: () => nodeTmpdir(),
};
