#Requires -Version 5.1
<#
.SYNOPSIS
    Shared COM helpers for dysflow scripts that open Microsoft Access.

.DESCRIPTION
    Single source of truth for helpers used by both dysflow-access-runner.ps1 and
    dysflow-vba-manager.ps1.  Dot-source this module from each script immediately
    after its param() block:

        . (Join-Path $PSScriptRoot 'lib/dysflow-access-com.ps1')

    Exported helpers
    ----------------
    Get-ProcessIdFromHwnd        — Win32 GetWindowThreadProcessId wrapper
    Resolve-AccessPidFromHwnd    — hWnd to PID, accepted only when the owner is MSACCESS
    Get-AccessApplicationHwnd    — reads hWndAccessApp() (a method on real COM)
    Get-MsAccessProcessesBounded — WMI query in a background job with timeout guard
    Get-MsAccessProcesses        — Thin alias over Get-MsAccessProcessesBounded
    Stop-AccessPidAndWait        — Kill an owned Access PID and wait until it exits
    Test-DysflowPesterGuardActive — #1948/#1958: true while an offline Pester run is in progress
    Assert-DysflowPesterGuard    — #1948/#1958: refuse real Access creation / process kills under Pester
    Test-ComHResult              — #1917: match a COM error (or a wrapped one) against an HRESULT
    Test-AccessProcessAlive      — #1917: read-only liveness probe of an Access PID
    Open-CanonicalAccess         — Canonical COM open: spawn Access.Application + 3-layer PID ladder
    Close-CanonicalAccess        — Canonical COM close: fixed teardown + synchronous kill of owned PID

    Shape contract for Get-MsAccessProcessesBounded
    -----------------------------------------------
    Returns an array of PSCustomObjects with three properties:
        ProcessId    [int]    — process identifier
        CreationDate [object] — raw DMTF string or [datetime] from CIM (may be $null)
        CommandLine  [string] — full command line as returned by Win32_Process

    Using Select-Object ensures a uniform projected shape regardless of whether the
    underlying WmiScriptBlock returns raw CIM instances (Win32_Process) or already-
    projected test doubles.  All callers in both access-runner and vba-manager only
    access these three properties; the projection adds no breakage and removes the
    shape ambiguity that existed when each script had its own copy.

    Shape contract for Open-CanonicalAccess (Session)
    --------------------------------------------------
    Returns a PSCustomObject with four properties:
        AccessApplication       [object]   — the COM object (Access.Application)
        OwnedPid                [int|$null] — PID captured at open; $null if attribution failed
        OriginalAutomationSecurity [int]   — AutomationSecurity value before any change
        PidAttributed           [bool]     — $true if OwnedPid was resolved, $false otherwise

    Shape contract for Close-CanonicalAccess (Result)
    -------------------------------------------------
    Returns a PSCustomObject with these properties:
        OwnedPidKilled          [bool]     — $true if the owned PID was killed synchronously
        PidWasAttributed        [bool]     — mirrors Session.PidAttributed
        UnattributedKilled      [bool]     — INVARIANT: always $false; unattributed processes are never killed
        QuitFailed              [bool]     — #1917: $true if Quit threw (never rethrown)
        QuitErrorCode           [string]   — the Quit HRESULT as "0xXXXXXXXX", $null if Quit succeeded
        QuitErrorMessage        [string]   — the Quit exception message, $null if Quit succeeded
        QuitFailureTolerated    [bool]     — $true only for 0x800706BA with Session.EditSaved = $true
#>

# Auto-detect Linux/macOS and activate mock COM environment
if (($PSVersionTable.Platform -and $PSVersionTable.Platform -ne 'Win32NT') -or ($IsWindows -eq $false)) {
    $env:DYSFLOW_MOCK_COM = '1'
}

# Dot-source mock COM implementation if running under mock environment
if ($env:DYSFLOW_MOCK_COM -eq '1') {
    . (Join-Path $PSScriptRoot 'dysflow-mock-com.ps1')
}

# ---------------------------------------------------------------------------
# Deterministic thread culture
# ---------------------------------------------------------------------------

# Pin the executing thread's CurrentCulture so Microsoft Access / DAO / COM
# behaves identically regardless of the host's Windows regional settings.
# Access is locale-sensitive: SQL date literals (#mm/dd/yyyy# vs #dd/mm/yyyy#),
# decimal separators (. vs ,) and list separators vary by culture, which on a
# non-en-US host can silently coerce or reject values.
#
# IMPORTANT: this sets CurrentCulture only — it deliberately does NOT touch
# CurrentUICulture, so COM/Access error messages stay in the OS UI language
# (callers and tests rely on those native-language messages).
function Set-DysflowThreadCulture {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $false)][string]$Culture = 'en-US'
    )
    [System.Threading.Thread]::CurrentThread.CurrentCulture =
        [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
}

# ---------------------------------------------------------------------------
# Win32 PID-from-hWnd helper
# ---------------------------------------------------------------------------

# Resolve a window handle to the PID of the owning process via the Win32
# GetWindowThreadProcessId API.  The Add-Type call is guarded by a PSTypeName
# check so dot-sourcing from two scripts in the same PowerShell session does
# not trigger a duplicate-type redefinition error. -MemberDefinition is wrapped
# inside a generated class, so it takes members only: no `using` lines and no
# nested class, which is why every type name is fully qualified.
function Get-ProcessIdFromHwnd {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][IntPtr]$Hwnd
    )

    if ($env:DYSFLOW_MOCK_COM -eq '1') {
        return 1234
    }

    if ($env:DYSFLOW_MOCK_COM -ne '1' -and -not ($IsWindows -eq $false)) {
        if (-not ([System.Management.Automation.PSTypeName]"Win32.NativeMethods").Type) {
            Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint lpdwProcessId);
"@
        }

        # Not $pid: $PID is a read-only automatic variable.
        [uint32]$windowPid = 0
        [Win32.NativeMethods]::GetWindowThreadProcessId($Hwnd, [ref]$windowPid) | Out-Null
        return [int]$windowPid
    }

    return 0
}

# Resolve the window handle of Access.Application to its PID, accepting it only when
# the owner is an MSACCESS process. The PID can later be force-killed, so a handle that
# resolves to another program (or to nothing) is reported as 0 (unattributed).
# -HwndPidLookup and -ProcessLookup are testing seams.
function Resolve-AccessPidFromHwnd {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][IntPtr]$Hwnd,
        [scriptblock]$HwndPidLookup = { param([IntPtr]$Hwnd) Get-ProcessIdFromHwnd -Hwnd $Hwnd },
        [scriptblock]$ProcessLookup = { param([int]$AccessPid) Get-Process -Id $AccessPid -ErrorAction SilentlyContinue }
    )

    $windowPid = 0
    try { $windowPid = [int](& $HwndPidLookup $Hwnd) } catch { Write-Debug "Resolve-AccessPidFromHwnd: $_"; return 0 }
    if ($windowPid -le 0) { return 0 }

    # The mock COM fixture has no real process behind its PID.
    if ($env:DYSFLOW_MOCK_COM -eq '1' -and -not $PSBoundParameters.ContainsKey('ProcessLookup')) { return $windowPid }

    $process = $null
    try { $process = & $ProcessLookup $windowPid } catch { $process = $null }
    if ($null -eq $process -or [string]$process.ProcessName -ne 'MSACCESS') { return 0 }
    return $windowPid
}

# A real Access.Application exposes hWndAccessApp as a METHOD; reading it as a property
# throws. Returns [IntPtr]::Zero when the handle cannot be read.
function Get-AccessApplicationHwnd {
    [CmdletBinding()]
    Param([Parameter(Mandatory = $true)]$AccessApplication)
    try { return [IntPtr]$AccessApplication.hWndAccessApp() } catch { Write-Debug "Get-AccessApplicationHwnd: $_" }
    return [IntPtr]::Zero
}

