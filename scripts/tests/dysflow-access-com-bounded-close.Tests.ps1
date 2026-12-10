#Requires -Modules Pester
<#
.SYNOPSIS
    Close-CanonicalAccess bounds synchronous DCOM teardown (CloseCurrentDatabase / AutomationSecurity /
    Quit) with a per-PID watchdog timer and restores AutomationSecurity BEFORE Quit(2) so it never
    sends a post-Quit IDispatch call into a dying MSACCESS.EXE apartment.
#>

BeforeAll {
    $script:ModulePath = Join-Path $PSScriptRoot ".." "lib" "dysflow-access-com.ps1"
    . (Resolve-Path $script:ModulePath).Path
    $script:RpcUnavailable = -2147023174
}

Describe "Close-CanonicalAccess AutomationSecurity ordering and bounded close watchdog" {
    It "restores OriginalAutomationSecurity BEFORE calling Quit(2), never after Quit(2)" {
        $events = [System.Collections.Generic.List[string]]::new()
        $access = [pscustomobject]@{
            _Sec   = 1
            _Events = $events
        }
        $access | Add-Member -MemberType ScriptProperty -Name AutomationSecurity `
            -Value { return $this._Sec } `
            -SecondValue {
                param($v)
                $this._Sec = $v
                $this._Events.Add("SetAutomationSecurity:$v")
            }
        $access | Add-Member -MemberType ScriptMethod -Name CloseCurrentDatabase -Value {
            $this._Events.Add("CloseCurrentDatabase")
        }
        $access | Add-Member -MemberType ScriptMethod -Name Quit -Value {
            param($opt)
            $this._Events.Add("Quit:$opt")
        }

        $session = [pscustomobject]@{
            AccessApplication          = $access
            OwnedPid                   = 4242
            PidAttributed              = $true
            OriginalAutomationSecurity = 3
            EditSaved                  = $true
        }

        $result = Close-CanonicalAccess -Session $session -KillPidAction { param([int]$AccessPid) $true }

        $result.QuitFailed | Should -BeFalse
        @($events) | Should -Be @("CloseCurrentDatabase", "SetAutomationSecurity:3", "Quit:2")
    }

    It "unblocks a hung Quit(2) via the bounded close watchdog, marks OwnedPidKilled, and tolerates 0x800706BA when EditSaved is true" {
        $unblockEvent = [System.Threading.ManualResetEventSlim]::new($false)
        try {
            $access = [pscustomobject]@{
                _Gate    = $unblockEvent
                _HResult = $script:RpcUnavailable
            }
            $access | Add-Member -MemberType ScriptMethod -Name CloseCurrentDatabase -Value { }
            $access | Add-Member -MemberType ScriptMethod -Name Quit -Value {
                param($opt)
                # Simulate a wedged out-of-process DCOM call that blocks up to 10 s until the
                # watchdog kills the owned Access PID, at which point DCOM raises 0x800706BA.
                $signaled = $this._Gate.Wait(10000)
                if ($signaled) {
                    throw [System.Runtime.InteropServices.COMException]::new("The RPC server is unavailable.", $this._HResult)
                }
            }

            $watchdogKilledPids = [System.Collections.Generic.List[int]]::new()
            $session = [pscustomobject]@{
                AccessApplication          = $access
                OwnedPid                   = 56212
                PidAttributed              = $true
                OriginalAutomationSecurity = $null
                EditSaved                  = $true
            }

            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            $result = Close-CanonicalAccess -Session $session `
                -CloseComTimeoutMs 150 `
                -WatchdogKillAction ({
                    param([int]$AccessPid)
                    $watchdogKilledPids.Add($AccessPid)
                    $unblockEvent.Set()
                    return $true
                }.GetNewClosure()) `
                -KillPidAction { param([int]$AccessPid) $true }
            $sw.Stop()

            $sw.ElapsedMilliseconds | Should -BeLessThan 3000
            @($watchdogKilledPids) | Should -Be @(56212)
            $result.OwnedPidKilled | Should -BeTrue
            $result.QuitFailed | Should -BeTrue
            $result.QuitErrorCode | Should -Be "0x800706BA"
            $result.QuitFailureTolerated | Should -BeTrue
        } finally {
            $unblockEvent.Dispose()
        }
    }
}
