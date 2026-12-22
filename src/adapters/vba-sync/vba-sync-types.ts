export type DirectMapping = {
  action: string;
  json?: boolean;
  moduleNames(input: Record<string, unknown>): readonly string[];
  extra(input: Record<string, unknown>): Record<string, string | boolean | number | undefined>;
};

export function mapping(
  action: string,
  json = false,
  moduleNames: (input: Record<string, unknown>) => readonly string[] = () => [],
  extra: (
    input: Record<string, unknown>,
  ) => Record<string, string | boolean | number | undefined> = () => ({}),
): DirectMapping {
  return { action, json, moduleNames, extra };
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

export type VbaManagerExecutionRequest = {
  scriptPath: string;
  action: string;
  accessPath?: string;
  destinationRoot: string;
  moduleNames: readonly string[];
  /**
   * Set to true when the upstream caller explicitly provided a moduleNames
   * list (including an empty array). Lets the PowerShell script distinguish
   * "explicit empty" (R4 no-op plan) from "not provided" (import-all
   * fallback). When undefined or false, the script applies the legacy
   * "ModuleNamesJson absent -> import everything under ModulesPath" rule.
   */
  moduleNamesProvided?: boolean;
  password?: string;
  json: boolean;
  extra: Record<string, string | boolean | number | undefined>;
  timeoutMs: number;
  operationId?: string;
  operationFile?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
};

export type VbaManagerExecutionResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** True only when an explicit AbortSignal cancellation terminated the worker. */
  aborted?: boolean;
  /**
   * #781 P2 — propagated from `spawnPowerShellProcess` when the underlying
   * `child_process.spawn` itself failed (e.g. ENOENT, EACCES). Distinct from
   * `timedOut: true`. When set, the executor layer in `executeMappedTool`
   * surfaces a `POWERSHELL_SPAWN_FAILED` diagnostic instead of falling
   * through to the generic exit-code failure path.
   */
  spawnError?: string;
};

export type VbaManagerExecutor = (
  request: VbaManagerExecutionRequest,
) => Promise<VbaManagerExecutionResult>;
