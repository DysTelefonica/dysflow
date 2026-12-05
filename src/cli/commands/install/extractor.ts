import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runCommand } from "./command-runner.js";
import { fileExists } from "./file-utils.js";
import { writeRuntimeLaunchers } from "./path-configurator.js";
import { resolvePiFacadeDir } from "./pi-package-manager.js";
import { getSystemMarkerPath, RUNTIME_MARKER_VERSION } from "./runtime-dir.js";
import { assertBundledSkillsAvailable } from "./skills-installer.js";

// A cold pnpm store on a slow or busy Windows host can spend several minutes
// resolving and linking the production graph. Two minutes failed the v4.7.0
// release E2E on the self-hosted runner; a timeout only bounds a hung install.
const RUNTIME_DEPENDENCY_INSTALL_TIMEOUT_MS = 600_000;

export type RuntimePaths = {
  runtimeDir: string;
  appDir: string;
  binDir: string;
  readmePath: string;
  changelogPath: string;
  distSource: string;
  scriptsSource: string;
  scriptsDest: string;
  packageJsonSource: string;
  packageJsonDest: string;
  skillsSource: string;
  skillsDest: string;
  piFacadeSource: string;
  piFacadeDest: string;
};

export function resolveRuntimePaths(runtimeDir: string, packageRoot: string): RuntimePaths {
  const appDir = path.join(runtimeDir, "app");

  return {
    runtimeDir,
    appDir,
    binDir: path.join(runtimeDir, "bin"),
    readmePath: path.join(runtimeDir, "README.md"),
    changelogPath: path.join(runtimeDir, "CHANGELOG.md"),
    distSource: path.join(packageRoot, "dist"),
    scriptsSource: path.join(packageRoot, "scripts"),
    scriptsDest: path.join(appDir, "scripts"),
    packageJsonSource: path.join(packageRoot, "package.json"),
    packageJsonDest: path.join(appDir, "package.json"),
    skillsSource: path.join(packageRoot, "skills"),
    skillsDest: path.join(appDir, "skills"),
    piFacadeSource: path.join(packageRoot, "plugin", "pi"),
    piFacadeDest: resolvePiFacadeDir(runtimeDir),
  };
}

async function copyIfDifferent(
  source: string,
  destination: string,
  options: Parameters<typeof cp>[2],
): Promise<boolean> {
  if (path.resolve(source) === path.resolve(destination)) return false;
  await cp(source, destination, options);
  return true;
}

async function listDestinationFiles(
  sourceRoot: string,
  destinationRoot: string,
): Promise<string[]> {
  const destinations: string[] = [];

  async function visit(sourceDirectory: string, destinationDirectory: string): Promise<void> {
    const entries = await readdir(sourceDirectory, { withFileTypes: true });
    for (const entry of entries) {
      const source = path.join(sourceDirectory, entry.name);
      const destination = path.join(destinationDirectory, entry.name);
      if (entry.isDirectory()) {
        await visit(source, destination);
      } else if (entry.isFile()) {
        destinations.push(destination);
      }
    }
  }

  await visit(sourceRoot, destinationRoot);
  return destinations;
}

