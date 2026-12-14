import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeExecutableTreeHash,
  TRUSTED_E2E_WORKFLOW_PATH,
  verifyReleaseE2eReceipt,
} from "../../.github/scripts/release-tree-hash-receipt.mjs";

const tempDirs: string[] = [];

function createFixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "dysflow-tree-hash-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "E2E_testing"), { recursive: true });
  mkdirSync(join(dir, "docs", "releases", "v4.8.11"), { recursive: true });
  mkdirSync(join(dir, "skills", "dysflow-usage"), { recursive: true });
  mkdirSync(join(dir, "plugin", "pi"), { recursive: true });

  writeFileSync(join(dir, "src", "index.ts"), "export const ok = true;\n");
  writeFileSync(join(dir, "scripts", "check.mjs"), "console.log('ok');\n");
  writeFileSync(join(dir, "E2E_testing", "mcp-e2e.mjs"), "console.log('e2e');\n");
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "dysflow",
        version: "4.8.11",
        type: "module",
        packageManager: "pnpm@10.17.1",
        scripts: { build: "tsc", test: "vitest run" },
        dependencies: { zod: "4.6.7" },
        devDependencies: { vitest: "4.1.9" },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## v4.8.11\n");
  writeFileSync(join(dir, "docs", "releases", "v4.8.11", "release-notes.md"), "Notes\n");
  writeFileSync(
    join(dir, "skills", "dysflow-usage", "SKILL.md"),
    "---\nlast_dysflow_version: '4.8.11'\n---\n",
  );
  writeFileSync(
    join(dir, "plugin", "pi", "package.json"),
    JSON.stringify({ name: "dysflow-pi", version: "4.8.11" }, null, 2) + "\n",
  );
  execFileSync("git", ["add", "."], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("#2080 executable tree-hash calculator", () => {
  it("produces identical digests across release-metadata-only changes", () => {
    const dir = createFixtureRepo();
    const before = computeExecutableTreeHash(dir);

    // Mutate only release-metadata stamps
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    pkg.version = "4.8.12";
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## v4.8.12\n\n## v4.8.11\n");
    mkdirSync(join(dir, "docs", "releases", "v4.8.12"), { recursive: true });
    writeFileSync(join(dir, "docs", "releases", "v4.8.12", "release-notes.md"), "New notes\n");
    writeFileSync(
      join(dir, "skills", "dysflow-usage", "SKILL.md"),
      "---\nlast_dysflow_version: '4.8.12'\n---\n",
    );
    writeFileSync(
      join(dir, "plugin", "pi", "package.json"),
      JSON.stringify({ name: "dysflow-pi", version: "4.8.12" }, null, 2) + "\n",
    );
    execFileSync("git", ["add", "."], { cwd: dir });

    const after = computeExecutableTreeHash(dir);
    expect(after).toBe(before);
    expect(after).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes digest on any byte change in src/, scripts/, E2E_testing/, dependencies/scripts, or pnpm-lock.yaml", () => {
    const cases: Array<{ label: string; mutate: (dir: string) => void }> = [
      {
        label: "src/**",
        mutate: (dir) => writeFileSync(join(dir, "src", "index.ts"), "export const ok = false;\n"),
      },
      {
        label: "scripts/**",
        mutate: (dir) =>
          writeFileSync(join(dir, "scripts", "check.mjs"), "console.log('changed');\n"),
      },
      {
        label: "E2E_testing/**",
        mutate: (dir) =>
          writeFileSync(join(dir, "E2E_testing", "mcp-e2e.mjs"), "console.log('e2e-v2');\n"),
      },
      {
        label: "package.json dependencies",
        mutate: (dir) => {
          const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
          pkg.dependencies.zod = "4.6.8";
          writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
        },
      },
      {
        label: "package.json scripts",
        mutate: (dir) => {
          const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
          pkg.scripts.build = "tsc --strict";
          writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
        },
      },
      {
        label: "pnpm-lock.yaml",
        mutate: (dir) => writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n"),
      },
    ];

    for (const c of cases) {
      const dir = createFixtureRepo();
      const before = computeExecutableTreeHash(dir);
      c.mutate(dir);
      execFileSync("git", ["add", "."], { cwd: dir });
      const after = computeExecutableTreeHash(dir);
      expect(after, `digest did not change for ${c.label}`).not.toBe(before);
    }
  });
});

describe("#2080 fail-closed receipt verification", () => {
  const validHash = "a".repeat(64);
  const baseReceipt = {
    schemaVersion: "dysflow.release-e2e-receipt/v1",
    executableTreeHash: validHash,
    commitSha: "1111111111111111111111111111111111111111",
    repository: "DysTelefonica/dysflow",
    workflowPath: TRUSTED_E2E_WORKFLOW_PATH,
    workflowRunId: 987654321,
    workflowRunAttempt: 1,
    headBranch: "main",
    conclusion: "success",
    createdAt: "2026-12-14T08:00:00.000Z",
  };
  const baseRunMetadata = {
    id: 987654321,
    path: TRUSTED_E2E_WORKFLOW_PATH,
    headBranch: "main",
    status: "completed",
    conclusion: "success",
    event: "workflow_dispatch",
  };

  it("accepts a matching receipt with trusted main workflow provenance", () => {
    const result = verifyReleaseE2eReceipt({
      receipt: baseReceipt,
      expectedTreeHash: validHash,
      expectedRepository: "DysTelefonica/dysflow",
      runMetadata: baseRunMetadata,
    });
    expect(result.valid).toBe(true);
    expect(result.executableTreeHash).toBe(validHash);
    expect(result.workflowRunId).toBe(987654321);
  });

  it("fails closed on mismatched tree hash, untrusted workflow, non-main branch, or non-green conclusion", () => {
    expect(
      verifyReleaseE2eReceipt({
        receipt: { ...baseReceipt, executableTreeHash: "b".repeat(64) },
        expectedTreeHash: validHash,
        expectedRepository: "DysTelefonica/dysflow",
        runMetadata: baseRunMetadata,
      }).valid,
    ).toBe(false);

    expect(
      verifyReleaseE2eReceipt({
        receipt: { ...baseReceipt, workflowPath: ".github/workflows/untrusted.yml" },
        expectedTreeHash: validHash,
        expectedRepository: "DysTelefonica/dysflow",
        runMetadata: baseRunMetadata,
      }).valid,
    ).toBe(false);

    expect(
      verifyReleaseE2eReceipt({
        receipt: baseReceipt,
        expectedTreeHash: validHash,
        expectedRepository: "DysTelefonica/dysflow",
        runMetadata: { ...baseRunMetadata, headBranch: "feat/untrusted" },
      }).valid,
    ).toBe(false);

    expect(
      verifyReleaseE2eReceipt({
        receipt: baseReceipt,
        expectedTreeHash: validHash,
        expectedRepository: "DysTelefonica/dysflow",
        runMetadata: { ...baseRunMetadata, conclusion: "failure" },
      }).valid,
    ).toBe(false);

    expect(
      verifyReleaseE2eReceipt({
        receipt: null,
        expectedTreeHash: validHash,
        expectedRepository: "DysTelefonica/dysflow",
        runMetadata: baseRunMetadata,
      }).valid,
    ).toBe(false);
  });
});

describe("#2080 release workflow receipt gating", () => {
  it("gates Build & Release Artifacts on verified matching receipt or green e2e-validation", () => {
    const releaseYml = readFileSync(
      resolve(process.cwd(), ".github/workflows/release.yml"),
      "utf8",
    );
    const authorityYml = readFileSync(
      resolve(process.cwd(), ".github/workflows/release-e2e-authority.yml"),
      "utf8",
    );

    expect(authorityYml).toContain("pnpm test:e2e:mcp:release");
    expect(authorityYml).toContain("release-tree-hash-receipt.mjs");
    expect(authorityYml).toContain("steps.receipt.outputs.artifact_name");

    expect(releaseYml).toContain("check-e2e-receipt:");
    expect(releaseYml).toContain("release-tree-hash-receipt.mjs");
    expect(releaseYml).toContain("needs.check-e2e-receipt.outputs.verified != 'true'");
    expect(releaseYml).toContain("needs.e2e-validation.result == 'success'");
    expect(releaseYml).toContain(
      "needs.e2e-validation.result == 'skipped' && needs.check-e2e-receipt.outputs.verified == 'true'",
    );
  });
});