# ---------------------------------------------------------------------------
# WMI enumeration helpers — bounded against hung zombie providers
# ---------------------------------------------------------------------------

# Run a WMI Get-CimInstance for MSACCESS.EXE inside a background job so a
# hung WMI provider (e.g. a zombie Access process stuck on an unreachable UNC
# share) cannot block the caller indefinitely.  Returns whatever processes
# were retrieved; returns an empty array on timeout.
#
# The -WmiScriptBlock parameter is injectable for testing: pass a scriptblock
# that returns known PSCustomObjects to exercise success and timeout paths
# without a real COM/WMI environment.
#
# Return shape: @([PSCustomObject]@{ ProcessId; CreationDate; CommandLine })
function Get-MsAccessProcessesBounded {
    [CmdletBinding()]
    Param(
        [int]$TimeoutSeconds = 4,
        [scriptblock]$WmiScriptBlock = { Get-CimInstance Win32_Process -Filter "Name = 'MSACCESS.EXE'" -ErrorAction SilentlyContinue }
    )

    if (-not $PSBoundParameters.ContainsKey('WmiScriptBlock')) {
        if ($env:DYSFLOW_MOCK_COM -eq '1') {
            return @(
                [PSCustomObject]@{
                    ProcessId    = 1234
                    CreationDate = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
                    CommandLine  = "MSACCESS.EXE /embedding"
                }
            )
        }

        if (@(Get-Process -Name 'MSACCESS' -ErrorAction SilentlyContinue).Count -eq 0) {
            return @()
        }

        # Query CIM in-process with -OperationTimeoutSec instead of Start-Job so
        # enumeration neither spawns an extra PowerShell worker nor blocks on a
        # synchronous Stop-Job teardown when WMI stalls under heavy host load.
        try {
            return @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'MSACCESS.EXE'" -OperationTimeoutSec $TimeoutSeconds -ErrorAction Stop |
                Select-Object ProcessId, CreationDate, CommandLine)
        } catch {
            Write-Debug "WMI timeout or failure enumerating MSACCESS (${TimeoutSeconds}s): $_"
            return @()
        }
    }

    # Custom -WmiScriptBlock seam (used by offline Pester hang-guard tests):
    # execute inside a background job bounded by Wait-Job.
    $job = Start-Job -ScriptBlock $WmiScriptBlock
    $procs = @()
    if (Wait-Job $job -Timeout $TimeoutSeconds) {
        $procs = @(Receive-Job $job -ErrorAction SilentlyContinue |
            Select-Object ProcessId, CreationDate, CommandLine)
    } else {
        Stop-Job $job -ErrorAction SilentlyContinue
        Write-Debug "WMI colgado al enumerar MSACCESS (probable proceso zombie en red). Timeout tras ${TimeoutSeconds}s."
    }
    Remove-Job $job -Force -ErrorAction SilentlyContinue
    return $procs
}

# Thin alias — callers that do not need the timeout/scriptblock overrides use
# this name for readability.
function Get-MsAccessProcesses {
    Get-MsAccessProcessesBounded
}

# ---------------------------------------------------------------------------
# Offline Pester guard (#1948, #1958)
# ---------------------------------------------------------------------------

# True while an offline Pester run is in progress: Pester is loaded in this session or the
# run entry point set DYSFLOW_PESTER_GUARD=1 (inherited by child processes). Production
# runs in a fresh pwsh with neither. DYSFLOW_PESTER_ALLOW_REAL_ACCESS=1 is the explicit
# opt-in for an integration run that really drives Access.
function Test-DysflowPesterGuardActive {
    if ($env:DYSFLOW_PESTER_ALLOW_REAL_ACCESS -eq '1') { return $false }
    if ($env:DYSFLOW_PESTER_GUARD -eq '1') { return $true }
    return [bool](Get-Module -Name Pester)
}

# Throws DYSFLOW_PESTER_GUARD when a real side effect would run under the guard. With
# -CommandName, only the REAL command is refused: a test override or Pester mock of that
# command (Function/Alias) resolves first and is allowed. The warning keeps the refusal
# visible even when a caller swallows the exception.
function Assert-DysflowPesterGuard {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][string]$Operation,
        [Parameter(Mandatory = $true)][string]$Remedy,
        [string]$CommandName
    )
    if (-not (Test-DysflowPesterGuardActive)) { return }
    if ($CommandName) {
        $command = Get-Command -Name $CommandName -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $command -and $command.CommandType -notin @('Cmdlet', 'Application')) { return }
    }
    $message = "DYSFLOW_PESTER_GUARD: $Operation is forbidden in offline Pester tests; $Remedy " +
        "(set DYSFLOW_PESTER_ALLOW_REAL_ACCESS=1 only for an integration run that really drives Access)."
    Write-Warning $message
    throw $message
}

# ---------------------------------------------------------------------------
# Synchronous Access PID termination
# ---------------------------------------------------------------------------

# Force-terminate a specific PID and wait deterministically until it is
# actually gone, instead of relying on a fixed sleep.  Access can stay in the
# process table briefly after CloseCurrentDatabase/Quit while it releases COM
# and file handles.
#
# Returns $true when the process is confirmed gone within the timeout window,
# $false when the timeout expires and the process is still alive.
function Stop-AccessPidAndWait {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][int]$AccessPid,
        [int]$TimeoutMs = 20000,
        # When $true (default), a taskkill /F /PID call is issued as a last resort if the
        # process is still alive after the Stop-Process poll window is exhausted.
        # Set to $false only when the caller explicitly wants to suppress this (e.g. testing
        # or contexts where taskkill.exe is not available).
        [switch]$UseTaskkillLastResort = $true
    )

    # #1958: outside the try blocks below so the refusal is never swallowed.
    $killRemedy = "override Stop-Process/Get-Process after dot-sourcing the library, or inject -KillPidAction"
    Assert-DysflowPesterGuard -Operation "a real Stop-Process on PID $AccessPid" -Remedy $killRemedy -CommandName 'Stop-Process'
    try { Stop-Process -Id $AccessPid -Force -ErrorAction SilentlyContinue } catch { Write-Debug "Diagnostics: $_" }
    $elapsed = 0
    while ($elapsed -lt $TimeoutMs) {
        $alive = $null
        try { $alive = Get-Process -Id $AccessPid -ErrorAction SilentlyContinue } catch { $alive = $null }
        if (-not $alive) { return $true }
        Start-Sleep -Milliseconds 100
        $elapsed += 100
        # Re-issue the kill in case the first signal was dropped during COM teardown.
        try { Stop-Process -Id $AccessPid -Force -ErrorAction SilentlyContinue } catch { Write-Debug "Diagnostics: $_" }
    }
    # Last resort: if process is still alive after the polite wait, use taskkill which sends
    # WM_CLOSE and, after a timeout, kills the process tree.  Only targets the specific owned
    # PID passed in — invariant: never resolves by path/name/CommandLine.
    if ($UseTaskkillLastResort) {
        $stillAlive = $null
        try { $stillAlive = Get-Process -Id $AccessPid -ErrorAction SilentlyContinue } catch { $stillAlive = $null }
        if ($stillAlive) {
            Assert-DysflowPesterGuard -Operation "a real taskkill /F /PID $AccessPid" `
                -Remedy "override Start-Process, or pass -UseTaskkillLastResort:`$false" -CommandName 'Start-Process'
            try {
                Start-Process -FilePath "taskkill" -ArgumentList "/F", "/PID", $AccessPid -NoNewWindow -Wait:$false -ErrorAction SilentlyContinue
            } catch { Write-Debug "Diagnostics: $_" }
        }
    }
    return $false
}

