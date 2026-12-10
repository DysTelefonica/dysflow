BeforeAll {
    $libPath = Join-Path $PSScriptRoot "..\lib\dysflow-access-com.ps1"
    . $libPath
    if (-not (Get-Command Write-Status -ErrorAction SilentlyContinue)) {
        function global:Write-Status { param([string]$Message, $Color) }
    }
}

Describe "Close-TargetAccessDbIfOpen — unlocked fast-path and bounded STA ROT guard" {
    BeforeEach {
        $script:TestDir = Join-Path ([System.IO.Path]::GetTempPath()) ("dysflow-rot-fastpath-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $script:TestDir -Force | Out-Null
        $script:TempDb = Join-Path $script:TestDir "Probe.accdb"
        [System.IO.File]::WriteAllBytes($script:TempDb, [byte[]]@(1, 2, 3, 4))
        $script:TempLock = Join-Path $script:TestDir "Probe.laccdb"
        $script:HeldHandle = $null
    }

    AfterEach {
        if ($script:HeldHandle) {
            try { $script:HeldHandle.Dispose() } catch {}
            $script:HeldHandle = $null
        }
        if ($script:TestDir -and (Test-Path -LiteralPath $script:TestDir)) {
            Remove-Item -LiteralPath $script:TestDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "skips ROT enumeration when neither .laccdb nor any open OS handle exists on the database" {
        $rotCalls = 0
        $invoker = {
            param([string]$DbPath)
            $script:rotCallsSeen++
            [PSCustomObject]@{ Success = $true; ClosedCount = 0; Error = $null }
        }
        $script:rotCallsSeen = 0

        Close-TargetAccessDbIfOpen -AccessPath $script:TempDb -RotCloseInvoker $invoker | Out-Null

        $script:rotCallsSeen | Should -Be 0
    }

    It "invokes ROT close when an open file handle holds the database even without .laccdb" {
        $script:HeldHandle = [System.IO.File]::Open(
            $script:TempDb,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::ReadWrite
        )
        $script:rotCallsSeen = 0
        $invoker = {
            param([string]$DbPath)
            $script:rotCallsSeen++
            [PSCustomObject]@{ Success = $true; ClosedCount = 1; Error = $null }
        }

        Close-TargetAccessDbIfOpen -AccessPath $script:TempDb -RotCloseInvoker $invoker | Out-Null

        $script:rotCallsSeen | Should -Be 1
    }

    It "invokes ROT close when .laccdb exists and clears a stale .laccdb when ROT closes zero instances" {
        [System.IO.File]::WriteAllBytes($script:TempLock, [byte[]]@(0))
        $script:rotCallsSeen = 0
        $invoker = {
            param([string]$DbPath)
            $script:rotCallsSeen++
            [PSCustomObject]@{ Success = $true; ClosedCount = 0; Error = $null }
        }

        $outcome = Close-TargetAccessDbIfOpen -AccessPath $script:TempDb -RotCloseInvoker $invoker

        $script:rotCallsSeen | Should -Be 1
        $outcome | Should -BeTrue
        Test-Path -LiteralPath $script:TempLock | Should -BeFalse
    }

    It "bounds a hung STA ROT worker within the configured timeout" -Skip:($IsWindows -eq $false) {
        Ensure-RotManagerType
        if (-not ([System.Management.Automation.PSTypeName]"RotStaTestDelegate").Type) {
            Add-Type -TypeDefinition @"
using System;
using System.Threading;
public static class RotStaTestDelegate {
    public static Func<Tuple<bool, int, string>> Blocking(int sleepMs) {
        return () => {
            Thread.Sleep(sleepMs);
            return Tuple.Create(true, 1, (string)null);
        };
    }
}
"@
        }
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $res = [RotManager]::RunBoundedSta([RotStaTestDelegate]::Blocking(2000), 75)
        $sw.Stop()

        $res.Success | Should -BeFalse
        $res.ClosedCount | Should -Be 0
        $res.Error | Should -Match "timed out"
        $sw.ElapsedMilliseconds | Should -BeLessThan 1200
    }
}
