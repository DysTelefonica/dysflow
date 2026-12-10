#Requires -Modules Pester
<#
.SYNOPSIS
    Eliminates O(N^2) cross-process COM + DAO container enumerations during VBA export:
      - `Get-ComponentFolder` and `Get-ComponentExtension` classify standard modules (`Type = 1`)
        and class modules (`Type = 2`) directly from `$Component.Type` without calling
        `Resolve-AccessObjectInfo` (`AllForms` / `AllReports` / DAO `Containers`), while still
        consulting `Resolve-AccessObjectInfo` for `Type = 100` unprefixed document modules and
        code-less (`$Component = $null`) forms/reports.
      - `Invoke-ExportAction` memoizes `Get-AccessObjectNames` per `(AccessApplication, Kind)` for
        the duration of a single export pass and clears the cache in `finally`, bounding COM + DAO
        catalog enumeration to at most 1 Forms sweep + 1 Reports sweep regardless of module count.
#>

BeforeAll {
    $script:VbaManagerPath = Join-Path $PSScriptRoot ".." "dysflow-vba-manager.ps1"
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(
        (Resolve-Path $script:VbaManagerPath).Path, [ref]$null, [ref]$null)
    foreach ($fnName in @(
        'Get-AccessObjectNames',
        'Merge-DocumentModuleObjectNames',
        'Resolve-AccessObjectInfo',
        'Get-ComponentFolder',
        'Get-ComponentExtension',
        'Invoke-ExportAction'
    )) {
        $fnAst = $ast.FindAll(
            { $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $fnName },
            $true
        ) | Select-Object -First 1
        if (-not $fnAst) { throw "$fnName not found in $($script:VbaManagerPath)" }
        Invoke-Expression $fnAst.Extent.Text
    }

    function Write-Status { param([string]$Message, $Color) }
    function Test-AccessProcessAlive { param([int]$AccessPid) return $true }
    function Write-Utf8NoBom { param([string]$Path, [string]$Text, [switch]$SkipUnchanged, [switch]$SkipChecksumOnlyChanges) }
    function Write-ExportManifest { param($Records, [string]$Root) }
    Set-Item -Path function:Write-DysflowResult -Value {
        param($Result, $Depth)
        $script:LastDysflowResult = $Result
    }

    function New-CountingCollection {
        param([string[]]$Names = @(), [scriptblock]$OnEnumerate = {})
        $items = @($Names | ForEach-Object { [pscustomobject]@{ Name = $_ } })
        $col = [pscustomobject]@{
            _Items = $items
            _OnEnum = $OnEnumerate
        }
        $col | Add-Member -MemberType ScriptProperty -Name Count -Value {
            & $this._OnEnum
            return $this._Items.Count
        }
        $col | Add-Member -MemberType ScriptMethod -Name Item -Value {
            param($IndexOrName)
            if ($IndexOrName -is [int]) { return $this._Items[$IndexOrName] }
            return ($this._Items | Where-Object { $_.Name -ieq [string]$IndexOrName } | Select-Object -First 1)
        }
        return $col
    }

    function New-CountingAccessApp {
        param(
            [string[]]$FormNames = @("PanelPrincipal"),
            [string[]]$ReportNames = @("InformeAnual")
        )
        $counters = @{
            AllForms    = 0
            AllReports  = 0
            DaoForms    = 0
            DaoReports  = 0
        }
        $allForms = New-CountingCollection -Names $FormNames -OnEnumerate ({ $counters.AllForms++ }.GetNewClosure())
        $allReports = New-CountingCollection -Names $ReportNames -OnEnumerate ({ $counters.AllReports++ }.GetNewClosure())
        $daoFormDocs = New-CountingCollection -Names $FormNames -OnEnumerate ({ $counters.DaoForms++ }.GetNewClosure())
        $daoReportDocs = New-CountingCollection -Names $ReportNames -OnEnumerate ({ $counters.DaoReports++ }.GetNewClosure())

        $containers = [pscustomobject]@{
            _Forms   = [pscustomobject]@{ Documents = $daoFormDocs }
            _Reports = [pscustomobject]@{ Documents = $daoReportDocs }
        }
        $containers | Add-Member -MemberType ScriptMethod -Name Item -Value {
            param($Kind)
            if ($Kind -eq "Forms") { return $this._Forms }
            if ($Kind -eq "Reports") { return $this._Reports }
            return $null
        }
        $db = [pscustomobject]@{
            Containers = $containers
            QueryDefs  = (New-CountingCollection -Names @())
        }
        $app = [pscustomobject]@{
            CurrentProject = [pscustomobject]@{
                AllForms   = $allForms
                AllReports = $allReports
            }
            _Db       = $db
            _Counters = $counters
        }
        $app | Add-Member -MemberType ScriptMethod -Name CurrentDb -Value { return $this._Db }
        return $app
    }
}

