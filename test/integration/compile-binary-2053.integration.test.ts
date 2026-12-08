import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createDysflowMcpTools } from "../../src/adapters/mcp/tools.js";
import { VbaSyncAdapter } from "../../src/adapters/vba-sync/vba-sync-adapter.js";
import { successResult } from "../../src/core/contracts/index.js";
import { InMemoryAccessOperationRegistry } from "../../src/core/operations/access-operation-registry.js";
import { noopPreflightCleanup } from "../_helpers/noop-preflight-cleanup.js";

const REPO_ROOT = resolve(__dirname, "..", "..");
const SCRIPT_PATH = join(REPO_ROOT, "scripts", "dysflow-vba-manager.ps1");
const ACCESS_EXE = "C:\\Program Files\\Microsoft Office\\Root\\Office16\\MSACCESS.EXE";

const HAS_REAL_ACCESS =
  platform() === "win32" &&
  spawnSync("pwsh", ["-NoProfile", "-Command", `Test-Path -LiteralPath '${ACCESS_EXE}'`], {
    encoding: "utf8",
  }).stdout.trim() === "True";

type ProcessResult = { stdout: string; stderr: string; exitCode: number };

async function runPwsh(script: string, env: NodeJS.ProcessEnv = {}): Promise<ProcessResult> {
  return await new Promise((resolvePromise, reject) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ stdout, stderr, exitCode: code ?? -1 }));
  });
}

async function createDisposableDatabase(databasePath: string): Promise<void> {
  const result = await runPwsh(
    `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DysflowCompileSmokePidProbe {
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
$access = New-Object -ComObject Access.Application
try {
  $access.NewCurrentDatabase($env:DYSFLOW_TEST_DATABASE)
  [uint32]$ownedPid = 0
  [void][DysflowCompileSmokePidProbe]::GetWindowThreadProcessId([IntPtr]$access.hWndAccessApp(), [ref]$ownedPid)
  $owned = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $ownedPid)
  if (-not $owned -or $owned.Name -ine 'MSACCESS.EXE') { throw 'Could not attribute creator Access PID' }
  $identity = [pscustomobject]@{
    pid = [int]$owned.ProcessId
    creationTime = ([datetime]$owned.CreationDate).ToUniversalTime().ToString('o')
  }
} finally {
  try { $access.CloseCurrentDatabase() } catch {}
  try { $access.Quit() } catch {}
  [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($access)
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
if ($identity) {
  $current = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $identity.pid) -ErrorAction SilentlyContinue
  if ($current) {
    $currentStart = ([datetime]$current.CreationDate).ToUniversalTime().ToString('o')
    if ($currentStart -ne $identity.creationTime) { throw 'Creator Access PID was reused; refusing cleanup' }
    Stop-Process -Id $identity.pid -Force
  }
}
`,
    { DYSFLOW_TEST_DATABASE: databasePath },
  );
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
}

async function readDatabaseIsCompiled(databasePath: string): Promise<boolean> {
  const result = await runPwsh(
    `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DysflowIsCompiledPidProbe {
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
$copyDir = Join-Path ([System.IO.Path]::GetTempPath()) ("dysflow-2053-verify-" + [guid]::NewGuid().ToString("N"))
[System.IO.Directory]::CreateDirectory($copyDir) | Out-Null
$copyPath = Join-Path $copyDir "verify.accdb"
Copy-Item -LiteralPath $env:DYSFLOW_TEST_DATABASE -Destination $copyPath -Force
$access = New-Object -ComObject Access.Application
$identity = $null
try {
  $access.AutomationSecurity = 1
  $access.UserControl = $false
  $access.Visible = $false
  $access.OpenCurrentDatabase($copyPath, $false)
  [uint32]$ownedPid = 0
  [void][DysflowIsCompiledPidProbe]::GetWindowThreadProcessId([IntPtr]$access.hWndAccessApp(), [ref]$ownedPid)
  $owned = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $ownedPid)
  if ($owned -and $owned.Name -ieq 'MSACCESS.EXE') {
    $identity = [pscustomobject]@{
      pid = [int]$owned.ProcessId
      creationTime = ([datetime]$owned.CreationDate).ToUniversalTime().ToString('o')
    }
  }
  $null = $access.VBE.ActiveVBProject
  Write-Output ("IS_COMPILED=" + [bool]$access.IsCompiled)
} finally {
  try { $access.CloseCurrentDatabase() } catch {}
  try { $access.Quit() } catch {}
  [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($access)
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
  if ($identity) {
    $current = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $identity.pid) -ErrorAction SilentlyContinue
    if ($current) {
      $currentStart = ([datetime]$current.CreationDate).ToUniversalTime().ToString('o')
      if ($currentStart -eq $identity.creationTime) { Stop-Process -Id $identity.pid -Force }
    }
  }
  Remove-Item -LiteralPath $copyDir -Recurse -Force -ErrorAction SilentlyContinue
}
`,
    { DYSFLOW_TEST_DATABASE: databasePath },
  );
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout.includes("IS_COMPILED=True");
}

