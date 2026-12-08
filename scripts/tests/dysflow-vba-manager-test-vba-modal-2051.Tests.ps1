#Requires -Modules Pester
<#
.SYNOPSIS
    Issue #2051: Run-Tests wires the modal watcher into the test batch.
      - it starts the watcher on the session's owned Access PID with StallTimeoutMs, beats it
        after each test and disposes it on every exit path;
      - a detection stops the batch after the blocked test and becomes a typed failure
        (VBA_COMPILE_ERROR with module and line read from the VBE, VBA_MODAL_BLOCKED, ...)
        written as the DYSFLOW_RESULT and thrown as "<CODE>: message";
      - without a detection, or without a watcher (unattributed PID), the run is unchanged.
.NOTES
    Pure PowerShell. Loads the manager's run functions from the script AST; the open, the
    sandbox compile, each procedure call and the watcher are test doubles. No Access is
    started and no process is killed.
#>

BeforeAll {
    $script:PreviousMockCom = $env:DYSFLOW_MOCK_COM
    $env:DYSFLOW_MOCK_COM = '1'

    $script:VbaManagerPath = Join-Path $PSScriptRoot ".." "dysflow-vba-manager.ps1"
    . (Resolve-Path (Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1")).Path
    . (Resolve-Path (Join-Path $PSScriptRoot ".." "lib" "dysflow-modal-watcher.ps1")).Path

    $script:ManagerAst = [System.Management.Automation.Language.Parser]::ParseFile(
        (Resolve-Path $script:VbaManagerPath).Path, [ref]$null, [ref]$null)
    foreach ($fnName in @('Write-DysflowResult', 'Invoke-RunTestsAction', 'Get-TestSandboxPath', 'Remove-TestSandbox',
                          'Write-DysflowOperationMarker', 'New-TestRunProgress', 'Invoke-AccessProcedureBatch')) {
        $fnAst = $script:ManagerAst.FindAll(
            { $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $fnName },
            $true
        ) | Select-Object -First 1
        if ($fnAst) { Invoke-Expression $fnAst.Extent.Text }
    }

    function Write-Status { param([string]$Message, $Color) }
    function Invoke-TestSandboxCompile { param($AccessApplication, $SandboxPath, $AccessPath) [pscustomobject]@{ ok = $true } }
    function Open-AccessDatabase {
        param($AccessPath, $Password, [switch]$AllowStartupExecution)
        $pane = [pscustomobject]@{ CodeModule = [pscustomobject]@{ Parent = [pscustomobject]@{ Name = "modBroken" } } }
        $pane | Add-Member -MemberType ScriptMethod -Name GetSelection -Value {
            param([ref]$startLine, [ref]$startColumn, [ref]$endLine, [ref]$endColumn)
            $startLine.Value = 17
        }
        if ($script:NullPane) { $pane = $null }
        return [pscustomobject]@{
            AccessApplication = [pscustomobject]@{ VBE = [pscustomobject]@{ ActiveCodePane = $pane } }
            VbProject         = [pscustomobject]@{ Id = "vbp" }
            ProcessId         = $script:SessionPid
        }
    }
    # Each call records the procedure; the one named in $script:BlockOn reports a detection,
    # as the watcher thread would while that call was blocked.
    function Invoke-AccessProcedure {
        param($AccessApplication, $VbProject, [string]$ProcedureName, $ProcedureArgs)
        $script:Called += $ProcedureName
        if ($ProcedureName -eq $script:BlockOn -and $null -ne $script:FakeWatcher) {
            $script:FakeWatcher.Detection = $script:NextDetection
            return [pscustomobject]@{ ok = $false; procedure = $ProcedureName; error = "Automation error" }
        }
        return [pscustomobject]@{ ok = $true; procedure = $ProcedureName; returnValue = 1 }
    }
    function Start-DysflowModalWatcher {
        param([int]$AccessPid, [string]$ExpectedProcessName = "MSACCESS", [int]$PollMs = 500, [int]$StallMs = 0, [int]$GraceMs = 10000)
        $script:WatcherStart = [pscustomobject]@{ AccessPid = $AccessPid; StallMs = $StallMs }
        if ($AccessPid -le 0) { return $null }
        $watcher = [pscustomobject]@{ Detection = $null; Beats = 0; Released = $false; Disposed = $false }
        $watcher | Add-Member -MemberType ScriptMethod -Name Beat -Value { $this.Beats++ }
        $watcher | Add-Member -MemberType ScriptMethod -Name Release -Value { $this.Released = $true }
        $watcher | Add-Member -MemberType ScriptMethod -Name Dispose -Value { $this.Disposed = $true }
        $watcher | Add-Member -MemberType ScriptMethod -Name Settle -Value { param($timeoutMs) $this.Detection }
        $script:FakeWatcher = $watcher
        return $watcher
    }

    function Invoke-RunTests {
        param([int]$StallTimeoutMs = 0)
        $session = $null
        $writer = [System.IO.StringWriter]::new()
        $previous = [Console]::Out
        [Console]::SetOut($writer)
        $runError = $null
        try {
            $script:DeferDysflowResult = $false
            $script:HasDysflowResultEmitted = $false
            try {
                Invoke-RunTestsAction -Session ([ref]$session) -ProceduresJson '[{"procedure":"Test_A"},{"procedure":"Test_B"},{"procedure":"Test_C"}]' `
                    -AccessPath (Join-Path $TestDrive "front.accdb") -StallTimeoutMs $StallTimeoutMs -Json
            } catch { $runError = $_ }
        } finally { [Console]::SetOut($previous) }
        $line = @($writer.ToString() -split "`r?`n" | Where-Object { $_ -like 'DYSFLOW_RESULT *' }) | Select-Object -Last 1
        $payload = if ($line) { $line.Substring('DYSFLOW_RESULT '.Length) | ConvertFrom-Json } else { $null }
        return [pscustomobject]@{ Error = $runError; Payload = $payload }
    }
}

AfterAll { $env:DYSFLOW_MOCK_COM = $script:PreviousMockCom }

Describe "Run-Tests modal watcher (#2051)" {
    BeforeEach {
        Set-Content -Path (Join-Path $TestDrive "front.accdb") -Value "x"
        $script:Called = @()
        $script:BlockOn = $null
        $script:FakeWatcher = $null
        $script:WatcherStart = $null
        $script:SessionPid = 4242
        $script:NextDetection = $null
        $script:NullPane = $false
    }

    It "starts the watcher on the owned PID with StallTimeoutMs" {
        $null = Invoke-RunTests -StallTimeoutMs 900
        $script:WatcherStart.AccessPid | Should -Be 4242
        $script:WatcherStart.StallMs | Should -Be 900
    }

    It "runs every test, beats after each and disposes the watcher when nothing blocks" {
        $run = Invoke-RunTests
        $run.Error | Should -BeNullOrEmpty
        $script:Called | Should -Be @("Test_A", "Test_B", "Test_C")
        @($run.Payload.tests).Count | Should -Be 3
        $script:FakeWatcher.Beats | Should -Be 3
        $script:FakeWatcher.Disposed | Should -BeTrue
    }

    It "stops after a blocked compile and reports VBA_COMPILE_ERROR with module and line" {
        $script:BlockOn = "Test_B"
        $script:NextDetection = [pscustomobject]@{ Kind = "compile"; Title = "Microsoft Visual Basic para Aplicaciones"; Text = "Error de compilación: Variable no definida"; Buttons = [string[]]@("Aceptar", "Ayuda"); Action = "pressed" }
        $run = Invoke-RunTests
        $script:Called | Should -Be @("Test_A", "Test_B")
        "$($run.Error)" | Should -BeLike "VBA_COMPILE_ERROR: *Test_B*Variable no definida*"
        $run.Payload.error.code | Should -Be "VBA_COMPILE_ERROR"
        $run.Payload.component | Should -Be "modBroken"
        $run.Payload.line | Should -Be 17
        $run.Payload.error.details.currentTest | Should -Be "Test_B"
        $run.Payload.error.details.dialog.text | Should -Be "Error de compilación: Variable no definida"
        $script:FakeWatcher.Released | Should -BeTrue
        $script:FakeWatcher.Disposed | Should -BeTrue
    }

    It "keeps the module the watcher read when the stopped Access answers null" {
        $script:BlockOn = "Test_B"
        $script:NullPane = $true
        $script:NextDetection = [pscustomobject]@{ Kind = "compile"; Title = "Microsoft Visual Basic para Aplicaciones"; Text = "Error de compilación"; Buttons = [string[]]@("Aceptar"); Action = "pressed-then-terminated:terminated"; Module = "modBroken" }
        $run = Invoke-RunTests
        $run.Payload.error.code | Should -Be "VBA_COMPILE_ERROR"
        $run.Payload.component | Should -Be "modBroken"
        $run.Payload.PSObject.Properties.Name | Should -Not -Contain "line"
    }

    It "reports VBA_MODAL_BLOCKED without module or line for a plain modal" {
        $script:BlockOn = "Test_A"
        $script:NextDetection = [pscustomobject]@{ Kind = "modal"; Title = "Microsoft Access"; Text = "¿Guardar?"; Buttons = [string[]]@("Sí", "No"); Action = "terminated" }
        $run = Invoke-RunTests
        $script:Called | Should -Be @("Test_A")
        $run.Payload.error.code | Should -Be "VBA_MODAL_BLOCKED"
        $run.Payload.error.details.action | Should -Be "terminated"
        $run.Payload.PSObject.Properties.Name | Should -Not -Contain "component"
    }

    It "runs unchanged when the PID is unattributed and no watcher starts" {
        $script:SessionPid = $null
        $run = Invoke-RunTests
        $run.Error | Should -BeNullOrEmpty
        $script:FakeWatcher | Should -BeNullOrEmpty
        $script:Called | Should -Be @("Test_A", "Test_B", "Test_C")
    }
}
