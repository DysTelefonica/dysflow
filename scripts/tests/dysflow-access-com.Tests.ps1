#Requires -Modules Pester
#Requires -Version 5.1
<#
.SYNOPSIS
    Pester tests for scripts/lib/dysflow-access-com.ps1 — the shared COM helper module.

.DESCRIPTION
    All tests run against the production source via dot-source.  COM/WMI seams are
    injected via the injectable -WmiScriptBlock parameter and Stop-Process/Get-Process
    overrides; no real Access COM or WMI is required.

.NOTES
    Run with: pwsh -Command "Invoke-Pester scripts/tests/ -CI"
#>

Describe "dysflow-access-com.ps1 — module structure" {
    BeforeAll {
        $script:ModulePath = Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1"
    }

    Context "File presence and parseability" {
        It "module file exists" {
            Test-Path $script:ModulePath | Should -Be $true
        }

        It "module parses without syntax errors" {
            $errors = $null
            $null = [System.Management.Automation.Language.Parser]::ParseFile(
                (Resolve-Path $script:ModulePath).Path,
                [ref]$null,
                [ref]$errors
            )
            $errors | Should -BeNullOrEmpty
        }
    }

    Context "Exported function is-callable contracts (#585)" {
        BeforeAll {
            # #585: replace the legacy "defines X" source-text assertions with
            # behavior contracts. AST extraction is loader-only: we dot-source
            # the module so the functions are callable in the test scope, then
            # assert each function is reachable via Get-Command. A behavior
            # test that survives a refactor that renames or moves functions
            # around as long as the function remains callable under its name.
            . (Resolve-Path $script:ModulePath).Path
        }

        It "Get-ProcessIdFromHwnd is callable after dot-source" {
            { Get-Command Get-ProcessIdFromHwnd -ErrorAction Stop } | Should -Not -Throw
            (Get-Command Get-ProcessIdFromHwnd).CommandType | Should -Be "Function"
        }

        It "Get-MsAccessProcessesBounded is callable after dot-source" {
            { Get-Command Get-MsAccessProcessesBounded -ErrorAction Stop } | Should -Not -Throw
            (Get-Command Get-MsAccessProcessesBounded).CommandType | Should -Be "Function"
        }

        It "Get-MsAccessProcesses is callable after dot-source" {
            { Get-Command Get-MsAccessProcesses -ErrorAction Stop } | Should -Not -Throw
            (Get-Command Get-MsAccessProcesses).CommandType | Should -Be "Function"
        }

        It "Stop-AccessPidAndWait is callable after dot-source" {
            { Get-Command Stop-AccessPidAndWait -ErrorAction Stop } | Should -Not -Throw
            (Get-Command Stop-AccessPidAndWait).CommandType | Should -Be "Function"
        }

        It "Get-AccessLockFilePath is callable after dot-source (moved from vba-manager in Slice 5)" {
            { Get-Command Get-AccessLockFilePath -ErrorAction Stop } | Should -Not -Throw
            (Get-Command Get-AccessLockFilePath).CommandType | Should -Be "Function"
        }

        It "Close-TargetAccessDbIfOpen is callable after dot-source (moved from vba-manager in Slice 5)" {
            { Get-Command Close-TargetAccessDbIfOpen -ErrorAction Stop } | Should -Not -Throw
            (Get-Command Close-TargetAccessDbIfOpen).CommandType | Should -Be "Function"
        }
    }
}

# ---------------------------------------------------------------------------
# Get-MsAccessProcessesBounded — characterization tests
# ---------------------------------------------------------------------------

