#Requires -Modules Pester
<#
.SYNOPSIS
    Issue #2051: the modal watchdog that keeps unattended test_vba runs from hanging.
      - Classify / ChooseButton: pure classification of a #32770 dialog by title, text and
        button captions (compile, runtime, modal) and the button that aborts the VBA call;
      - FindDialogs and the watcher thread against REAL #32770 dialogs: a child PowerShell
        process this test starts shows a MessageBox. No Access is started;
      - the watcher terminates only the PID it was given, only when the process name matches,
        and only when kills are allowed. Start-DysflowModalWatcher derives that from the offline
        Pester guard, so library seams never kill under the guard (#1948).
.NOTES
    The watcher tests construct Dysflow.ModalWatcher directly with killAllowed = true and only
    ever target a child process this file started; AfterEach stops any child still alive.
    Real-window tests open MessageBoxes on the desktop: they run only with
    DYSFLOW_PESTER_REAL_WINDOWS=1 on an interactive Windows session.
#>

BeforeAll {
    . (Resolve-Path (Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1")).Path
    . (Resolve-Path (Join-Path $PSScriptRoot ".." "lib" "dysflow-modal-watcher.ps1")).Path
    Initialize-DysflowModalWatcherType

    $script:Children = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()

    # A child PowerShell that shows a real MessageBox, then exits with $ExitCode.
    function Start-DialogChild {
        Param([string]$Title, [string]$Text, [int]$ExitCode = 7)
        $command = "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show('$Text', '$Title'); exit $ExitCode"
        $child = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-Command", $command) -PassThru -WindowStyle Hidden
        $script:Children.Add($child)
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            if (@([Dysflow.ModalWatcher]::FindDialogs($child.Id)).Count -gt 0) { return $child }
            Start-Sleep -Milliseconds 200
        }
        throw "The child process $($child.Id) never showed its dialog."
    }

    function Start-SleepingChild {
        $child = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-Command", "Start-Sleep -Seconds 60") -PassThru -WindowStyle Hidden
        $script:Children.Add($child)
        return $child
    }

    function Wait-Detection {
        Param($Watcher, [int]$TimeoutMs = 15000)
        $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
        while ((Get-Date) -lt $deadline) {
            if ($null -ne $Watcher.Detection) { return $Watcher.Settle(10000) }
            Start-Sleep -Milliseconds 100
        }
        return $null
    }

}

BeforeDiscovery {
    # Real-window tests open MessageBoxes on the desktop, so they are opt-in.
    $script:CanShowWindows = ($IsWindows -ne $false) -and [Environment]::UserInteractive -and $env:DYSFLOW_PESTER_REAL_WINDOWS -eq '1'
}

Describe "Modal watcher (#2051)" {
AfterAll {
    foreach ($child in @($script:Children)) {
        if (-not $child.HasExited) { Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue }
    }
}
AfterEach {
    foreach ($child in @($script:Children)) {
        if (-not $child.HasExited) { Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue }
    }
    $script:Children.Clear()
}

Describe "Classify (#2051)" {
    It "classifies the <name> VBE compile dialog as compile" -ForEach @(
        @{ name = "Spanish"; title = "Microsoft Visual Basic para Aplicaciones"; text = "Error de compilación:`n`nNo se encontró el método o el dato miembro"; buttons = @("Aceptar", "Ayuda") }
        @{ name = "English"; title = "Microsoft Visual Basic for Applications"; text = "Compile error:`n`nMethod or data member not found"; buttons = @("OK", "Help") }
        @{ name = "prefix-less (#1911)"; title = "Microsoft Visual Basic para Aplicaciones"; text = "No se encontró el método o el dato miembro"; buttons = @("Aceptar", "Ayuda") }
    ) {
        [Dysflow.ModalWatcher]::Classify($title, $text, [string[]]$buttons) | Should -Be "compile"
    }

    It "classifies a dialog with a <caption> button as runtime" -ForEach @(
        @{ caption = "&Debug"; buttons = @("&Continue", "&End", "&Debug", "&Help") }
        @{ caption = "&Depurar"; buttons = @("&Continuar", "&Finalizar", "&Depurar", "&Ayuda") }
    ) {
        [Dysflow.ModalWatcher]::Classify("Microsoft Visual Basic", "Run-time error '91'", [string[]]$buttons) | Should -Be "runtime"
    }

    It "classifies a MsgBox as modal" {
        [Dysflow.ModalWatcher]::Classify("Microsoft Access", "Registro guardado", [string[]]@("Aceptar")) | Should -Be "modal"
    }

    It "accepts null and empty inputs" {
        [Dysflow.ModalWatcher]::Classify($null, $null, $null) | Should -Be "modal"
        [Dysflow.ModalWatcher]::Classify("", "", [string[]]@()) | Should -Be "modal"
    }
}

Describe "ModuleFromTitle (#2051)" {
    It "reads the module from the VBE title in break mode" {
        [Dysflow.ModalWatcher]::ModuleFromTitle("Microsoft Visual Basic para Aplicaciones - smoke-broken-sandbox [interrupción] - [modBroken (Código)]") | Should -Be "modBroken"
        [Dysflow.ModalWatcher]::ModuleFromTitle("Microsoft Visual Basic for Applications - Db1 [break] - [Form_frmMain (Code)]") | Should -Be "Form_frmMain"
    }

    It "returns null when the title names no module" {
        [Dysflow.ModalWatcher]::ModuleFromTitle("Microsoft Visual Basic para Aplicaciones - smoke") | Should -BeNullOrEmpty
        [Dysflow.ModalWatcher]::ModuleFromTitle($null) | Should -BeNullOrEmpty
    }
}

Describe "ChooseButton (#2051)" {
    It "presses OK for compile, End for runtime, nothing for modal" {
        [Dysflow.ModalWatcher]::ChooseButton("compile", [string[]]@("Aceptar", "Ayuda")) | Should -Be "Aceptar"
        [Dysflow.ModalWatcher]::ChooseButton("compile", [string[]]@("OK", "Help")) | Should -Be "OK"
        [Dysflow.ModalWatcher]::ChooseButton("runtime", [string[]]@("Continue", "End", "Debug")) | Should -Be "End"
        [Dysflow.ModalWatcher]::ChooseButton("runtime", [string[]]@("Continuar", "&Finalizar", "Depurar")) | Should -Be "&Finalizar"
        [Dysflow.ModalWatcher]::ChooseButton("modal", [string[]]@("OK")) | Should -BeNullOrEmpty
        [Dysflow.ModalWatcher]::ChooseButton("compile", $null) | Should -BeNullOrEmpty
    }
}

Describe "Real dialogs (#2051)" {
    It "reads the title, text and buttons of a real dialog" -Skip:(-not $script:CanShowWindows) {
        $child = Start-DialogChild -Title "Aviso de prueba" -Text "Texto del aviso"
        $dialog = @([Dysflow.ModalWatcher]::FindDialogs($child.Id))[0]
        $dialog.Title | Should -Be "Aviso de prueba"
        $dialog.Text | Should -Be "Texto del aviso"
        @($dialog.Buttons).Count | Should -BeGreaterThan 0
        $dialog.Kind | Should -Be "modal"
    }

    It "terminates only the owned child for a plain modal" -Skip:(-not $script:CanShowWindows) {
        $child = Start-DialogChild -Title "Microsoft Access" -Text "Registro guardado"
        $bystander = Start-SleepingChild
        $watcher = New-Object Dysflow.ModalWatcher($child.Id, $child.ProcessName, 200, 0, 5000, $true)
        try {
            $watcher.Start()
            $detection = Wait-Detection -Watcher $watcher
            $detection.Kind | Should -Be "modal"
            $detection.Text | Should -Be "Registro guardado"
            $detection.Action | Should -Be "terminated"
            $child.WaitForExit(10000) | Should -BeTrue
            $bystander.HasExited | Should -BeFalse
        } finally { $watcher.Dispose() }
    }

    It "presses OK on a compile dialog, then stops the owned PID" -Skip:(-not $script:CanShowWindows) {
        $child = Start-DialogChild -Title "Microsoft Visual Basic for Applications" -Text "Compile error: Variable not defined" -ExitCode 7
        $watcher = New-Object Dysflow.ModalWatcher($child.Id, $child.ProcessName, 200, 0, 5000, $true)
        try {
            $watcher.Start()
            $detection = Wait-Detection -Watcher $watcher
            $detection.Kind | Should -Be "compile"
            $detection.Action | Should -BeLike "pressed-then-terminated:*"
            $child.WaitForExit(10000) | Should -BeTrue
        } finally { $watcher.Dispose() }
    }

    It "refuses to terminate a process whose name is not the expected one" -Skip:(-not $script:CanShowWindows) {
        $child = Start-DialogChild -Title "Microsoft Access" -Text "Otro aviso"
        $watcher = New-Object Dysflow.ModalWatcher($child.Id, "MSACCESS", 200, 0, 5000, $true)
        try {
            $watcher.Start()
            $detection = Wait-Detection -Watcher $watcher
            $detection.Action | Should -BeLike "refused:*"
            $child.HasExited | Should -BeFalse
        } finally { $watcher.Dispose() }
    }

    It "does not terminate when kills are not allowed" -Skip:(-not $script:CanShowWindows) {
        $child = Start-DialogChild -Title "Microsoft Access" -Text "Aviso guardado"
        $watcher = New-Object Dysflow.ModalWatcher($child.Id, $child.ProcessName, 200, 0, 5000, $false)
        try {
            $watcher.Start()
            (Wait-Detection -Watcher $watcher).Action | Should -Be "guarded"
            $child.HasExited | Should -BeFalse
        } finally { $watcher.Dispose() }
    }
}

Describe "Stall detection (#2051)" {
    It "terminates the owned child after StallMs without a beat" {
        $child = Start-SleepingChild
        $watcher = New-Object Dysflow.ModalWatcher($child.Id, $child.ProcessName, 200, 1500, 5000, $true)
        try {
            $watcher.Start()
            $detection = Wait-Detection -Watcher $watcher -TimeoutMs 10000
            $detection.Kind | Should -Be "stalled"
            $detection.Action | Should -Be "terminated"
            $child.WaitForExit(10000) | Should -BeTrue
        } finally { $watcher.Dispose() }
    }

    It "does not report a stall while the run keeps beating" {
        $child = Start-SleepingChild
        $watcher = New-Object Dysflow.ModalWatcher($child.Id, $child.ProcessName, 200, 1500, 5000, $true)
        try {
            $watcher.Start()
            for ($i = 0; $i -lt 10; $i++) { $watcher.Beat(); Start-Sleep -Milliseconds 300 }
            $watcher.Detection | Should -BeNullOrEmpty
            $child.HasExited | Should -BeFalse
        } finally { $watcher.Dispose() }
    }

    It "never stalls when StallMs is 0" {
        $child = Start-SleepingChild
        $watcher = New-Object Dysflow.ModalWatcher($child.Id, $child.ProcessName, 200, 0, 5000, $true)
        try {
            $watcher.Start()
            Start-Sleep -Milliseconds 1500
            $watcher.Detection | Should -BeNullOrEmpty
        } finally { $watcher.Dispose() }
    }
}

Describe "Start-DysflowModalWatcher (#2051)" {
    It "returns null for an unattributed PID" {
        Start-DysflowModalWatcher -AccessPid 0 | Should -BeNullOrEmpty
    }

    It "returns null when the COM layer is mocked" {
        $previous = $env:DYSFLOW_MOCK_COM
        $env:DYSFLOW_MOCK_COM = '1'
        try { Start-DysflowModalWatcher -AccessPid 4242 | Should -BeNullOrEmpty }
        finally { $env:DYSFLOW_MOCK_COM = $previous }
    }

    It "never kills under the offline Pester guard" {
        $child = Start-SleepingChild
        $watcher = Start-DysflowModalWatcher -AccessPid $child.Id -ExpectedProcessName $child.ProcessName -PollMs 200 -StallMs 1000
        try {
            (Wait-Detection -Watcher $watcher -TimeoutMs 10000).Action | Should -Be "guarded"
            $child.HasExited | Should -BeFalse
        } finally { $watcher.Dispose() }
    }
}

Describe "New-DysflowModalFailure (#2051)" {
    BeforeAll {
        function New-Detection { Param($Kind, $Title = "T", $Text = "X", $Buttons = @("OK"), $Action = "pressed")
            [pscustomobject]@{ Kind = $Kind; Title = $Title; Text = $Text; Buttons = [string[]]$Buttons; Action = $Action } }
    }

    It "maps <kind> to <code>" -ForEach @(
        @{ kind = "compile"; code = "VBA_COMPILE_ERROR" }
        @{ kind = "runtime"; code = "VBA_RUNTIME_ERROR_DIALOG" }
        @{ kind = "modal"; code = "VBA_MODAL_BLOCKED" }
        @{ kind = "stalled"; code = "VBA_TEST_STALLED" }
    ) {
        $failure = New-DysflowModalFailure -Detection (New-Detection -Kind $kind) -CurrentTest "Test_A" -StallMs 900
        $failure.ok | Should -BeFalse
        $failure.phase | Should -Be "test"
        $failure.error.code | Should -Be $code
        $failure.error.details.currentTest | Should -Be "Test_A"
    }

    It "carries the dialog for dialog kinds and component and line only for compile" {
        $compile = New-DysflowModalFailure -Detection (New-Detection -Kind compile -Title "VBA" -Text "Compile error" -Buttons @("OK", "Help")) -CurrentTest "Test_A" -ModuleName "modFoo" -Line 12
        $compile.error.details.dialog.title | Should -Be "VBA"
        $compile.error.details.dialog.text | Should -Be "Compile error"
        @($compile.error.details.dialog.buttons) | Should -Be @("OK", "Help")
        $compile.component | Should -Be "modFoo"
        $compile.line | Should -Be 12

        $modal = New-DysflowModalFailure -Detection (New-Detection -Kind modal) -CurrentTest "Test_A"
        $modal.PSObject.Properties.Name | Should -Not -Contain "component"
        $modal.PSObject.Properties.Name | Should -Not -Contain "line"
        $modal.error.details.dialog.title | Should -Be "T"
    }

    It "carries stallTimeoutMs and no dialog for a stall" {
        $stalled = New-DysflowModalFailure -Detection (New-Detection -Kind stalled -Action terminated) -CurrentTest "Test_B" -StallMs 900
        $stalled.error.details.stallTimeoutMs | Should -Be 900
        $stalled.error.details.Contains("dialog") | Should -BeFalse
        $stalled.error.message | Should -BeLike "*Test_B*900 ms*"
    }
}
}
