import type {
  StartDysflowHttpServerOptions,
  StartedDysflowHttpServer,
} from "../../adapters/http/server.js";
import type { StdioServerOptions } from "../../adapters/mcp/stdio.js";
import type { DysflowMcpTool } from "../../adapters/mcp/tools.js";
import type { DysflowConfig } from "../../core/config/dysflow-config.js";
import type { DoctorCategoryCheck } from "../../core/contracts/doctor-check-metadata.js";
import type { OperationResult } from "../../core/contracts/index.js";
import type { AccessDiagnosticsResult } from "../../core/services/diagnostics-service.js";
import type { AccessQueryService } from "../../core/services/query-service.js";
import type { RunnerProcessProbe } from "../../core/test-runs/test-run-ports.js";
import type { SupplementDriftDiagnostic } from "./codegraph-supplement-drift-check.js";
import type { PiPackageCommandRunner } from "./install/pi-package-manager.js";
import type { SkillDoctorStatus } from "./install/skills-installer.js";
import type { AgentName } from "./install-utils.js";
import type { McpWiringCheck } from "./opencode-mcp-wiring.js";

export type StartHttpAdapter = (
  options: StartDysflowHttpServerOptions,
) => Promise<Omit<StartedDysflowHttpServer, "server">>;

export type CliResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type TuiKey = "up" | "down" | "enter" | "space" | "i" | "q";

export type CliCommandContext = {
  env?: Record<string, string | undefined>;
  cwd?: string;
  startMcpAdapter?: (
    config?: DysflowConfig,
    options?: { writesEnabled?: boolean; toolSurfaceOverride?: "core" | "full" },
  ) => Promise<void>;
  diagnosticsService?: {
    run(request?: {
      includeEnvironment?: boolean;
    }): Promise<OperationResult<AccessDiagnosticsResult>>;
  };
  /** Injectable for testing doctor's OpenCode MCP wiring check. */
  checkMcpWiring?: () => Promise<McpWiringCheck | null>;
  /**
   * Injectable for testing doctor's codegraph supplement drift check.
   * Pass `false` to opt out of the check entirely (production path
   * defaults to running the check).
   */
  checkSupplementDrift?: (() => Promise<SupplementDriftDiagnostic | null>) | false;
  /** Injectable/disableable bundled-skills doctor check. */
  checkSkillsInstallation?: (() => Promise<readonly SkillDoctorStatus[]>) | false;
  /** Injectable/disableable executable MCP acceptance checks for doctor category C. */
  checkMcpAcceptanceContracts?: (() => Promise<readonly DoctorCategoryCheck[]>) | false;
  accessQueryService?: Pick<AccessQueryService, "execute">;
  startHttpAdapter?: StartHttpAdapter;
  runTui?: (args: readonly string[], context?: CliCommandContext) => Promise<CliResult> | CliResult;
  localVersion?: string;
  latestVersion?: string;
  tuiSelectedAgents?: readonly AgentName[];
  tuiApplyIntegrationSelection?: (agents: readonly AgentName[]) => Promise<CliResult> | CliResult;
  tuiHandleInstall?: (
    args: readonly string[],
    options: { env?: Record<string, string | undefined> },
  ) => Promise<CliResult> | CliResult;
  tuiInteractive?: boolean;
  /** Injectable canonical Pi package command runner for sandboxed install tests. */
  piPackageCommandRunner?: PiPackageCommandRunner;
  readTuiKey?: () => Promise<TuiKey>;
  writeTuiFrame?: (frame: string) => void;
  /** Injectable seams of the hidden detached test runner (`dysflow test-run`, #1993). */
  detachedTestRun?: DetachedTestRunCliSeams;
};

export type DetachedTestRunCliSeams = {
  /** The MCP tool set `test_vba` is called through; defaults to the stdio server's. */
  createToolRuntime?: () => Promise<{ tools: DysflowMcpTool[]; serverOptions: StdioServerOptions }>;
  processProbe?: RunnerProcessProbe;
  runnerPid?: number;
};

export const HELP_TEXT = [
  "Usage: dysflow [command]",
  "",
  "Default:",
  "  dysflow Open the Dysflow terminal UI dashboard",
  "",
  "Commands:",
  "  mcp     Start the MCP stdio adapter",
  "  setup   Prepare local Dysflow configuration",
  "  doctor  Check local Dysflow requirements",
  "  install Run Dysflow installer (interactive MCP wiring + runtime copy)",
  "  update  Reinstall runtime when source version is newer",
  "  uninstall Run Dysflow uninstaller (revert integrations + clean runtime)",
  "  tui     Open the Dysflow terminal UI",
  "  serve   Start local HTTP API",
  "  access  Batch Access database operations (e.g. relink-directory)",
  "  lint    Run static VBA source checks (e.g. lint callees)",
  "  codegraph-drift Scan or fix stale codegraph-vba runtime refs in user-supplement blocks",
  "  migrate-dryrun Migrate legacy consumer dryRun payloads to apply with undo support",
  "  telemetry-evidence Analyze a collected telemetry window for the surface-profile gate",
].join("\n");

export type CommandHandler = (
  args: readonly string[],
  context?: CliCommandContext,
) => Promise<CliResult> | CliResult;
