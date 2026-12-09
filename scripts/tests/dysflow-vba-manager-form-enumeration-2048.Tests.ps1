#Requires -Modules Pester
<#
.SYNOPSIS
    Issues #2048 & #2049 — when `CurrentProject.AllForms` / `AllReports` omits a form or report
    whose VBE Type-100 document module (`Form_<Name>` / `Report_<Name>`) or DAO container entry
    exists:
      - `Get-FrontendInventory` (`list_objects`) still reports `<Name>` in `forms` / `reports`;
      - `Get-AccessObjectNames` falls back to DAO `CurrentDb().Containers("Forms"|"Reports").Documents`;
      - whole-project `Invoke-ExportAction` (`export_all` and whole-project `verify_code`) still
        targets `Form_<Name>` / `Report_<Name>`, and emits a structured `warnings[]` entry rather
        than a silent clean export when `Export-VbaModule` fails on that document.
#>

BeforeAll {
    $script:VbaManagerPath = Join-Path $PSScriptRoot ".." "dysflow-vba-manager.ps1"
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(
        (Resolve-Path $script:VbaManagerPath).Path, [ref]$null, [ref]$null)
    foreach ($fnName in @('Get-AccessObjectNames', 'Merge-DocumentModuleObjectNames',
                          'Get-FrontendInventory', 'Invoke-ExportAction')) {
        $fnAst = $ast.FindAll(
            { $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $fnName },
            $true
        ) | Select-Object -First 1
        if (-not $fnAst) { throw "$fnName not found in $($script:VbaManagerPath)" }
        Invoke-Expression $fnAst.Extent.Text
    }

    function Write-Status { param([string]$Message, $Color) }
    function Test-AccessSessionRpcFault { param($ErrorRecord) return $false }
    function Test-AccessSessionDead { param($Session) return $false }
    function Write-Utf8NoBom { param([string]$Path, [string]$Text) }
    Set-Item -Path function:Write-DysflowResult -Value {
        param($Result, $Depth)
        $script:LastDysflowResult = $Result
    }

    function New-IndexedCollection {
        param([object[]]$Items = @(), [switch]$OneBased)
        $col = [pscustomobject]@{
            _Items   = @($Items)
            _OneBase = [bool]$OneBased
            Count    = @($Items).Count
        }
        $col | Add-Member -MemberType ScriptMethod -Name Item -Value {
            param($IndexOrName)
            if ($IndexOrName -is [int]) {
                $idx = if ($this._OneBase) { $IndexOrName - 1 } else { $IndexOrName }
                return $this._Items[$idx]
            }
            return ($this._Items | Where-Object { $_.Name -ieq [string]$IndexOrName } | Select-Object -First 1)
        }
        return $col
    }
}