# #1918: wait (bounded) for an owned Access to exit on its own after Quit(2).
# Killing an Access that is still tearing down its COM session is the suspected
# cause of the combase.dll crashes (0xc0000005) of the NEXT instance. Only a live
# MSACCESS process counts as still running: a PID that is gone or now belongs to
# another program is reported as exited, so the caller never kills a reused PID.
# Returns $true when the owned Access exited within the window, $false otherwise.
function Wait-AccessPidExit {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][int]$AccessPid,
        [int]$TimeoutMs = 5000,
        [int]$PollMs = 100,
        # Testing seam: returns the process holding the PID, or $null. Default: Get-Process.
        [scriptblock]$ProcessLookup = { param([int]$AccessPid) Get-Process -Id $AccessPid -ErrorAction SilentlyContinue }
    )
    $elapsed = 0
    while ($true) {
        $process = $null
        try { $process = & $ProcessLookup $AccessPid } catch { $process = $null }
        if ($null -eq $process -or [string]$process.ProcessName -ne 'MSACCESS') { return $true }
        if ($elapsed -ge $TimeoutMs) { return $false }
        if ($PollMs -gt 0 -and $env:DYSFLOW_MOCK_COM -ne '1') { Start-Sleep -Milliseconds $PollMs }
        $elapsed += $PollMs
    }
}

# ---------------------------------------------------------------------------
# Lock-file path helper
# ---------------------------------------------------------------------------

# Return the lock-file path (.laccdb for .accdb, .ldb for .mdb) for a given
# Access database path, or $null when the extension is not recognised.
function Get-AccessLockFilePath {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][string]$AccessPath
    )

    $ext = [System.IO.Path]::GetExtension($AccessPath)
    if ([string]::Equals($ext, ".accdb", [System.StringComparison]::OrdinalIgnoreCase)) {
        return [System.IO.Path]::ChangeExtension($AccessPath, ".laccdb")
    }
    if ([string]::Equals($ext, ".mdb", [System.StringComparison]::OrdinalIgnoreCase)) {
        return [System.IO.Path]::ChangeExtension($AccessPath, ".ldb")
    }
    return $null
}

# ---------------------------------------------------------------------------
# ROT-based close helper
# ---------------------------------------------------------------------------

# Close ONLY the COM Access.Application instance that has the indicated database
# open, iterating the Running Object Table so that other Access instances are
# not affected.  All COM interaction is performed in C# (late-binding via
# reflection) to work around the opaque __ComObject type in PowerShell.
#
# If the ROT finds nothing, falls back to checking for an active lock file and
# logging diagnostic information about any MSACCESS.EXE processes found.
# INVARIANT: this function NEVER kills any process — it only closes the COM
# object via CloseCurrentDatabase/Quit.  Unattributed process cleanup is NOT
# performed here.
function Ensure-RotManagerType {
    [CmdletBinding()]
    Param()
    if ($IsWindows -eq $false) { return }
    if (-not ([System.Management.Automation.PSTypeName]"RotManager").Type) {
        Add-Type -TypeDefinition @"
using System;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Threading;

public class RotCloseResult {
    public bool Success;
    public string Error;
    public int ClosedCount;
}

public class RotManager {
    [DllImport("ole32.dll")]
    private static extern int GetRunningObjectTable(uint reserved, out IRunningObjectTable pprot);

    [DllImport("ole32.dll")]
    private static extern int CreateBindCtx(uint reserved, out IBindCtx ppbc);

    public static RotCloseResult RunBoundedSta(Func<Tuple<bool, int, string>> work, int timeoutMs) {
        Tuple<bool, int, string> workerTuple = null;
        Exception workerError = null;
        var thread = new Thread(() => {
            try {
                workerTuple = work();
            } catch (Exception ex) {
                workerError = ex;
            }
        });
        thread.IsBackground = true;
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        if (!thread.Join(timeoutMs)) {
            return new RotCloseResult {
                Success = false,
                Error = string.Format("ROT enumeration timed out after {0}ms", timeoutMs),
                ClosedCount = 0
            };
        }
        if (workerError != null) {
            return new RotCloseResult {
                Success = false,
                Error = workerError.Message,
                ClosedCount = 0
            };
        }
        if (workerTuple == null) {
            return new RotCloseResult { Success = false, Error = "ROT worker returned null" };
        }
        return new RotCloseResult {
            Success = workerTuple.Item1,
            ClosedCount = workerTuple.Item2,
            Error = workerTuple.Item3
        };
    }

    public static RotCloseResult CloseDatabaseIfOpen(string dbPath) {
        return CloseDatabaseIfOpen(dbPath, 5000);
    }

    public static RotCloseResult CloseDatabaseIfOpen(string dbPath, int timeoutMs) {
        return RunBoundedSta(() => {
            var core = CloseDatabaseIfOpenCore(dbPath);
            return Tuple.Create(core.Success, core.ClosedCount, core.Error);
        }, timeoutMs);
    }

    private static RotCloseResult CloseDatabaseIfOpenCore(string dbPath) {
        var result = new RotCloseResult { Success = true };
        IRunningObjectTable rot = null;
        IEnumMoniker enumMk = null;
        IBindCtx bindCtx = null;

        try {
            int hr = GetRunningObjectTable(0, out rot);
            if (hr != 0 || rot == null) { result.Error = "Could not obtain the ROT"; return result; }

            hr = CreateBindCtx(0, out bindCtx);
            if (hr != 0 || bindCtx == null) { result.Error = "Could not create BindCtx"; return result; }

            rot.EnumRunning(out enumMk);
            if (enumMk == null) { result.Error = "EnumRunning returned null"; return result; }

            enumMk.Reset();
            var monikers = new IMoniker[1];

            while (enumMk.Next(1, monikers, IntPtr.Zero) == 0) {
                if (monikers[0] == null) continue;
                object comObj = null;
                try {
                    string displayName = null;
                    try { monikers[0].GetDisplayName(bindCtx, null, out displayName); } catch { continue; }
                    if (string.IsNullOrEmpty(displayName) || !displayName.Contains("Access.Application")) continue;

                    try { rot.GetObject(monikers[0], out comObj); } catch { continue; }
                    if (comObj == null) continue;

                    // Use reflection (late-binding) — works on __ComObject without an interop assembly
                    object db = null;
                    string openDbName = null;
                    try {
                        db = comObj.GetType().InvokeMember("CurrentDb",
                            BindingFlags.InvokeMethod, null, comObj, null);
                        if (db != null) {
                            openDbName = (string)db.GetType().InvokeMember("Name",
                                BindingFlags.GetProperty, null, db, null);
                        }
                    } catch {
                        // No database open or corrupt instance — skip
                    } finally {
                        if (db != null) try { Marshal.ReleaseComObject(db); } catch { }
                    }

                    if (!string.IsNullOrEmpty(openDbName) &&
                        string.Equals(openDbName, dbPath, StringComparison.OrdinalIgnoreCase)) {
                        try {
                            comObj.GetType().InvokeMember("CloseCurrentDatabase",
                                BindingFlags.InvokeMethod, null, comObj, null);
                            try {
                                comObj.GetType().InvokeMember("Quit",
                                    BindingFlags.InvokeMethod, null, comObj, null);
                            } catch { }
                            result.ClosedCount++;
                        } catch { }
                    }
                } catch {
                    // This moniker is unusable — continue
                } finally {
                    if (comObj != null) try { Marshal.ReleaseComObject(comObj); } catch { }
                    try { Marshal.ReleaseComObject(monikers[0]); } catch { }
                    monikers[0] = null;
                }
            }
        } catch (Exception ex) {
            result.Success = false;
            result.Error = ex.Message;
        } finally {
            if (enumMk != null) try { Marshal.ReleaseComObject(enumMk); } catch { }
            if (bindCtx != null) try { Marshal.ReleaseComObject(bindCtx); } catch { }
            if (rot != null) try { Marshal.ReleaseComObject(rot); } catch { }
        }
        return result;
    }
}
"@
    }
}

