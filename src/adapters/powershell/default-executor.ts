import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  AccessProcessOwnership,
  PowerShellExecutionResult,
  PowerShellExecutor,
} from "../../core/contracts/index.js";
import { isRecord } from "../../core/utils/index.js";

export type PowerShellProcessResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  powershellWorkerPid?: number;
  /**
   * #781 P2 — non-empty when `child_process.spawn` itself failed (e.g. ENOENT
   * because `pwsh` is not on PATH). Distinct from `timedOut: true` (which
   * means the process was spawned and then killed by the timeout bound). When
   * `spawnError` is set, `exitCode` is `null` and `timedOut` is `false`.
   * Callers that need a specific diagnostic for the "could not start" path
   * MUST switch on `spawnError` rather than treating the result as a generic
   * exit-code failure.
   */
  spawnError?: string;
};

export type PowerShellProcessOptions = {
  command?: string;
  args: readonly string[];
  timeoutMs: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  onStdout?(text: string): void;
  onStderr?(text: string): void;
};

export const POWERSHELL_EXE = process.platform === "win32" ? "powershell.exe" : "pwsh";

const KILL_TREE_BOUND_MS = 3_000;
const ACCESS_PROCESS_MARKER = "DYSFLOW_ACCESS_PROCESS ";
const PROGRESS_MARKER = "DYSFLOW_PROGRESS ";

type PowerShellExecutableResolutionOptions = {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
};

/**
 * Resolves the Windows PowerShell worker without relying on the long-lived
 * host process PATH. Absolute caller commands remain authoritative; custom
 * relative commands retain their historical PATH-based behavior.
 */
export function resolvePowerShellExecutable(
  command: string | undefined,
  options: PowerShellExecutableResolutionOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const requested = command ?? (platform === "win32" ? "powershell.exe" : "pwsh");
  if (platform !== "win32") return requested;

  const exists = options.exists ?? existsSync;
  if (isAbsolute(requested)) return exists(requested) ? requested : undefined;

  const normalized = requested.toLowerCase();
  if (
    normalized !== "powershell" &&
    normalized !== "powershell.exe" &&
    normalized !== "pwsh" &&
    normalized !== "pwsh.exe"
  ) {
    return requested;
  }

  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
  const programFiles = env.ProgramFiles ?? env.ProgramW6432 ?? env.PROGRAMFILES;
  const windowsPowerShell =
    systemRoot === undefined
      ? undefined
      : win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const pwsh =
    programFiles === undefined
      ? undefined
      : win32.join(programFiles, "PowerShell", "7", "pwsh.exe");
  const candidates =
    normalized === "pwsh" || normalized === "pwsh.exe"
      ? [pwsh, windowsPowerShell]
      : [windowsPowerShell, pwsh];
  return candidates.find(
    (candidate): candidate is string => candidate !== undefined && exists(candidate),
  );
}

async function killProcessTree(pid: number): Promise<void> {
  const taskkill = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
    stdio: "ignore",
    windowsHide: true,
  });
  await new Promise<void>((resolve) => {
    const guard = setTimeout(resolve, KILL_TREE_BOUND_MS);
    taskkill.on("close", () => {
      clearTimeout(guard);
      resolve();
    });
    taskkill.on("error", () => {
      clearTimeout(guard);
      resolve();
    });
  });
}

export const POWERSHELL_SYSTEM_ENV_KEYS = [
  "SystemRoot",
  "windir",
  "ProgramFiles",
  "ProgramW6432",
  "PATH",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "USERNAME",
  "COMPUTERNAME",
  "LOCALAPPDATA",
  "APPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "USER",
  // #1918: opt-in diagnostic. When the parent process sets it, the child
  // PowerShell writes a COM shutdown trace to that path. Unset means no trace,
  // so the default behaviour of every runtime is unchanged.
  "DYSFLOW_TRACE_COM_CLOSE",
] as const;

function buildChildEnv(override?: Record<string, string | undefined>) {
  const base: Record<string, string | undefined> = {};
  for (const key of POWERSHELL_SYSTEM_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      base[key] = process.env[key];
    }
  }
  if (process.platform !== "win32") {
    base.DYSFLOW_MOCK_COM = "1";
  }
  return { ...base, ...override };
}

export function spawnPowerShellProcess(
  options: PowerShellProcessOptions,
): Promise<PowerShellProcessResult> {
  return runProcess(options, "raw");
}

