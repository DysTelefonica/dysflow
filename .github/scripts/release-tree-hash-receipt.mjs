#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const RECEIPT_SCHEMA_VERSION = "dysflow.release-e2e-receipt/v1";
export const TRUSTED_E2E_WORKFLOW_PATH = ".github/workflows/release-e2e-authority.yml";
const EXECUTABLE_PATH_PREFIXES = ["src/", "scripts/", "E2E_testing/"];
const EXECUTABLE_PACKAGE_KEYS = [
  "name",
  "type",
  "bin",
  "packageManager",
  "engines",
  "scripts",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "pnpm",
];

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalizeJson(value[key]);
    }
    return out;
  }
  return value;
}

function listTrackedExecutableFiles(repoRoot) {
  const stdout = execFileSync(
    "git",
    ["ls-files", "-z", "--", "src", "scripts", "E2E_testing", "pnpm-lock.yaml"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout
    .split("\0")
    .filter(Boolean)
    .filter(
      (file) =>
        file === "pnpm-lock.yaml" ||
        EXECUTABLE_PATH_PREFIXES.some((prefix) => file.startsWith(prefix)),
    )
    .sort();
}

export function computeExecutableTreeHash(repoRoot = process.cwd()) {
  const root = resolve(repoRoot);
  const hash = createHash("sha256");
  hash.update("dysflow.executable-tree/v1\n");

  for (const relPath of listTrackedExecutableFiles(root)) {
    const absPath = join(root, relPath);
    if (!existsSync(absPath)) continue;
    const content = readFileSync(absPath);
    hash.update(`FILE:${relPath}:${content.length}\n`);
    hash.update(content);
    hash.update("\n");
  }

  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(`Missing package.json at ${pkgPath}`);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const normalizedPkg = {};
  for (const key of EXECUTABLE_PACKAGE_KEYS) {
    if (key in pkg) normalizedPkg[key] = pkg[key];
  }
  const pkgPayload = JSON.stringify(canonicalizeJson(normalizedPkg));
  hash.update(`PACKAGE_JSON:${pkgPayload.length}\n`);
  hash.update(pkgPayload);
  hash.update("\n");

  return hash.digest("hex");
}

export function verifyReleaseE2eReceipt({
  receipt,
  expectedTreeHash,
  expectedRepository,
  trustedWorkflowPath = TRUSTED_E2E_WORKFLOW_PATH,
  runMetadata,
}) {
  if (!receipt || typeof receipt !== "object") {
    return { valid: false, reason: "Receipt is missing or malformed." };
  }
  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    return { valid: false, reason: `Unsupported schemaVersion: ${String(receipt.schemaVersion)}` };
  }
  if (typeof expectedTreeHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedTreeHash)) {
    return { valid: false, reason: "Invalid expectedTreeHash." };
  }
  if (receipt.executableTreeHash !== expectedTreeHash) {
    return { valid: false, reason: "Executable tree hash mismatch." };
  }
  if (!expectedRepository || receipt.repository !== expectedRepository) {
    return { valid: false, reason: "Repository mismatch." };
  }
  if (receipt.workflowPath !== trustedWorkflowPath) {
    return { valid: false, reason: `Untrusted receipt workflowPath: ${String(receipt.workflowPath)}` };
  }
  if (receipt.conclusion !== "success") {
    return { valid: false, reason: `Non-green receipt conclusion: ${String(receipt.conclusion)}` };
  }
  if (!runMetadata || typeof runMetadata !== "object") {
    return { valid: false, reason: "Missing workflow run provenance metadata." };
  }
  if (runMetadata.path !== trustedWorkflowPath) {
    return { valid: false, reason: `Untrusted workflow provenance path: ${String(runMetadata.path)}` };
  }
  if (runMetadata.headBranch !== "main") {
    return { valid: false, reason: `Untrusted workflow head branch: ${String(runMetadata.headBranch)}` };
  }
  if (runMetadata.status !== "completed" || runMetadata.conclusion !== "success") {
    return {
      valid: false,
      reason: `Workflow run not completed/success: status=${String(runMetadata.status)} conclusion=${String(runMetadata.conclusion)}`,
    };
  }
  if (Number(receipt.workflowRunId) !== Number(runMetadata.id)) {
    return { valid: false, reason: "Receipt workflowRunId does not match run provenance." };
  }
  if (runMetadata.event && !["workflow_dispatch", "push"].includes(runMetadata.event)) {
    return { valid: false, reason: `Untrusted workflow event: ${String(runMetadata.event)}` };
  }
  return {
    valid: true,
    executableTreeHash: receipt.executableTreeHash,
    workflowRunId: Number(receipt.workflowRunId),
    commitSha: String(receipt.commitSha ?? ""),
  };
}

function writeGithubOutput(entries) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${v}`);
  writeFileSync(outputPath, `${lines.join("\n")}\n`, { flag: "a" });
}

async function githubApiJson(url, token) {
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} for ${url}`);
  }
  return await res.json();
}