function Close-TargetAccessDbIfOpen {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][string]$AccessPath,
        [scriptblock]$RotCloseInvoker = $null
    )

    $resolved = $null
    $rp = Resolve-Path -Path $AccessPath -ErrorAction SilentlyContinue
    if ($rp) { $resolved = $rp.Path }
    # Fallback: if Resolve-Path fails (OneDrive, long paths), use the raw path
    if (-not $resolved) {
        if (Test-Path -LiteralPath $AccessPath) { $resolved = $AccessPath }
        else {
            Write-Warning ("Close-TargetAccessDbIfOpen: could not resolve path: {0}" -f $AccessPath)
            return
        }
    }

    # Fast-path: if no .laccdb lock file exists AND an exclusive FileShare.None
    # read open succeeds, zero processes on the machine hold any file handle on
    # $resolved — so no Access.Application instance in the Windows ROT can have
    # $resolved open as CurrentDb(), avoiding cross-process STA COM RPC stalls
    # against unrelated concurrent MSACCESS.EXE sessions.
    $lockPath = Get-AccessLockFilePath -AccessPath $resolved
    $hasLockFile = [bool]($lockPath -and (Test-Path -LiteralPath $lockPath))
    $mayHaveOpenHandle = $hasLockFile
    if (-not $mayHaveOpenHandle) {
        $probeDbHandle = $null
        try {
            $probeDbHandle = [System.IO.File]::Open(
                $resolved,
                [System.IO.FileMode]::Open,
                [System.IO.FileAccess]::Read,
                [System.IO.FileShare]::None
            )
        } catch {
            $mayHaveOpenHandle = $true
        } finally {
            if ($probeDbHandle) { $probeDbHandle.Dispose() }
        }
    }

    $closedViaRot = $false
    $customInvokerBound = $PSBoundParameters.ContainsKey('RotCloseInvoker') -and ($null -ne $RotCloseInvoker)
    if ($mayHaveOpenHandle -and ($customInvokerBound -or ($env:DYSFLOW_MOCK_COM -ne '1' -and -not ($IsWindows -eq $false)))) {
        try {
            $result = if ($customInvokerBound) {
                & $RotCloseInvoker $resolved
            } else {
                Ensure-RotManagerType
                [RotManager]::CloseDatabaseIfOpen($resolved)
            }
            if ($result -and $result.ClosedCount -gt 0) {
                Write-Debug ("Close-TargetAccessDbIfOpen: closed {0} COM instance(s) for: {1}" -f $result.ClosedCount, $resolved)
                $closedViaRot = $true
            }
            if ($result -and $result.Error) {
                Write-Debug ("Close-TargetAccessDbIfOpen: ROT warning: {0}" -f $result.Error)
            }
        } catch { Write-Debug "Diagnostics: $_" }
    }

    # Fallback: if ROT closed nothing, check for an active lock file and log diagnostics
    if (-not $closedViaRot) {
        $lockPath = Get-AccessLockFilePath -AccessPath $resolved
        if ($lockPath -and (Test-Path -LiteralPath $lockPath)) {
            # Issue #844: probe live-handle ownership via FileShare.None.
            # A successful exclusive open proves no live handle holds the .laccdb
            # (any Access process, SMB lease, or AV scanner would have caused
            # a sharing-violation exception). In that case the lock is stale
            # (a prior session crashed without releasing it) — clean it up
            # silently and emit a machine-readable advisory via Write-Status.
            # A sharing-violation (IOException / UnauthorizedAccessException)
            # proves a live handle exists; fall through to the existing
            # blocking behavior and emit LIVE_PROCESS_HOLDS_LACCDB alongside
            # the existing warning so consumers can attribute the lock to a
            # specific PID without parsing the warning text.
            $handle = $null
            try {
                $handle = [System.IO.File]::Open(
                    $lockPath,
                    [System.IO.FileMode]::Open,
                    [System.IO.FileAccess]::Read,
                    [System.IO.FileShare]::None
                )
                # Probe succeeded: no live handle holds the .laccdb — it is stale.
                $handle.Dispose()
                $handle = $null
                Remove-Item -LiteralPath $lockPath -Force -ErrorAction Stop
                Write-Status ("LACCDB_STALE_DETECTED: removed stale lock {0}" -f $lockPath)
                return $true
            } catch [System.IO.IOException], [System.UnauthorizedAccessException] {
                # Sharing violation: a live handle holds the .laccdb. Dispose
                # the probe handle (if it was opened before the exception) and
                # fall through to the existing blocking + diagnostic behavior.
                if ($handle) { $handle.Dispose(); $handle = $null }
                Write-Warning ("Close-TargetAccessDbIfOpen: active lock detected: {0}" -f $lockPath)

                # Search MSACCESS.EXE by CommandLine for diagnostic purposes only.  A path match
                # does NOT prove ownership — another session/agent may be using the same database.
                # In that case we report and block; we never kill any unattributed process.
                # Get-CimInstance can deadlock if there are zombie processes stuck on network I/O
                # (e.g. unreachable UNC share); use the bounded helper that wraps the call in a Job.
                $cimProcs = @(Get-MsAccessProcessesBounded)

                if ($cimProcs.Count -gt 0) {
                    $matchingPids = [System.Collections.Generic.List[int]]::new()
                    foreach ($cim in $cimProcs) {
                        if ($cim.CommandLine -and $cim.CommandLine -match [regex]::Escape($resolved)) {
                            $matchingPids.Add([int]$cim.ProcessId)
                        }
                    }
                    if ($matchingPids.Count -gt 0) {
                        Write-Warning ("Close-TargetAccessDbIfOpen: unattributed MSACCESS blocking '{0}' (PIDs: {1}); no process will be closed without an owned OperationId/PID." -f $resolved, ($matchingPids -join ', '))
                        # Issue #844: machine-readable advisory carrying the attributed PID(s)
                        # so consumers do not have to parse the warning text. One advisory per PID.
                        # Use $livePid (NOT $pid) because $PID is a read-only built-in.
                        foreach ($livePid in $matchingPids) {
                            Write-Status ("LIVE_PROCESS_HOLDS_LACCDB: pid={0}" -f $livePid)
                        }
                    } else {
                        Write-Debug ("Close-TargetAccessDbIfOpen: no MSACCESS contains '{0}' in CommandLine. Active PIDs: {1}" -f $resolved, (($cimProcs | ForEach-Object { $_.ProcessId }) -join ', '))
                    }
                } else {
                    Write-Warning "Close-TargetAccessDbIfOpen: could not enumerate MSACCESS by CommandLine; no unattributed process will be closed."
                }
            } finally {
                if ($handle) { $handle.Dispose() }
            }
        }
    }
}

# #1912 - Access opens a database shared even when another process already
# holds it; VBA edits then succeed in memory but every save fails with "You do
# not have exclusive access" and the change is silently lost on close.
# A lock holder (Access or DAO) has the .accdb open WITH WRITE ACCESS. Probe by
# opening it ReadWrite while denying others write (FileShare.Read): only a
# handle that writes, or that refuses to share writing, makes that fail. A
# reader that shares the file (antivirus, indexer, backup, a copy) does not,
# and a leftover .laccdb never blocks (#844). Only a Win32 sharing violation
# (32) or lock violation (33) that survives a short retry counts as a lock;
# any other error is left to the normal Access open to report.
# Must run before dysflow opens its own session, so it never sees itself.
function Test-AccessDatabaseExclusiveAvailable {
    [CmdletBinding()]
    [OutputType([bool])]
    Param(
        [Parameter(Mandatory = $true)][string]$AccessPath,
        [int]$Attempts = 3,
        [int]$RetryDelayMilliseconds = 200
    )
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        $handle = $null
        try {
            $handle = [System.IO.File]::Open($AccessPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read)
            return $true
        } catch {
            $exception = $_.Exception
            while ($exception -and -not ($exception -is [System.IO.IOException]) -and $exception.InnerException) {
                $exception = $exception.InnerException
            }
            $win32 = if ($exception -is [System.IO.IOException]) { $exception.HResult -band 0xFFFF } else { 0 }
            if ($win32 -ne 32 -and $win32 -ne 33) { return $true }
        } finally {
            if ($handle) { $handle.Dispose() }
        }
        if ($attempt -lt $Attempts) { Start-Sleep -Milliseconds $RetryDelayMilliseconds }
    }
    return $false
}

