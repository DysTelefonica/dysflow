import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import {
  createDysflowError,
  type Diagnostic,
  failureResult,
  type OperationResult,
  successResult,
} from "../contracts/index.js";
import {
  parseWriteExecutionPolicyValue,
  type WriteExecutionPolicy,
} from "../runtime/write-execution-policy.js";
import { NO_DISCOVERY } from "../services/allowed-procedures-discovery.js";
import type { StoredSqlSource } from "../services/postgres-stored-sql-lint.js";
import { isAbsolutePath, REDACTED_SECRET, stringValue } from "../utils/index.js";

// ---------------------------------------------------------------------------
// I/O port — owned by core, implemented by adapters (src/adapters/config).
//
// Loading config is "read a JSON file discovered by walking up the directory
// tree" — filesystem I/O. Per docs/testing/testing-philosophy.md that must sit
// behind an injected port: core stays unit-testable with an in-memory fake, and
// the node-backed default lives in the adapter layer (dysflow-config-node.ts).
// ---------------------------------------------------------------------------

export interface ConfigFileSystemPort {
  existsSync(path: string): boolean;
  existsAsync(path: string): Promise<boolean>;
  readJsonSync<T>(path: string): T;
  readJsonAsync<T>(path: string): Promise<T>;
  readdirSync?(path: string): string[];
  readdirAsync?(path: string): Promise<string[]>;
  tmpdir?(): string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PROJECT_CONFIG_PATH = ".dysflow/project.json";
const OLD_PROJECT_CONFIG_PATH = "dysflow.project.json";
const ALT_ACCESS_PASSWORD_ENV = "ACCESS_VBA_PASSWORD";

export type DysflowConfigSource = "explicit-request" | "repo-config" | "runtime-default";

/**
 * Consolidated capabilities block for `.dysflow/project.json`.
 *
 * This is the only runtime home for the write gate (`allowWrites`) and the
 * procedure allowlist / denylist (`procedures.allow` / `procedures.deny`).
 * Top-level `allowWrites` and `allowedProcedures` were removed in v1.15.0;
 * config loading rejects either with `CONFIG_TOP_LEVEL_FIELDS_REMOVED`.
 *
 * `procedures.deny` is exposed as a project-level advisory signal only — the
 * runtime gate reads `procedures.allow`. The shape is preserved so a future
 * PR can wire the denylist without breaking `.dysflow/project.json` consumers.
 *
 * The procedure gate is default-allow and enforces `procedures.allow` only
 * when `procedures.strictMode` is exactly `true`.
 */
export type DysflowProjectCapabilities = {
  allowWrites?: boolean;
  /** Project-local developer telemetry controls. Invocation recording defaults on. */
  telemetry?: {
    invocations?: boolean;
  };
  procedures?: {
    allow?: readonly string[];
    deny?: readonly string[];
    /**
     * Opt-in enforcement switch for the procedure gate. The gate is
     * default-allow: unless this is exactly `true`, neither `run_vba` nor
     * `test_vba` refuse a procedure, and `allow` is documentation. Set it to
     * `true` to restore enforcement — `allow` then becomes the authoritative
     * allowlist and an absent/empty `allow` refuses execution outright.
     *
     * Any non-boolean value resolves to `false` (default-allow). Schema-shape
     * errors belong to `validateInput` upstream, not to a new config code.
     */
    strictMode?: boolean;
  };
  /**
   * Per-rule lint overrides (#731). Each entry maps a known rule id
   * (`option-declaration`, `identifier-safety`, `declaration-order`,
   * `arg-type-match`, `forbidden-name`) to its override. `enabled: false`
   * suppresses the rule entirely; `enabled: true` keeps the rule at its
   * default severity. The `reason` field is free-form and surfaces in the
   * `LINT_SUPPRESSED` info diagnostic so the suppression is auditable.
   */
  lint?: {
    profile?: "postgres";
    alikeEscapeHelper?: string;
    rules?: Readonly<Partial<Record<LintRuleId, LintRuleOverride>>>;
    /**
     * Issue #789 — sub-flags that live INSIDE a single lint rule.
     * Currently only `identifierSafety.strictNonAscii` is recognized;
     * `true` restores the historical strict (error) severity for
     * non-ASCII identifiers inside the `identifier-safety` rule.
     * Default: warning for non-ASCII. `._` dot-underscore and
     * reserved-word findings are unaffected by this flag.
     */
    identifierSafety?: {
      strictNonAscii?: boolean;
    };
  };
  /**
   * Issue #779 (v2.1.0) — risk-based write execution policy. Defaults to
   * `"safe-by-default"` (the historical contract: every write-class tool
   * defaults to `dryRun: true`). Switching to `"developer"` is opt-in and
   * flips `routine-dev-write` tools (import_modules, test_vba, link_tables,
   * generate_form, ...) to execute-by-default. Destructive / arbitrary /
   * process-control tools stay gated in either mode.
   *
   * Recognized values:
   *  - `"safe-by-default"` — historical, every write-class tool default
   *    dry-run, caller must pass `dryRun: false` or `apply: true` to commit.
   *  - `"developer"` — opt-in routine-dev-loop mode (skip dry-run ceremony).
   *
   * Any other string is rejected at boot with
   * `CONFIG_UNKNOWN_WRITE_EXECUTION_POLICY` so a typo surfaces immediately
   * rather than silently falling back to `safe-by-default`.
   */
  writeExecutionPolicy?: WriteExecutionPolicy;
};

/** #731 — one of the known lint rule ids. */
export type LintRuleId =
  | "option-declaration"
  | "identifier-safety"
  | "declaration-order"
  | "arg-type-match"
  // F22 (2026-07-06) — flag identifiers that shadow VBA / Access / DAO
  // globals. Wired into the same project-config override path so a
  // legacy project can opt out with `enabled: false`.
  | "forbidden-name"
  | "logical-short-circuit"
  | "implicit-variant"
  | "missing-exit-handler"
  | "invalid-static-class-call"
  // Issue #1863 — p_Error propagation (methods that declare p_Error only).
  | "error-param-last"
  | "error-propagation-check"
  | "error-handler-writes-perror"
  | "test-ignores-perror";

export type LintRuleOverride = {
  enabled: boolean;
  reason?: string;
};

export type DysflowProjectConfig = {
  id?: string;
  name?: string;
  /** @deprecated Removed runtime input. `migrate_project_config` moves it to `capabilities.allowWrites`. */
  allowWrites?: boolean;
  /** @deprecated Removed runtime input. `migrate_project_config` moves it to `capabilities.procedures.allow`. */
  allowedProcedures?: string[];
  capabilities?: DysflowProjectCapabilities;
  /** #2036 — SQL stored in backend table columns, linted with the postgres rules. */
  stored_sql?: unknown;
  accessPath?: string;
  /**
   * Issue #1492 — MCP runtime settings namespace.
   * Carries `toolSurface` which controls the default `tools/list` surface.
   * Precedence: CLI flag (`--tool-surface full`) > this project setting > `"core"`.
   */
  mcp?: {
    toolSurface?: "core" | "full";
  };
  frontendFile?: string;
  backendPath?: string;
  destinationRoot?: string;
  projectRoot?: string;
  timeoutMs?: number;
  accessPasswordEnv?: string;
  backendPasswordEnv?: string;
  frontendPasswordEnv?: string;
  passwordEnv?: string;
  httpToken?: string;
  httpTokenEnv?: string;
};

export type DiscoveredProjectConfig = {
  id: string | null;
  projectRoot: string;
  accessPath: string | null;
  destinationRoot: string;
  configPath: string;
  active: boolean;
};

export type WorktreeDiscoveryDiagnostic = {
  path: string;
  phase: "scan" | "read" | "parse";
  code: string;
  message: string;
};

export type DysflowConfig = {
  configSource: DysflowConfigSource;
  allowWrites: boolean;
  allowedProcedures?: readonly string[];
  /**
   * Resolved `capabilities.procedures.strictMode`. `true` makes the procedure
   * gate enforce `allowedProcedures`; any other value (including absent)
   * leaves the gate default-allow. The write gate remains the authoritative
   * protection either way.
   */
  procedureStrictMode?: boolean;
  accessDbPath: string;
  frontendFile?: string;
  backendPath?: string;
  destinationRoot?: string;
  projectRoot?: string;
  projectId?: string;
  /** The configuration-level execution timeout. */
  timeoutMs: number;
  accessPassword?: string;
  backendPassword?: string;
  accessPasswordEnv?: string;
  backendPasswordEnv?: string;
  configPath?: string;
  httpToken?: string;
  httpTokenEnv?: string;
  /** Resolved opt-out for `.dysflow/runtime/invocations.jsonl`. */
  invocationTelemetryEnabled?: boolean;
  /**
   * #731 — per-rule lint overrides from `.dysflow/project.json`
   * `capabilities.lint.rules`. Surfaced into the runtime so the MCP
   * `lint_module` tool can honor operator opt-outs and trigger
   * the legacy-project auto-detection. `undefined` when the project
   * config has no `capabilities.lint` block.
   */
  lintRulesOverride?: Readonly<Partial<Record<LintRuleId, LintRuleOverride>>>;
  lintProfile?: "postgres";
  postgresAlikeEscapeHelper?: string;
  /** #2036 — validated `stored_sql` entries of the project config. */
  storedSql?: readonly StoredSqlSource[];
  /**
   * Issue #789 — opt-in flag for the historical strict (error) severity
   * of the `identifier-safety` non-ASCII check. Default `false` so
   * non-ASCII identifiers in Spanish / Portuguese / French / German /
   * Italian VBA emit `warning` instead of `error`. `._` dot-underscore
   * and reserved-word findings are unaffected by this flag.
   */
  lintIdentifierSafetyStrict?: boolean;
  /**
   * Issue #779 (v2.1.0) — resolved write-execution policy from
   * `capabilities.writeExecutionPolicy`. `undefined` when the project
   * config has no value or the field is absent (back-compat with every
   * project.json before v2.1.0). Consumers that need a non-undefined value
   * resolve to `safe-by-default` via `DEFAULT_WRITE_EXECUTION_POLICY`.
   *
   * The MCP layer reads this so it can:
   *  - surface the active mode in `get_capabilities`,
   *  - compute the per-tool `effectiveDryRunDefault` map,
   *  - decide whether `export_modules` / `export_all` need
   *    `confirmOverwriteSource: true` when the destination
   *    overlaps the active source root.
   */
  writeExecutionPolicy?: WriteExecutionPolicy;
  /**
   * Issue #1492 — MCP runtime settings.
   * `mcp.toolSurface` selects the advertised tool surface (default `"core"`).
   */
  mcp?: {
    toolSurface?: "core" | "full";
  };
  discoveredProjects?: readonly DiscoveredProjectConfig[];
};

export type RedactedDysflowConfig = Omit<
  DysflowConfig,
  "accessPassword" | "backendPassword" | "httpToken"
> & {
  accessPassword?: typeof REDACTED_SECRET;
  backendPassword?: typeof REDACTED_SECRET;
  httpToken?: typeof REDACTED_SECRET;
};

export type DysflowConfigInput = {
  accessDbPath?: string;
  backendPath?: string;
  destinationRoot?: string;
  projectRoot?: string;
  projectId?: string;
  contextId?: string;
  projectConfig?: DysflowProjectConfig;
  projectConfigPath?: string;
  accessPassword?: string;
  backendPassword?: string;
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  httpToken?: string;
  httpTokenEnv?: string;
  /**
   * PR-3 (#658): caller-supplied procedure discovery function. The composition
   * root injects `nodeDiscoverFromSrcRoot` here so `src/core/` stays
   * adapter-free (no `node:fs`). The default `NO_DISCOVERY` returns `[]`
   * and the field stays `undefined` — explicit values in the `capabilities`
   * block always win over discovery.
   */
  discoverFromSrcRoot?: (srcRoot: string) => readonly string[];
};

export function loadDysflowConfigShared<
  T extends OperationResult<DysflowConfig> | Promise<OperationResult<DysflowConfig>>,
>(
  input: DysflowConfigInput,
  repoConfig:
    | { found: "none" }
    | { found: "compat" | "standard"; path: string }
    | { found: "ambiguous"; paths: [string, string] },
  loadFromPath: (path: string) => T,
): T {
  const env = input.env ?? process.env;
  const cwd = resolve(input.cwd ?? process.cwd());

  const explicitAccessDbPath = stringValue(input.accessDbPath);
  if (explicitAccessDbPath !== undefined) {
    // F23 — when the caller passes an explicit accessPath AND a repo project
    // config is found, load the project config so the runtime can honor its
    // `allowedProcedures` allowlist, `allowWrites` gate, lint overrides, and
    // password-env settings. The project config loader honors the explicit
    // accessPath override internally (via the `??` chain in
    // `buildProjectConfig`), so the caller's `accessPath` still wins for the
    // path. Without this, an explicit `accessPath` in the input would silently
    // bypass the project's allowlist — a regression of the gate wired in
    // PR1b (#621 F1) and the per-input resolver wired in #757 (F7). The old
    // `buildExplicitConfig` path is kept as a fallback for the case where no
    // project config exists on disk (the resolver is the only consumer that
    // benefits from the merge; the rest of the surface still gets the
    // original explicit-only behavior because they have no project config to
    // consult).
    if (repoConfig.found === "standard" || repoConfig.found === "compat") {
      return loadFromPath(repoConfig.path);
    }
    return buildExplicitConfig(input, env, cwd, explicitAccessDbPath) as T;
  }

  const requestedProjectId = stringValue(input.projectId);
  if (repoConfig.found === "ambiguous") {
    const [pathA, pathB] = repoConfig.paths;
    return failureResult(
      createDysflowError(
        "CONFIG_AMBIGUOUS_PROJECT_FILE",
        `Both ${pathA} and ${pathB} exist. Remove one before continuing.`,
        { retryable: false },
      ),
    ) as T;
  }
  if (repoConfig.found === "standard" || repoConfig.found === "compat") {
    return loadFromPath(repoConfig.path);
  }
  if (requestedProjectId !== undefined) {
    // Global registry is deprecated. projectId must resolve via per-repo .dysflow/project.json.
    return failureResult(
      createDysflowError(
        "CONFIG_PROJECT_NOT_REGISTERED",
        `Project '${requestedProjectId}' is not registered. The global projects.json registry is deprecated. Add a .dysflow/project.json to the repository instead.`,
        { retryable: false },
      ),
    ) as T;
  }
  // repoConfig.found === "none"
  return failureResult(
    createDysflowError(
      "CONFIG_MISSING_ACCESS_PATH",
      "Access database path is required. Define .dysflow/project.json with frontendFile in the repository or pass accessPath explicitly.",
      {
        remediation:
          "Pass cwd set to the worktree root that holds .dysflow/project.json (with frontendFile), or pass accessPath explicitly.",
      },
    ),
  ) as T;
}

type RepoProjectConfigInfo =
  | { found: "none" }
  | { found: "compat" | "standard"; path: string }
  | { found: "ambiguous"; paths: [string, string] };

// A generator keeps discovery and routing control flow single-sourced while
// the runners select only the filesystem color. Throwing failed operations
// back into the generator preserves the existing best-effort catch semantics.
type ConfigFlowInstruction = {
  sync(): unknown;
  async(): Promise<unknown>;
};

type ConfigFlow<T> = Generator<ConfigFlowInstruction, T, unknown>;

function configFlowInstruction<T>(sync: () => T, async: () => Promise<T>): ConfigFlowInstruction {
  return { sync, async };
}

function worktreeDiscoveryDiagnostic(
  error: unknown,
  path: string,
  phase: "scan" | "read",
): WorktreeDiscoveryDiagnostic {
  const message = error instanceof Error ? error.message : String(error);
  const isParseFailure = error instanceof SyntaxError || message.startsWith("Invalid JSON file:");
  const code = isParseFailure
    ? "INVALID_JSON"
    : typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
      ? error.code
      : "DISCOVERY_IO_ERROR";
  return {
    path,
    phase: isParseFailure ? "parse" : phase,
    code,
    message,
  };
}

function operationDiscoveryDiagnostics(
  diagnostics: readonly WorktreeDiscoveryDiagnostic[],
): Diagnostic[] {
  const seen = new Set<string>();
  return diagnostics.flatMap((diagnostic) => {
    const key = `${diagnostic.phase}\0${diagnostic.path}\0${diagnostic.code}\0${diagnostic.message}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [
      {
        level: "warning" as const,
        source: "worktree-config-discovery",
        ...diagnostic,
      },
    ];
  });
}

function runConfigFlowSync<T>(flow: ConfigFlow<T>): T {
  let step = flow.next();
  while (!step.done) {
    try {
      step = flow.next(step.value.sync());
    } catch (error) {
      step = flow.throw(error);
    }
  }
  return step.value;
}

async function runConfigFlowAsync<T>(flow: ConfigFlow<T>): Promise<T> {
  let step = flow.next();
  while (!step.done) {
    try {
      step = flow.next(await step.value.async());
    } catch (error) {
      step = flow.throw(error);
    }
  }
  return step.value;
}

function* discoverWorktreeProjectConfigsFlow(
  cwd: string,
  fileSystem: ConfigFileSystemPort,
  canReadDirectory: boolean,
  activeProjectId?: string | null,
  activeProjectRoot?: string | null,
  diagnostics: WorktreeDiscoveryDiagnostic[] = [],
): ConfigFlow<DiscoveredProjectConfig[]> {
  const resolvedCwd = resolve(cwd);
  const activeRootInfo = (yield configFlowInstruction(
    () => findRepoProjectConfigPath(resolvedCwd, fileSystem),
    () => findRepoProjectConfigPathAsync(resolvedCwd, fileSystem),
  )) as RepoProjectConfigInfo;
  const activeConfigPath =
    activeRootInfo.found === "standard" || activeRootInfo.found === "compat"
      ? activeRootInfo.path
      : null;
  const activeConfigDir = activeConfigPath ? dirname(activeConfigPath) : resolvedCwd;
  const activeRoot =
    basename(activeConfigDir).toLowerCase() === ".dysflow"
      ? dirname(activeConfigDir)
      : activeConfigDir;

  const parentDir = dirname(activeRoot);
  const candidateDirs: string[] = [activeRoot];
  const systemTmp = fileSystem.tmpdir ? resolve(fileSystem.tmpdir()) : null;
  const isOsTmp = systemTmp !== null && resolve(parentDir) === systemTmp;

  if (!isOsTmp) {
    let scanPath = parentDir;
    try {
      if (
        canReadDirectory &&
        ((yield configFlowInstruction(
          () => fileSystem.existsSync(parentDir),
          () => fileSystem.existsAsync(parentDir),
        )) as boolean)
      ) {
        const entries = (yield configFlowInstruction(
          () => fileSystem.readdirSync?.(parentDir) ?? [],
          () => fileSystem.readdirAsync?.(parentDir) ?? Promise.resolve([]),
        )) as string[];
        for (const entry of entries) {
          const fullPath = resolve(parentDir, entry);
          if (fullPath === activeRoot) continue;
          scanPath = resolve(fullPath, ".git");
          const hasGit = (yield configFlowInstruction(
            () => fileSystem.existsSync(scanPath),
            () => fileSystem.existsAsync(scanPath),
          )) as boolean;
          if (!hasGit) continue;
          scanPath = resolve(fullPath, ".dysflow");
          const hasStandardConfig = (yield configFlowInstruction(
            () => fileSystem.existsSync(scanPath),
            () => fileSystem.existsAsync(scanPath),
          )) as boolean;
          scanPath = resolve(fullPath, "dysflow.project.json");
          const hasLegacyConfig = hasStandardConfig
            ? false
            : ((yield configFlowInstruction(
                () => fileSystem.existsSync(scanPath),
                () => fileSystem.existsAsync(scanPath),
              )) as boolean);
          if (hasStandardConfig || hasLegacyConfig) {
            candidateDirs.push(fullPath);
          }
        }
      }
    } catch (error) {
      diagnostics.push(worktreeDiscoveryDiagnostic(error, scanPath, "scan"));
    }
  }

  const discovered: DiscoveredProjectConfig[] = [];
  const seenRoots = new Set<string>();

  for (const candidate of candidateDirs) {
    const info = (yield configFlowInstruction(
      () => findRepoProjectConfigPath(candidate, fileSystem),
      () => findRepoProjectConfigPathAsync(candidate, fileSystem),
    )) as RepoProjectConfigInfo;
    if (info.found === "standard" || info.found === "compat") {
      // `info.path` arrives with platform-native separators (e.g. `\` on
      // Windows). `DEFAULT_PROJECT_CONFIG_PATH` is authored with `/`, so a
      // raw `endsWith` fails on Windows and the resolver would treat every
      // `.dysflow/project.json` as if it lived at the worktree root, losing
      // one `dirname` and returning the `.dysflow/` folder instead of the
      // worktree that owns it. Normalize before comparing so the resolver
      // strips one directory when the path matches the canonical config.
      const infoPathPosix = info.path.replaceAll("\\", "/");
      const candidateConfigDir = dirname(
        infoPathPosix.endsWith(DEFAULT_PROJECT_CONFIG_PATH) ? dirname(info.path) : info.path,
      );
      if (seenRoots.has(candidateConfigDir)) continue;
      seenRoots.add(candidateConfigDir);

      try {
        const raw = (yield configFlowInstruction(
          () => fileSystem.readJsonSync<DysflowProjectConfig>(info.path),
          () => fileSystem.readJsonAsync<DysflowProjectConfig>(info.path),
        )) as DysflowProjectConfig;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          diagnostics.push({
            path: info.path,
            phase: "parse",
            code: "INVALID_CONFIG_SHAPE",
            message: "Project config must be a JSON object.",
          });
        } else {
          const id = typeof raw.id === "string" && raw.id ? raw.id : null;
          const projRoot = candidateConfigDir;
          const frontendFile = resolveConfiguredFrontendFilename(raw);
          const accPath =
            frontendFile.ok && frontendFile.value !== undefined
              ? resolve(projRoot, frontendFile.value)
              : null;
          const destRoot = resolveProjectPath(raw.destinationRoot ?? "src", projRoot) ?? projRoot;
          const isActive =
            (activeProjectId !== undefined && activeProjectId !== null && id === activeProjectId) ||
            (activeProjectRoot !== undefined && activeProjectRoot !== null
              ? projRoot === activeProjectRoot
              : projRoot === activeRoot);

          discovered.push({
            id,
            projectRoot: projRoot,
            accessPath: accPath,
            destinationRoot: destRoot,
            configPath: info.path,
            active: isActive,
          });
        }
      } catch (error) {
        diagnostics.push(worktreeDiscoveryDiagnostic(error, info.path, "read"));
      }
    }
  }

  discovered.sort((a, b) => a.projectRoot.localeCompare(b.projectRoot));
  return discovered;
}

export function discoverWorktreeProjectConfigs(
  cwd: string,
  fileSystem: ConfigFileSystemPort,
  activeProjectId?: string | null,
  activeProjectRoot?: string | null,
  diagnostics: WorktreeDiscoveryDiagnostic[] = [],
): DiscoveredProjectConfig[] {
  return runConfigFlowSync(
    discoverWorktreeProjectConfigsFlow(
      cwd,
      fileSystem,
      typeof fileSystem.readdirSync === "function",
      activeProjectId,
      activeProjectRoot,
      diagnostics,
    ),
  );
}

export async function discoverWorktreeProjectConfigsAsync(
  cwd: string,
  fileSystem: ConfigFileSystemPort,
  activeProjectId?: string | null,
  activeProjectRoot?: string | null,
  diagnostics: WorktreeDiscoveryDiagnostic[] = [],
): Promise<DiscoveredProjectConfig[]> {
  return runConfigFlowAsync(
    discoverWorktreeProjectConfigsFlow(
      cwd,
      fileSystem,
      typeof fileSystem.readdirAsync === "function",
      activeProjectId,
      activeProjectRoot,
      diagnostics,
    ),
  );
}

function withinPath(child: string, root: string): boolean {
  const rel = relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function* loadDysflowConfigFlow(
  input: DysflowConfigInput,
  fileSystem: ConfigFileSystemPort,
): ConfigFlow<OperationResult<DysflowConfig>> {
  const cwd = resolve(input.cwd ?? process.cwd());
  const requestedProjectId = stringValue(input.projectId);
  const explicitAccessDbPath = stringValue(input.accessDbPath);
  const discoveryDiagnostics: WorktreeDiscoveryDiagnostic[] = [];

  if (requestedProjectId !== undefined) {
    const duplicateMatches = (
      (yield configFlowInstruction(
        () =>
          discoverWorktreeProjectConfigs(
            cwd,
            fileSystem,
            undefined,
            undefined,
            discoveryDiagnostics,
          ),
        () =>
          discoverWorktreeProjectConfigsAsync(
            cwd,
            fileSystem,
            undefined,
            undefined,
            discoveryDiagnostics,
          ),
      )) as DiscoveredProjectConfig[]
    ).filter((project) => project.id === requestedProjectId);
    if (duplicateMatches.length > 1) {
      return failureResult(
        createDysflowError(
          "PROJECT_ID_COLLISION",
          `Project id '${requestedProjectId}' is claimed by multiple sibling configs: ${duplicateMatches.map((project) => project.configPath).join(", ")}.`,
          { retryable: false },
        ),
        { diagnostics: operationDiscoveryDiagnostics(discoveryDiagnostics) },
      );
    }
  }

  let targetCwd = cwd;
  const cwdConfig = (yield configFlowInstruction(
    () => findRepoProjectConfigPath(cwd, fileSystem),
    () => findRepoProjectConfigPathAsync(cwd, fileSystem),
  )) as RepoProjectConfigInfo;
  let matchedInCwd = false;

  if (cwdConfig.found === "standard" || cwdConfig.found === "compat") {
    try {
      const raw = (yield configFlowInstruction(
        () => fileSystem.readJsonSync<DysflowProjectConfig>(cwdConfig.path),
        () => fileSystem.readJsonAsync<DysflowProjectConfig>(cwdConfig.path),
      )) as DysflowProjectConfig;
      const configuredId = stringValue(raw.id);
      const projRoot = resolveProjectRoot(raw, dirname(cwdConfig.path), undefined);
      const normAccess = explicitAccessDbPath ? resolve(cwd, explicitAccessDbPath) : undefined;
      const idOk =
        requestedProjectId === undefined ||
        (configuredId !== undefined && configuredId === requestedProjectId);
      const pathOk = normAccess === undefined || withinPath(normAccess, projRoot);

      if (idOk && pathOk) {
        matchedInCwd = true;
      }
    } catch (error) {
      discoveryDiagnostics.push(worktreeDiscoveryDiagnostic(error, cwdConfig.path, "read"));
    }
  }

  if (!matchedInCwd) {
    if (explicitAccessDbPath !== undefined) {
      const targetDir = dirname(resolve(cwd, explicitAccessDbPath));
      const targetConfig = (yield configFlowInstruction(
        () => findRepoProjectConfigPath(targetDir, fileSystem),
        () => findRepoProjectConfigPathAsync(targetDir, fileSystem),
      )) as RepoProjectConfigInfo;
      if (targetConfig.found === "standard" || targetConfig.found === "compat") {
        targetCwd = targetDir;
      }
    } else if (requestedProjectId !== undefined) {
      const discovered = (yield configFlowInstruction(
        () =>
          discoverWorktreeProjectConfigs(
            cwd,
            fileSystem,
            undefined,
            undefined,
            discoveryDiagnostics,
          ),
        () =>
          discoverWorktreeProjectConfigsAsync(
            cwd,
            fileSystem,
            undefined,
            undefined,
            discoveryDiagnostics,
          ),
      )) as DiscoveredProjectConfig[];
      const matches = discovered.filter((p) => p.id === requestedProjectId);
      if (matches.length > 1) {
        return failureResult(
          createDysflowError(
            "PROJECT_ID_COLLISION",
            `Project id '${requestedProjectId}' is claimed by multiple sibling configs: ${matches.map((p) => p.configPath).join(", ")}.`,
            { retryable: false },
          ),
          { diagnostics: operationDiscoveryDiagnostics(discoveryDiagnostics) },
        );
      }
      const match = matches[0];
      if (match) {
        targetCwd = match.projectRoot;
      }
    }
  }

  const repoConfig = (yield configFlowInstruction(
    () => findRepoProjectConfigPath(targetCwd, fileSystem),
    () => findRepoProjectConfigPathAsync(targetCwd, fileSystem),
  )) as RepoProjectConfigInfo;
  const env = input.env ?? process.env;

  const result = (yield configFlowInstruction(
    () =>
      loadDysflowConfigShared(input, repoConfig, (path) =>
        loadProjectConfigFromPath(
          path,
          { ...input, fileSystem } as DysflowConfigInput,
          env,
          targetCwd,
          "repo-config",
          requestedProjectId,
          fileSystem,
        ),
      ),
    () =>
      loadDysflowConfigShared(input, repoConfig, (path) =>
        loadProjectConfigFromPathAsync(
          path,
          { ...input, fileSystem } as DysflowConfigInput,
          env,
          targetCwd,
          "repo-config",
          requestedProjectId,
          fileSystem,
        ),
      ),
  )) as OperationResult<DysflowConfig>;

  if (result.ok) {
    const discoveredProjects =
      repoConfig.found === "none"
        ? []
        : ((yield configFlowInstruction(
            () =>
              discoverWorktreeProjectConfigs(
                cwd,
                fileSystem,
                result.data.projectId,
                result.data.projectRoot,
                discoveryDiagnostics,
              ),
            () =>
              discoverWorktreeProjectConfigsAsync(
                cwd,
                fileSystem,
                result.data.projectId,
                result.data.projectRoot,
                discoveryDiagnostics,
              ),
          )) as DiscoveredProjectConfig[]);
    return successResult(
      {
        ...result.data,
        ...(discoveredProjects.length > 0 ? { discoveredProjects } : {}),
      },
      {
        diagnostics: [
          ...result.diagnostics,
          ...operationDiscoveryDiagnostics(discoveryDiagnostics),
        ],
      },
    );
  }

  return {
    ...result,
    diagnostics: [...result.diagnostics, ...operationDiscoveryDiagnostics(discoveryDiagnostics)],
  };
}

export function loadDysflowConfigWith(
  input: DysflowConfigInput,
  fileSystem: ConfigFileSystemPort,
): OperationResult<DysflowConfig> {
  return runConfigFlowSync(loadDysflowConfigFlow(input, fileSystem));
}

export async function loadDysflowConfigAsyncWith(
  input: DysflowConfigInput,
  fileSystem: ConfigFileSystemPort,
): Promise<OperationResult<DysflowConfig>> {
  return runConfigFlowAsync(loadDysflowConfigFlow(input, fileSystem));
}

export function redactDysflowConfig(config: DysflowConfig): RedactedDysflowConfig {
  const base = {
    configSource: config.configSource,
    allowWrites: config.allowWrites,
    accessDbPath: config.accessDbPath,
    backendPath: config.backendPath,
    destinationRoot: config.destinationRoot,
    projectRoot: config.projectRoot,
    projectId: config.projectId,
    timeoutMs: config.timeoutMs,
    accessPasswordEnv: config.accessPasswordEnv,
    backendPasswordEnv: config.backendPasswordEnv,
    configPath: config.configPath,
    httpTokenEnv: config.httpTokenEnv,
    // #779 — the write-execution policy carries no secrets; pass it
    // through unchanged (including `undefined`) so consumer-side
    // snapshots can surface the active mode without round-tripping
    // through the un-redacted form.
    writeExecutionPolicy: config.writeExecutionPolicy,
  };

  return {
    ...base,
    ...(config.accessPassword === undefined ? {} : { accessPassword: REDACTED_SECRET }),
    ...(config.backendPassword === undefined ? {} : { backendPassword: REDACTED_SECRET }),
    ...(config.httpToken === undefined ? {} : { httpToken: REDACTED_SECRET }),
  };
}

function buildExplicitConfig(
  input: DysflowConfigInput,
  env: Record<string, string | undefined>,
  cwd: string,
  accessDbPath: string,
): OperationResult<DysflowConfig> {
  const timeoutMs = resolveTimeout(input.timeoutMs);
  return successResult({
    configSource: "explicit-request",
    allowWrites: false,
    accessDbPath,
    backendPath: stringValue(input.backendPath),
    destinationRoot: stringValue(input.destinationRoot) ?? cwd,
    projectRoot: stringValue(input.projectRoot) ?? cwd,
    projectId: stringValue(input.projectId),
    timeoutMs,
    accessPassword: resolvePassword(
      input.accessPassword,
      env.DYSFLOW_ACCESS_PASSWORD ?? env[ALT_ACCESS_PASSWORD_ENV],
    ),
    backendPassword: resolvePassword(
      input.backendPassword,
      env.DYSFLOW_BACKEND_PASSWORD ?? env[ALT_ACCESS_PASSWORD_ENV],
    ),
    httpToken: resolvePassword(input.httpToken, env.DYSFLOW_HTTP_TOKEN),
    httpTokenEnv: undefined,
    invocationTelemetryEnabled: true,
    // #779 — `writeExecutionPolicy` left undefined. The MCP layer
    // resolves it to `safe-by-default` via `DEFAULT_WRITE_EXECUTION_POLICY`
    // (see write-execution-policy.ts) so this path stays in the
    // historical contract without introducing a behavioral branch here.
  });
}

/**
 * Pure transformation: given a parsed project config object and the resolved
 * file path it was loaded from, produce the full DysflowConfig.
 *
 * This helper is shared by the sync and async loader variants so that the
 * transformation logic lives in exactly one place (#195).
 */
function buildProjectConfig(
  raw: DysflowProjectConfig,
  opts: {
    resolvedPath: string;
    configSource: DysflowConfigSource;
    projectIdOverride: string | undefined;
    input: DysflowConfigInput;
    env: Record<string, string | undefined>;
  },
): OperationResult<DysflowConfig> {
  const { resolvedPath, configSource, projectIdOverride, input, env } = opts;
  const configDir = dirname(resolvedPath);
  const configOwningRoot =
    basename(configDir).toLowerCase() === ".dysflow" ? dirname(configDir) : configDir;
  const projectRoot = stringValue(input.projectRoot)
    ? resolveProjectRoot(raw, configDir, stringValue(input.projectRoot))
    : configOwningRoot;

  // T18 — the top-level `allowWrites` / `allowedProcedures` aliases were
  // marked deprecated and slated for removal in v1.15.0. v1.22.0 is the
  // first release after the deadline. Refuse the request with a typed
  // error so the operator migrates the project.json to the `capabilities`
  // block. Without this gate, the legacy read-through path stays alive
  // and silently produces the wrong runtime gate (see resolveCapabilities
  // below — top-level `allowWrites: false` historically closed the gate
  // even when `capabilities.allowWrites: true` opened it).
  const hasTopLevelLegacy =
    typeof raw.allowWrites === "boolean" || Array.isArray(raw.allowedProcedures);
  if (hasTopLevelLegacy) {
    const offending = [
      typeof raw.allowWrites === "boolean" ? "allowWrites" : undefined,
      Array.isArray(raw.allowedProcedures) ? "allowedProcedures" : undefined,
    ].filter((s): s is string => typeof s === "string");
    return failureResult(
      createDysflowError(
        "CONFIG_TOP_LEVEL_FIELDS_REMOVED",
        `.dysflow/project.json sets the deprecated top-level field(s) ${offending.join(", ")}. These fields were removed in v1.15.0; preview the repair with migrate_project_config({ apply: false }), then rewrite the file with migrate_project_config({ apply: true }). The fields move to the top-level "capabilities" block (capabilities.allowWrites, capabilities.procedures.allow).`,
      ),
    );
  }

  const timeoutMs = resolveTimeout(input.timeoutMs ?? raw.timeoutMs);
  const explicitFrontend = stringValue(input.accessDbPath);
  const configuredFrontend = resolveConfiguredFrontendFilename(raw);
  if (!configuredFrontend.ok && explicitFrontend === undefined) {
    return failureResult(
      createDysflowError(
        "FRONTEND_PATH_NOT_BASENAME",
        `Legacy accessPath '${configuredFrontend.offending}' is not a basename. Replace it with frontendFile: '${basename(configuredFrontend.offending)}'; absolute and separator-containing frontend paths cannot authorize cross-worktree access.`,
        { retryable: false },
      ),
    );
  }
  let frontendFile = configuredFrontend.ok ? configuredFrontend.value : undefined;
  if (explicitFrontend === undefined && frontendFile === undefined) {
    const candidates = listRootFrontendCandidates(projectRoot, opts.input, resolvedPath);
    if (candidates.length === 0) {
      return failureResult(
        createDysflowError(
          "FRONTEND_TARGET_MISSING",
          `No eligible root frontend exists for cwd '${projectRoot}' and config '${resolvedPath}'. Candidates: [].`,
          { retryable: false },
        ),
      );
    }
    if (candidates.length > 1) {
      return failureResult(
        createDysflowError(
          "FRONTEND_TARGET_AMBIGUOUS",
          `Multiple eligible root frontends exist for cwd '${projectRoot}' and config '${resolvedPath}': ${candidates.join(", ")}. Configure frontendFile explicitly.`,
          { retryable: false },
        ),
      );
    }
    frontendFile = candidates[0];
  }
  const accessDbPath =
    explicitFrontend !== undefined
      ? resolveProjectPath(explicitFrontend, projectRoot)
      : frontendFile === undefined
        ? undefined
        : resolve(projectRoot, frontendFile);
  if (accessDbPath === undefined) {
    return failureResult(
      createDysflowError(
        "FRONTEND_TARGET_MISSING",
        `No frontend target could be resolved from ${resolvedPath}.`,
      ),
    );
  }

  const backendPath = resolveProjectPath(
    stringValue(input.backendPath) ?? raw.backendPath,
    projectRoot,
  );
  // #13228 — an explicit caller override MUST win over the discovered repo config.
  // The discovered config is a DEFAULT, not an authority over what the caller asked
  // for. This matches buildExplicitConfig and resolveProjectRoot, which already let
  // the explicit value win; the old `raw.* ?? input.*` order let a startup project's
  // src/ overwrite a worktree export target (186-file incident).
  // #619 — wrap empty/whitespace caller overrides in stringValue() before the ?? chain
  // so a "" or "   " destinationRoot falls through to raw.destinationRoot ?? "src".
  const destinationRoot =
    resolveProjectPath(
      stringValue(input.destinationRoot) ?? raw.destinationRoot ?? "src",
      projectRoot,
    ) ?? projectRoot;
  const accessPasswordEnv = resolvePasswordEnv(raw);
  const backendPasswordEnv = resolveBackendPasswordEnv(raw);
  const accessPassword = resolvePassword(
    input.accessPassword,
    pickFirstDefined(
      accessPasswordEnv === undefined ? undefined : env[accessPasswordEnv],
      env.DYSFLOW_ACCESS_PASSWORD,
      env.DYSFLOW_ACCESS_PWD,
      env[ALT_ACCESS_PASSWORD_ENV],
    ),
  );
  const backendPassword = resolvePassword(
    input.backendPassword,
    pickFirstDefined(
      backendPasswordEnv === undefined ? undefined : env[backendPasswordEnv],
      env.DYSFLOW_BACKEND_PASSWORD,
      env[ALT_ACCESS_PASSWORD_ENV],
    ),
  );

  const httpTokenEnv = resolveHttpTokenEnv(raw);
  const httpToken = resolvePassword(
    input.httpToken,
    pickFirstDefined(
      httpTokenEnv === undefined ? undefined : env[httpTokenEnv],
      env.DYSFLOW_HTTP_TOKEN,
    ),
  );

  const toolSurface = raw.mcp?.toolSurface;
  if (toolSurface !== undefined && toolSurface !== "core" && toolSurface !== "full") {
    return failureResult(
      createDysflowError(
        "CONFIG_UNKNOWN_TOOL_SURFACE",
        `Unknown mcp.toolSurface '${String(toolSurface)}'. Expected "core" or "full".`,
        { retryable: false },
      ),
    );
  }

  // Resolve the consolidated `capabilities` block (#657, #655). T18: the
  // top-level `allowWrites` and `allowedProcedures` aliases were removed in
  // v1.15.0; the rejection happens earlier in this function (see top-level
  // guard above) so by the time we get here, the capabilities block is
  // the only authoritative source.
  const capabilitiesResolution = resolveCapabilities(raw);
  if (!capabilitiesResolution.ok) return capabilitiesResolution;
  const {
    allowWrites,
    allowedProcedures: capabilitiesAllowedProcedures,
    procedureStrictMode,
    lintRulesOverride,
    lintProfile,
    postgresAlikeEscapeHelper,
    writeExecutionPolicy,
    lintIdentifierSafetyStrict,
    invocationTelemetryEnabled,
  } = capabilitiesResolution.data;
  const storedSql = resolveStoredSql(raw.stored_sql);
  if (!storedSql.ok) return storedSql;
  const discoveryResult =
    capabilitiesAllowedProcedures === undefined
      ? (input.discoverFromSrcRoot ?? NO_DISCOVERY)(destinationRoot)
      : [];

  return successResult({
    configSource,
    allowWrites,
    allowedProcedures: resolveAllowedProceduresFallback(
      capabilitiesAllowedProcedures,
      discoveryResult,
    ),
    procedureStrictMode,
    accessDbPath,
    frontendFile,
    backendPath,
    destinationRoot,
    projectRoot,
    projectId: projectIdOverride ?? stringValue(raw.id),
    timeoutMs,
    accessPassword,
    backendPassword,
    accessPasswordEnv,
    backendPasswordEnv,
    configPath: resolvedPath,
    httpToken,
    httpTokenEnv,
    // #731 — per-rule lint overrides from `capabilities.lint.rules`.
    // Undefined when the project config has no lint block.
    ...(lintRulesOverride !== undefined ? { lintRulesOverride } : {}),
    ...(lintProfile !== undefined ? { lintProfile } : {}),
    ...(postgresAlikeEscapeHelper === undefined ? {} : { postgresAlikeEscapeHelper }),
    ...(storedSql.data === undefined ? {} : { storedSql: storedSql.data }),
    // #779 — risk-based write-execution policy. Defaults to
    // `safe-by-default` when the field is absent.
    writeExecutionPolicy,
    ...(toolSurface === undefined ? {} : { mcp: { toolSurface } }),
    // #789 — opt-in to the historical strict (error) severity for
    // non-ASCII identifiers inside `identifier-safety`. Default `false`
    // (warning) for cross-fleet back-compat.
    lintIdentifierSafetyStrict,
    invocationTelemetryEnabled,
  });
}

function loadProjectConfigFromPath(
  configPath: string,
  input: DysflowConfigInput,
  env: Record<string, string | undefined>,
  cwd: string,
  configSource: DysflowConfigSource,
  projectId: string | undefined,
  fileSystem: ConfigFileSystemPort,
): OperationResult<DysflowConfig> {
  const resolvedPath = resolvePathMaybeRelative(configPath, cwd);
  if (!fileSystem.existsSync(resolvedPath)) {
    return failureResult(
      createDysflowError(
        "CONFIG_PROJECT_FILE_NOT_FOUND",
        `Project config file not found: ${resolvedPath}`,
      ),
    );
  }

  let raw: DysflowProjectConfig;
  try {
    raw = fileSystem.readJsonSync<DysflowProjectConfig>(resolvedPath);
  } catch (err) {
    return failureResult(
      createDysflowError(
        "CONFIG_PROJECT_FILE_INVALID",
        `Project config file is not valid JSON: ${resolvedPath}. ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  return loadProjectConfigCore(resolvedPath, raw, input, env, configSource, projectId);
}

async function loadProjectConfigFromPathAsync(
  configPath: string,
  input: DysflowConfigInput,
  env: Record<string, string | undefined>,
  cwd: string,
  configSource: DysflowConfigSource,
  projectId: string | undefined,
  fileSystem: ConfigFileSystemPort,
): Promise<OperationResult<DysflowConfig>> {
  const resolvedPath = resolvePathMaybeRelative(configPath, cwd);
  if (!(await fileSystem.existsAsync(resolvedPath))) {
    return failureResult(
      createDysflowError(
        "CONFIG_PROJECT_FILE_NOT_FOUND",
        `Project config file not found: ${resolvedPath}`,
      ),
    );
  }

  let raw: DysflowProjectConfig;
  try {
    raw = await fileSystem.readJsonAsync<DysflowProjectConfig>(resolvedPath);
  } catch (err) {
    return failureResult(
      createDysflowError(
        "CONFIG_PROJECT_FILE_INVALID",
        `Project config file is not valid JSON: ${resolvedPath}. ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  return loadProjectConfigCore(resolvedPath, raw, input, env, configSource, projectId);
}

export function loadProjectConfigCore(
  resolvedPath: string,
  raw: DysflowProjectConfig,
  input: DysflowConfigInput,
  env: Record<string, string | undefined>,
  configSource: DysflowConfigSource,
  projectId: string | undefined,
): OperationResult<DysflowConfig> {
  const requestedProjectId = stringValue(projectId);
  const configuredProjectId = stringValue(raw.id);
  if (requestedProjectId !== undefined && requestedProjectId !== configuredProjectId) {
    return failureResult(
      createDysflowError(
        configuredProjectId !== undefined
          ? "CONFIG_PROJECT_ID_MISMATCH"
          : "CONFIG_PROJECT_NOT_REGISTERED",
        `Requested projectId '${requestedProjectId}' does not match repo config id '${configuredProjectId ?? "(none)"}' in ${resolvedPath}.`,
        { retryable: false },
      ),
    );
  }

  return buildProjectConfig(raw, {
    resolvedPath,
    configSource,
    projectIdOverride: projectId,
    input,
    env,
  });
}

function resolveConfiguredFrontendFilename(
  config: DysflowProjectConfig,
): { ok: true; value: string | undefined } | { ok: false; offending: string } {
  const frontendFile = stringValue(config.frontendFile);
  const legacyAccessPath = stringValue(config.accessPath);
  const value = frontendFile ?? legacyAccessPath;
  if (value === undefined) return { ok: true, value: undefined };
  if (basename(value) !== value || isAbsolutePath(value) || value === "." || value === "..") {
    return { ok: false, offending: value };
  }
  return { ok: true, value };
}

function listRootFrontendCandidates(
  projectRoot: string,
  input: DysflowConfigInput,
  _configPath: string,
): string[] {
  const fileSystem = (input as DysflowConfigInput & { fileSystem?: ConfigFileSystemPort })
    .fileSystem;
  const entries = fileSystem?.readdirSync?.(projectRoot);
  return (entries ?? []).filter((entry) => entry.toLowerCase().endsWith(".accdb")).sort();
}

function resolveProjectRoot(
  config: DysflowProjectConfig,
  configDir: string,
  explicitProjectRoot?: string,
): string {
  const baseProjectRoot =
    basename(configDir).toLowerCase() === ".dysflow" ? dirname(configDir) : configDir;
  const rootValue = stringValue(explicitProjectRoot) ?? stringValue(config.projectRoot);

  return rootValue === undefined
    ? baseProjectRoot
    : (resolveProjectPath(rootValue, baseProjectRoot) ?? baseProjectRoot);
}

function resolveProjectPath(value: string | undefined, projectRoot: string): string | undefined {
  const normalized = stringValue(value);
  if (normalized === undefined) return undefined;
  // Already-absolute paths (POSIX, Windows drive-letter, or UNC) must be kept verbatim:
  // node:path.resolve() is host-platform-specific and would wrongly prefix cwd to a
  // Windows-style path when running on POSIX (e.g. Linux CI).
  return isAbsolutePath(normalized) ? normalized : resolve(projectRoot, normalized);
}

function resolvePathMaybeRelative(value: string, cwd: string): string {
  return isAbsolutePath(value) ? value : resolve(cwd, value);
}

async function findRepoProjectConfigPathAsync(
  cwd: string,
  fileSystem: ConfigFileSystemPort,
): Promise<
  | { found: "none" }
  | { found: "compat" | "standard"; path: string }
  | { found: "ambiguous"; paths: [string, string] }
> {
  // Walk up the directory tree from cwd looking for .dysflow/project.json
  // (or the legacy dysflow.project.json). This matches the behavior of
  // git discovering .git/, npm discovering package.json, etc. The MCP
  // server's process cwd is not always the project cwd (it can be the
  // cwd of the opencode/Claude host that spawned it), so a single-level
  // lookup misses the project and the runner silently falls back to the
  // CurrentDb (frontend), which is the bug issue 18 reproduced.
  let dir = resolve(cwd);
  const visited: string[] = [];
  while (true) {
    visited.push(dir);
    const standard = resolve(dir, DEFAULT_PROJECT_CONFIG_PATH);
    const compat = resolve(dir, OLD_PROJECT_CONFIG_PATH);
    const standardExists = await fileSystem.existsAsync(standard);
    const compatExists = await fileSystem.existsAsync(compat);

    if (standardExists && compatExists) {
      return { found: "ambiguous", paths: [standard, compat] };
    }
    if (standardExists) {
      return { found: "standard", path: standard };
    }
    if (compatExists) {
      return { found: "compat", path: compat };
    }
    const parent = dirname(dir);
    if (parent === dir || visited.length > 64) {
      return { found: "none" };
    }
    dir = parent;
  }
}

function findRepoProjectConfigPath(
  cwd: string,
  fileSystem: ConfigFileSystemPort,
):
  | { found: "none" }
  | { found: "compat" | "standard"; path: string }
  | { found: "ambiguous"; paths: [string, string] } {
  // Walk up the directory tree from cwd looking for .dysflow/project.json
  // (or the legacy dysflow.project.json). This matches the behavior of
  // git discovering .git/, npm discovering package.json, etc. The MCP
  // server's process cwd is not always the project cwd (it can be the
  // cwd of the opencode/Claude host that spawned it), so a single-level
  // lookup misses the project and the runner silently falls back to the
  // CurrentDb (frontend), which is the bug issue 18 reproduced.
  let dir = resolve(cwd);
  const visited: string[] = [];
  while (true) {
    visited.push(dir);
    const standard = resolve(dir, DEFAULT_PROJECT_CONFIG_PATH);
    const compat = resolve(dir, OLD_PROJECT_CONFIG_PATH);
    const standardExists = fileSystem.existsSync(standard);
    const compatExists = fileSystem.existsSync(compat);

    if (standardExists && compatExists) {
      return { found: "ambiguous", paths: [standard, compat] };
    }
    if (standardExists) {
      return { found: "standard", path: standard };
    }
    if (compatExists) {
      return { found: "compat", path: compat };
    }
    const parent = dirname(dir);
    if (parent === dir || visited.length > 64) {
      return { found: "none" };
    }
    dir = parent;
  }
}

function resolveTimeout(explicitTimeoutMs: number | undefined): number {
  if (explicitTimeoutMs !== undefined) {
    return Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0
      ? explicitTimeoutMs
      : DEFAULT_TIMEOUT_MS;
  }
  return DEFAULT_TIMEOUT_MS;
}

/**
 * Resolve the final `allowedProcedures` allowlist for the project (#658).
 *
 * Precedence (PR-3 / #658):
 *   - Explicit `capabilities.procedures.allow` always beats discovery.
 *   - When the explicit slot is `undefined` AND discovery returned a
 *     non-empty prefix list, the discovered list is offered (sorted
 *     alphabetically to match the discovery contract).
 *   - When both are empty/missing, the result stays `undefined` (mirrors
 *     the pre-discovery contract for "nothing to seed").
 */
function resolveAllowedProceduresFallback(
  explicit: readonly string[] | undefined,
  discovered: readonly string[],
): readonly string[] | undefined {
  if (explicit !== undefined) return explicit;
  if (discovered.length > 0) return [...discovered].sort((a, b) => a.localeCompare(b));
  return undefined;
}

function resolvePassword(
  explicitPassword: string | undefined,
  envPassword: string | undefined,
): string | undefined {
  return stringValue(explicitPassword) ?? stringValue(envPassword);
}

function resolvePasswordEnv(config: DysflowProjectConfig): string | undefined {
  return (
    stringValue(config.accessPasswordEnv) ??
    stringValue(config.frontendPasswordEnv) ??
    stringValue(config.passwordEnv)
  );
}

function resolveBackendPasswordEnv(config: DysflowProjectConfig): string | undefined {
  return stringValue(config.backendPasswordEnv);
}

function resolveHttpTokenEnv(config: DysflowProjectConfig): string | undefined {
  return stringValue(config.httpTokenEnv);
}

function pickFirstDefined<T>(...values: (T | undefined)[]): T | undefined {
  return values.find((value) => value !== undefined);
}

/**
 * Resolve the consolidated `capabilities` block (#657).
 *
 * `capabilities.allowWrites` and `capabilities.procedures.allow` are the only
 * accepted project-config inputs. `buildProjectConfig` rejects the removed
 * top-level fields before this helper runs.
 *
 * `procedures.deny` is advisory only and is NOT projected into
 * `DysflowConfig.allowedProcedures` — the runtime gate reads `allow`, and
 * only when `procedures.strictMode === true`. The shape is preserved so a
 * future PR can wire the denylist without breaking `.dysflow/project.json`
 * consumers.
 */
function resolveStoredSql(raw: unknown): OperationResult<readonly StoredSqlSource[] | undefined> {
  if (raw === undefined) return successResult(undefined);
  const invalid = (detail: string) =>
    failureResult(
      createDysflowError("CONFIG_PROJECT_FILE_INVALID", `stored_sql ${detail}`, {
        retryable: false,
      }),
    );
  if (!Array.isArray(raw)) return invalid("must be an array of { backend, table, columns, key? }.");
  const entries: StoredSqlSource[] = [];
  for (const [index, entry] of raw.entries()) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const { backend, table, columns, key } = item;
    const text = (value: unknown): value is string =>
      typeof value === "string" && value.trim() !== "";
    if (
      !text(backend) ||
      !text(table) ||
      !Array.isArray(columns) ||
      columns.length === 0 ||
      !columns.every(text) ||
      (key !== undefined && !text(key))
    ) {
      return invalid(
        `entry ${index} needs non-empty backend, table, columns (array of names) and an optional key.`,
      );
    }
    entries.push({ backend, table, columns: [...columns], ...(key === undefined ? {} : { key }) });
  }
  return successResult(entries);
}

function resolveCapabilities(raw: DysflowProjectConfig): OperationResult<{
  allowWrites: boolean;
  allowedProcedures: readonly string[] | undefined;
  /**
   * Resolved `capabilities.procedures.strictMode`. Only an exact `true`
   * enables the procedure gate; everything else (absent, `false`, or a
   * non-boolean typo) resolves to `false` so the gate stays default-allow.
   */
  procedureStrictMode: boolean;
  /** #731 — per-rule lint overrides from `capabilities.lint.rules`. */
  lintRulesOverride: Readonly<Partial<Record<LintRuleId, LintRuleOverride>>> | undefined;
  /**
   * Issue #779 — risk-based write-execution policy. `undefined` when the
   * project config has no value or the field is absent (back-compat with every
   * project.json before v2.1.0). Any declared value is validated against
   * the closed union; unparseable values surface as
   * `CONFIG_UNKNOWN_WRITE_EXECUTION_POLICY` so a typo cannot silently flip
   * the runtime mode.
   */
  writeExecutionPolicy: WriteExecutionPolicy | undefined;
  /**
   * Issue #789 — opt-in flag for the historical strict (error) severity
   * of the `identifier-safety` non-ASCII check. Default `false` so
   * Spanish / Portuguese / French / German / Italian VBA identifiers
   * emit `warning` instead of `error`. Project-level opt-in lives under
   * `capabilities.lint.identifierSafety.strictNonAscii: true` in
   * `.dysflow/project.json`. The MCP `lint_module` tool threads this
   * flag into the linter request. `._` dot-underscore and reserved-word
   * findings are unaffected by this flag.
   */
  lintIdentifierSafetyStrict: boolean;
  lintProfile?: "postgres";
  postgresAlikeEscapeHelper?: string;
  /** Issue #1197 — local invocation telemetry is on unless explicitly disabled. */
  invocationTelemetryEnabled: boolean;
}> {
  const capabilities = raw.capabilities;
  // T18: the top-level `allowWrites` / `allowedProcedures` fields were
  // removed in v1.15.0. The caller (`buildProjectConfig`) rejects them
  // with `CONFIG_TOP_LEVEL_FIELDS_REMOVED` before we ever reach here, so
  // we can assume they are absent. The previous read-through fallback
  // path that silently produced the wrong runtime gate is gone.
  const capabilitiesAllowWrites = capabilities?.allowWrites;
  const capabilitiesAllow = capabilities?.procedures?.allow;
  const capabilitiesWriteExecutionPolicy = capabilities?.writeExecutionPolicy;

  // #779 — strict validation. The defense-in-depth wrapper
  // (`parseWriteExecutionPolicyValue`) lets through only the closed union.
  // Anything else surfaces as a typed error so the operator fixes
  // `project.json` instead of the runtime silently flipping to
  // `safe-by-default` (which would mask a typo that was supposed to opt
  // into the developer loop).
  let writeExecutionPolicy: WriteExecutionPolicy | undefined;
  if (capabilitiesWriteExecutionPolicy !== undefined) {
    if (typeof capabilitiesWriteExecutionPolicy !== "string") {
      return failureResult(
        createDysflowError(
          "CONFIG_UNKNOWN_WRITE_EXECUTION_POLICY",
          `capabilities.writeExecutionPolicy must be a string. Received: ${JSON.stringify(capabilitiesWriteExecutionPolicy)}. Valid values: "safe-by-default", "developer".`,
        ),
      );
    }
    const parsed = parseWriteExecutionPolicyValue(capabilitiesWriteExecutionPolicy);
    if (parsed === undefined) {
      return failureResult(
        createDysflowError(
          "CONFIG_UNKNOWN_WRITE_EXECUTION_POLICY",
          `capabilities.writeExecutionPolicy='${capabilitiesWriteExecutionPolicy}' is not a recognized policy. Valid values: "safe-by-default", "developer".`,
        ),
      );
    }
    writeExecutionPolicy = parsed;
  }

  const postgresAlikeEscapeHelper =
    capabilities?.lint?.profile === "postgres" ? capabilities.lint.alikeEscapeHelper : undefined;
  if (
    postgresAlikeEscapeHelper !== undefined &&
    (typeof postgresAlikeEscapeHelper !== "string" ||
      !/^[a-z_][a-z0-9_]*$/i.test(postgresAlikeEscapeHelper))
  ) {
    return failureResult(
      createDysflowError(
        "CONFIG_PROJECT_FILE_INVALID",
        "capabilities.lint.alikeEscapeHelper must be a VBA function name.",
      ),
    );
  }

  return successResult({
    allowWrites: capabilitiesAllowWrites === true,
    allowedProcedures: capabilitiesAllow === undefined ? undefined : [...capabilitiesAllow],
    // Strict equality, not truthiness: a typo such as `"true"` or `1` must NOT
    // silently re-arm the gate a project deliberately left default-allow.
    procedureStrictMode: capabilities?.procedures?.strictMode === true,
    lintRulesOverride: normalizeLintRulesOverride(capabilities?.lint?.rules),
    ...(capabilities?.lint?.profile === "postgres" ? { lintProfile: "postgres" as const } : {}),
    ...(postgresAlikeEscapeHelper === undefined ? {} : { postgresAlikeEscapeHelper }),
    writeExecutionPolicy,
    lintIdentifierSafetyStrict: capabilities?.lint?.identifierSafety?.strictNonAscii === true,
    invocationTelemetryEnabled: capabilities?.telemetry?.invocations !== false,
  });
}

const KNOWN_LINT_RULE_IDS: readonly LintRuleId[] = [
  "option-declaration",
  "identifier-safety",
  "declaration-order",
  "arg-type-match",
  "forbidden-name",
  "logical-short-circuit",
  "implicit-variant",
  "missing-exit-handler",
  "invalid-static-class-call",
  "error-param-last",
  "error-propagation-check",
  "error-handler-writes-perror",
  "test-ignores-perror",
];

/**
 * #731 — validates `capabilities.lint.rules`. Returns the sanitized
 * `Readonly<Partial<Record<LintRuleId, LintRuleOverride>>>` or, when an
 * unknown rule id is present, throws `DYSFLOW_CONFIG_UNKNOWN_LINT_RULE`
 * so a config typo surfaces at boot rather than as a silently-no-op
 * lint rule.
 */
function normalizeLintRulesOverride(
  raw: Readonly<Partial<Record<LintRuleId, LintRuleOverride>>> | undefined,
): Readonly<Partial<Record<LintRuleId, LintRuleOverride>>> | undefined {
  if (raw === undefined) return undefined;
  const known = new Set<string>(KNOWN_LINT_RULE_IDS);
  const sanitized: Partial<Record<LintRuleId, LintRuleOverride>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!known.has(key)) {
      throw createDysflowError(
        "DYSFLOW_CONFIG_UNKNOWN_LINT_RULE",
        `capabilities.lint.rules.${key} is not a known lint rule id. Known ids: ${KNOWN_LINT_RULE_IDS.join(", ")}.`,
      );
    }
    if (value === undefined || typeof value !== "object") continue;
    const override = value as LintRuleOverride;
    if (typeof override.enabled !== "boolean") continue;
    sanitized[key as LintRuleId] = {
      enabled: override.enabled,
      ...(typeof override.reason === "string" ? { reason: override.reason } : {}),
    };
  }
  return sanitized;
}

/**
 * Exported ONLY for the test suite `dysflow-config-discovery.test.ts`.
 * The MCP server's process cwd is not always the project cwd (it can
 * be the cwd of the opencode/Claude host that spawned it), so
 * `findRepoProjectConfigPath` walks up the directory tree looking
 * for `.dysflow/project.json` (or the legacy `dysflow.project.json`).
 * Issue 18 caught a class of bugs where the runner silently fell
 * back to the frontend's CurrentDb and returned only the two local
 * tables instead of the backend's 40+. These tests lock the
 * walk-up behavior down.
 */
export const findRepoProjectConfigPathForTesting = findRepoProjectConfigPath;