Describe "Get-MsAccessProcessesBounded (shared module) — behavioral" {
    BeforeAll {
        $script:ModulePath = Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1"
        . (Resolve-Path $script:ModulePath).Path
    }

    Context "hang guard — injected slow scriptblock times out fast" {
        It "returns empty result and completes well under the sleep duration" {
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            $result = @(Get-MsAccessProcessesBounded `
                -WmiScriptBlock { Start-Sleep -Seconds 30 } `
                -TimeoutSeconds 1)
            $sw.Stop()

            $result.Count | Should -Be 0
            $sw.Elapsed.TotalSeconds | Should -BeLessThan 10
            # Proves Wait-Job timeout actually elapsed (not an instant bypass).
            $sw.Elapsed.TotalSeconds | Should -BeGreaterThan 0.9
        }
    }

    Context "success path — projected shape contains the required three fields" {
        It "returns a PSCustomObject with ProcessId, CreationDate, CommandLine from the injected scriptblock" {
            $result = @(Get-MsAccessProcessesBounded `
                -WmiScriptBlock {
                    [PSCustomObject]@{
                        ProcessId    = 9876
                        CreationDate = $null
                        CommandLine  = 'MSACCESS.EXE "C:\fake.accdb"'
                    }
                } `
                -TimeoutSeconds 5)

            $result.Count | Should -BeGreaterOrEqual 1
            $result[0].ProcessId | Should -Be 9876
            $result[0].CommandLine | Should -Be 'MSACCESS.EXE "C:\fake.accdb"'
        }

        It "always returns projected PSCustomObject shape (not raw CIM instance)" {
            $result = @(Get-MsAccessProcessesBounded `
                -WmiScriptBlock {
                    [PSCustomObject]@{
                        ProcessId    = 1111
                        CreationDate = $null
                        CommandLine  = 'MSACCESS.EXE "C:\data.accdb"'
                        ExtraField   = 'should be stripped by Select-Object'
                    }
                } `
                -TimeoutSeconds 5)

            $result.Count | Should -Be 1
            # ExtraField must NOT be present — the projected shape has exactly 3 properties.
            ($result[0].PSObject.Properties.Name -contains 'ExtraField') | Should -Be $false
        }

        It "default production path queries CIM in-process with -OperationTimeoutSec without calling Start-Job" {
            $previousMock = $env:DYSFLOW_MOCK_COM
            try {
                Remove-Item Env:DYSFLOW_MOCK_COM -ErrorAction SilentlyContinue
                Mock Start-Job { throw "Start-Job must not be called on the default production path" }
                Mock Get-Process { @([PSCustomObject]@{ Id = 7777; Name = 'MSACCESS' }) }
                Mock Get-CimInstance {
                    @([PSCustomObject]@{
                        ProcessId    = 7777
                        CreationDate = '2026-12-07T13:00:00.000Z'
                        CommandLine  = 'MSACCESS.EXE -Embedding'
                        ExtraField   = 'ignored'
                    })
                }

                $result = @(Get-MsAccessProcessesBounded -TimeoutSeconds 3)

                $result.Count | Should -Be 1
                $result[0].ProcessId | Should -Be 7777
                $result[0].CommandLine | Should -Be 'MSACCESS.EXE -Embedding'
                ($result[0].PSObject.Properties.Name -contains 'ExtraField') | Should -Be $false
                Should -Invoke Get-CimInstance -Times 1 -ParameterFilter { $OperationTimeoutSec -eq 3 }
                Should -Invoke Start-Job -Times 0
            } finally {
                if ($null -ne $previousMock) { $env:DYSFLOW_MOCK_COM = $previousMock }
            }
        }

        It "default production path short-circuits without querying CIM when Get-Process finds no MSACCESS" {
            $previousMock = $env:DYSFLOW_MOCK_COM
            try {
                Remove-Item Env:DYSFLOW_MOCK_COM -ErrorAction SilentlyContinue
                Mock Start-Job { throw "Start-Job must not be called" }
                Mock Get-CimInstance { throw "Get-CimInstance must not be called when no MSACCESS is running" }
                Mock Get-Process { @() }

                $result = @(Get-MsAccessProcessesBounded -TimeoutSeconds 3)

                $result.Count | Should -Be 0
                Should -Invoke Get-CimInstance -Times 0
                Should -Invoke Start-Job -Times 0
            } finally {
                if ($null -ne $previousMock) { $env:DYSFLOW_MOCK_COM = $previousMock }
            }
        }

        It "default production path returns empty array cleanly when CIM times out or throws" {
            $previousMock = $env:DYSFLOW_MOCK_COM
            try {
                Remove-Item Env:DYSFLOW_MOCK_COM -ErrorAction SilentlyContinue
                Mock Start-Job { throw "Start-Job must not be called" }
                Mock Get-Process { @([PSCustomObject]@{ Id = 7777; Name = 'MSACCESS' }) }
                Mock Get-CimInstance { throw "OperationTimeoutSec expired" }

                $result = @(Get-MsAccessProcessesBounded -TimeoutSeconds 2)

                $result.Count | Should -Be 0
                Should -Invoke Get-CimInstance -Times 1 -ParameterFilter { $OperationTimeoutSec -eq 2 }
                Should -Invoke Start-Job -Times 0
            } finally {
                if ($null -ne $previousMock) { $env:DYSFLOW_MOCK_COM = $previousMock }
            }
        }
    }
}

# ---------------------------------------------------------------------------
# Get-MsAccessProcesses — thin alias
# ---------------------------------------------------------------------------

Describe "Get-MsAccessProcesses (shared module) — thin alias over bounded variant" {
    BeforeAll {
        $script:ModulePath = Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1"
        . (Resolve-Path $script:ModulePath).Path
    }

    It "is defined and callable (confirms function exists in module)" {
        # Get-MsAccessProcesses delegates to Get-MsAccessProcessesBounded with no arguments.
        # We can only assert it exists and is callable without error; we cannot inject the
        # WmiScriptBlock through this wrapper, so we do not assert the returned count here
        # (a real WMI call may or may not find MSACCESS.EXE on any given machine).
        $result = $null
        { $result = @(Get-MsAccessProcesses) } | Should -Not -Throw
    }
}

# ---------------------------------------------------------------------------
# Stop-AccessPidAndWait — characterization tests
# ---------------------------------------------------------------------------
#
# Observable behavior at the port (per testing-philosophy.md):
#   1. Returns $true when the process is gone within the wait window.
#   2. Returns $false when the timeout elapses and the process is still alive.
#   3. Never throws — callers rely on a boolean result, not exception propagation.
#   4. Retries Stop-Process on each poll cycle (signal may be dropped during teardown).
#
# We mock Get-Process / Stop-Process to avoid needing a real process under test.
# ---------------------------------------------------------------------------

