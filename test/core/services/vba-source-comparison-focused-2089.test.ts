import { basename, dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  type ComparisonFileSystemPort,
  compareVbaSourceTrees,
} from "../../../src/core/services/vba-source-comparison.js";

const src = resolve("source");
const bin = resolve("exported");
const code = (name: string, body = "Option Explicit") => `Attribute VB_Name = "${name}"\n${body}`;

function fixture() {
  const files = new Map<string, string>();
  const reads: string[] = [];
  const unexpected = (): never => {
    throw new Error("Unexpected filesystem operation");
  };
  const port: ComparisonFileSystemPort = {
    mkdtemp: unexpected,
    tmpdir: unexpected,
    rm: unexpected,
    async readdir(dir) {
      const paths = [...files.keys()].filter((file) => dirname(file) === dir);
      return [
        ...paths.map((file) => ({
          name: basename(file),
          isDirectory: () => false,
          isFile: () => true,
        })),
        ...(dir === src || dir === bin
          ? [{ name: "forms", isDirectory: () => true, isFile: () => false }]
          : []),
      ];
    },
    async readFile(path) {
      reads.push(path);
      return files.get(path) ?? unexpected();
    },
  };
  const compare = (names: string[]) => compareVbaSourceTrees(src, bin, names, false, port);
  for (const root of [src, bin]) {
    files.set(join(root, root === src ? "Other.bas" : "Wanted.bas"), code("Wanted"));
    files.set(join(root, "Unselected.bas"), code("Skipped"));
    files.set(join(root, "forms", "Panel.cls"), code("Form_Panel"));
    files.set(join(root, "forms", "Panel.form.txt"), "Begin Form\nEnd");
  }
  return { files, reads, compare };
}

it("matches exhaustive discovery without rereading selected code or reading unrelated layouts", async () => {
  const { files, reads, compare } = fixture();
  const check = async () => {
    const all = await compare([]);
    reads.length = 0;
    const focused = await compare(["Wanted"]);
    for (const key of ["matched", "different", "missingInSource", "missingInBinary"] as const) {
      expect(focused[key]).toEqual(all[key].filter((entry) => entry.moduleName === "Wanted"));
    }
    expect(focused.warnings).toEqual(all.warnings);
    expect(reads.sort()).toEqual(
      [...files.keys()].filter((path) => !path.endsWith(".form.txt")).sort(),
    );
    return focused;
  };
  expect((await check()).matched).toHaveLength(1);
  const original = join(src, "Other.bas");
  const moved = join(src, "Moved.bas");
  files.delete(original);
  files.set(moved, code("Wanted", "Public X As Long"));
  expect((await check()).different).toMatchObject([{ sourcePath: "Moved.bas" }]);
  files.set(original, code("Wanted"));
  expect((await check()).warnings).toContainEqual(
    expect.objectContaining({ error: "DUPLICATE_IDENTITY_KEY" }),
  );
  files.set(moved, code("NewName", "Public X As Long"));
  expect((await check()).matched).toHaveLength(1);
  files.delete(original);
  expect((await check()).missingInSource).toHaveLength(1);
});

it("retains both document artifacts and observes edits on the next focused check", async () => {
  const { files, reads, compare } = fixture();
  const all = await compare([]);
  reads.length = 0;
  const focused = await compare(["Form_Panel"]);
  expect(focused.matched).toEqual(all.matched.filter((entry) => entry.moduleName === "Panel"));
  expect(focused.matched).toHaveLength(2);
  expect(reads.sort()).toEqual([...files.keys()].sort());
  files.set(join(src, "forms", "Panel.cls"), code("Form_Panel", "Public X As Long"));
  expect((await compare(["Panel"])).different).toMatchObject([{ fileType: "cls" }]);
});

it("keeps large selected files comparable when their full text cannot be retained", async () => {
  const { files, reads, compare } = fixture();
  const body = "'".repeat(600_000);
  files.set(join(src, "Other.bas"), code("Wanted", body));
  files.set(join(bin, "Wanted.bas"), code("Wanted", body));
  expect((await compare(["Wanted"])).matched).toMatchObject([{ moduleName: "Wanted" }]);
  for (const path of [join(src, "Other.bas"), join(bin, "Wanted.bas")]) {
    expect(reads.filter((entry) => entry === path)).toHaveLength(2);
  }
});

it("shares the retention budget across selected files within each tree", async () => {
  const { files, reads, compare } = fixture();
  files.clear();
  const names = ["First", "Second"];
  for (const root of [src, bin]) {
    for (const name of names) {
      files.set(join(root, `${name}.bas`), code(name, "'".repeat(300_000)));
    }
  }
  expect((await compare(names)).matched).toHaveLength(2);
  for (const root of [src, bin]) {
    const perFile = names.map(
      (name) => reads.filter((path) => path === join(root, `${name}.bas`)).length,
    );
    expect(perFile.sort()).toEqual([1, 2]);
  }
});
