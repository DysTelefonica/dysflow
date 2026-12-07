import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  OsProcessInfo,
  ProcessInspector,
  ProcessKiller,
  ProcessScanner,
} from "../../core/operations/access-operation-cleanup.js";
import type { AccessOperationPreflightCleanup } from "../../core/operations/access-operation-preflight.js";
import { AccessOperationPreflightCleanupService } from "../../core/operations/access-operation-preflight.js";
import type { AccessOperationRegistry } from "../../core/operations/access-operation-registry.js";
import {
  normalizeProcessList,
  PROCESS_INSPECTOR_TIMEOUT_MS,
} from "../../core/operations/windows-processes.js";

const execFileAsync = promisify(execFile);

/** PS-side in-process CIM operation timeout in seconds (shorter than PROCESS_INSPECTOR_TIMEOUT_MS). */
const CIM_OPERATION_TIMEOUT_SEC = 4;

/**
 * Builds a PS 5.1-compatible script that:
 * 0. Probes with Get-Process FIRST and exits early when no Access process
 *    exists (#1494). The CIM query below is filtered on the same image name, so
 *    an empty probe means an empty CIM result — exiting early is equivalent,
 *    not an approximation.
 * 1. Runs `Get-CimInstance` in-process with `-OperationTimeoutSec` instead of
 *    spawning a `Start-Job` child PowerShell host (which doubles process-spawn
 *    cost under multi-agent load and leaks inherited stdio handles on timeout).
 * 2. Joins CIM metadata with Get-Process MainWindowHandle because Win32_Process
 *    does not expose that property.
 * 3. Falls back to Get-Process (Id + normalized `.EXE` Name + StartTime +
 *    MainWindowHandle, no CommandLine) when CIM times out or throws.
 * 4. Emits a single-line JSON (possibly an array) via ConvertTo-Json -Compress.
 *
 * The filter expression is injected by the caller (already-quoted PS literal).
 */
export function buildAccessProcessQueryScript(
  filter: string,
  fallbackNameFilter: string,
  fallbackProcessId?: number,
): string {
  const fallbackFilter =
    fallbackProcessId === undefined ? `` : ` | Where-Object { $_.Id -eq ${fallbackProcessId} }`;
  return (
    `$gp = @{}; ` +
    // #1494 short-circuit: one enumeration serves both the early exit and the
    // MainWindowHandle join below, so the probe costs nothing extra.
    `$probe = @(Get-Process -Name "${fallbackNameFilter}" -ErrorAction SilentlyContinue${fallbackFilter}); ` +
    `if ($probe.Count -eq 0) { ''; exit 0 }; ` +
    `$probe | ForEach-Object { $gp[[int]$_.Id] = if ($null -ne $_.MainWindowHandle) { $_.MainWindowHandle.ToInt64() } else { $null } }; ` +
    `$cimOk = $false; ` +
    `$r = try { ` +
    `$c = @(Get-CimInstance -ClassName Win32_Process -Filter "${filter}" -OperationTimeoutSec ${CIM_OPERATION_TIMEOUT_SEC} -ErrorAction Stop | ` +
    `Select-Object ProcessId,Name,CreationDate,CommandLine); ` +
    `$cimOk = $true; ` +
    `$c ` +
    `} catch { $null }; ` +
    `if ($cimOk) { ` +
    `$r = @($r | ForEach-Object { ` +
    `$h = $null; if ($gp.ContainsKey([int]$_.ProcessId)) { $h = $gp[[int]$_.ProcessId] }; ` +
    `[pscustomobject]@{ProcessId=$_.ProcessId;Name=$_.Name;CreationDate=$_.CreationDate;CommandLine=$_.CommandLine;MainWindowHandle=$h} ` +
    `}) ` +
    `} else { ` +
    `$r = @(Get-Process -Name "${fallbackNameFilter}" -ErrorAction SilentlyContinue | ` +
    `Where-Object { ${fallbackProcessId === undefined ? `$true` : `$_.Id -eq ${fallbackProcessId}`} } | ` +
    `Select-Object @{n='ProcessId';e={$_.Id}},` +
    `@{n='Name';e={if ($_.Name -match '\\.exe$') { $_.Name } else { "$($_.Name).EXE" }}},` +
    `@{n='CreationDate';e={if ($_.StartTime) { $_.StartTime.ToUniversalTime().ToString('yyyyMMddHHmmss.ffffff+000') } else { $null }}},` +
    `@{n='CommandLine';e={$null}},` +
    `@{n='MainWindowHandle';e={if ($null -ne $_.MainWindowHandle) { $_.MainWindowHandle.ToInt64() } else { $null }}}) ` +
    `}; ` +
    `if ($r.Count -gt 0) { $r | ConvertTo-Json -Compress } else { '' }`
  );
}

export class WindowsMsAccessProcessInspector implements ProcessInspector {
  async getProcess(pid: number): Promise<OsProcessInfo | undefined> {
    const script = buildAccessProcessQueryScript(`ProcessId=${pid}`, `MSACCESS`, pid);
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: PROCESS_INSPECTOR_TIMEOUT_MS },
    );
    const processes = normalizeProcessList(stdout);
    return processes[0];
  }
}

export class WindowsProcessKiller implements ProcessKiller {
  async kill(pid: number): Promise<void> {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      throw new Error("Process id must be a positive safe integer.");
    }
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `Stop-Process -Id ${pid} -Force`],
      { windowsHide: true, timeout: PROCESS_INSPECTOR_TIMEOUT_MS },
    );
  }
}

export class WindowsMsAccessProcessScanner implements ProcessScanner {
  async listProcesses(): Promise<OsProcessInfo[]> {
    if (process.platform !== "win32") return [];

    const script = buildAccessProcessQueryScript(`Name='MSACCESS.EXE'`, `MSACCESS`);
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: PROCESS_INSPECTOR_TIMEOUT_MS },
    );
    return normalizeProcessList(stdout);
  }
}

export function createWindowsAccessOperationPreflightCleanup(options: {
  registry: AccessOperationRegistry;
  clock?: () => string;
  operationTimeoutMs?: number;
}): AccessOperationPreflightCleanup {
  return new AccessOperationPreflightCleanupService({
    registry: options.registry,
    processInspector: new WindowsMsAccessProcessInspector(),
    processKiller: new WindowsProcessKiller(),
    processScanner: new WindowsMsAccessProcessScanner(),
    clock: options.clock,
    operationTimeoutMs: options.operationTimeoutMs,
  });
}