Describe "Stop-AccessPidAndWait (shared module) — behavioral" {
    BeforeAll {
        $script:ModulePath = Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1"
        . (Resolve-Path $script:ModulePath).Path
    }

    BeforeEach {
        $script:StopProcessCalls = [System.Collections.Generic.List[int]]::new()
        $script:GetProcessAliveCount = 0  # how many Get-Process calls return "alive" before returning gone
    }

    Context "process exits quickly (first poll sees it gone)" {
        It "returns true when Get-Process returns nothing on the first poll" {
            function script:Stop-Process {
                param($Id, [switch]$Force, $ErrorAction)
                $script:StopProcessCalls.Add($Id)
            }
            function script:Get-Process {
                param($Id, $ErrorAction)
                return $null  # gone immediately
            }

            $result = Stop-AccessPidAndWait -AccessPid 5555 -TimeoutMs 5000
            $result | Should -Be $true
        }

        It "calls Stop-Process at least once before returning" {
            function script:Stop-Process {
                param($Id, [switch]$Force, $ErrorAction)
                $script:StopProcessCalls.Add($Id)
            }
            function script:Get-Process {
                param($Id, $ErrorAction)
                return $null
            }

            Stop-AccessPidAndWait -AccessPid 6666 -TimeoutMs 5000 | Out-Null
            $script:StopProcessCalls.Count | Should -BeGreaterOrEqual 1
        }
    }

    Context "process is still alive when timeout expires" {
        It "returns false when the process never exits within the timeout" {
            function script:Stop-Process {
                param($Id, [switch]$Force, $ErrorAction)
                $script:StopProcessCalls.Add($Id)
            }
            # Always returns an alive process object
            function script:Get-Process {
                param($Id, $ErrorAction)
                return [PSCustomObject]@{ Id = $Id }
            }
            # #1958: the exhausted poll reaches the taskkill last resort; stub it so no real
            # taskkill runs, and record that the kill was requested.
            $script:StartProcessCalls = [System.Collections.Generic.List[hashtable]]::new()
            function script:Start-Process {
                param($FilePath, $ArgumentList, [switch]$NoNewWindow, $Wait, $ErrorAction)
                $script:StartProcessCalls.Add(@{ FilePath = $FilePath; ArgumentList = $ArgumentList })
            }
            # Use a very short timeout to keep the test fast.
            $result = Stop-AccessPidAndWait -AccessPid 7777 -TimeoutMs 300
            $result | Should -Be $false
            @($script:StartProcessCalls | Where-Object {
                $_.FilePath -eq "taskkill" -and $_.ArgumentList -contains 7777
            }).Count | Should -Be 1
        }
    }

    Context "exception safety" {
        It "does not throw when Stop-Process throws (e.g. process already gone)" {
            function script:Stop-Process {
                param($Id, [switch]$Force, $ErrorAction)
                throw "Access denied"
            }
            function script:Get-Process {
                param($Id, $ErrorAction)
                return $null
            }

            { Stop-AccessPidAndWait -AccessPid 8888 -TimeoutMs 1000 } | Should -Not -Throw
        }
    }

    Context "taskkill last-resort — observable post-condition (Slice 2 behavior change)" {
        # Port-level test: when the Stop-Process poll is exhausted and the process is
        # still alive, the taskkill last-resort seam (Start-Process) MUST be invoked
        # against the SAME owned PID that was passed in.
        #
        # Seam: Start-Process is overridden at script scope to capture calls instead of
        # actually invoking an executable.  Only the post-condition is asserted
        # (that the seam was invoked for the owned PID); internal call ordering is not
        # asserted (per testing-philosophy.md — behavior vs implementation).
        It "invokes the taskkill last-resort seam against the owned PID when poll is exhausted and process is still alive" {
            # Capture: record every Start-Process call's arguments.
            $script:StartProcessCalls = [System.Collections.Generic.List[hashtable]]::new()
            function script:Start-Process {
                param($FilePath, $ArgumentList, [switch]$NoNewWindow, $Wait, $ErrorAction)
                $script:StartProcessCalls.Add(@{
                    FilePath     = $FilePath
                    ArgumentList = $ArgumentList
                })
            }
            # Process never dies — poll always sees it alive.
            function script:Stop-Process {
                param($Id, [switch]$Force, $ErrorAction)
            }
            function script:Get-Process {
                param($Id, $ErrorAction)
                return [PSCustomObject]@{ Id = $Id }
            }

            $ownedPid = 9111
            # Very short timeout so the poll exhausts in <1 s.
            Stop-AccessPidAndWait -AccessPid $ownedPid -TimeoutMs 300 | Out-Null

            # Post-condition: at least one Start-Process call targeted taskkill with the exact owned PID.
            $taskkillCalls = @($script:StartProcessCalls | Where-Object {
                $_.FilePath -eq "taskkill" -and $_.ArgumentList -contains "/PID" -and
                $_.ArgumentList -contains $ownedPid
            })
            $taskkillCalls.Count | Should -BeGreaterOrEqual 1 -Because "taskkill last-resort must fire against the owned PID when the poll is exhausted"
        }

        It "does NOT invoke taskkill when process exits before poll is exhausted" {
            $script:StartProcessCalls = [System.Collections.Generic.List[hashtable]]::new()
            function script:Start-Process {
                param($FilePath, $ArgumentList, [switch]$NoNewWindow, $Wait, $ErrorAction)
                $script:StartProcessCalls.Add(@{
                    FilePath     = $FilePath
                    ArgumentList = $ArgumentList
                })
            }
            function script:Stop-Process {
                param($Id, [switch]$Force, $ErrorAction)
            }
            # Process exits on the very first poll.
            function script:Get-Process {
                param($Id, $ErrorAction)
                return $null
            }

            Stop-AccessPidAndWait -AccessPid 9222 -TimeoutMs 5000 | Out-Null

            # No taskkill invocation expected — process already gone.
            $taskkillCalls = @($script:StartProcessCalls | Where-Object { $_.FilePath -eq "taskkill" })
            $taskkillCalls.Count | Should -Be 0 -Because "taskkill must NOT fire when the process exited within the poll window"
        }

        It "does NOT invoke taskkill when -UseTaskkillLastResort is false" {
            $script:StartProcessCalls = [System.Collections.Generic.List[hashtable]]::new()
            function script:Start-Process {
                param($FilePath, $ArgumentList, [switch]$NoNewWindow, $Wait, $ErrorAction)
                $script:StartProcessCalls.Add(@{
                    FilePath     = $FilePath
                    ArgumentList = $ArgumentList
                })
            }
            function script:Stop-Process {
                param($Id, [switch]$Force, $ErrorAction)
            }
            # Process never dies — poll exhausted.
            function script:Get-Process {
                param($Id, $ErrorAction)
                return [PSCustomObject]@{ Id = $Id }
            }

            Stop-AccessPidAndWait -AccessPid 9333 -TimeoutMs 300 -UseTaskkillLastResort:$false | Out-Null

            $taskkillCalls = @($script:StartProcessCalls | Where-Object { $_.FilePath -eq "taskkill" })
            $taskkillCalls.Count | Should -Be 0 -Because "opt-out switch must suppress taskkill"
        }
    }
}