async function verifyFromGitHub({ repo, token, workflowFile, repoRoot }) {
  const expectedTreeHash = computeExecutableTreeHash(repoRoot);
  const artifactName = `release-e2e-receipt-${expectedTreeHash}`;
  const runsUrl = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?branch=main&status=completed&per_page=20`;
  const runsData = await githubApiJson(runsUrl, token);
  const runs = Array.isArray(runsData.workflow_runs) ? runsData.workflow_runs : [];

  for (const run of runs) {
    if (run.conclusion !== "success") continue;
    const artifactsData = await githubApiJson(run.artifacts_url, token);
    const artifacts = Array.isArray(artifactsData.artifacts) ? artifactsData.artifacts : [];
    const match = artifacts.find((a) => !a.expired && a.name === artifactName);
    if (!match) continue;

    const downloadRes = await fetch(match.archive_download_url, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!downloadRes.ok) continue;

    const zipBytes = Buffer.from(await downloadRes.arrayBuffer());
    const tempDir = mkdtempSync(join(tmpdir(), "dysflow-receipt-verify-"));
    try {
      const zipPath = join(tempDir, "receipt.zip");
      writeFileSync(zipPath, zipBytes);
      execFileSync("unzip", ["-oq", zipPath, "-d", tempDir]);
      const receiptPath = join(tempDir, `${artifactName}.json`);
      if (!existsSync(receiptPath)) continue;
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
      const verdict = verifyReleaseE2eReceipt({
        receipt,
        expectedTreeHash,
        expectedRepository: repo,
        trustedWorkflowPath: `.github/workflows/${workflowFile}`,
        runMetadata: {
          id: run.id,
          path: run.path,
          headBranch: run.head_branch,
          status: run.status,
          conclusion: run.conclusion,
          event: run.event,
        },
      });
      if (verdict.valid) {
        writeGithubOutput({
          verified: "true",
          tree_hash: expectedTreeHash,
          receipt_run_id: String(verdict.workflowRunId),
        });
        console.log(JSON.stringify({ verified: true, ...verdict }));
        return;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  writeGithubOutput({
    verified: "false",
    tree_hash: expectedTreeHash,
    receipt_run_id: "",
  });
  console.log(
    JSON.stringify({
      verified: false,
      executableTreeHash: expectedTreeHash,
      reason: "No verified matching E2E receipt found for executable tree hash.",
    }),
  );
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "hash") {
    console.log(computeExecutableTreeHash(process.cwd()));
    return;
  }
  if (command === "emit") {
    const outIdx = args.indexOf("--output");
    const treeHash = computeExecutableTreeHash(process.cwd());
    const outPath =
      outIdx >= 0 && args[outIdx + 1]
        ? args[outIdx + 1]
        : `release-e2e-receipt-${treeHash}.json`;
    const receipt = {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      executableTreeHash: treeHash,
      commitSha: process.env.GITHUB_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      repository: process.env.GITHUB_REPOSITORY ?? "",
      workflowPath: TRUSTED_E2E_WORKFLOW_PATH,
      workflowRunId: Number(process.env.GITHUB_RUN_ID ?? 0),
      workflowRunAttempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? 1),
      headBranch: process.env.GITHUB_REF_NAME ?? "main",
      conclusion: "success",
      createdAt: new Date().toISOString(),
    };
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`);
    writeGithubOutput({
      tree_hash: treeHash,
      artifact_name: `release-e2e-receipt-${treeHash}`,
      receipt_path: outPath,
    });
    console.log(JSON.stringify(receipt));
    return;
  }
  if (command === "verify") {
    const repo = process.env.GITHUB_REPOSITORY ?? "";
    const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? "";
    const wfIdx = args.indexOf("--workflow-file");
    const workflowFile =
      wfIdx >= 0 && args[wfIdx + 1] ? args[wfIdx + 1] : "release-e2e-authority.yml";
    if (!repo || !token) {
      const treeHash = computeExecutableTreeHash(process.cwd());
      writeGithubOutput({ verified: "false", tree_hash: treeHash, receipt_run_id: "" });
      console.log(
        JSON.stringify({
          verified: false,
          executableTreeHash: treeHash,
          reason: "Missing GITHUB_REPOSITORY or GH_TOKEN; failing closed.",
        }),
      );
      return;
    }
    try {
      await verifyFromGitHub({ repo, token, workflowFile, repoRoot: process.cwd() });
    } catch (err) {
      const treeHash = computeExecutableTreeHash(process.cwd());
      writeGithubOutput({ verified: "false", tree_hash: treeHash, receipt_run_id: "" });
      console.log(
        JSON.stringify({
          verified: false,
          executableTreeHash: treeHash,
          reason: `Fail-closed verification error: ${String(err)}`,
        }),
      );
    }
    return;
  }
  console.error("Usage: release-tree-hash-receipt.mjs <hash|emit|verify>");
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
