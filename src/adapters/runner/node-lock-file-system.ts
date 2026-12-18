import {
  lstat,
  mkdir as nodeMkdir,
  readdir as nodeReaddir,
  readFile as nodeReadFile,
  rm as nodeRm,
  rmdir as nodeRmdir,
  utimes as nodeUtimes,
  writeFile as nodeWriteFile,
} from "node:fs/promises";
import { tmpdir as nodeTmpdir } from "node:os";
import { dirname } from "node:path";
import type { LockFileSystemPort } from "../../core/runner/cross-process-lock.js";

// Check at the I/O boundary, including delayed cleanup after a directory swap.
async function requireDirectory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error("Unsafe lock directory");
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
  rm: async (path, options) => {
    await requireDirectory(dirname(path));
    return nodeRm(path, options);
  },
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
