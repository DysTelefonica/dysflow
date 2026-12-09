#Requires -Modules Pester
<#
.SYNOPSIS
    Issue #2053: opt-in compile of the user's binary through a verified copy and backup.
      - Plan mode (-ReadOnly) inspects a temporary copy only, reports targetPath, planned backupPath,
        and currentlyCompiled, and writes nothing to the project directory;
      - Apply mode probes exclusive availability first (ACCESS_DATABASE_LOCKED before any copy);
      - Compile targets only the temporary sandbox copy (guarded by Assert-TestSandboxCompileTarget);
      - Compile errors (both headless IsCompiled=false and dismissed #2051 compile dialogs) emit
        VBA_COMPILE_ERROR with phase="compile", leave the original byte-identical, write no backup,
        and delete the sandbox copy;
      - Document-module projects that cannot reach IsCompiled headlessly (#543/#547) report
        compiled=false, verified=false, backupPath=$null and leave the original untouched;
      - Replace-CompiledBinaryWithBackup refuses when the backup is missing or its size/SHA-256
        diverges from the original, leaving the original intact;
      - On clean compile, a byte-identical pre-compile backup is written before replacing the
        original, the replacement is verified by size and SHA-256, and no temp copy remains.
#>

BeforeAll {
    . (Resolve-Path (Join-Path $PSScriptRoot ".." "lib" "dysflow-modal-watcher.ps1")).Path
    $script:PreviousMockCom = $env:DYSFLOW_MOCK_COM
    $env:DYSFLOW_MOCK_COM = '1'

    $script:VbaManagerPath   = Join-Path $PSScriptRoot ".." "dysflow-vba-manager.ps1"
    $script:SharedModulePath = Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1"

    . (Resolve-Path $script:SharedModulePath).Path

    $script:ManagerAst = [System.Management.Automation.Language.Parser]::ParseFile(
        (Resolve-Path $script:VbaManagerPath).Path, [ref]$null, [ref]$null)
    foreach ($fnName in @(
        'Write-DysflowResult',
        'Close-AccessDatabase',
        'Complete-AccessSessionClose',
        'Get-TestSandboxPath',
        'Remove-TestSandbox',
        'Assert-TestSandboxCompileTarget',
        'Invoke-TestSandboxCompile',
        'Get-PreCompileBackupPath',
        'Replace-CompiledBinaryWithBackup',
        'Invoke-CompileBinaryAction'
    )) {
        $fnAst = $script:ManagerAst.FindAll(
            { $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $fnName },
            $true
        ) | Select-Object -First 1
        if ($fnAst) { Invoke-Expression $fnAst.Extent.Text }
    }

    function Write-Status { param([string]$Message, $Color) }
    function Close-TargetAccessDbIfOpen { param([string]$AccessPath) }
    function Restore-AllowBypassKey { param([string]$AccessPath, [string]$Password, $OriginalState) }
    function Restore-StartupFeatures { param([string]$AccessPath, [string]$Password, $RestoreInfo) }

    function Test-AccessDatabaseExclusiveAvailable {
        param([string]$AccessPath)
        $script:Observed.LockProbes += $AccessPath
        return (-not [bool]$script:LockState.Locked)
    }

    function Open-AccessDatabase {
        param($AccessPath, $Password, [switch]$AllowStartupExecution)
        $script:Observed.OpenedPaths += $AccessPath
        $projectPath = if ($script:FakeProjectPath) { $script:FakeProjectPath } else { $AccessPath }
        return New-FakeAccessSession -OwnedPid 5150 -ProjectPath $projectPath -SandboxFile $AccessPath
    }

    function Start-DysflowModalWatcher {
        param([int]$AccessPid, [string]$ExpectedProcessName = "MSACCESS", [int]$PollMs = 500, [int]$StallMs = 0, [int]$GraceMs = 10000)
        return $script:FakeWatcher
    }

    function New-FakeAccessApplication {
        param([string]$ProjectPath, [string]$SandboxFile)
        $access = [pscustomobject]@{
            AutomationSecurity = 1
            IsCompiled         = [bool]$script:Compile.InitiallyCompiled
            CurrentProject     = [pscustomobject]@{ FullName = $ProjectPath }
            SandboxFile        = $SandboxFile
            VBE                = [pscustomobject]@{
                SelectedVBComponent = [pscustomobject]@{ Name = "modBroken" }
                ActiveCodePane      = $null
                ActiveVBProject     = [pscustomobject]@{
                    VBComponents = @(
                        [pscustomobject]@{ Name = "modMain"; Type = 1; CodeModule = [pscustomobject]@{ CountOfLines = 12 } }
                        [pscustomobject]@{ Name = "Form_frmMain"; Type = 100; CodeModule = [pscustomobject]@{ CountOfLines = [int]$script:Compile.DocumentCodeLines } }
                    )
                }
            }
        }
        $access | Add-Member -MemberType ScriptMethod -Name RunCommand -Value {
            param($command)
            $script:Observed.RunCommands += [int]$command
            if ($script:Compile.Throws) { throw "Compile error in module modBroken" }
            if ([int]$command -eq 126) {
                $this.IsCompiled = [bool]$script:Compile.CompilesTo
                if ($this.IsCompiled -and $this.SandboxFile -and (Test-Path -LiteralPath $this.SandboxFile)) {
                    [System.IO.File]::WriteAllBytes($this.SandboxFile, $script:CompiledBytes)
                }
            }
        }
        $access | Add-Member -MemberType ScriptMethod -Name CloseCurrentDatabase -Value { }
        $access | Add-Member -MemberType ScriptMethod -Name Quit -Value { param($opt) }
        return $access
    }

    function New-FakeAccessSession {
        param($OwnedPid, [string]$ProjectPath, [string]$SandboxFile)
        $access = New-FakeAccessApplication -ProjectPath $ProjectPath -SandboxFile $SandboxFile
        $canonical = [pscustomobject]@{
            AccessApplication          = $access
            OwnedPid                   = $OwnedPid
            PidAttributed              = ($null -ne $OwnedPid)
            OriginalAutomationSecurity = 1
            EditSaved                  = $false
        }
        return [pscustomobject]@{
            AccessApplication = $access
            Vbe               = $null
            VbProject         = [pscustomobject]@{ Id = "vbp" }
            OriginalBypass    = [pscustomobject]@{ Exists = $true; Value = $false }
            StartupInfo       = [pscustomobject]@{ RenamedAutoExec = $false }
            ProcessId         = $OwnedPid
            CanonicalSession  = $canonical
        }
    }

    function Invoke-CompileBinaryThenClose {
        param([string]$SourcePath, [switch]$ReadOnly)
        $session = $null
        $writer = [System.IO.StringWriter]::new()
        $previous = [Console]::Out
        [Console]::SetOut($writer)
        $runError = $null
        try {
            $script:DeferDysflowResult = $true
            $script:PendingDysflowResult = $null
            $script:HasDysflowResultEmitted = $false
            try {
                Invoke-CompileBinaryAction -Session ([ref]$session) -AccessPath $SourcePath -ReadOnly:$ReadOnly -Json
            } catch {
                $runError = $_
            } finally {
                $null = Complete-AccessSessionClose -Session $session -AccessPath $SourcePath -Password ""
            }
        } finally {
            [Console]::SetOut($previous)
        }
        $line = ($writer.ToString() -split "`r?`n" | Where-Object { $_ -like 'DYSFLOW_RESULT *' } | Select-Object -Last 1)
        $payload = if ($line) { ($line -replace '^DYSFLOW_RESULT\s+', '') | ConvertFrom-Json } else { $null }
        return [pscustomobject]@{ Payload = $payload; Error = $runError; Output = $writer.ToString() }
    }
}

AfterAll {
    if ($null -eq $script:PreviousMockCom) {
        Remove-Item Env:DYSFLOW_MOCK_COM -ErrorAction SilentlyContinue
    } else {
        $env:DYSFLOW_MOCK_COM = $script:PreviousMockCom
    }
}

Describe "Invoke-CompileBinaryAction and Replace-CompiledBinaryWithBackup (#2053)" {
    BeforeEach {
        $script:TestDir = Join-Path ([System.IO.Path]::GetTempPath()) ("dysflow-2053-pester-" + [guid]::NewGuid().ToString("N"))
        [System.IO.Directory]::CreateDirectory($script:TestDir) | Out-Null
        $script:SourcePath = Join-Path $script:TestDir "App.accdb"
        $script:OriginalBytes = [System.Text.Encoding]::UTF8.GetBytes("ORIGINAL-UNCOMPILED-ACCDB-BYTES")
        $script:CompiledBytes = [System.Text.Encoding]::UTF8.GetBytes("COMPILED-ACCDB-BYTES-AFTER-126")
        [System.IO.File]::WriteAllBytes($script:SourcePath, $script:OriginalBytes)

        $script:Observed = @{
            OpenedPaths = @()
            RunCommands = @()
            LockProbes  = @()
        }
        $script:LockState = @{ Locked = $false }
        $script:Compile = @{
            InitiallyCompiled = $false
            CompilesTo        = $true
            DocumentCodeLines = 0
            Throws            = $false
        }
        $script:FakeProjectPath = $null
        $script:FakeWatcher = $null
    }

    AfterEach {
        if ($script:TestDir -and (Test-Path -LiteralPath $script:TestDir)) {
            Remove-Item -LiteralPath $script:TestDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "plan mode (-ReadOnly) inspects a temp copy only, reports currentlyCompiled and planned backupPath, and writes nothing" {
        $outcome = Invoke-CompileBinaryThenClose -SourcePath $script:SourcePath -ReadOnly

        $outcome.Error | Should -BeNullOrEmpty
        $outcome.Payload.dryRun | Should -BeTrue
        $outcome.Payload.willExecute | Should -BeFalse
        $outcome.Payload.targetPath | Should -Be ([System.IO.Path]::GetFullPath($script:SourcePath))
        $outcome.Payload.backupPath | Should -Match '\.pre-compile-\d{8}-\d{9}\.accdb$'
        $outcome.Payload.currentlyCompiled | Should -BeFalse
        $script:Observed.RunCommands | Should -BeNullOrEmpty
        $script:Observed.OpenedPaths.Count | Should -Be 1
        $script:Observed.OpenedPaths[0] | Should -Not -Be $script:SourcePath
        (Test-Path -LiteralPath $script:Observed.OpenedPaths[0]) | Should -BeFalse
        @(Get-ChildItem -LiteralPath $script:TestDir).Count | Should -Be 1
        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
    }

    It "refuses a locked .accdb before creating any sandbox copy or backup" {
        $script:LockState.Locked = $true

        $outcome = Invoke-CompileBinaryThenClose -SourcePath $script:SourcePath

        $outcome.Error | Should -Not -BeNullOrEmpty
        ([string]$outcome.Error.Exception.Message) | Should -Match '^ACCESS_DATABASE_LOCKED:'
        $script:Observed.OpenedPaths | Should -BeNullOrEmpty
        @(Get-ChildItem -LiteralPath $script:TestDir).Count | Should -Be 1
        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
    }

    It "returns VBA_COMPILE_ERROR on headless compile failure, leaves original byte-identical, writes no backup, and removes the copy" {
        $script:Compile.CompilesTo = $false

        $outcome = Invoke-CompileBinaryThenClose -SourcePath $script:SourcePath

        $outcome.Error | Should -Not -BeNullOrEmpty
        $outcome.Payload.ok | Should -BeFalse
        $outcome.Payload.phase | Should -Be "compile"
        $outcome.Payload.error.code | Should -Be "VBA_COMPILE_ERROR"
        $outcome.Payload.component | Should -Be "modBroken"
        (Test-Path -LiteralPath $script:Observed.OpenedPaths[0]) | Should -BeFalse
        @(Get-ChildItem -LiteralPath $script:TestDir).Count | Should -Be 1
        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
    }

    It "surfaces a #2051 compile dialog detected by the watcher as phase='compile' VBA_COMPILE_ERROR and leaves the original untouched" {
        $detection = [pscustomobject]@{
            Kind    = "compile"
            Action  = "pressed"
            Title   = "Microsoft Visual Basic for Applications"
            Text    = "Compile error:`nSyntax error"
            Buttons = @("OK", "Help")
            Module  = "modBrokenDialog"
        }
        $watcher = [pscustomobject]@{ Detection = $detection }
        $watcher | Add-Member -MemberType ScriptMethod -Name Release -Value { }
        $watcher | Add-Member -MemberType ScriptMethod -Name Settle -Value { param($ms) return $this.Detection }
        $watcher | Add-Member -MemberType ScriptMethod -Name Dispose -Value { }
        $script:FakeWatcher = $watcher
        $script:Compile.CompilesTo = $false

        $outcome = Invoke-CompileBinaryThenClose -SourcePath $script:SourcePath

        $outcome.Error | Should -Not -BeNullOrEmpty
        $outcome.Payload.ok | Should -BeFalse
        $outcome.Payload.phase | Should -Be "compile"
        $outcome.Payload.error.code | Should -Be "VBA_COMPILE_ERROR"
        $outcome.Payload.component | Should -Be "modBrokenDialog"
        $outcome.Payload.error.details.dialog.title | Should -Be "Microsoft Visual Basic for Applications"
        $outcome.Payload.error.details.PSObject.Properties['currentTest'] | Should -BeNullOrEmpty
        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
        @(Get-ChildItem -LiteralPath $script:TestDir).Count | Should -Be 1
    }

    It "reports compiled=false and verified=false without replacing the original when document modules stay uncompiled headlessly (#543/#547)" {
        $script:Compile.CompilesTo = $false
        $script:Compile.DocumentCodeLines = 15

        $outcome = Invoke-CompileBinaryThenClose -SourcePath $script:SourcePath

        $outcome.Error | Should -BeNullOrEmpty
        $outcome.Payload.dryRun | Should -BeFalse
        $outcome.Payload.compiled | Should -BeFalse
        $outcome.Payload.verified | Should -BeFalse
        $outcome.Payload.backupPath | Should -BeNullOrEmpty
        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
        @(Get-ChildItem -LiteralPath $script:TestDir).Count | Should -Be 1
    }

    It "writes a byte-identical backup, replaces the original with the compiled copy, verifies hash/size, and cleans up the temp copy" {
        $outcome = Invoke-CompileBinaryThenClose -SourcePath $script:SourcePath

        $outcome.Error | Should -BeNullOrEmpty
        $outcome.Payload.dryRun | Should -BeFalse
        $outcome.Payload.compiled | Should -BeTrue
        $outcome.Payload.verified | Should -BeTrue
        $backupPath = [string]$outcome.Payload.backupPath
        $backupPath | Should -Not -BeNullOrEmpty
        (Test-Path -LiteralPath $backupPath) | Should -BeTrue
        [System.IO.File]::ReadAllBytes($backupPath) | Should -Be $script:OriginalBytes
        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:CompiledBytes
        (Test-Path -LiteralPath $script:Observed.OpenedPaths[0]) | Should -BeFalse
    }

    It "refuses to compile if Assert-TestSandboxCompileTarget sees the user's accessPath open in Access" {
        $script:FakeProjectPath = $script:SourcePath

        $outcome = Invoke-CompileBinaryThenClose -SourcePath $script:SourcePath

        $outcome.Error | Should -Not -BeNullOrEmpty
        ([string]$outcome.Error.Exception.Message) | Should -Match 'Refusing to compile'
        $script:Observed.RunCommands | Should -BeNullOrEmpty
        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
    }

    It "Replace-CompiledBinaryWithBackup refuses when the backup disappears before verification and leaves the original intact" {
        $compiledCopy = Join-Path $script:TestDir "compiled-copy.accdb"
        $backupPath = Join-Path $script:TestDir "App.pre-compile-20261208-100000000.accdb"
        [System.IO.File]::WriteAllBytes($compiledCopy, $script:CompiledBytes)

        {
            Replace-CompiledBinaryWithBackup -AccessPath $script:SourcePath -CompiledCopyPath $compiledCopy -BackupPath $backupPath -BeforeSwapHook {
                Remove-Item -LiteralPath $backupPath -Force
            }
        } | Should -Throw "*backup*missing*"

        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
    }

    It "Replace-CompiledBinaryWithBackup refuses when the backup hash check fails and leaves the original intact" {
        $compiledCopy = Join-Path $script:TestDir "compiled-copy.accdb"
        $backupPath = Join-Path $script:TestDir "App.pre-compile-20261208-100000001.accdb"
        [System.IO.File]::WriteAllBytes($compiledCopy, $script:CompiledBytes)

        {
            Replace-CompiledBinaryWithBackup -AccessPath $script:SourcePath -CompiledCopyPath $compiledCopy -BackupPath $backupPath -BeforeSwapHook {
                [System.IO.File]::WriteAllBytes($backupPath, [System.Text.Encoding]::UTF8.GetBytes("CORRUPTED-BACKUP"))
            }
        } | Should -Throw "*backup verification failed*"

        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
    }

    It "Replace-CompiledBinaryWithBackup retries a transient sharing violation injected via BeforeSwapHook and succeeds" {
        $compiledCopy = Join-Path $script:TestDir "compiled-copy.accdb"
        $backupPath = Join-Path $script:TestDir "App.pre-compile-20261209-100000002.accdb"
        [System.IO.File]::WriteAllBytes($compiledCopy, $script:CompiledBytes)
        $holders = [System.Collections.Generic.List[System.IDisposable]]::new()
        $bgPowerShells = [System.Collections.Generic.List[powershell]]::new()
        try {
            Replace-CompiledBinaryWithBackup -AccessPath $script:SourcePath -CompiledCopyPath $compiledCopy -BackupPath $backupPath -BeforeSwapHook {
                $handleToRelease = [System.IO.File]::Open($script:SourcePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
                $holders.Add($handleToRelease)
                $bgPs = [powershell]::Create()
                $null = $bgPs.AddScript({
                    param([System.IO.FileStream]$Stream)
                    [System.Threading.Thread]::Sleep(250)
                    $Stream.Dispose()
                }).AddArgument($handleToRelease)
                $null = $bgPs.BeginInvoke()
                $bgPowerShells.Add($bgPs)
            }
        } finally {
            foreach ($bg in $bgPowerShells) { try { $bg.Dispose() } catch {} }
            foreach ($h in $holders) { try { $h.Dispose() } catch {} }
        }

        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:CompiledBytes
        (Test-Path -LiteralPath $backupPath) | Should -BeTrue
        [System.IO.File]::ReadAllBytes($backupPath) | Should -Be $script:OriginalBytes
        @(Get-ChildItem -LiteralPath $script:TestDir -Filter "*.compile-staging-*").Count | Should -Be 0
    }

    It "Replace-CompiledBinaryWithBackup succeeds via verified copy fallback when a watcher holds ReadWrite without FileShare.Delete" {
        $compiledCopy = Join-Path $script:TestDir "compiled-copy.accdb"
        $backupPath = Join-Path $script:TestDir "App.pre-compile-20261209-100000003.accdb"
        [System.IO.File]::WriteAllBytes($compiledCopy, $script:CompiledBytes)
        $holders = [System.Collections.Generic.List[System.IDisposable]]::new()
        try {
            Replace-CompiledBinaryWithBackup -AccessPath $script:SourcePath -CompiledCopyPath $compiledCopy -BackupPath $backupPath -BeforeSwapHook {
                $holders.Add([System.IO.File]::Open($script:SourcePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite))
            }
        } finally {
            foreach ($h in $holders) { try { $h.Dispose() } catch {} }
        }

        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:CompiledBytes
        (Test-Path -LiteralPath $backupPath) | Should -BeTrue
        [System.IO.File]::ReadAllBytes($backupPath) | Should -Be $script:OriginalBytes
        @(Get-ChildItem -LiteralPath $script:TestDir -Filter "*.compile-staging-*").Count | Should -Be 0
    }

    It "Invoke-CompileBinaryAction surfaces typed BINARY_REPLACE_LOCKED, leaves original hash unchanged, and removes unneeded backup and staging files on a persistent lock" {
        $holders = [System.Collections.Generic.List[System.IDisposable]]::new()
        try {
            $session = $null
            $writer = [System.IO.StringWriter]::new()
            $previous = [Console]::Out
            [Console]::SetOut($writer)
            $runError = $null
            try {
                $script:DeferDysflowResult = $true
                $script:PendingDysflowResult = $null
                $script:HasDysflowResultEmitted = $false
                try {
                    Invoke-CompileBinaryAction -Session ([ref]$session) -AccessPath $script:SourcePath -Json -BeforeSwapHook {
                        $holders.Add([System.IO.File]::Open($script:SourcePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None))
                    }
                } catch {
                    $runError = $_
                } finally {
                    $null = Complete-AccessSessionClose -Session $session -AccessPath $script:SourcePath -Password ""
                }
            } finally {
                [Console]::SetOut($previous)
            }
        } finally {
            foreach ($h in $holders) { try { $h.Dispose() } catch {} }
        }

        $runError | Should -Not -BeNullOrEmpty
        ([string]$runError.Exception.Message) | Should -Match '^BINARY_REPLACE_LOCKED:'
        $line = ($writer.ToString() -split "`r?`n" | Where-Object { $_ -like 'DYSFLOW_RESULT *' } | Select-Object -Last 1)
        $payload = ($line -replace '^DYSFLOW_RESULT\s+', '') | ConvertFrom-Json
        $payload.ok | Should -BeFalse
        $payload.phase | Should -Be "replace"
        $payload.error.code | Should -Be "BINARY_REPLACE_LOCKED"
        $payload.error.details.originalUntouched | Should -BeTrue
        $payload.error.details.backupPath | Should -BeNullOrEmpty

        [System.IO.File]::ReadAllBytes($script:SourcePath) | Should -Be $script:OriginalBytes
        @(Get-ChildItem -LiteralPath $script:TestDir).Count | Should -Be 1
    }
}