# ---------------------------------------------------------------------------
# Canonical Access COM open/close — single entry and exit point for all paths
# that spawn Access.Application (used by dysflow-access-runner.ps1 and
# dysflow-vba-manager.ps1).  DAO in-process paths (New-DaoDbEngine) do NOT
# go through here — they do not spawn MSACCESS.EXE.
# ---------------------------------------------------------------------------

# #1917: true when the error record (or any exception it wraps) carries the given HRESULT.
# A COM failure surfaces HResult as a SIGNED Int32, so both sides are compared in their
# unsigned form. The mask needs the L suffix: a bare 0xFFFFFFFF is Int32 -1.
function Test-ComHResult {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)]$ErrorRecord,
        [Parameter(Mandatory = $true)][int64]$HResult
    )
    $expected = $HResult -band 0xFFFFFFFFL
    $exception = if ($ErrorRecord -is [System.Exception]) { $ErrorRecord } else { $ErrorRecord.Exception }
    $depth = 0
    while ($null -ne $exception -and $depth -lt 8) {
        if ((([int64]$exception.HResult) -band 0xFFFFFFFFL) -eq $expected) { return $true }
        $exception = $exception.InnerException
        $depth++
    }
    return $false
}

# #1917: true while the process with this id is running. Read-only; it never signals the
# process. -ProcessProbeAction is an injectable seam returning the process or $null.
function Test-AccessProcessAlive {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][int]$AccessPid,
        [scriptblock]$ProcessProbeAction = { param([int]$ProbePid) Get-Process -Id $ProbePid -ErrorAction SilentlyContinue }
    )
    $process = $null
    try { $process = & $ProcessProbeAction $AccessPid } catch { $process = $null }
    if ($null -eq $process) { return $false }
    try { if ($process.PSObject.Properties['HasExited'] -and $process.HasExited) { return $false } } catch { Write-Debug "Test-AccessProcessAlive: $_" }
    return $true
}

# #1917: wait, bounded and read-only, until no MSACCESS process exists beyond the pre-open
# snapshot. Returns $true when the table settled, $false when the bound expired first.
function Wait-AccessInstancesBeyondSnapshotExit {
    [CmdletBinding()]
    Param(
        [object[]]$PreOpenPids = @(),
        [int]$TimeoutMs = 5000,
        [int]$PollMs = 250,
        [Parameter(Mandatory = $true)][scriptblock]$WmiSnapshotAction
    )
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $extra = @(@(& $WmiSnapshotAction) | Where-Object { $_.ProcessId -notin $PreOpenPids })
        if ($extra.Count -eq 0) { return $true }
        if ($watch.ElapsedMilliseconds -ge $TimeoutMs) { return $false }
        Start-Sleep -Milliseconds ([Math]::Max(1, $PollMs))
    }
}

<#
.SYNOPSIS
    Spawn Access.Application and capture the owned PID via a 3-layer ladder.