function runProcess(
  options: PowerShellProcessOptions,
  stderrMode: "raw" | "callback-only",
): Promise<PowerShellProcessResult> {
  const startedAt = Date.now();
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      timedOut: false,
      aborted: true,
    });
  }
  const childEnv = buildChildEnv(options.env);
  const resolvedCommand = resolvePowerShellExecutable(options.command, { env: childEnv });
  if (resolvedCommand === undefined) {
    return Promise.resolve({
      exitCode: null,
      stdout: "",
      stderr: "No compatible PowerShell executable was found.",
      durationMs: Date.now() - startedAt,
      timedOut: false,
      aborted: false,
      spawnError: "No compatible PowerShell executable was found.",
    });
  }
  return new Promise((resolve) => {
    const child = spawn(resolvedCommand, options.args, {
      shell: false,
      windowsHide: true,
      cwd: options.cwd,
      env: childEnv,
    });
    let stdout = "";
    let stderr = "";
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const appendOut = (text: string) => {
      if (!text) return;
      stdout += text;
      options.onStdout?.(text);
    };
    const appendErr = (text: string) => {
      if (!text) return;
      if (stderrMode === "raw") stderr += text;
      options.onStderr?.(text);
    };
    let terminationCause: "timeout" | "abort" | undefined;
    let settled = false;
    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abortChild);
      appendOut(outDecoder.end());
      appendErr(errDecoder.end());
      if (spawnError !== undefined) stderr += spawnError;
      resolve({
        exitCode,
        ...(spawnError === undefined ? {} : { spawnError }),
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut: terminationCause === "timeout",
        aborted: terminationCause === "abort",
        powershellWorkerPid: child.pid,
      });
    };
    const terminateChild = (cause: "timeout" | "abort"): void => {
      if (settled || terminationCause !== undefined) return;
      terminationCause = cause;
      if (child.pid !== undefined && process.platform === "win32") {
        void killProcessTree(child.pid).then(() => finish(null));
      } else {
        child.kill();
        finish(null);
      }
    };
    const abortChild = (): void => terminateChild("abort");
    const timer = setTimeout(() => terminateChild("timeout"), options.timeoutMs);

    if (options.signal?.aborted === true) {
      abortChild();
    } else {
      options.signal?.addEventListener("abort", abortChild, { once: true });
    }
    child.stdout.on("data", (chunk: Buffer) => {
      if (!settled) appendOut(outDecoder.write(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!settled) appendErr(errDecoder.write(chunk));
    });
    child.on("error", (error: Error) => {
      // #781 P2 — distinguish "could not spawn" (e.g. ENOENT, EACCES) from a
      // timeout-kill. Both currently resolve with `{ exitCode: null, timedOut:
      // false }`, which is indistinguishable to callers. Set `spawnError` so
      // consumers can branch on it and surface a specific diagnostic code
      // (e.g. POWERSHELL_SPAWN_FAILED) instead of a generic exit-code failure.
      if (terminationCause === undefined) finish(null, error.message);
    });
    child.on("close", (code) => finish(code));
  });
}

type ProgressMarker = {
  percent: number;
  total?: number;
  message?: string;
};

function isAccessProcessMarker(value: unknown): value is AccessProcessOwnership {
  return (
    isRecord(value) &&
    typeof value.pid === "number" &&
    (value.processStartTime === null ||
      value.processStartTime === undefined ||
      typeof value.processStartTime === "string") &&
    (value.commandLine === null ||
      value.commandLine === undefined ||
      typeof value.commandLine === "string")
  );
}

function isProgressMarker(value: unknown): value is ProgressMarker {
  return isRecord(value) && typeof value.percent === "number";
}

export function createDefaultPowerShellExecutor(): PowerShellExecutor {
  return (command, args, options): Promise<PowerShellExecutionResult> => {
    const captureTasks: Promise<void>[] = [];
    let stderr = "";

    // Node emits stderr in arbitrary-sized chunks, so a single marker line can be split
    // across two `data` events. Buffer the stream and only parse whole lines (terminated
    // by `\n`); carry any partial trailing line into the next chunk. Without this, a
    // marker fragmented at a chunk boundary fails to parse and the captured PID is lost.
    let pending = "";

    const processLine = (rawLine: string): void => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith(ACCESS_PROCESS_MARKER)) {
        try {
          const parsed: unknown = JSON.parse(line.slice(ACCESS_PROCESS_MARKER.length));
          if (isAccessProcessMarker(parsed)) {
            captureTasks.push(options.onAccessProcessCaptured(parsed));
            return;
          }
        } catch {
          // Fall through: surface the unparseable line as ordinary stderr.
        }
        if (line.length > 0) stderr += line;
        return;
      }
      if (line.startsWith(PROGRESS_MARKER)) {
        try {
          const data: unknown = JSON.parse(line.slice(PROGRESS_MARKER.length));
          if (isProgressMarker(data)) {
            options.onProgress?.(data.percent, data.total, data.message);
          }
        } catch {
          // Progress is best-effort telemetry; malformed progress is ignored.
        }
        return;
      }
      if (line.length > 0) stderr += line;
    };

    return runProcess(
      {
        command,
        args,
        timeoutMs: options.timeoutMs,
        env: options.env,
        signal: options.signal,
        onStderr: (text) => {
          // Only scan new bytes: pending can be a large unterminated diagnostic.
          let start = 0;
          let newlineIndex = text.indexOf("\n");
          while (newlineIndex !== -1) {
            processLine(pending + text.slice(start, newlineIndex));
            pending = "";
            start = newlineIndex + 1;
            newlineIndex = text.indexOf("\n", start);
          }
          pending += text.slice(start);
        },
      },
      "callback-only",
    ).then(async (result) => {
      // Flush a trailing marker/line that never received its newline before the stream ended.
      if (pending.length > 0) {
        processLine(pending);
        pending = "";
      }
      await Promise.allSettled(captureTasks);
      return { ...result, stderr };
    });
  };
}