async function copyRuntime(runtimePaths: RuntimePaths, packageRoot: string): Promise<string[]> {
  const copiedFiles: string[] = [];
  await mkdir(runtimePaths.appDir, { recursive: true });
  await mkdir(runtimePaths.binDir, { recursive: true });

  if (!(await fileExists(runtimePaths.distSource))) {
    throw new Error(
      `Cannot install: runtime distribution not found at ${runtimePaths.distSource}.`,
    );
  }

  const distDestination = path.join(runtimePaths.appDir, "dist");
  if (
    await copyIfDifferent(runtimePaths.distSource, distDestination, {
      recursive: true,
      force: true,
    })
  ) {
    copiedFiles.push(...(await listDestinationFiles(runtimePaths.distSource, distDestination)));
  }

  // Scripts are required by MCP/Access/VBA tools at runtime.
  await mkdir(runtimePaths.scriptsDest, { recursive: true });
  if (await fileExists(runtimePaths.scriptsSource)) {
    if (
      await copyIfDifferent(runtimePaths.scriptsSource, runtimePaths.scriptsDest, {
        recursive: true,
        force: true,
      })
    ) {
      copiedFiles.push(
        ...(await listDestinationFiles(runtimePaths.scriptsSource, runtimePaths.scriptsDest)),
      );
    }
  }

  // Copy pnpm-lock.yaml so the install is reproducible (#666). Without it,
  // `pnpm install --prod` re-resolves the transitive graph from the public
  // registry on every install, which defeats the trust model that says we
  // ship exactly the graph we built and signed.
  const lockfileSource = path.join(packageRoot, "pnpm-lock.yaml");
  const lockfileDest = path.join(runtimePaths.appDir, "pnpm-lock.yaml");
  const lockfileAvailable = await fileExists(lockfileSource);
  if (lockfileAvailable) {
    if (await copyIfDifferent(lockfileSource, lockfileDest, { force: true })) {
      copiedFiles.push(lockfileDest);
    }
  }

  if (await fileExists(runtimePaths.packageJsonSource)) {
    if (
      await copyIfDifferent(runtimePaths.packageJsonSource, runtimePaths.packageJsonDest, {
        force: true,
      })
    ) {
      copiedFiles.push(runtimePaths.packageJsonDest);
    }
    await preparePnpmWorkspace(packageRoot, runtimePaths.appDir);
    // Install production dependencies so runtime deps (e.g. @modelcontextprotocol/sdk)
    // are available without requiring the full source node_modules to be copied.
    // When the lockfile is present we pass --frozen-lockfile to fail closed if
    // the registry returns a different graph than what we signed.
    // A runtime refresh must relink the complete production graph. Plain
    // `pnpm install` may trust a stale node_modules layout left by an older
    // runtime and keep broken transitive links (for example AJV -> fast-uri).
    const installArgs = productionInstallArgs(true);
    if (lockfileAvailable) {
      installArgs.push("--frozen-lockfile");
    }
    await runCommand("pnpm", installArgs, runtimePaths.appDir, {
      timeoutMs: RUNTIME_DEPENDENCY_INSTALL_TIMEOUT_MS,
    });
  }

  // Issue #1323 — retain the canonical harness bundle in the installed
  // runtime so update/doctor can compare and republish the exact release bytes.
  if (await fileExists(runtimePaths.skillsSource)) {
    if (
      await copyIfDifferent(runtimePaths.skillsSource, runtimePaths.skillsDest, {
        recursive: true,
        force: true,
      })
    ) {
      copiedFiles.push(
        ...(await listDestinationFiles(runtimePaths.skillsSource, runtimePaths.skillsDest)),
      );
    }
  }

  copiedFiles.push(...(await installPiFacade(runtimePaths)));
  return copiedFiles;
}

/**
 * Issue #1754 — keep the Pi facade inside the runtime and install its
 * production dependencies there. Pi loads a local-path package in place and
 * never installs its dependencies, so they must be present before
 * `pi install <path>`. The facade's `.npmrc` disables peer installation, the
 * same way Pi installs its own packages: the `@earendil-works/pi-*` peers are
 * provided by Pi itself.
 */
async function installPiFacade(runtimePaths: RuntimePaths): Promise<string[]> {
  if (!(await fileExists(path.join(runtimePaths.piFacadeSource, "package.json")))) return [];
  const copiedFiles: string[] = [];
  await mkdir(runtimePaths.piFacadeDest, { recursive: true });
  const entries = await readdir(runtimePaths.piFacadeSource, { withFileTypes: true });
  for (const entry of entries) {
    // A source checkout carries its own dev install; the release archive
    // already excludes it. Never copy it into the runtime.
    if (entry.name === "node_modules" || entry.name.endsWith(".tgz")) continue;
    const source = path.join(runtimePaths.piFacadeSource, entry.name);
    const destination = path.join(runtimePaths.piFacadeDest, entry.name);
    if (await copyIfDifferent(source, destination, { recursive: true, force: true })) {
      copiedFiles.push(
        ...(entry.isDirectory() ? await listDestinationFiles(source, destination) : [destination]),
      );
    }
  }
  await preparePnpmWorkspace(runtimePaths.piFacadeSource, runtimePaths.piFacadeDest);
  const installArgs = productionInstallArgs(false);
  if (await fileExists(path.join(runtimePaths.piFacadeSource, "pnpm-lock.yaml"))) {
    installArgs.push("--frozen-lockfile");
  }
  await runCommand("pnpm", installArgs, runtimePaths.piFacadeDest, {
    timeoutMs: RUNTIME_DEPENDENCY_INSTALL_TIMEOUT_MS,
  });
  return copiedFiles;
}

