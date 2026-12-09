/**
 * Issue #2049 — `verify_code` must never classify a freshly exported form as
 * `missingInBinary` / `bulkImportable` (`recommendedAction: "import_to_binary"`)
 * when:
 *   1. `export_modules` wrote `forms/FormPrincipal.form.txt` + `.cls` (without
 *      `Form_`) and whole-project `verify_code` exports `forms/Form_FormPrincipal.*`
 *      (recovered from Type-100 document modules / DAO in #2048); OR
 *   2. the binary side of `FormPrincipal` failed to export and emitted a
 *      per-module `warnings[]` entry (`error !== "VBA_MODULE_NOT_FOUND"`).
 *
 * Conversely, an explicit `VBA_MODULE_NOT_FOUND` warning for a genuinely new
 * source-only module must keep reporting `missingInBinary` + `bulkImportable`.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ComparisonFileSystemPort,
  compareSourceAgainstBinary,
} from "../../../src/core/services/vba-source-comparison";
import { resolveDestinationRootForTest } from "../../_helpers/resolve-destination-root.js";

const testFileSystem: ComparisonFileSystemPort = {
  mkdtemp: (prefix) => mkdtemp(prefix),
  readdir: async (path) => {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      isDirectory: () => entry.isDirectory(),
      isFile: () => entry.isFile(),
    }));
  },
  readFile: (path, encoding) => readFile(path, encoding),
  readFileBytes: async (path) => new Uint8Array(await readFile(path)),
  rm: (path, options) => rm(path, options),
  tmpdir: () => tmpdir(),
};

const FORM_LAYOUT = [
  "Version =20",
  "VersionRequired =20",
  "Begin Form",
  "    AutoResize = NotDefault",
  '    Caption ="SICA"',
  "    Begin Section",
  "        Height =3000",
  '        Name ="Detalle"',
  "    End",
  "End",
  "",
].join("\r\n");

const FORM_CLS = [
  'Attribute VB_Name = "Form_FormPrincipal"',
  "Option Compare Database",
  "Option Explicit",
  "",
  "Private Sub Form_Open(Cancel As Integer)",
  "End Sub",
  "",
].join("\r\n");

describe("verify_code export-warning safety and form round-trip parity (#2048, #2049)", () => {
  it("reports actionableOk:true and empty bulkImportable when export_modules wrote FormPrincipal.* and whole-project verify_code exports Form_FormPrincipal.*", async () => {
    const root = await mkdtemp(join(tmpdir(), "dysflow-2049-matched-"));
    const sourceRoot = join(root, "src");
    await mkdir(join(sourceRoot, "forms"), { recursive: true });
    await writeFile(join(sourceRoot, "forms", "FormPrincipal.form.txt"), FORM_LAYOUT, "utf8");
    await writeFile(join(sourceRoot, "forms", "FormPrincipal.cls"), FORM_CLS, "utf8");

    const ctx = {
      scriptPath: "mock.ps1",
      resolveExecutionTarget: async () => ({
        ok: true as const,
        data: {
          destinationRoot: await resolveDestinationRootForTest(sourceRoot),
          timeoutMs: 10_000,
        },
        diagnostics: [],
        durationMs: 0,
      }),
      validateStrictContext: () => ({
        ok: true as const,
        data: undefined,
        diagnostics: [],
        durationMs: 0,
      }),
      runPreflightCleanup: async () => ({
        cleaned: [],
        killed: [],
        orphanedKilled: [],
        errors: [],
      }),
      runVbaManager: async (req: { destinationRoot: string }) => {
        await mkdir(join(req.destinationRoot, "forms"), { recursive: true });
        await writeFile(
          join(req.destinationRoot, "forms", "Form_FormPrincipal.form.txt"),
          FORM_LAYOUT,
          "utf8",
        );
        await writeFile(
          join(req.destinationRoot, "forms", "Form_FormPrincipal.cls"),
          FORM_CLS,
          "utf8",
        );
        const payload = JSON.stringify({ ok: true, exported: ["Form_FormPrincipal"] });
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${payload}`,
          stderr: "",
          durationMs: 5,
          timedOut: false,
        };
      },
    };

    try {
      const result = await compareSourceAgainstBinary({}, ctx, testFileSystem);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected verify_code success");
      expect(result.data.actionableOk).toBe(true);
      expect(result.data.recommendedAction).toBe("no_action");
      expect(result.data.missingInBinary).toEqual([]);
      expect(result.data.bulkImportable).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("withholds a form from missingInBinary and bulkImportable when the binary export emitted a warning for it", async () => {
    const root = await mkdtemp(join(tmpdir(), "dysflow-2049-warn-"));
    const sourceRoot = join(root, "src");
    await mkdir(join(sourceRoot, "forms"), { recursive: true });
    await mkdir(join(sourceRoot, "modules"), { recursive: true });
    await writeFile(join(sourceRoot, "forms", "FormPrincipal.form.txt"), FORM_LAYOUT, "utf8");
    await writeFile(join(sourceRoot, "forms", "FormPrincipal.cls"), FORM_CLS, "utf8");
    await writeFile(
      join(sourceRoot, "modules", "Entorno.bas"),
      'Attribute VB_Name = "Entorno"\nOption Explicit\n',
      "utf8",
    );

    const ctx = {
      scriptPath: "mock.ps1",
      resolveExecutionTarget: async () => ({
        ok: true as const,
        data: {
          destinationRoot: await resolveDestinationRootForTest(sourceRoot),
          timeoutMs: 10_000,
        },
        diagnostics: [],
        durationMs: 0,
      }),
      validateStrictContext: () => ({
        ok: true as const,
        data: undefined,
        diagnostics: [],
        durationMs: 0,
      }),
      runPreflightCleanup: async () => ({
        cleaned: [],
        killed: [],
        orphanedKilled: [],
        errors: [],
      }),
      runVbaManager: async (req: { destinationRoot: string }) => {
        await mkdir(join(req.destinationRoot, "modules"), { recursive: true });
        await writeFile(
          join(req.destinationRoot, "modules", "Entorno.bas"),
          'Attribute VB_Name = "Entorno"\nOption Explicit\n',
          "utf8",
        );
        const payload = JSON.stringify({
          ok: true,
          exported: ["Entorno"],
          warnings: [
            {
              module: "Form_FormPrincipal",
              error: "SaveAsText failed for FormPrincipal",
              message: "SaveAsText failed for FormPrincipal",
            },
          ],
        });
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${payload}`,
          stderr: "",
          durationMs: 5,
          timedOut: false,
        };
      },
    };

    try {
      const result = await compareSourceAgainstBinary({}, ctx, testFileSystem);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected verify_code result");
      expect(result.data.missingInBinary).toEqual([]);
      expect(result.data.bulkImportable).toEqual([]);
      expect(result.data.actionableOk).toBe(false);
      expect(result.data.recommendedAction).toBe("manual_merge");
      expect(result.data.warnings).toEqual([
        expect.objectContaining({ module: "Form_FormPrincipal" }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps VBA_MODULE_NOT_FOUND modules in missingInBinary and bulkImportable", async () => {
    const root = await mkdtemp(join(tmpdir(), "dysflow-2049-not-found-"));
    const sourceRoot = join(root, "src");
    await mkdir(join(sourceRoot, "modules"), { recursive: true });
    await writeFile(
      join(sourceRoot, "modules", "NewModule.bas"),
      'Attribute VB_Name = "NewModule"\nOption Explicit\n',
      "utf8",
    );

    const ctx = {
      scriptPath: "mock.ps1",
      resolveExecutionTarget: async () => ({
        ok: true as const,
        data: {
          destinationRoot: await resolveDestinationRootForTest(sourceRoot),
          timeoutMs: 10_000,
        },
        diagnostics: [],
        durationMs: 0,
      }),
      validateStrictContext: () => ({
        ok: true as const,
        data: undefined,
        diagnostics: [],
        durationMs: 0,
      }),
      runPreflightCleanup: async () => ({
        cleaned: [],
        killed: [],
        orphanedKilled: [],
        errors: [],
      }),
      runVbaManager: async () => {
        const payload = JSON.stringify({
          ok: true,
          exported: [],
          warnings: [
            {
              module: "NewModule",
              error: "VBA_MODULE_NOT_FOUND",
              message: "El modulo 'NewModule' no existe en el proyecto VBA.",
            },
          ],
        });
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${payload}`,
          stderr: "",
          durationMs: 5,
          timedOut: false,
        };
      },
    };

    try {
      const result = await compareSourceAgainstBinary(
        { moduleNames: ["NewModule"] },
        ctx,
        testFileSystem,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected verify_code result");
      expect(result.data.missingInBinary).toHaveLength(1);
      expect(result.data.bulkImportable).toEqual(["NewModule"]);
      expect(result.data.recommendedAction).toBe("import_to_binary");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