.DESCRIPTION
    Layer 1: hWndAccessApp() right after the spawn, before anything else can throw.
    Layer 2: hWndAccessApp() retry after OpenCurrentDatabase (if layer 1 empty).
    hWndAccessApp is a METHOD on the real COM object. The default -HwndToPidAction accepts
    the resolved PID only when that process is MSACCESS (Resolve-AccessPidFromHwnd).
    Layer 3: bounded WMI diff of pre/post MSACCESS processes (only if layers 1+2 empty;
             if >1 new processes appear the diff is ambiguous → OwnedPid=$null, never guesses).

    A stronger layer's result is never overwritten by a weaker one.

    Any throw after a successful spawn and before the session is returned (AutomationSecurity,
    headless assignment, OpenCurrentDatabase) restores AutomationSecurity, quits Access,
    releases the COM object and, when a PID was attributed, waits for it to exit and then
    kills that PID only. The original error is rethrown unchanged.

    If -SetAutomationSecurityLow is $true (default), AutomationSecurity is set to 1
    (msoAutomationSecurityLow) and the original value is captured for restoration in
    Close-CanonicalAccess.

    If -OpenDatabase is $false, OpenCurrentDatabase is skipped (used for direct-target
    query operations that spawn COM but don't need to open a specific database).

    Injectable seams (for testing):
    -ComSpawnAction      — creates and returns the COM object (default: New-Object -ComObject Access.Application)
    -HwndToPidAction     — resolves an hWnd to a PID (default: Resolve-AccessPidFromHwnd)
    -WmiSnapshotAction   — returns the current list of MSACCESS processes (default: Get-MsAccessProcessesBounded)
    -SpawnRetryTimeoutMs — bound of the wait before the single 0x80080005 launch retry (default: 5000)
    -SpawnRetryPollMs    — poll interval of that wait (default: 250)

    #1917: a launch that fails with 0x80080005 (CO_E_SERVER_EXEC_FAILURE) right after an
    Access crash is retried EXACTLY ONCE, after waiting (bounded, read-only) until no
    MSACCESS process exists beyond the pre-open snapshot. Any other launch error is rethrown
    unchanged. When the retry fails too, the FIRST error is rethrown with the retry noted.

    These seams are intended for testing only.  Production callers omit them and receive the defaults.

.OUTPUTS
    PSCustomObject { AccessApplication, OwnedPid([int]|$null), OriginalAutomationSecurity([int]), PidAttributed([bool]) }
#>
function Open-CanonicalAccess {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][string]$DbPath,
        [string]$Password = "",
        # When $true (default), OpenCurrentDatabase is called after spawning the COM object.
        # Set to $false for direct-target query operations (isDirectTargetQuery) that spawn
        # Access.Application but don't need to open a specific .accdb/.mdb.
        [bool]$OpenDatabase = $true,
        # When $true (default), AutomationSecurity is set to 1 (Low) before opening, and the
        # original value is saved in the Session so Close-CanonicalAccess can restore it.
        [bool]$SetAutomationSecurityLow = $true,
        # --- Injectable seams (testing only; production callers omit these) ---
        # Spawns the COM object.  Default: New-Object -ComObject Access.Application
        [scriptblock]$ComSpawnAction    = {
            if ($env:DYSFLOW_MOCK_COM -eq '1') { return Get-MockAccessApplication }
            Assert-DysflowPesterGuard -Operation "real Access.Application creation" -Remedy "inject -ComSpawnAction or set DYSFLOW_MOCK_COM=1"
            New-Object -ComObject "Access.Application"
        },
        # Resolves an hWnd ([IntPtr]) to an MSACCESS PID ([int]), 0 otherwise.  Default: Resolve-AccessPidFromHwnd
        [scriptblock]$HwndToPidAction   = { param([IntPtr]$Hwnd) Resolve-AccessPidFromHwnd -Hwnd $Hwnd },
        # Returns the current list of MSACCESS processes.  Default: Get-MsAccessProcessesBounded
        [scriptblock]$WmiSnapshotAction = { Get-MsAccessProcessesBounded },
        # #1917: bound and poll interval of the wait before the single 0x80080005 retry.
        [int]$SpawnRetryTimeoutMs = 5000,
        [int]$SpawnRetryPollMs    = 250,
        # #1911: receives the owned PID as soon as it is known before OpenCurrentDatabase,
        # which can block on a modal dialog until the run is killed. The caller records it
        # so the PID of an Access that never finished opening is still attributable.
        # Signature: { param([int]$AccessPid) }
        [scriptblock]$OwnedPidAction = $null
    )

    # --- layer 3 pre-open snapshot (only used if layers 1+2 both fail) ----
    $preOpenProcs = @(& $WmiSnapshotAction)
    $preOpenPids  = @($preOpenProcs | ForEach-Object { $_.ProcessId })

    # --- spawn the COM object (#1917: one retry on 0x80080005) ------------
    $access = $null
    try {
        $access = & $ComSpawnAction
    } catch {
        $spawnError = $_
        if (-not (Test-ComHResult -ErrorRecord $spawnError -HResult 0x80080005L)) { throw }

        # The previous instance is still exiting after a crash. Only READ the process table;
        # nothing is ever killed here.
        $settled = Wait-AccessInstancesBeyondSnapshotExit -PreOpenPids $preOpenPids `
            -TimeoutMs $SpawnRetryTimeoutMs -PollMs $SpawnRetryPollMs -WmiSnapshotAction $WmiSnapshotAction
        Write-Debug "Open-CanonicalAccess: launch failed with 0x80080005; retrying once (previous instance exited: $settled)."

        try {
            $access = & $ComSpawnAction
        } catch {
            Write-Debug "Open-CanonicalAccess: launch retry failed: $_"
            $note = " [dysflow #1917: the launch was retried once after 0x80080005" +
                $(if ($settled) { ", once the previous Access instance had exited" } else { ", after a ${SpawnRetryTimeoutMs} ms wait for the previous Access instance to exit" }) +
                "; the retry failed too. This is the error of the first attempt.]"
            $first = $spawnError.Exception
            $exception = [System.Runtime.InteropServices.COMException]::new($first.Message + $note, [int]$first.HResult)
            if (-not ($first -is [System.Runtime.InteropServices.COMException])) {
                $exception = [System.Runtime.InteropServices.COMException]::new($first.Message + $note, -2146959355)
            }
            $PSCmdlet.ThrowTerminatingError([System.Management.Automation.ErrorRecord]::new(
                $exception, "DYSFLOW_ACCESS_LAUNCH_FAILED", [System.Management.Automation.ErrorCategory]::ResourceUnavailable, $DbPath))
        }
    }

    # Everything below runs on a live Access. Any throw before the session is returned
    # (AutomationSecurity, headless assignment, OpenCurrentDatabase) leaves the caller
    # without a handle to close, so the finally block quits it and stops the attributed
    # PID. It is a finally, not a catch: $PSCmdlet.ThrowTerminatingError is not caught by
    # this function's own catch, and the original error must reach the caller unchanged.
    $ownedPid = $null
    $originalAutomationSecurity = $null
    $sessionReturned = $false
    try {
        # --- layer 1: hWnd right after the spawn ---------------------------
        # Resolved first, so the cleanup below can stop this Access if a later step throws.
        $hwnd1 = Get-AccessApplicationHwnd -AccessApplication $access
        if ($hwnd1 -ne [IntPtr]::Zero) {
            $pid1 = 0
            try { $pid1 = [int](& $HwndToPidAction $hwnd1) } catch { Write-Debug "Open-CanonicalAccess: HwndToPidAction threw: $_" }
            if ($pid1 -gt 0) { $ownedPid = $pid1 }
        }
        if ($null -ne $ownedPid -and $null -ne $OwnedPidAction) {
            try { & $OwnedPidAction $ownedPid } catch { Write-Debug "Open-CanonicalAccess: OwnedPidAction threw: $_" }
        }

        # --- capture OriginalAutomationSecurity and optionally set to Low -----
        $originalAutomationSecurity = [int]$access.AutomationSecurity
        if ($SetAutomationSecurityLow) {
            $access.AutomationSecurity = 1  # msoAutomationSecurityLow
        }

        # #730 — force headless BEFORE any OpenCurrentDatabase call so the splash /
        # window never paints. Surface a typed DYSFLOW_HEADLESS_LAUNCH_FAILED error
        # when the COM assignment fails so a silent regression does not regress to
        # "MSACCESS window appeared on the operator's desktop".
        try {
            $access.UserControl = $false
            $access.Visible     = $false
        } catch {
            throw "DYSFLOW_HEADLESS_LAUNCH_FAILED: cannot force Access.Application to headless (Visible/UserControl assignment failed); original error: $_"
        }

        # --- open database (unless caller skips it) ---------------------------
        if ($OpenDatabase) {
            $openError = $null
            try {
                $access.OpenCurrentDatabase($DbPath, $false, $Password)
            } catch {
                $openError = $_
            }
            if ($null -ne $openError) {
                Write-Debug "Open-CanonicalAccess: OpenCurrentDatabase failed: $openError"
                $message = "OpenCurrentDatabase failed for '$DbPath': $($openError.Exception.Message)"
                $exception = [System.InvalidOperationException]::new($message, $openError.Exception)
                $errorRecord = [System.Management.Automation.ErrorRecord]::new(
                    $exception,
                    "DYSFLOW_OPEN_CURRENT_DATABASE_FAILED",
                    [System.Management.Automation.ErrorCategory]::OpenError,
                    $DbPath
                )
                $PSCmdlet.ThrowTerminatingError($errorRecord)
            }

            # --- layer 2: hWnd retry after open (only if layer 1 was empty) ----
            if ($null -eq $ownedPid) {
                $hwnd2 = Get-AccessApplicationHwnd -AccessApplication $access
                if ($hwnd2 -ne [IntPtr]::Zero) {
                    $pid2 = 0
                    try { $pid2 = [int](& $HwndToPidAction $hwnd2) } catch { Write-Debug "Open-CanonicalAccess: HwndToPidAction threw: $_" }
                    if ($pid2 -gt 0) { $ownedPid = $pid2 }
                }
            }
        }

        # --- layer 3: bounded WMI diff (only if layers 1+2 both empty) -------
        if ($null -eq $ownedPid) {
            $postOpenProcs = @(& $WmiSnapshotAction)
            $newPids = @($postOpenProcs |
                Where-Object { $_.ProcessId -notin $preOpenPids } |
                Select-Object -ExpandProperty ProcessId)

            if ($newPids.Count -eq 1) {
                $ownedPid = $newPids[0]
            } elseif ($newPids.Count -gt 1) {
                # Ambiguous: >1 new processes appeared — do not guess.
                Write-Warning ("Open-CanonicalAccess: diff found {0} new MSACCESS processes; attribution ambiguous. OwnedPid=$null." -f $newPids.Count)
            }
            # Count -eq 0: no new processes found, OwnedPid stays $null.
        }

        $pidAttributed = ($null -ne $ownedPid)

        # DatabaseOpened (issue #571): true when the function reached a successful
        # OpenCurrentDatabase. false when -OpenDatabase:$false was used. A failed
        # open never reaches this return — it throws DYSFLOW_OPEN_CURRENT_DATABASE_FAILED.
        # Callers use this flag to distinguish "COM app spawned" from "DB opened".
        $databaseOpened = [bool]$OpenDatabase

        $session = [PSCustomObject]@{
            AccessApplication          = $access
            OwnedPid                   = $ownedPid
            OriginalAutomationSecurity = $originalAutomationSecurity
            PidAttributed              = $pidAttributed
            DatabaseOpened             = $databaseOpened
        }
        $sessionReturned = $true
        return $session
    } finally {
        if (-not $sessionReturned) {
            Stop-CanonicalAccessAfterFailedOpen -AccessApplication $access -OwnedPid $ownedPid `
                -OriginalAutomationSecurity $originalAutomationSecurity -RestoreAutomationSecurity $SetAutomationSecurityLow
        }
    }
}