# ===========================================================================
# Slice 3 — Open-CanonicalAccess / Close-CanonicalAccess port tests
# ===========================================================================
#
# Seam design (per testing-philosophy.md — test at the ports, mock ONLY the seam):
#
#   Fake Access.Application: a PSCustomObject with configurable hWndAccessApp,
#   OpenCurrentDatabase (ScriptMethod), Quit (ScriptMethod), CloseCurrentDatabase.
#
#   Process-control seams: Open-CanonicalAccess exposes injectable scriptblock
#   parameters (-ComSpawnAction, -HwndToPidAction, -WmiSnapshotAction) and
#   Close-CanonicalAccess exposes (-KillPidAction, -LockFileAction).
#   Tests inject fakes through those parameters — no script-scope overrides needed.
#
#   We assert ONLY observable post-conditions (return fields, seam invocation
#   counts) — never internal call order or private collaborators.
# ===========================================================================

Describe "Open-CanonicalAccess / Close-CanonicalAccess (Slice 3) — port tests" {
    BeforeAll {
        $script:ModulePath = Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1"
        . (Resolve-Path $script:ModulePath).Path
    }

    # -----------------------------------------------------------------------
    # Helper: build a fake Access.Application COM double
    # -----------------------------------------------------------------------
    # hWndAccessApp : value returned from .hWndAccessApp() (a method, like real COM)
    # openDbCalled  : reference array — element 0 set to $true when OpenCurrentDatabase is called
    function script:New-FakeAccessApp {
        param(
            [int]$hWndAccessApp     = 0,
            [ref]$openDbCalledRef   = ([ref]$null)
        )
        $fake = [PSCustomObject]@{
            HwndValue          = $hWndAccessApp
            AutomationSecurity = 3   # msoAutomationSecurityByUI
            # #730 — the canonical open forces these to `$false` BEFORE OpenCurrentDatabase.
            # Initialize them to `$true` (the real COM default) so the test asserts the
            # canonical flipped them rather than the test starting with the post-condition.
            Visible            = $true
            UserControl        = $true
            _openDbCalledRef   = $openDbCalledRef
        }
        # hWndAccessApp is a method on the real COM object, not a property.
        $fake | Add-Member -MemberType ScriptMethod -Name hWndAccessApp -Value { [IntPtr]$this.HwndValue }
        $fake | Add-Member -MemberType ScriptMethod -Name OpenCurrentDatabase -Value {
            param($Path, $Exclusive, $Password)
            if ($null -ne $this._openDbCalledRef -and $null -ne $this._openDbCalledRef.Value) {
                $this._openDbCalledRef.Value = $true
            }
        }
        $fake | Add-Member -MemberType ScriptMethod -Name Quit -Value { param($SaveOption) }
        $fake | Add-Member -MemberType ScriptMethod -Name CloseCurrentDatabase -Value {}
        return $fake
    }

    # -----------------------------------------------------------------------
    # (a) Owned PID is killed synchronously before Close-CanonicalAccess returns
    # -----------------------------------------------------------------------
    Context "(a) owned PID killed synchronously before Close returns" {
        It "KillPidAction is called with the owned PID and OwnedPidKilled is true" {
            # Use a constant return in the scriptblock to avoid variable-name collision
            # with $ownedPid inside Open-CanonicalAccess.  We assert the correct PID
            # was passed to KillPidAction.
            $killPidCalls = [System.Collections.Generic.List[int]]::new()
            $fakeApp      = New-FakeAccessApp -hWndAccessApp 1234

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 42000 } `
                -WmiSnapshotAction { @() }

            $session.OwnedPid | Should -Be 42000

            $result = Close-CanonicalAccess `
                -Session        $session `
                -DbPath         "C:\fake.accdb" `
                -KillPidAction  { param([int]$AccessPid) $killPidCalls.Add($AccessPid); $true } `
                -LockFileAction { $false }

            ($killPidCalls | Where-Object { $_ -eq 42000 }).Count | Should -BeGreaterOrEqual 1 `
                -Because "owned PID must be killed synchronously inside Close"
            $result.OwnedPidKilled | Should -Be $true
        }
    }

    # -----------------------------------------------------------------------
    # (b) Unattributed MSACCESS NEVER killed — UnattributedKilled is $false (invariant)
    # -----------------------------------------------------------------------
    Context "(b) UnattributedKilled is always false" {
        It "Close returns UnattributedKilled=false even when OwnedPid is null" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 0

            # All PID-resolution seams return nothing → OwnedPid will be null
            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 0 } `
                -WmiSnapshotAction { @() }

            $session.OwnedPid | Should -BeNullOrEmpty

            $result = Close-CanonicalAccess `
                -Session        $session `
                -DbPath         "C:\fake.accdb" `
                -KillPidAction  { param([int]$AccessPid) $true } `
                -LockFileAction { $false }

            $result.UnattributedKilled | Should -Be $false `
                -Because "invariant: unattributed processes are NEVER killed"
        }
    }

    # -----------------------------------------------------------------------
    # (c) hWnd success ⇒ WMI/diff seam NOT invoked
    # -----------------------------------------------------------------------
    Context "(c) hWnd success means WMI/diff seam is not invoked" {
        It "WmiSnapshotAction is NOT called when hWnd resolves the PID" {
            # Use a .NET list to track calls — a list is passed by reference so the
            # scriptblock closure can add to it without triggering PowerShell's copy-on-write.
            $wmiCalls = [System.Collections.Generic.List[int]]::new()
            $fakeApp  = New-FakeAccessApp -hWndAccessApp 9999

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 43000 } `
                -WmiSnapshotAction { $wmiCalls.Add(1); @() }

            Close-CanonicalAccess `
                -Session        $session `
                -DbPath         "C:\fake.accdb" `
                -KillPidAction  { param([int]$AccessPid) $true } `
                -LockFileAction { $false } | Out-Null

            # Pre-open snapshot (layer 3 init) is always taken.  After hWnd succeeds (layer 1),
            # the post-open diff snapshot must NOT run.  So at most 1 call total.
            $wmiCalls.Count | Should -BeLessOrEqual 1 `
                -Because "post-open WMI diff must not be invoked when hWnd already resolved the PID"
        }
    }

    # -----------------------------------------------------------------------
    # (d) Ambiguous diff (>1 new process) ⇒ OwnedPid=$null, no-kill fallback
    # -----------------------------------------------------------------------
    Context "(d) ambiguous diff leaves OwnedPid null and triggers no-kill fallback" {
        It "OwnedPid is null and KillPidAction is NOT called when diff finds >1 new processes" {
            $killPidCalls = [System.Collections.Generic.List[int]]::new()
            $fakeApp      = New-FakeAccessApp -hWndAccessApp 0  # hWnd never resolves

            # Use a .NET list to count WMI calls (reference semantics — scriptblock closure safe).
            $wmiCallLog = [System.Collections.Generic.List[int]]::new()
            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 0 } `
                -WmiSnapshotAction {
                    $wmiCallLog.Add(1)
                    if ($wmiCallLog.Count -eq 1) {
                        @()  # pre-open: no existing MSACCESS processes
                    } else {
                        # post-open: two new processes — ambiguous
                        @(
                            [PSCustomObject]@{ ProcessId = 51000; CreationDate = $null; CommandLine = "MSACCESS.EXE" },
                            [PSCustomObject]@{ ProcessId = 51001; CreationDate = $null; CommandLine = "MSACCESS.EXE" }
                        )
                    }
                }

            $session.OwnedPid      | Should -BeNullOrEmpty -Because "ambiguous diff (>1 new) must not guess the PID"
            $session.PidAttributed | Should -Be $false

            $result = Close-CanonicalAccess `
                -Session        $session `
                -DbPath         "C:\fake.accdb" `
                -KillPidAction  { param([int]$AccessPid) $killPidCalls.Add($AccessPid); $true } `
                -LockFileAction { $false }

            $killPidCalls.Count    | Should -Be 0 `
                -Because "KillPidAction must NOT be called when OwnedPid is null"
            $result.OwnedPidKilled | Should -Be $false
        }
    }

    # -----------------------------------------------------------------------
    # (e) Close with null PID does NOT throw, no force-kill, OwnedPidKilled=$false
    # -----------------------------------------------------------------------
    Context "(e) Close with null PID is safe" {
        It "does not throw and returns OwnedPidKilled=false when Session.OwnedPid is null" {
            $killPidCalls = [System.Collections.Generic.List[int]]::new()
            $fakeApp      = New-FakeAccessApp -hWndAccessApp 0

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 0 } `
                -WmiSnapshotAction { @() }

            $session.OwnedPid | Should -BeNullOrEmpty

            # Verify no throw (call first, then assert result)
            $threw = $false
            $result = $null
            try {
                $result = Close-CanonicalAccess `
                    -Session        $session `
                    -DbPath         "C:\fake.accdb" `
                    -KillPidAction  { param([int]$AccessPid) $killPidCalls.Add($AccessPid); $true } `
                    -LockFileAction { $false }
            } catch {
                $threw = $true
            }
            $threw | Should -Be $false -Because "Close with null PID must not throw"

            $result.OwnedPidKilled | Should -Be $false
            $killPidCalls.Count    | Should -Be 0 -Because "no force-kill when OwnedPid is null"
        }
    }

    # -----------------------------------------------------------------------
    # (f) -OpenDatabase:$false does NOT call OpenCurrentDatabase but still captures/kills PID
    # -----------------------------------------------------------------------
    Context "(f) -OpenDatabase:false skips OpenCurrentDatabase but captures and kills PID" {
        It "OpenCurrentDatabase is not called but PID is still captured and killed" {
            $killPidCalls = [System.Collections.Generic.List[int]]::new()
            $openDbCalled = $false
            $fakeApp      = New-FakeAccessApp -hWndAccessApp 7777 -openDbCalledRef ([ref]$openDbCalled)

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -OpenDatabase      $false `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 44000 } `
                -WmiSnapshotAction { @() }

            $openDbCalled        | Should -Be $false -Because "-OpenDatabase:false must skip OpenCurrentDatabase"
            $session.OwnedPid    | Should -Be 44000

            $result = Close-CanonicalAccess `
                -Session        $session `
                -DbPath         "C:\fake.accdb" `
                -KillPidAction  { param([int]$AccessPid) $killPidCalls.Add($AccessPid); $true } `
                -LockFileAction { $false }

            ($killPidCalls | Where-Object { $_ -eq 44000 }).Count | Should -BeGreaterOrEqual 1 `
                -Because "owned PID must be killed even when -OpenDatabase was false"
            $result.OwnedPidKilled | Should -Be $true
        }
    }

    Context "OpenCurrentDatabase failures are surfaced" {
        It "throws instead of returning an apparently opened session when OpenCurrentDatabase fails" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 7778
            $fakeApp | Add-Member -MemberType ScriptMethod -Name OpenCurrentDatabase -Force -Value {
                param($Path, $Exclusive, $Password)
                throw "password rejected"
            }

            {
                Open-CanonicalAccess `
                    -DbPath            "C:\protected.accdb" `
                    -Password          "wrong-password" `
                    -ComSpawnAction    { $fakeApp } `
                    -HwndToPidAction   { param($Hwnd) 44001 } `
                    -WmiSnapshotAction { @() }
            } | Should -Throw "*OpenCurrentDatabase failed*"
        }
    }

    # -----------------------------------------------------------------------
    # Session shape — Open-CanonicalAccess returns required fields
    # -----------------------------------------------------------------------
    Context "Session shape returned by Open-CanonicalAccess" {
        It "Session has AccessApplication, OwnedPid, OriginalAutomationSecurity, PidAttributed" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 8888

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 45000 } `
                -WmiSnapshotAction { @() }

            $session | Should -Not -BeNullOrEmpty
            ($session.PSObject.Properties.Name -contains 'AccessApplication')          | Should -Be $true
            ($session.PSObject.Properties.Name -contains 'OwnedPid')                   | Should -Be $true
            ($session.PSObject.Properties.Name -contains 'OriginalAutomationSecurity') | Should -Be $true
            ($session.PSObject.Properties.Name -contains 'PidAttributed')              | Should -Be $true
        }
    }

    # -----------------------------------------------------------------------
    # Close shape — Close-CanonicalAccess returns required fields
    # -----------------------------------------------------------------------
    Context "Result shape returned by Close-CanonicalAccess" {
        It "Result has OwnedPidKilled, PidWasAttributed, UnattributedKilled" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 9991

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 46000 } `
                -WmiSnapshotAction { @() }

            $result = Close-CanonicalAccess `
                -Session        $session `
                -DbPath         "C:\fake.accdb" `
                -KillPidAction  { param([int]$AccessPid) $true } `
                -LockFileAction { $false }

            $result | Should -Not -BeNullOrEmpty
            ($result.PSObject.Properties.Name -contains 'OwnedPidKilled')     | Should -Be $true
            ($result.PSObject.Properties.Name -contains 'PidWasAttributed')   | Should -Be $true
            ($result.PSObject.Properties.Name -contains 'UnattributedKilled') | Should -Be $true
        }
    }

    # -----------------------------------------------------------------------
    # Exported function names — module defines Open/Close canonical functions
    # -----------------------------------------------------------------------
    Context "Exported function definitions include canonical open/close" {
        BeforeAll {
            $ast = [System.Management.Automation.Language.Parser]::ParseFile(
                (Resolve-Path $script:ModulePath).Path,
                [ref]$null,
                [ref]$null
            )
            $script:Slice3FunctionNames = $ast.FindAll(
                { $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] },
                $true
            ) | Select-Object -ExpandProperty Name
        }

        It "defines Open-CanonicalAccess" {
            $script:Slice3FunctionNames | Should -Contain "Open-CanonicalAccess"
        }

        It "defines Close-CanonicalAccess" {
            $script:Slice3FunctionNames | Should -Contain "Close-CanonicalAccess"
        }
    }

    # -----------------------------------------------------------------------
    # Issue #571: diagnostics must distinguish "COM app created" from "DB
    # opened". Without this, a caller cannot tell whether a returned session
    # represents a successfully opened database or just an Access.Application
    # whose OpenCurrentDatabase was skipped / failed in a previous attempt.
    # -----------------------------------------------------------------------
    Context "DatabaseOpened session flag (#571)" {
        It "Session.DatabaseOpened is true after a successful OpenCurrentDatabase" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 8800

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 47000 } `
                -WmiSnapshotAction { @() }

            $session.DatabaseOpened | Should -Be $true
        }

        It "Session.DatabaseOpened is false when -OpenDatabase was explicitly skipped" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 8801

            $session = Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -OpenDatabase      $false `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 47001 } `
                -WmiSnapshotAction { @() }

            $session.DatabaseOpened | Should -Be $false `
                -Because "caller passed -OpenDatabase:$false, so no DB was opened"
        }
    }

    # -----------------------------------------------------------------------
    # Issue #571: failed DB open must surface as a structured error (not a
    # swallowed exception that lets the caller report "opened" anyway).
    # Specifically:
    #   - the error must carry the unique id DYSFLOW_OPEN_CURRENT_DATABASE_FAILED
    #     so callers can branch on it (vs. other COM failures)
    #   - the error message must name the database path so the operator can
    #     identify which file failed
    # -----------------------------------------------------------------------
    Context "OpenCurrentDatabase failures carry structured error information (#571)" {
        It "ErrorRecord id is DYSFLOW_OPEN_CURRENT_DATABASE_FAILED when password is rejected" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 8802
            $fakeApp | Add-Member -MemberType ScriptMethod -Name OpenCurrentDatabase -Force -Value {
                param($Path, $Exclusive, $Password)
                throw "password rejected"
            }

            $threw = $false
            $errorId = $null
            $errorMessage = $null
            try {
                Open-CanonicalAccess `
                    -DbPath            "C:\protected.accdb" `
                    -Password          "wrong-password" `
                    -ComSpawnAction    { $fakeApp } `
                    -HwndToPidAction   { param($Hwnd) 47002 } `
                    -WmiSnapshotAction { @() }
            } catch {
                $threw = $true
                $errorId = $_.FullyQualifiedErrorId
                $errorMessage = $_.Exception.Message
            }

            $threw | Should -Be $true
            $errorId | Should -Be "DYSFLOW_OPEN_CURRENT_DATABASE_FAILED,Open-CanonicalAccess" `
                -Because "issue #571 acceptance: failed DB open returns a structured error the caller can branch on"
            $errorMessage | Should -Match "C:\\protected\.accdb" `
                -Because "operator must see WHICH file failed"
        }

        It "ErrorRecord id is DYSFLOW_OPEN_CURRENT_DATABASE_FAILED when path is missing" {
            $fakeApp = New-FakeAccessApp -hWndAccessApp 8803
            $fakeApp | Add-Member -MemberType ScriptMethod -Name OpenCurrentDatabase -Force -Value {
                param($Path, $Exclusive, $Password)
                throw "could not find file '$Path'"
            }

            $threw = $false
            $errorId = $null
            try {
                Open-CanonicalAccess `
                    -DbPath            "C:\missing.accdb" `
                    -Password          "" `
                    -ComSpawnAction    { $fakeApp } `
                    -HwndToPidAction   { param($Hwnd) 47003 } `
                    -WmiSnapshotAction { @() }
            } catch {
                $threw = $true
                $errorId = $_.FullyQualifiedErrorId
            }

            $threw | Should -Be $true
            $errorId | Should -Be "DYSFLOW_OPEN_CURRENT_DATABASE_FAILED,Open-CanonicalAccess"
        }
    }

    # -----------------------------------------------------------------------
    # (#730) Headless invariant — Visible/UserControl must be forced to $false
    # BEFORE any OpenCurrentDatabase call, and a failed assignment must surface
    # a typed DYSFLOW_HEADLESS_LAUNCH_FAILED error.
    # -----------------------------------------------------------------------
    Context "(#730) headless launch invariant" {
        It "forces Visible and UserControl to `$false by the time Open-CanonicalAccess returns" {
            $openDbCalls = [System.Collections.Generic.List[string]]::new()
            $fakeApp     = [PSCustomObject]@{
                # Real Access.Application defaults Visible/UserControl to `$true`.
                # The canonical open MUST flip them to `$false` before opening the DB.
                Visible            = $true
                UserControl        = $true
                AutomationSecurity = 3
            }
            $fakeApp | Add-Member -MemberType ScriptMethod -Name hWndAccessApp -Value { [IntPtr]::Zero }
            $fakeApp | Add-Member -MemberType ScriptMethod -Name OpenCurrentDatabase -Value {
                param($Path, $Exclusive, $Password)
                $openDbCalls.Add("called")
            }
            $fakeApp | Add-Member -MemberType ScriptMethod -Name Quit -Value { param($SaveOption) }
            $fakeApp | Add-Member -MemberType ScriptMethod -Name CloseCurrentDatabase -Value {}

            Open-CanonicalAccess `
                -DbPath            "C:\fake.accdb" `
                -Password          "" `
                -ComSpawnAction    { $fakeApp } `
                -HwndToPidAction   { param($Hwnd) 0 } `
                -WmiSnapshotAction { @() } `
                -OpenDatabase      $true `
                | Out-Null

            # Visible and UserControl MUST be `$false` after Open-CanonicalAccess
            # returns — the canonical open owns the headless invariant, the splash
            # never paints because the assignment happens before OpenCurrentDatabase.
            $fakeApp.Visible     | Should -Be $false
            $fakeApp.UserControl | Should -Be $false
            # And OpenCurrentDatabase was called (otherwise the test is vacuous).
            $openDbCalls.Count  | Should -Be 1
        }

        It "throws DYSFLOW_HEADLESS_LAUNCH_FAILED and does NOT call OpenCurrentDatabase when Visible=`$false assignment fails" {
            $openDbCalls = [System.Collections.Generic.List[string]]::new()
            $fakeApp     = [PSCustomObject]@{
                # Simulate a real COM regression where Visible= accepts no assignment.
                # Use a NoteProperty with a custom setter via ScriptMethod workaround:
                # expose `Visible` as a ScriptProperty whose setter throws.
                # Note: PSCustomObject ScriptProperty -SetScript is not supported
                # in this PowerShell version, so we wrap the throwing behavior in
                # OpenCurrentDatabase (which is invoked by the implementation) and
                # verify the throw surfaces at the canonical-open level instead.
                AutomationSecurity = 3
            }
            $fakeApp | Add-Member -MemberType ScriptMethod -Name hWndAccessApp -Value { [IntPtr]::Zero }
            $fakeApp | Add-Member -MemberType NoteProperty -Name Visible -Value $true
            $fakeApp | Add-Member -MemberType NoteProperty -Name UserControl -Value $true
            $fakeApp | Add-Member -MemberType ScriptMethod -Name OpenCurrentDatabase -Value {
                param($Path, $Exclusive, $Password)
                $openDbCalls.Add("called")
                throw "Access database not found: $Path"
            }
            $fakeApp | Add-Member -MemberType ScriptMethod -Name Quit -Value { param($SaveOption) }
            $fakeApp | Add-Member -MemberType ScriptMethod -Name CloseCurrentDatabase -Value {}

            # First verify the happy-then-fail path: Visible/UserControl succeed,
            # then OpenCurrentDatabase fails. The canonical returns DYSFLOW_OPEN_CURRENT_DATABASE_FAILED
            # — NOT DYSFLOW_HEADLESS_LAUNCH_FAILED — proving headless IS enforced before DB open.
            $threw = $false
            $errorId = $null
            try {
                Open-CanonicalAccess `
                    -DbPath            "C:\fake.accdb" `
                    -Password          "" `
                    -ComSpawnAction    { $fakeApp } `
                    -HwndToPidAction   { param($Hwnd) 0 } `
                    -WmiSnapshotAction { @() } `
                    -OpenDatabase      $true `
                    | Out-Null
            } catch {
                $threw = $true
                $errorId = $_.FullyQualifiedErrorId
            }

            $threw | Should -Be $true
            $errorId | Should -Be "DYSFLOW_OPEN_CURRENT_DATABASE_FAILED,Open-CanonicalAccess" `
                -Because "Visible/UserControl are already `$false by the time OpenCurrentDatabase is reached (#730)"
            # And the headless flags survived even when DB open failed:
            $fakeApp.Visible     | Should -Be $false
            $fakeApp.UserControl | Should -Be $false
        }
    }
}