async function preparePnpmWorkspace(sourceRoot: string, destinationRoot: string): Promise<void> {
  const source = path.join(sourceRoot, "pnpm-workspace.yaml");
  const destination = path.join(destinationRoot, "pnpm-workspace.yaml");
  if (await fileExists(source)) {
    await copyIfDifferent(source, destination, { force: true });
    return;
  }
  const manifest = JSON.parse(
    await readFile(path.join(destinationRoot, "package.json"), "utf8"),
  ) as { pnpm?: { overrides?: Record<string, string> } };
  // pnpm 12 no longer reads package.json's pnpm.overrides. Derive its config
  // from the same signed package bytes; never relax the frozen-lockfile check.
  // Even an empty config keeps Pi isolated from the parent runtime's overrides.
  await writeFile(
    destination,
    `${JSON.stringify({ overrides: manifest.pnpm?.overrides }, null, 2)}\n`,
    "utf8",
  );
}

function productionInstallArgs(autoInstallPeers: boolean): string[] {
  // Match the signed lockfiles rather than the host pnpm major's defaults.
  // A fresh hoisted graph also avoids inheriting MSYS-style dependency links.
  return [
    "install",
    "--ignore-scripts",
    "--prod",
    "--force",
    `--config.auto-install-peers=${autoInstallPeers}`,
    "--config.exclude-links-from-lockfile=false",
    "--config.node-linker=hoisted",
  ];
}

async function copyDocs(runtimePaths: RuntimePaths, packageRoot: string): Promise<string[]> {
  const copiedFiles: string[] = [];
  const sourceReadme = path.join(packageRoot, "README.md");
  const sourceChangelog = path.join(packageRoot, "CHANGELOG.md");

  if (await fileExists(sourceReadme)) {
    await cp(sourceReadme, runtimePaths.readmePath, { force: true });
    copiedFiles.push(runtimePaths.readmePath);
  }

  if (await fileExists(sourceChangelog)) {
    await cp(sourceChangelog, runtimePaths.changelogPath, { force: true });
    copiedFiles.push(runtimePaths.changelogPath);
  }

  // Issue #940 — the install pipeline ships three diagnostic docs in the
  // release tarball. Older releases stripped them at extract time, leaving
  // every typed error envelope's `remediation` field pointing at a markdown
  // anchor that did not exist on disk. Copy them through, creating parent
  // directories as needed.
  const errorCodes = await copyDocIfPresent(
    packageRoot,
    path.join("references", "error-codes.md"),
    path.join(runtimePaths.runtimeDir, "references", "error-codes.md"),
  );
  const hresultGuide = await copyDocIfPresent(
    packageRoot,
    path.join("docs", "diagnostics", "hresult-guide.md"),
    path.join(runtimePaths.runtimeDir, "docs", "diagnostics", "hresult-guide.md"),
  );
  const formImportGuide = await copyDocIfPresent(
    packageRoot,
    path.join("docs", "diagnostics", "form-import-gate-failures.md"),
    path.join(runtimePaths.runtimeDir, "docs", "diagnostics", "form-import-gate-failures.md"),
  );
  const piNativeGuide = await copyDocIfPresent(
    packageRoot,
    path.join("docs", "pi-native-integration.md"),
    path.join(runtimePaths.runtimeDir, "docs", "pi-native-integration.md"),
  );
  copiedFiles.push(
    ...[errorCodes, hresultGuide, formImportGuide, piNativeGuide].filter(
      (file): file is string => file !== undefined,
    ),
  );
  return copiedFiles;
}

async function copyDocIfPresent(
  packageRoot: string,
  relativeSource: string,
  destination: string,
): Promise<string | undefined> {
  const source = path.join(packageRoot, relativeSource);
  if (!(await fileExists(source))) return undefined;
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { force: true });
  return destination;
}

export async function writeRuntimeMarker(markerPath: string, runtimeDir: string): Promise<void> {
  const markerDir = path.dirname(markerPath);
  await mkdir(markerDir, { recursive: true });
  // Write marker with version + runtime dir, so future versions can evolve the format
  const markerContent = `${RUNTIME_MARKER_VERSION}\n${runtimeDir}\n`;
  await writeFile(markerPath, markerContent, "utf8");
}