# Tear down an Access that Open-CanonicalAccess spawned but could not hand to its caller.
# Best effort throughout: it runs while the original error is propagating and must never
# replace it. An attributed PID gets the same treatment as in Close-CanonicalAccess: a
# bounded wait for its own exit after Quit(2), then a kill of that PID only.
function Stop-CanonicalAccessAfterFailedOpen {
    [CmdletBinding()]
    Param(
        $AccessApplication,
        $OwnedPid,
        $OriginalAutomationSecurity,
        [bool]$RestoreAutomationSecurity = $true
    )

    try {
        if ($RestoreAutomationSecurity -and $null -ne $OriginalAutomationSecurity) {
            $AccessApplication.AutomationSecurity = $OriginalAutomationSecurity
        }
    } catch { Write-Debug "Open-CanonicalAccess: AutomationSecurity restore after failed open threw: $_" }

    Write-ComCloseTrace -Step "OpenFailedQuit" -OwnedPid $OwnedPid
    try { $AccessApplication.Quit(2) } catch { Write-Debug "Open-CanonicalAccess: Quit after failed open threw: $_" }
    try {
        if ($null -ne $AccessApplication -and $env:DYSFLOW_MOCK_COM -ne '1') {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($AccessApplication)
        }
    } catch { Write-Debug "Open-CanonicalAccess: FinalReleaseComObject after failed open threw: $_" }
    try {
        [System.GC]::Collect()
        [System.GC]::WaitForPendingFinalizers()
    } catch { Write-Debug "Open-CanonicalAccess: GC after failed open threw: $_" }

    if ($null -eq $OwnedPid) { return }
    $exited = $false
    try { $exited = [bool](Wait-AccessPidExit -AccessPid $OwnedPid -TimeoutMs 5000) } catch { Write-Debug "Open-CanonicalAccess: exit wait after failed open threw: $_" }
    if ($exited) { return }
    Write-ComCloseTrace -Step "OpenFailedKillOwnedPid" -OwnedPid $OwnedPid
    try { $null = Stop-AccessPidAndWait -AccessPid $OwnedPid -TimeoutMs 20000 } catch { Write-Debug "Open-CanonicalAccess: kill after failed open threw: $_" }
}

<#
.SYNOPSIS
    Tear down an Access.Application session opened by Open-CanonicalAccess.

.DESCRIPTION
    Fixed COM teardown sequence:
        1. Release any secondary COM references held by the caller (not done here —
           each caller is responsible for its own secondary objects before calling Close).
        2. CloseCurrentDatabase (if a database was opened).
        3. Quit.
        4. [Runtime.InteropServices.Marshal]::FinalReleaseComObject.
        5. [GC]::Collect + WaitForPendingFinalizers (BEFORE kill so RCWs are released).

    Then kill logic:
        - If Session.OwnedPid != $null → Stop-AccessPidAndWait (synchronous; includes
          taskkill last-resort from Slice 2).
        - If Session.OwnedPid == $null → NEVER kill by path/name/CommandLine.
          Emits a WARN, calls -RotCloseAction if provided, verifies the lock file.
          UnattributedKilled is ALWAYS $false (invariant).

    AutomationSecurity is always restored to Session.OriginalAutomationSecurity before
    returning (even if Quit throws).

    Injectable seams (for testing):
    -KillPidAction   — kills the owned PID and returns bool (default: Stop-AccessPidAndWait)
    -ExitWaitAction  — waits for the owned PID to exit on its own after Quit (default: Wait-AccessPidExit, 5 s);
                       skipped when -KillPidAction is injected without it
    -LockFileAction  — checks whether the lock file exists (default: Test-Path)

.PARAMETER Session
    The PSCustomObject returned by Open-CanonicalAccess.

.PARAMETER DbPath
    Path to the .accdb / .mdb that was opened (used for lock-file verification in the
    null-PID fallback path).

.PARAMETER RotCloseAction
    Optional scriptblock injected by the caller to perform a ROT-based close when OwnedPid
    is $null (e.g. Close-TargetAccessDbIfOpen in vba-manager).  Signature: { param($DbPath) }.
    If not provided, the fallback only emits a WARN and checks the lock file.

.OUTPUTS
    PSCustomObject { OwnedPidKilled([bool]), PidWasAttributed([bool]), UnattributedKilled([bool]=always $false),
                     QuitFailed([bool]), QuitErrorCode([string]), QuitErrorMessage([string]), QuitFailureTolerated([bool]) }
#>
function Get-NullPidCloseNotice {
    # Human/agent-facing notice for the null-PID close path. Worded so the SAFE
    # invariant is unambiguous: this operation owns no Access PID, so dysflow
    # kills NOTHING here, and only closes this database's own COM handle. A
    # consuming agent must NOT read this as a risky fallback — it cannot affect
    # other Access instances, other dysflow operations, or other .accdb files.
    # (A vaguely-worded earlier notice — "Running ROT/lock fallback only" — was
    # mis-read by a consuming agent as an unsafe multi-instance process kill.)
    return "INFO: Close-CanonicalAccess: this operation owns no Access PID, so dysflow kills nothing here " +
        "(it never terminates Access by path, name, or CommandLine). Closing only this database's own COM " +
        "handle via the Running Object Table; other Access instances and other dysflow operations are unaffected."
}

# #1918: optional shutdown trace. Active only when DYSFLOW_TRACE_COM_CLOSE names a file;
# it records step order and the owned PID, and never changes what the teardown does.
function Write-ComCloseTrace {
    [CmdletBinding()]
    Param([string]$Step, $OwnedPid)
    $tracePath = $env:DYSFLOW_TRACE_COM_CLOSE
    if ([string]::IsNullOrEmpty($tracePath)) { return }
    try {
        $line = "{0} pid={1} step={2}" -f [DateTime]::UtcNow.ToString("o"), $OwnedPid, $Step
        Add-Content -LiteralPath $tracePath -Value $line -Encoding utf8
    } catch { Write-Debug "Write-ComCloseTrace: $_" }
}

