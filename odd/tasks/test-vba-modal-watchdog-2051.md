# test_vba modal watchdog for unattended runs (#2051)

`test_vba` detects blocking modal dialogs and stalls on the owned sandbox Access PID and returns typed errors with evidence instead of hanging until `timeoutMs`.
Issue: https://github.com/DysTelefonica/dysflow/issues/2051. Branch `feat/2051-test-vba-modal-watchdog`.

## Specs

Quoted from issue #2051 (acceptance criteria and proposed behavior, approved by the owner with "arranca").

- S1 Compile dialog: "A blocking compile-error dialog returns `VBA_COMPILE_ERROR` with `details.dialog`, plus `module` and `line` when resolvable, well before `timeoutMs`."
- S2 Runtime and other modals: "A runtime *Debug/End* dialog returns `VBA_RUNTIME_ERROR_DIALOG`, and any other modal returns `VBA_MODAL_BLOCKED`. Both include `details.dialog` and `currentTest`."
- S3 Document modules: "The compile error in form code-behind from gap 2 is reported as `VBA_COMPILE_ERROR`, not as a timeout."
- S4 Stall: "`stallTimeoutMs`, when set, returns `VBA_TEST_STALLED`. When omitted, results are byte-identical to today for the same inputs."
- S5 Owned PID only: "Only the owned sandbox PID is ever terminated. No orphan Access instance and no sandbox lock file remain after any outcome." Also: "Never kill `MSACCESS.EXE` by name (HR-2). Never touch the user's binary: the watcher acts only on the `dysflow-test-sandbox-<guid>` instance."
- S6 No regression: "Existing `test_vba` pass/fail reporting, `VBA_MANAGER_TIMEOUT`, progress (#1990), detached runs (#1993) and the #1911 tests stay green."
- S7 Docs: "`dysflow-usage` and the tool schema or description document the new codes and `stallTimeoutMs`."
- S8 Classification inputs: "Reads the dialog title, the static text and the button captions."

## Design

- D1 Watcher: a C# type compiled with `Add-Type` (new `scripts/lib/dysflow-modal-watcher.ps1`) runs a background thread inside the vba-manager process, because the PowerShell main thread is blocked in the COM `Application.Run` call. Every 500 ms it enumerates visible top-level `#32770` windows owned by the owned Access PID and reads title, static texts and button captions. A static `Classify(title, text, buttons)` is the pure, Pester-testable classifier.
- D2 Action by kind: compile dialog → press its OK button (the VBA call aborts and the main thread reads `VBE.ActiveCodePane` for module and line); runtime dialog → press End; any other modal → terminate the owned PID (dismissing it would feed the code a fake answer). If the call is still blocked after a grace period, terminate the owned PID. Only the PID the session attributed is ever terminated.
- D3 Stall: optional `stallTimeoutMs`. The main thread beats before the first test and after each test; no beat for longer than `stallTimeoutMs` and no dialog → record `stalled` and terminate the owned PID.
- D4 Result: after each procedure the run checks the watcher. A detection stops the batch, writes `{ok:false, phase:"test", error:{code, message, details}}` and throws `<CODE>: message`, the same shape the #1911 compile failure uses.

## Tasks

- T0 Map the current test_vba compile, progress, timeout and modal handling (explore) — done (no modal detection exists; doc-module compile is skipped at `dysflow-vba-manager.ps1:2450-2455`)
- T1 Map the TS error flow, param threading, session PID, docs and Pester conventions (S1-S7) — done inline (explorer blocked by the session path policy): codes flow generically via `createDysflowError` + remediation map `src/core/contracts/index.ts:500`; session PID is `OwnedPid`; Pester runs local-only via `pnpm test:ps1` (CI is ubuntu, does not run it)
- T2 Watcher type + classifier with Pester tests against a real `#32770` dialog (S1, S2, S5, S8) — done (25/25 pass; a mutation removing the name and kill guards fails the 3 safety tests). Kills honor the offline Pester guard: `Start-DysflowModalWatcher` passes killAllowed=false under it
- T3 Run-Tests integration: start/stop watcher, beat, stop the batch, typed failure with details, module/line (S1-S5) — done (34135bbc; RED 5/5 observed; full Pester shows 0 new failures vs origin/main baseline of 58)
- T4 TS: new codes, `details` pass-through, `stallTimeoutMs` param, contract tests (S1, S2, S4, S6) — done (RED 6/6 observed, then green; tsc + lint clean)
- T5 Docs: mcp-tools.md, dysflow-usage error-codes and test-runs (S7) — done (CHANGELOG is generated at release from commits)
- T6 Real-Access smoke on throwaway databases (no password) built by COM in %TEMP% (S1-S6) — done: clean passes; MsgBox → VBA_MODAL_BLOCKED; 1/0 → VBA_RUNTIME_ERROR_DIALOG (End pressed); Do/Loop + stallTimeoutMs 8000 → VBA_TEST_STALLED; compile error with form code-behind → VBA_COMPILE_ERROR component=modBroken; owned PID exits at once and no sandbox remains in every case

## Log

- L1 User request (verbatim): "crea la issue en el repo de dysflow y luego lo implementamos" — then "arranca".
- L2 Issue #2051 created from the approved design; T0 exploration found existing #1911 pre-compile, #1990 progress marker and timeout reap, and no window detection.
- L3 Smoke findings: (1) the watcher published its detection after Kill+WaitForExit, so the batch ran on and the close replaced the result with ACCESS_QUIT_FAILED_EDIT_NOT_SAVED — fixed by publishing before acting plus `Settle()`; (2) after OK on a compile error Access enters break mode (VBE visible, call never returns), so the module is read from the VBE title `... - [modBroken (Código)]` and the PID is stopped at once; no line is available; (3) a stopped Access answers COM with $null instead of throwing, which erased the module — guarded.
- L4 User: "mete la issue de recuperar la compilación en dysflow" — created #2053 (opt-in compile of the user's binary through a verified copy + backup; depends on #2051).
- L5 Real-window Pester tests opened MessageBoxes on the user's desktop; they are opt-in now (`DYSFLOW_PESTER_REAL_WINDOWS=1`).