Describe "Form and report enumeration fallback (#2048, #2049)" {
    BeforeEach {
        $script:LastDysflowResult = $null
        $script:ExportVerbose = $false
        $script:ExportManifest = $null
        $script:ExportedCalls = @()
    }

    It "recovers forms and reports from Type-100 document modules in Get-FrontendInventory when AllForms is empty" {
        $app = [pscustomobject]@{
            CurrentProject = [pscustomobject]@{
                AllForms   = (New-IndexedCollection -Items @())
                AllReports = (New-IndexedCollection -Items @())
            }
        }
        $vbComponents = New-IndexedCollection -OneBased -Items @(
            [pscustomobject]@{ Name = "Entorno"; Type = 1 },
            [pscustomobject]@{ Name = "Usuario"; Type = 2 },
            [pscustomobject]@{ Name = "Form_FormPrincipal"; Type = 100 },
            [pscustomobject]@{ Name = "Report_RptResumen"; Type = 100 },
            [pscustomobject]@{ Name = "Form_TempSccObj1"; Type = 100 }
        )
        $vbProject = [pscustomobject]@{ VBComponents = $vbComponents }

        $inventory = Get-FrontendInventory -AccessApplication $app -VbProject $vbProject

        $inventory.forms | Should -Be @("FormPrincipal")
        $inventory.reports | Should -Be @("RptResumen")
        $inventory.modules | Should -Be @("Entorno")
        $inventory.classes | Should -Be @("Usuario")
        $inventory.documentModules | Should -Contain "Form_FormPrincipal"
    }

    It "does not duplicate or strip forms already enumerated with a Form_ prefix in AllForms" {
        $merged = Merge-DocumentModuleObjectNames `
            -ObjectNames @("Form_DysflowMcpE2E", "FormPrincipal") `
            -DocumentModuleNames @("Form_Form_DysflowMcpE2E", "Form_DysflowMcpE2E", "Form_FormPrincipal") `
            -Kind Forms

        $merged | Should -Be @("Form_DysflowMcpE2E", "FormPrincipal")
    }

    It "supplements empty CurrentProject.AllForms from DAO Containers(Forms).Documents" {
        $formsDocs = New-IndexedCollection -Items @(
            [pscustomobject]@{ Name = "FormPrincipal" },
            [pscustomobject]@{ Name = "~TMPCLP1234" },
            [pscustomobject]@{ Name = "MSysShadow" }
        )
        $formsContainer = [pscustomobject]@{ Name = "Forms"; Documents = $formsDocs }
        $db = [pscustomobject]@{
            Containers = (New-IndexedCollection -Items @($formsContainer))
        }
        $app = [pscustomobject]@{
            CurrentProject = [pscustomobject]@{
                AllForms   = (New-IndexedCollection -Items @())
                AllReports = (New-IndexedCollection -Items @())
            }
        }
        $app | Add-Member -MemberType ScriptMethod -Name CurrentDb -Value { return $db }.GetNewClosure()

        $names = Get-AccessObjectNames -AccessApplication $app -Kind Forms

        $names | Should -Be @("FormPrincipal")
    }

    It "exports Type-100 Form_FormPrincipal during whole-project Invoke-ExportAction even when AllForms is empty" {
        $tempModules = Join-Path ([System.IO.Path]::GetTempPath()) ("dysflow-2048-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Force -Path $tempModules | Out-Null
        try {
            function Export-VbaModule {
                param($VbProject, [string]$ModuleName, [string]$ModulesPath, $AccessApplication, $AccessObjectName, $VbComponentName)
                $script:ExportedCalls += $ModuleName
            }
            $app = [pscustomobject]@{
                CurrentProject = [pscustomobject]@{
                    AllForms   = (New-IndexedCollection -Items @())
                    AllReports = (New-IndexedCollection -Items @())
                }
            }
            $vbProject = [pscustomobject]@{
                VBComponents = (New-IndexedCollection -OneBased -Items @(
                    [pscustomobject]@{ Name = "Entorno"; Type = 1 },
                    [pscustomobject]@{ Name = "Form_FormPrincipal"; Type = 100 }
                ))
            }
            $session = [pscustomobject]@{ AccessApplication = $app; VbProject = $vbProject }

            Invoke-ExportAction -Session $session -NormalizedModules @() -ModulesPath $tempModules -Json

            $script:ExportedCalls | Should -Contain "Entorno"
            $script:ExportedCalls | Should -Contain "Form_FormPrincipal"
            $script:LastDysflowResult.exported | Should -Contain "Form_FormPrincipal"
        } finally {
            Remove-Item -LiteralPath $tempModules -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "records a structured warning instead of a clean export when a Type-100 form cannot be exported" {
        $tempModules = Join-Path ([System.IO.Path]::GetTempPath()) ("dysflow-2048-warn-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Force -Path $tempModules | Out-Null
        try {
            function Export-VbaModule {
                param($VbProject, [string]$ModuleName, [string]$ModulesPath, $AccessApplication, $AccessObjectName, $VbComponentName)
                if ($ModuleName -eq "Form_FormPrincipal") {
                    throw "SaveAsText lanzo excepcion para 'FormPrincipal': object unavailable"
                }
            }
            $app = [pscustomobject]@{
                CurrentProject = [pscustomobject]@{
                    AllForms   = (New-IndexedCollection -Items @())
                    AllReports = (New-IndexedCollection -Items @())
                }
            }
            $vbProject = [pscustomobject]@{
                VBComponents = (New-IndexedCollection -OneBased -Items @(
                    [pscustomobject]@{ Name = "Entorno"; Type = 1 },
                    [pscustomobject]@{ Name = "Form_FormPrincipal"; Type = 100 }
                ))
            }
            $session = [pscustomobject]@{ AccessApplication = $app; VbProject = $vbProject }

            Invoke-ExportAction -Session $session -NormalizedModules @() -ModulesPath $tempModules -Json

            $script:LastDysflowResult.exported | Should -Be @("Entorno")
            $script:LastDysflowResult.warnings.Count | Should -Be 1
            $script:LastDysflowResult.warnings[0].module | Should -Be "Form_FormPrincipal"
        } finally {
            Remove-Item -LiteralPath $tempModules -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