function Close-CanonicalAccess {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][PSCustomObject]$Session,
        [string]$DbPath = "",
        # Optional ROT-based close action for the null-PID fallback path.
        # Signature: { param($DbPath) }
        [scriptblock]$RotCloseAction = $null,
        # --- Injectable seams (testing only; production callers omit these) ---
        # Kills the owned PID and returns $true/$false.  Default: Stop-AccessPidAndWait
        [scriptblock]$KillPidAction  = { param([int]$AccessPid) Stop-AccessPidAndWait -AccessPid $AccessPid -TimeoutMs 20000 },
        # #1918: waits for the owned PID to exit on its own; returns $true when it did.  Default: Wait-AccessPidExit
        [scriptblock]$ExitWaitAction = { param([int]$AccessPid, [int]$TimeoutMs) Wait-AccessPidExit -AccessPid $AccessPid -TimeoutMs $TimeoutMs },
        # Checks whether a path exists (for lock-file verification).  Default: Test-Path
        [scriptblock]$LockFileAction = { param([string]$LockPath) Test-Path -LiteralPath $LockPath -ErrorAction SilentlyContinue },
        # Bounded timeout (ms) for synchronous COM close calls (CloseCurrentDatabase + AutomationSecurity + Quit).
        # If MSACCESS.EXE wedges its STA DCOM channel during teardown, the watchdog terminates only OwnedPid
        # so the caller unblocks immediately with 0x800706BA instead of hanging until outer process timeout.
        [int]$CloseComTimeoutMs = 15000,
        # Injectable watchdog kill seam (testing only; production terminates OwnedPid when it is MSACCESS).
        [scriptblock]$WatchdogKillAction = $null
    )

    $access        = $Session.AccessApplication
    $ownedPid      = $Session.OwnedPid
    $pidAttributed = $Session.PidAttributed

    $ownedPidKilled = $false

    # #1917: a failed Quit is reported, never thrown (this runs inside the caller's finally).
    # EditSaved is optional on the session; absent means the edit was not saved.
    $editSaved = $false
    if ($Session.PSObject.Properties['EditSaved']) { $editSaved = [bool]$Session.EditSaved }
    $quitFailed           = $false
    $quitErrorCode        = $null
    $quitErrorMessage     = $null
    $quitFailureTolerated = $false

    # #1918: "Begin" marks the moment the teardown entered. Without it, a missing
    # "CloseCurrentDatabase" line is ambiguous: the step was never reached, or the
    # teardown hung before it could be recorded.
    Write-ComCloseTrace -Step "Begin" -OwnedPid $ownedPid

    $watchdogCancel = $null
    $watchdogPs     = $null
    $watchdogAsync  = $null
    $watchdogState  = [hashtable]::Synchronized(@{ Fired = $false; Killed = $false; Disarmed = $false })
    $isRealComObj   = ($null -ne $access) -and ($env:DYSFLOW_MOCK_COM -ne '1') -and [System.Runtime.InteropServices.Marshal]::IsComObject($access)
    if ($CloseComTimeoutMs -gt 0 -and $null -ne $ownedPid -and ($isRealComObj -or $null -ne $WatchdogKillAction)) {
        try {
            $watchdogCancel = [System.Threading.ManualResetEventSlim]::new($false)
            $watchdogPs = [powershell]::Create()
            [void]$watchdogPs.AddScript({
                param($CancelEvent, [int]$TimeoutMs, [int]$TargetPid, $State, $CustomAction)
                try {
                    if (-not $CancelEvent.Wait($TimeoutMs) -and -not $State.Disarmed) {
                        $State.Fired = $true
                        if ($null -ne $CustomAction) {
                            try { $State.Killed = [bool](& $CustomAction $TargetPid) } catch { $State.Killed = $false }
                        } else {
                            try {
                                $proc = [System.Diagnostics.Process]::GetProcessById($TargetPid)
                                if ($null -ne $proc -and $proc.ProcessName -match '^MSACCESS') {
                                    $proc.Kill()
                                    $State.Killed = $true
                                }
                            } catch { $State.Killed = $false }
                        }
                    }
                } catch {}
            }).AddArgument($watchdogCancel).AddArgument($CloseComTimeoutMs).AddArgument([int]$ownedPid).AddArgument($watchdogState).AddArgument($WatchdogKillAction)
            $watchdogAsync = $watchdogPs.BeginInvoke()
        } catch {
            Write-Debug "Close-CanonicalAccess: watchdog setup skipped: $_"
        }
    }

    try {
        # Step 2: close the database (ignore if no db was opened or already closed)
        Write-ComCloseTrace -Step "CloseCurrentDatabase" -OwnedPid $ownedPid
        try { $access.CloseCurrentDatabase() } catch { Write-Debug "Close-CanonicalAccess: CloseCurrentDatabase threw: $_" }

        # Restore AutomationSecurity BEFORE Quit(2) — sending an out-of-process IDispatch setter
        # after Quit(2) races COM apartment teardown in combase.dll (0xc0000005 / RPC deadlock).
        try {
            if ($null -ne $access -and $null -ne $Session.OriginalAutomationSecurity) {
                $access.AutomationSecurity = $Session.OriginalAutomationSecurity
            }
        } catch { Write-Debug "Close-CanonicalAccess: AutomationSecurity restore threw: $_" }

        # Step 3: quit the application
        Write-ComCloseTrace -Step "Quit" -OwnedPid $ownedPid
        try {
            $access.Quit(2)
        } catch {
            Write-Debug "Close-CanonicalAccess: Quit threw: $_"
            $quitFailed = $true
            $comException = $_.Exception
            while ($null -ne $comException -and -not ($comException -is [System.Runtime.InteropServices.COMException])) {
                $comException = $comException.InnerException
            }
            if ($null -eq $comException) { $comException = $_.Exception }
            $quitErrorCode    = "0x{0:X8}" -f (([int64]$comException.HResult) -band 0xFFFFFFFFL)
            $quitErrorMessage = [string]$comException.Message
            # 0x800706BA after a saved edit (or after the close watchdog terminated a wedged Quit
            # once the edit/output was already persisted): Access is gone and output is safe.
            $quitFailureTolerated = $editSaved -and (
                (Test-ComHResult -ErrorRecord $_ -HResult 0x800706BAL) -or [bool]$watchdogState.Fired
            )
        }
    } finally {
        $watchdogState.Disarmed = $true
        if ($null -ne $watchdogCancel) {
            try { $watchdogCancel.Set() } catch {}
        }
        if ($null -ne $watchdogPs) {
            try {
                if ($null -ne $watchdogAsync) { [void]$watchdogPs.EndInvoke($watchdogAsync) }
            } catch {}
            try { $watchdogPs.Dispose() } catch {}
        }
        if ($null -ne $watchdogCancel) {
            try { $watchdogCancel.Dispose() } catch {}
        }
        if ([bool]$watchdogState.Killed) {
            $ownedPidKilled = $true
        }

        # Step 4: release the COM callable wrapper
        try {
            if ($null -ne $access -and $env:DYSFLOW_MOCK_COM -ne '1') {
                Write-ComCloseTrace -Step "FinalReleaseComObject" -OwnedPid $ownedPid
                [System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($access) | Out-Null
            }
        } catch { Write-Debug "Close-CanonicalAccess: FinalReleaseComObject threw: $_" }

        # Step 5: GC BEFORE kill — release RCWs so Quit can complete and file handles free
        try {
            Write-ComCloseTrace -Step "GC" -OwnedPid $ownedPid
            [GC]::Collect()
            [GC]::WaitForPendingFinalizers()
        } catch { Write-Debug "Close-CanonicalAccess: GC threw: $_" }

        # --- Kill logic ---------------------------------------------------
        if ($null -ne $ownedPid) {
            # #1918: give Access up to 5 s to finish its own COM teardown after Quit(2)
            # before force-killing it. An Access that exits on its own is not killed.
            # A caller that injects its own KillPidAction without an ExitWaitAction owns the
            # whole termination policy (test seams); production binds neither and always waits.
            $waitForExit = -not ($PSBoundParameters.ContainsKey('KillPidAction') -and -not $PSBoundParameters.ContainsKey('ExitWaitAction'))
            $exited = $false
            if ($waitForExit) {
                Write-ComCloseTrace -Step "WaitOwnedPidExit" -OwnedPid $ownedPid
                try { $exited = [bool](& $ExitWaitAction $ownedPid 5000) } catch { Write-Debug "Close-CanonicalAccess: ExitWaitAction threw: $_" }
            }
            if ($exited) {
                Write-ComCloseTrace -Step "OwnedPidExited" -OwnedPid $ownedPid
                $ownedPidKilled = $true
            } else {
                # Owned PID: kill synchronously (Stop-AccessPidAndWait has taskkill last-resort).
                Write-ComCloseTrace -Step "KillOwnedPid" -OwnedPid $ownedPid
                $killed = & $KillPidAction $ownedPid
                $ownedPidKilled = [bool]$killed
            }
        } else {
            # No attributed PID: NEVER kill by path/name/CommandLine.
            # UnattributedKilled is an INVARIANT $false.
            [Console]::Error.WriteLine((Get-NullPidCloseNotice))

            # Optional ROT close injected by the caller
            if ($null -ne $RotCloseAction -and $DbPath) {
                try { $null = & $RotCloseAction $DbPath } catch { Write-Debug "Close-CanonicalAccess: RotCloseAction threw: $_" }
            }

            # Lock-file verification: report if .laccdb still exists
            if ($DbPath) {
                $lockPath = [System.IO.Path]::ChangeExtension($DbPath, ".laccdb")
                $lockExists = & $LockFileAction $lockPath
                if ($lockExists) {
                    Write-Warning ("Close-CanonicalAccess: lock file still present after null-PID close: {0}" -f $lockPath)
                }
            }
        }
    }

    return [PSCustomObject]@{
        OwnedPidKilled       = $ownedPidKilled
        PidWasAttributed     = $pidAttributed
        UnattributedKilled   = $false   # INVARIANT: never $true
        QuitFailed           = $quitFailed
        QuitErrorCode        = $quitErrorCode
        QuitErrorMessage     = $quitErrorMessage
        QuitFailureTolerated = $quitFailureTolerated
    }
}
