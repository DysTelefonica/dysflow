#Requires -Modules Pester
<#
.SYNOPSIS
    Issue #2046: Run-Tests publishes distinct lifecycle phases on its operation marker
    so sandbox preparation and sandbox compilation are never misattributed to the first
    test hanging, and a stall detection does not overwrite the marker with a COM-kill
    error result.
.NOTES
    Pure PowerShell behavioral test. Loads functions from the script AST and substitutes
    sandbox/open/compile/watcher I/O boundaries with test doubles. No Access process starts.
#>

BeforeAll {
    $script:PreviousMockCom = $env:DYSFLOW_MOCK_COM
    $env:DYSFLOW_MOCK_COM = '1'

    $script:VbaManagerPath = Join-Path $PSScriptRoot ".." "dysflow-vba-manager.ps1"
    . (Resolve-Path (Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1")).Path
    . (Resolve-Path (Join-Path $PSScriptRoot ".." "lib" "dysflow-modal-watcher.ps1")).Path

    $script:ManagerAst = [System.Management.Automation.Language.Parser]::ParseFile(
        (Resolve-Path $script:VbaManagerPath).Path, [ref]$null, [ref]$null)
    foreach ($fnName in @('Write-DysflowResult', 'Invoke-RunTestsAction', 'New-TestRunProgress', 'Invoke-AccessProcedureBatch')) {
        $fnAst = $script:ManagerAst.FindAll(
            { $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $fnName },
            $true
        ) | Select-Object -First 1
        if ($fnAst) { Invoke-Expression $fnAst.Extent.Text }
    }

    function Write-Status { param([string]$Message, $Color) }
    function Write-DysflowOperationMarker {
        param([string]$Status = "running", [object]$AccessPid = $null, [object]$Progress = $null)
        if ($null -ne $Progress) {
            $script:RecordedMarkers += [pscustomobject]@{
                Status      = $Status
                Phase       = $Progress.phase
                CurrentTest = $Progress.currentTest
                Completed   = $Progress.completed
                Total       = $Progress.total
                Results     = @($Progress.results)
            }
        }
    }
    function Get-TestSandboxPath {
        param([string]$AccessPath)
        $script:PhaseDuringSandboxCopy = ($script:RecordedMarkers | Select-Object -Last 1).Phase
        return (Join-Path $TestDrive "sandbox.accdb")
    }
    function Remove-TestSandbox { param([string]$SandboxPath) }
    function Open-AccessDatabase {
        param($AccessPath, $Password, [switch]$AllowStartupExecution)
        return [pscustomobject]@{
            AccessApplication = [pscustomobject]@{ VBE = [pscustomobject]@{ ActiveCodePane = $null } }
            VbProject         = [pscustomobject]@{ Id = "vbp" }
            ProcessId         = 7777
        }
    }
    function Invoke-TestSandboxCompile {
        param($AccessApplication, $SandboxPath, $AccessPath)
        $script:PhaseDuringCompile = ($script:RecordedMarkers | Select-Object -Last 1).Phase
        return [pscustomobject]@{ ok = $true }
    }
    function Invoke-AccessProcedure {
        param($AccessApplication, $VbProject, [string]$ProcedureName, $ProcedureArgs)
        if ($ProcedureName -eq $script:StallOn -and $null -ne $script:FakeWatcher) {
            $script:FakeWatcher.Detection = [pscustomobject]@{ Kind = "stalled"; Action = "terminated" }
            return [pscustomobject]@{ ok = $false; procedure = $ProcedureName; error = "The RPC server is unavailable." }
        }
        return [pscustomobject]@{ ok = $true; procedure = $ProcedureName; returnValue = 1 }
    }
    function Start-DysflowModalWatcher {
        param([int]$AccessPid, [string]$ExpectedProcessName = "MSACCESS", [int]$PollMs = 500, [int]$StallMs = 0, [int]$GraceMs = 10000)
        $script:PhaseWhenWatcherStarted = ($script:RecordedMarkers | Select-Object -Last 1).Phase
        $watcher = [pscustomobject]@{ Detection = $null; Beats = 0; Released = $false; Disposed = $false }
        $watcher | Add-Member -MemberType ScriptMethod -Name Beat -Value { $this.Beats++ }
        $watcher | Add-Member -MemberType ScriptMethod -Name Release -Value { $this.Released = $true }
        $watcher | Add-Member -MemberType ScriptMethod -Name Dispose -Value { $this.Disposed = $true }
        $watcher | Add-Member -MemberType ScriptMethod -Name Settle -Value { param($timeoutMs) $this.Detection }
        $script:FakeWatcher = $watcher
        return $watcher
    }
}

AfterAll { $env:DYSFLOW_MOCK_COM = $script:PreviousMockCom }

Describe "Run-Tests lifecycle phase progress (#2046)" {
    BeforeEach {
        Set-Content -Path (Join-Path $TestDrive "front.accdb") -Value "x"
        Set-Content -Path (Join-Path $TestDrive "sandbox.accdb") -Value "x"
        $script:RecordedMarkers = @()
        $script:PhaseDuringSandboxCopy = $null
        $script:PhaseDuringCompile = $null
        $script:PhaseWhenWatcherStarted = $null
        $script:StallOn = $null
        $script:FakeWatcher = $null
        $script:DeferDysflowResult = $false
        $script:HasDysflowResultEmitted = $false
    }

    It "emits preparing_sandbox, compiling_sandbox, running_tests, and completed phases in order" {
        $session = $null
        $writer = [System.IO.StringWriter]::new()
        $previous = [Console]::Out
        [Console]::SetOut($writer)
        try {
            Invoke-RunTestsAction -Session ([ref]$session) -ProceduresJson '[{"procedure":"Test_A"},{"procedure":"Test_B"}]' `
                -AccessPath (Join-Path $TestDrive "front.accdb") -StallTimeoutMs 30000 -Json
        } finally {
            [Console]::SetOut($previous)
        }

        $script:PhaseDuringSandboxCopy | Should -Be "preparing_sandbox"
        $script:PhaseDuringCompile | Should -Be "compiling_sandbox"
        $script:PhaseWhenWatcherStarted | Should -Be "running_tests"

        @($script:RecordedMarkers | ForEach-Object { $_.Phase }) | Should -Be @(
            "preparing_sandbox",
            "compiling_sandbox",
            "running_tests",
            "running_tests",
            "completed"
        )
        $script:RecordedMarkers[0].CurrentTest | Should -BeNullOrEmpty
        $script:RecordedMarkers[1].CurrentTest | Should -BeNullOrEmpty
        $script:RecordedMarkers[2].CurrentTest | Should -Be "Test_A"
        $script:RecordedMarkers[3].CurrentTest | Should -Be "Test_B"
        $script:RecordedMarkers[4].CurrentTest | Should -BeNullOrEmpty
        $script:RecordedMarkers[4].Completed | Should -Be 2
    }

    It "does not overwrite marker progress with a COM disconnect failure when a test stalls" {
        $script:StallOn = "Test_B"
        $session = $null
        $writer = [System.IO.StringWriter]::new()
        $previous = [Console]::Out
        [Console]::SetOut($writer)
        $caught = $null
        try {
            Invoke-RunTestsAction -Session ([ref]$session) -ProceduresJson '[{"procedure":"Test_A"},{"procedure":"Test_B"}]' `
                -AccessPath (Join-Path $TestDrive "front.accdb") -StallTimeoutMs 15000 -Json
        } catch {
            $caught = $_
        } finally {
            [Console]::SetOut($previous)
        }

        "$caught" | Should -BeLike "VBA_TEST_STALLED:*"
        $lastMarker = $script:RecordedMarkers | Select-Object -Last 1
        $lastMarker.Completed | Should -Be 1
        $lastMarker.CurrentTest | Should -Be "Test_B"
        @($lastMarker.Results).Count | Should -Be 1
        $lastMarker.Results[0].procedure | Should -Be "Test_A"
    }
}