export function createInstallReport(
  runtimeDir: string,
  configuredAgents: readonly string[],
  options: {
    copiedFiles?: readonly string[];
    mcpConfigurations?: readonly {
      agent: string;
      status: "added" | "changed" | "unchanged";
      active: boolean;
    }[];
    verbose?: boolean;
  } = {},
): string {
  const copiedFiles = options.copiedFiles ?? [];
  const lines = [
    `Dysflow runtime installed at: ${runtimeDir}`,
    `Configured agents: ${configuredAgents.length === 0 ? "(none)" : configuredAgents.join(", ")}`,
    `Copied files: ${copiedFiles.length}`,
  ];
  if (options.verbose === true && copiedFiles.length > 0) {
    lines.push("Copied destinations:", ...copiedFiles.map((file) => `- ${file}`));
  }
  if (options.mcpConfigurations !== undefined && options.mcpConfigurations.length > 0) {
    lines.push(
      "MCP active config:",
      ...options.mcpConfigurations.map(
        (config) =>
          `- ${config.agent}: ${config.active ? "active" : "inactive"} (${config.status})`,
      ),
    );
  }
  lines.push(
    "",
    "Note:",
    "- Runtime docs were copied to INSTALL_DIR: README.md, CHANGELOG.md,",
    "  references/error-codes.md, docs/diagnostics/hresult-guide.md,",
    "  docs/diagnostics/form-import-gate-failures.md, and",
    "  docs/pi-native-integration.md.",
    `- MCP server command used in integrations: ${path.join(runtimeDir, "bin", "dysflow.cmd")}`,
    "- Re-run `dysflow install` to refresh runtime + integrations.",
    "- Reload your selected agents to activate the refreshed integration.",
  );
  return lines.join("\n");
}

export type RuntimeInstallReport = {
  copiedFiles: string[];
};

export async function installRuntime(
  runtimePaths: RuntimePaths,
  packageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeInstallReport> {
  // Issue #1349 — validate the complete release-owned skill bundle before
  // copyRuntime creates or replaces any destination byte. A partial release
  // archive is not installable and must never leave a half-updated runtime.
  await assertBundledSkillsAvailable(packageRoot);
  await mkdir(runtimePaths.runtimeDir, { recursive: true });
  const stagingDir = await mkdtemp(path.join(runtimePaths.runtimeDir, ".dysflow-install-"));
  const stagedPaths = resolveRuntimePaths(stagingDir, packageRoot);
  const backupApp = path.join(stagingDir, "previous-app");
  let backedUp = false;
  let promoted = false;
  let preserveBackup = false;
  try {
    // Prepare both dependency graphs without touching the installed app or state.
    const stagedFiles = await copyRuntime(stagedPaths, packageRoot);
    if (await fileExists(runtimePaths.appDir)) {
      await rename(runtimePaths.appDir, backupApp);
      backedUp = true;
    }
    await rename(stagedPaths.appDir, runtimePaths.appDir);
    promoted = true;
    const copiedFiles = [
      ...stagedFiles.map((file) =>
        path.join(runtimePaths.appDir, path.relative(stagedPaths.appDir, file)),
      ),
      ...(await copyDocs(runtimePaths, packageRoot)),
    ];
    await mkdir(runtimePaths.binDir, { recursive: true });
    await writeRuntimeLaunchers(runtimePaths.binDir, runtimePaths.runtimeDir);
    await writeRuntimeMarker(getSystemMarkerPath(env), runtimePaths.runtimeDir);
    return { copiedFiles };
  } catch (error) {
    if (backedUp || promoted) {
      try {
        if (promoted) await rm(runtimePaths.appDir, { recursive: true, force: true });
        if (backedUp) await rename(backupApp, runtimePaths.appDir);
      } catch (rollbackError) {
        preserveBackup = true;
        throw new Error(
          `Runtime recovery failed; previous app retained at ${backupApp}. Restore it to ${runtimePaths.appDir} before retrying: ${String(rollbackError)}`,
          { cause: error },
        );
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Runtime installation failed. Installed app unchanged. Retry dysflow install or dysflow update. ${message}`,
      { cause: error },
    );
  } finally {
    // Cleanup must not turn a completed promotion into a reported failed install.
    if (!preserveBackup) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