function parseToolPayload(response: {
  structuredContent?: unknown;
  content: ReadonlyArray<{ text: string }>;
}): Record<string, unknown> {
  if (response.structuredContent !== undefined && response.structuredContent !== null) {
    return response.structuredContent as Record<string, unknown>;
  }
  return JSON.parse(response.content.map((item) => item.text).join("\n")) as Record<
    string,
    unknown
  >;
}

async function assertRecordedPidsExited(registry: InMemoryAccessOperationRegistry): Promise<void> {
  const operations = await registry.listRecent();
  const pids = operations
    .map((entry) => entry.accessPid)
    .filter((pid): pid is number => typeof pid === "number" && pid > 0);
  if (pids.length === 0) return;

  const filter = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
  const check = await runPwsh(
    `
$alive = @(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | Where-Object { $_.Name -ieq 'MSACCESS.EXE' })
Write-Output ("ALIVE_COUNT=" + $alive.Count)
`,
  );
  expect(check.stdout).toContain("ALIVE_COUNT=0");
}

describe.skipIf(!HAS_REAL_ACCESS)("compile_binary real-Access integration smoke (#2053)", () => {
  it("returns VBA_COMPILE_ERROR for a broken module, leaves the original byte-identical, and leaks no Access process", async () => {
    const root = await mkdtemp(join(tmpdir(), "dysflow-2053-broken-"));
    try {
      const srcDir = join(root, "src", "modules");
      await mkdir(srcDir, { recursive: true });
      const accessPath = join(root, "front.accdb");
      await createDisposableDatabase(accessPath);

      await writeFile(
        join(srcDir, "modBroken.bas"),
        [
          'Attribute VB_Name = "modBroken"',
          "Option Compare Database",
          "Option Explicit",
          "",
          "Public Function BrokenCalc() As Long",
          "    BrokenCalc = UndeclaredSymbolXYZ + 1",
          "End Function",
          "",
        ].join("\r\n"),
        "utf8",
      );

      const registry = new InMemoryAccessOperationRegistry();
      const vbaAdapter = new VbaSyncAdapter({
        cwd: root,
        accessPath,
        destinationRoot: join(root, "src"),
        scriptPath: SCRIPT_PATH,
        operationRegistry: registry,
        preflightCleanup: noopPreflightCleanup(),
      });
      const tools = createDysflowMcpTools({
        writes: true,
        services: {
          vbaService: { execute: async () => successResult({ returnValue: "ok" }) },
          vbaSyncToolService: vbaAdapter,
          queryService: { execute: async () => successResult({ rows: [] }) },
          diagnosticsService: { run: async () => successResult({ checks: [] }) },
        },
      });

      const importTool = tools.find((tool) => tool.name === "import_modules");
      const compileTool = tools.find((tool) => tool.name === "compile_binary");
      if (importTool === undefined || compileTool === undefined) {
        throw new Error("Expected import_modules and compile_binary to be registered");
      }

      const imported = await importTool.handler({
        cwd: root,
        accessPath,
        destinationRoot: join(root, "src"),
        moduleNames: ["modBroken"],
        apply: true,
      });
      expect(imported.isError, JSON.stringify(imported)).not.toBe(true);

      const bytesBeforeCompile = await readFile(accessPath);

      const compiled = await compileTool.handler({
        cwd: root,
        accessPath,
        apply: true,
      });
      expect(compiled.isError).toBe(true);
      expect(compiled.error?.code).toBe("VBA_COMPILE_ERROR");

      const bytesAfterCompile = await readFile(accessPath);
      expect(bytesAfterCompile.equals(bytesBeforeCompile)).toBe(true);

      const rootEntries = await readdir(root);
      expect(rootEntries.filter((entry) => entry.includes(".pre-compile-"))).toEqual([]);
      await assertRecordedPidsExited(registry);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("replaces a clean project with a compiled binary (IsCompiled=True), writes a byte-identical pre-compile backup, and leaks no Access process", async () => {
    const root = await mkdtemp(join(tmpdir(), "dysflow-2053-clean-"));
    try {
      const srcDir = join(root, "src", "modules");
      await mkdir(srcDir, { recursive: true });
      const accessPath = join(root, "front.accdb");
      await createDisposableDatabase(accessPath);

      await writeFile(
        join(srcDir, "modClean.bas"),
        [
          'Attribute VB_Name = "modClean"',
          "Option Compare Database",
          "Option Explicit",
          "",
          "Public Function AddOne(ByVal n As Long) As Long",
          "    AddOne = n + 1",
          "End Function",
          "",
        ].join("\r\n"),
        "utf8",
      );

      const registry = new InMemoryAccessOperationRegistry();
      const vbaAdapter = new VbaSyncAdapter({
        cwd: root,
        accessPath,
        destinationRoot: join(root, "src"),
        scriptPath: SCRIPT_PATH,
        operationRegistry: registry,
        preflightCleanup: noopPreflightCleanup(),
      });
      const tools = createDysflowMcpTools({
        writes: true,
        services: {
          vbaService: { execute: async () => successResult({ returnValue: "ok" }) },
          vbaSyncToolService: vbaAdapter,
          queryService: { execute: async () => successResult({ rows: [] }) },
          diagnosticsService: { run: async () => successResult({ checks: [] }) },
        },
      });

      const importTool = tools.find((tool) => tool.name === "import_modules");
      const compileTool = tools.find((tool) => tool.name === "compile_binary");
      if (importTool === undefined || compileTool === undefined) {
        throw new Error("Expected import_modules and compile_binary to be registered");
      }

      const imported = await importTool.handler({
        cwd: root,
        accessPath,
        destinationRoot: join(root, "src"),
        moduleNames: ["modClean"],
        apply: true,
      });
      expect(imported.isError, JSON.stringify(imported)).not.toBe(true);

      const uncompiledOriginalBytes = await readFile(accessPath);

      const plan = await compileTool.handler({
        cwd: root,
        accessPath,
        apply: false,
      });
      expect(plan.isError, JSON.stringify(plan)).not.toBe(true);
      expect(parseToolPayload(plan)).toMatchObject({
        dryRun: true,
        willExecute: false,
        currentlyCompiled: false,
      });
      expect((await readFile(accessPath)).equals(uncompiledOriginalBytes)).toBe(true);

      const applied = await compileTool.handler({
        cwd: root,
        accessPath,
        apply: true,
      });
      expect(applied.isError, JSON.stringify(applied)).not.toBe(true);
      const payload = parseToolPayload(applied);
      expect(payload).toMatchObject({
        dryRun: false,
        compiled: true,
        verified: true,
      });

      const backupPath = String(payload.backupPath);
      const backupBytes = await readFile(backupPath);
      expect(backupBytes.equals(uncompiledOriginalBytes)).toBe(true);

      const postPlan = await compileTool.handler({
        cwd: root,
        accessPath,
        apply: false,
      });
      expect(postPlan.isError, JSON.stringify(postPlan)).not.toBe(true);
      expect(parseToolPayload(postPlan)).toMatchObject({
        dryRun: true,
        currentlyCompiled: true,
      });

      expect(await readDatabaseIsCompiled(accessPath)).toBe(true);
      await assertRecordedPidsExited(registry);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