Describe "VBA export COM catalog memoization and Type 1/2 fast-path" {
    BeforeEach {
        $script:LastDysflowResult = $null
        $script:ExportVerbose = $false
        $script:ExportManifest = $null
        $script:ActiveExportObjectNamesCache = $null
    }

    It "classifies Type 1 (.bas) and Type 2 (.cls) components without querying AllForms/AllReports/DAO" {
        $app = New-CountingAccessApp
        $stdMod = [pscustomobject]@{ Name = "ACService"; Type = 1 }
        $clsMod = [pscustomobject]@{ Name = "ACRepository"; Type = 2 }

        (Get-ComponentFolder -Component $stdMod -ModuleName "ACService" -AccessApplication $app) | Should -Be "modules"
        (Get-ComponentExtension -Component $stdMod -ModuleName "ACService" -AccessApplication $app) | Should -Be ".bas"
        (Get-ComponentFolder -Component $clsMod -ModuleName "ACRepository" -AccessApplication $app) | Should -Be "classes"
        (Get-ComponentExtension -Component $clsMod -ModuleName "ACRepository" -AccessApplication $app) | Should -Be ".cls"

        $app._Counters.AllForms | Should -Be 0
        $app._Counters.AllReports | Should -Be 0
        $app._Counters.DaoForms | Should -Be 0
        $app._Counters.DaoReports | Should -Be 0
    }

    It "still resolves unprefixed Type 100 report document modules and codeless forms via Resolve-AccessObjectInfo" {
        $app = New-CountingAccessApp -FormNames @("CuadroMando") -ReportNames @("BalanceMensual")
        $docReport = [pscustomobject]@{ Name = "BalanceMensual"; Type = 100 }

        (Get-ComponentFolder -Component $docReport -ModuleName "BalanceMensual" -AccessApplication $app) | Should -Be "reports"
        (Get-ComponentExtension -Component $docReport -ModuleName "BalanceMensual" -AccessApplication $app) | Should -Be ".report.txt"
        (Get-ComponentFolder -Component $null -ModuleName "CuadroMando" -AccessApplication $app) | Should -Be "forms"
        (Get-ComponentExtension -Component $null -ModuleName "CuadroMando" -AccessApplication $app) | Should -Be ".form.txt"
    }

    It "enumerates Forms and Reports catalogs at most once across a multi-module Invoke-ExportAction pass and clears cache afterward" {
        $app = New-CountingAccessApp -FormNames @("PanelPrincipal", "DetalleCliente") -ReportNames @("InformeAnual")
        $rawComponents = @(
            [pscustomobject]@{ Name = "ModAlpha"; Type = 1 },
            [pscustomobject]@{ Name = "ModBeta"; Type = 1 },
            [pscustomobject]@{ Name = "ClsGamma"; Type = 2 },
            [pscustomobject]@{ Name = "ClsDelta"; Type = 2 }
        )
        $vbComponents = [pscustomobject]@{
            _Items = $rawComponents
            Count  = $rawComponents.Count
        }
        $vbComponents | Add-Member -MemberType ScriptMethod -Name Item -Value {
            param($IndexOrName)
            if ($IndexOrName -is [int]) { return $this._Items[$IndexOrName - 1] }
            $hit = $this._Items | Where-Object { $_.Name -ieq [string]$IndexOrName } | Select-Object -First 1
            if ($null -eq $hit) { throw "Component not found: $IndexOrName" }
            return $hit
        }
        $session = [pscustomobject]@{
            AccessApplication = $app
            VbProject         = [pscustomobject]@{ VBComponents = $vbComponents }
        }

        function script:Export-VbaModule {
            param($VbProject, [string]$ModuleName, [string]$ModulesPath, $AccessApplication, [string]$AccessObjectName, [string]$VbComponentName)
            $comp = $null
            try { $comp = $VbProject.VBComponents.Item($ModuleName) } catch {}
            $null = Get-ComponentExtension -Component $comp -ModuleName $ModuleName -AccessApplication $AccessApplication
            $null = Get-ComponentFolder -Component $comp -ModuleName $ModuleName -AccessApplication $AccessApplication
        }

        $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("dysflow-test-2078-" + [guid]::NewGuid().ToString("N"))
        try {
            New-Item -Path $tmpDir -ItemType Directory -Force | Out-Null
            Invoke-ExportAction -Session $session -NormalizedModules @("ModAlpha", "ModBeta", "ClsGamma", "ClsDelta", "PanelPrincipal", "DetalleCliente", "InformeAnual", "MissingOne") -ModulesPath $tmpDir -Json

            $app._Counters.AllForms | Should -BeLessOrEqual 1
            $app._Counters.AllReports | Should -BeLessOrEqual 1
            $app._Counters.DaoForms | Should -BeLessOrEqual 1
            $app._Counters.DaoReports | Should -BeLessOrEqual 1
            $script:ActiveExportObjectNamesCache | Should -BeNullOrEmpty
        } finally {
            Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
