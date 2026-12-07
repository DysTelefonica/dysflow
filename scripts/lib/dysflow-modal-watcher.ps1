# ===========================================================================
# Issue #2051 - modal watchdog for unattended test_vba runs.
#
# Application.Run blocks the PowerShell main thread in a COM call. When the
# VBA code it runs opens a modal dialog (a VBE compile error, a runtime
# Debug/End dialog, a MsgBox), that call never returns and the run hangs until
# the outer timeout kills it, with no hint of the cause. The watcher runs on
# its own thread, finds visible #32770 dialogs owned by the one Access PID the
# session attributed, records what they say, and unblocks the call:
#   compile -> presses the dialog's OK button, so the VBA call aborts;
#   runtime -> presses End, so the VBA call aborts;
#   modal   -> terminates the owned PID (answering it would feed the code a
#              fake reply);
#   stalled -> no beat for StallMs and no dialog: terminates the owned PID.
# If the call is still blocked GraceMs after a button press, the owned PID is
# terminated. It never terminates a process whose name differs from
# ExpectedProcessName, and never searches processes by name (HR-2).
#
# C# 5 only: Windows PowerShell 5.1 compiles Add-Type with that compiler.
# ===========================================================================

$script:DysflowModalWatcherSource = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Dysflow
{
    public sealed class ModalDialogInfo
    {
        public string Kind;
        public string Title;
        public string Text;
        public string[] Buttons;
        public string Action;
        public long Hwnd;
    }

    public sealed class ModalWatcher : IDisposable
    {
        private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
        [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr lParam);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
        [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out IntPtr result);

        private const uint BM_CLICK = 0x00F5;
        private const uint SMTO_ABORTIFHUNG = 0x0002;

        private static readonly string[] CompileMarkers = new string[] { "compile error", "error de compilaci" };
        private static readonly string[] DebugCaptions = new string[] { "debug", "depurar" };
        private static readonly string[] EndCaptions = new string[] { "end", "finalizar" };
        private static readonly string[] OkCaptions = new string[] { "ok", "aceptar" };

        private readonly int pid;
        private readonly string expectedProcessName;
        private readonly int pollMs;
        private readonly int stallMs;
        private readonly int graceMs;
        private readonly bool killAllowed;
        private readonly object gate = new object();
        private Thread thread;
        private volatile bool stopping;
        private volatile bool released;
        private long lastBeatTicks;
        private ModalDialogInfo detection;

        public ModalWatcher(int pid, string expectedProcessName, int pollMs, int stallMs, int graceMs, bool killAllowed)
        {
            this.killAllowed = killAllowed;
            this.pid = pid;
            this.expectedProcessName = expectedProcessName;
            this.pollMs = pollMs > 0 ? pollMs : 500;
            this.stallMs = stallMs;
            this.graceMs = graceMs > 0 ? graceMs : 10000;
            this.lastBeatTicks = DateTime.UtcNow.Ticks;
        }

        public ModalDialogInfo Detection { get { lock (gate) { return detection; } } }

        public void Start()
        {
            thread = new Thread(Loop);
            thread.IsBackground = true;
            thread.Name = "dysflow-modal-watcher";
            thread.Start();
        }

        public void Beat() { Interlocked.Exchange(ref lastBeatTicks, DateTime.UtcNow.Ticks); }

        // The main thread regained control and owns the detection from here: no grace kill.
        public void Release() { released = true; }

        public void Dispose()
        {
            stopping = true;
            if (thread != null && thread.IsAlive) { thread.Join(pollMs * 4); }
        }

        public static string Classify(string title, string text, string[] buttons)
        {
            if (HasCaption(buttons, DebugCaptions)) { return "runtime"; }
            string body = (text ?? "").ToLowerInvariant();
            foreach (string marker in CompileMarkers) { if (body.Contains(marker)) { return "compile"; } }
            if ((title ?? "").IndexOf("Visual Basic", StringComparison.OrdinalIgnoreCase) >= 0) { return "compile"; }
            return "modal";
        }

        // The caption of the button that aborts the VBA call for this kind, or null.
        public static string ChooseButton(string kind, string[] buttons)
        {
            string[] wanted = kind == "runtime" ? EndCaptions : (kind == "compile" ? OkCaptions : null);
            if (wanted == null || buttons == null) { return null; }
            foreach (string caption in buttons) { if (Matches(caption, wanted)) { return caption; } }
            return null;
        }

        public static List<ModalDialogInfo> FindDialogs(int pid)
        {
            List<ModalDialogInfo> found = new List<ModalDialogInfo>();
            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                uint owner;
                GetWindowThreadProcessId(hWnd, out owner);
                if (owner != (uint)pid || !IsWindowVisible(hWnd) || ClassOf(hWnd) != "#32770") { return true; }
                ModalDialogInfo info = new ModalDialogInfo();
                info.Hwnd = hWnd.ToInt64();
                info.Title = TextOf(hWnd);
                List<string> texts = new List<string>();
                List<string> captions = new List<string>();
                EnumChildWindows(hWnd, delegate (IntPtr child, IntPtr unused)
                {
                    string cls = ClassOf(child);
                    string value = TextOf(child);
                    if (string.IsNullOrEmpty(value)) { return true; }
                    if (cls == "Static") { texts.Add(value); }
                    else if (cls == "Button") { captions.Add(value.Replace("&", "")); }
                    return true;
                }, IntPtr.Zero);
                info.Text = string.Join("\n", texts.ToArray());
                info.Buttons = captions.ToArray();
                info.Kind = Classify(info.Title, info.Text, info.Buttons);
                found.Add(info);
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private void Loop()
        {
            DateTime actedAt = DateTime.MinValue;
            while (!stopping)
            {
                try
                {
                    ModalDialogInfo current = Detection;
                    if (current == null)
                    {
                        List<ModalDialogInfo> dialogs = FindDialogs(pid);
                        if (dialogs.Count > 0)
                        {
                            ModalDialogInfo dialog = dialogs[0];
                            dialog.Action = Act(dialog);
                            lock (gate) { detection = dialog; }
                            actedAt = DateTime.UtcNow;
                        }
                        else if (stallMs > 0 && (DateTime.UtcNow.Ticks - Interlocked.Read(ref lastBeatTicks)) > TimeSpan.FromMilliseconds(stallMs).Ticks)
                        {
                            ModalDialogInfo stalled = new ModalDialogInfo();
                            stalled.Kind = "stalled";
                            stalled.Title = "";
                            stalled.Text = "";
                            stalled.Buttons = new string[0];
                            stalled.Action = Terminate();
                            lock (gate) { detection = stalled; }
                            return;
                        }
                    }
                    else if (current.Action == "pressed" && !released && (DateTime.UtcNow - actedAt).TotalMilliseconds > graceMs)
                    {
                        current.Action = "pressed-then-terminated:" + Terminate();
                        return;
                    }
                    else if (current.Action != "pressed" || released)
                    {
                        return;
                    }
                }
                catch (Exception)
                {
                    // A window can vanish between enumeration and reading it; the next poll retries.
                }
                Thread.Sleep(pollMs);
            }
        }

        private string Act(ModalDialogInfo dialog)
        {
            string caption = ChooseButton(dialog.Kind, dialog.Buttons);
            if (caption != null && Press(new IntPtr(dialog.Hwnd), caption)) { return "pressed"; }
            return Terminate();
        }

        private static bool Press(IntPtr dialog, string caption)
        {
            IntPtr target = IntPtr.Zero;
            EnumChildWindows(dialog, delegate (IntPtr child, IntPtr unused)
            {
                if (ClassOf(child) == "Button" && TextOf(child).Replace("&", "") == caption) { target = child; return false; }
                return true;
            }, IntPtr.Zero);
            if (target == IntPtr.Zero) { return false; }
            IntPtr ignored;
            SendMessageTimeout(target, BM_CLICK, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, 2000, out ignored);
            return true;
        }

        private string Terminate()
        {
            if (!killAllowed) { return "guarded"; }
            try
            {
                Process process = Process.GetProcessById(pid);
                if (!string.Equals(process.ProcessName, expectedProcessName, StringComparison.OrdinalIgnoreCase))
                {
                    return "refused:" + process.ProcessName;
                }
                process.Kill();
                process.WaitForExit(5000);
                return "terminated";
            }
            catch (ArgumentException)
            {
                return "exited";
            }
            catch (Exception ex)
            {
                return "terminate-failed:" + ex.Message;
            }
        }

        private static bool HasCaption(string[] buttons, string[] wanted)
        {
            if (buttons == null) { return false; }
            foreach (string caption in buttons) { if (Matches(caption, wanted)) { return true; } }
            return false;
        }

        private static bool Matches(string caption, string[] wanted)
        {
            string clean = (caption ?? "").Replace("&", "").Trim();
            foreach (string w in wanted) { if (string.Equals(clean, w, StringComparison.OrdinalIgnoreCase)) { return true; } }
            return false;
        }

        private static string ClassOf(IntPtr hWnd)
        {
            StringBuilder sb = new StringBuilder(256);
            GetClassName(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string TextOf(IntPtr hWnd)
        {
            StringBuilder sb = new StringBuilder(2048);
            GetWindowText(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }
    }
}
"@

function Initialize-DysflowModalWatcherType {
    [CmdletBinding()]
    Param()
    if (-not ([System.Management.Automation.PSTypeName]"Dysflow.ModalWatcher").Type) {
        Add-Type -TypeDefinition $script:DysflowModalWatcherSource -Language CSharp
    }
}

# Starts a watcher on the owned Access PID. Returns $null when the PID is unknown
# (0) or the COM layer is mocked: the run then behaves exactly as before.
function Start-DysflowModalWatcher {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)][int]$AccessPid,
        [string]$ExpectedProcessName = "MSACCESS",
        [int]$PollMs = 500,
        [int]$StallMs = 0,
        [int]$GraceMs = 10000
    )
    if ($AccessPid -le 0 -or $env:DYSFLOW_MOCK_COM -eq '1') { return $null }
    Initialize-DysflowModalWatcherType
    # The offline Pester guard (#1948) refuses real process kills from library seams.
    $killAllowed = -not ((Get-Command Test-DysflowPesterGuardActive -ErrorAction SilentlyContinue) -and (Test-DysflowPesterGuardActive))
    $watcher = New-Object Dysflow.ModalWatcher($AccessPid, $ExpectedProcessName, $PollMs, $StallMs, $GraceMs, $killAllowed)
    $watcher.Start()
    return $watcher
}

# The typed failure for a detection, in the shape the #1911 compile failure uses.
# Module and line come from the VBE only for a compile dialog the watcher dismissed.
function New-DysflowModalFailure {
    [CmdletBinding()]
    Param(
        [Parameter(Mandatory = $true)]$Detection,
        [AllowEmptyString()][string]$CurrentTest = "",
        [int]$StallMs = 0,
        [AllowNull()][string]$ModuleName = $null,
        [AllowNull()]$Line = $null
    )
    $codes = @{ compile = "VBA_COMPILE_ERROR"; runtime = "VBA_RUNTIME_ERROR_DIALOG"; modal = "VBA_MODAL_BLOCKED"; stalled = "VBA_TEST_STALLED" }
    $kind = [string]$Detection.Kind
    $code = $codes[$kind]
    $test = if ([string]::IsNullOrWhiteSpace($CurrentTest)) { "(unknown test)" } else { $CurrentTest }
    $message = switch ($kind) {
        "compile" { "A VBA compile-error dialog blocked test '$test': $($Detection.Text)" }
        "runtime" { "An unhandled VBA runtime-error dialog blocked test '$test': $($Detection.Text)" }
        "modal" { "A modal dialog '$($Detection.Title)' blocked test '$test': $($Detection.Text)" }
        default { "Test '$test' made no progress for $StallMs ms and no dialog was found; the sandbox Access was stopped." }
    }
    $details = [ordered]@{ currentTest = if ([string]::IsNullOrWhiteSpace($CurrentTest)) { $null } else { $CurrentTest }; action = [string]$Detection.Action }
    if ($kind -ne "stalled") {
        $details.dialog = [ordered]@{ title = [string]$Detection.Title; text = [string]$Detection.Text; buttons = @($Detection.Buttons) }
    } else {
        $details.stallTimeoutMs = $StallMs
    }
    if ($kind -eq "compile") {
        $details.module = if ([string]::IsNullOrWhiteSpace($ModuleName)) { $null } else { $ModuleName }
        $details.line = $Line
    }
    return [pscustomobject]@{
        ok    = $false
        phase = "test"
        error = [ordered]@{ code = $code; message = $message; details = $details }
    }
}
