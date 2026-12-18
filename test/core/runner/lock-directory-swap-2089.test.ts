import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { nodeLockFileSystem } from "../../../src/adapters/runner/node-lock-file-system.js";
import { acquireCrossProcessAccessLock } from "../../../src/core/runner/cross-process-lock.js";

// Schedule the replacement after the OS returns metadata but before the
// caller resumes. The read, rename, junction and attempted removal are real.
const race = vi.hoisted(() => ({
  afterStat: undefined as undefined | ((path: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
      const result = await fs.lstat(...args);
      await race.afterStat?.(String(args[0]));
      return result;
    },
  };
});

it("preserves an external file when the lock directory becomes a link during release", async () => {
  const root = await mkdtemp(join(tmpdir(), "lease-swap-"));
  const lock = join(root, "active.lock");
  const outside = join(root, "outside");
  try {
    const release = await acquireCrossProcessAccessLock(lock, 1000, 5, nodeLockFileSystem);
    await mkdir(outside);
    const sentinel = join(outside, basename(release.marker));
    await writeFile(sentinel, "keep");
    let replaced = false;
    race.afterStat = async (path) => {
      if (path !== lock || replaced) return;
      await rename(lock, join(root, "original"));
      await symlink(outside, lock, process.platform === "win32" ? "junction" : "dir");
      replaced = true;
    };
    await release();
    expect(replaced).toBe(true);
    expect(await readFile(sentinel, "utf8")).toBe("keep");
  } finally {
    race.afterStat = undefined;
    await rm(root, { recursive: true, force: true });
  }
});
