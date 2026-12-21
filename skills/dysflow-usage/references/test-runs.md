# Test runs

What `test_vba` and `run_vba` open, how to run a long plan without blocking, and what the compile reminder means.

## `test_vba` runs on a copy

`test_vba` never opens the frontend in the worktree. For each run the runner copies the `.accdb` byte for byte into a new folder, `%TEMP%\dysflow-test-sandbox-<guid>\<name>-sandbox.accdb`, opens the copy, and deletes it when the run ends, pass or fail. Source: `Get-TestSandboxPath`, `Invoke-RunTestsAction` and `Remove-TestSandbox` in `scripts/dysflow-vba-manager.ps1` (issue #1013).

During a run, `CurrentProject.Path` is the sandbox folder. Paths relative to the `.accdb`, such as `src\`, `tests\` or a fixture next to the frontend, do not exist there. Do not build repository paths from `CurrentProject.Path` inside a test atom.

Changes the run makes to the copy are deleted with it. The copy keeps the frontend's table links, so it does not isolate backend data: HR-3 of `dysflow-arnes` still applies.

## `test_vba` and `compile_binary` compile only a `%TEMP%` copy

Before it runs any test, `test_vba` compiles the sandbox copy: `RunCommand(126)` (`acCmdCompileAndSaveAllModules`), then `Application.IsCompiled`. A copy that is already compiled is not recompiled. Dysflow never compiles the user's binary in place: `test_vba` compiles its disposable sandbox copy, and `compile_binary` (#2053) compiles a disposable `%TEMP%\dysflow-test-sandbox-*` copy under the modal watcher and replaces the `.accdb` only after writing and verifying `<name>.pre-compile-<timestamp>.accdb` (HR-1 of `dysflow-arnes`). Source: `Invoke-TestSandboxCompile` and `Invoke-CompileBinaryAction` in `scripts/dysflow-vba-manager.ps1` (issues #1911, #2053).

- Without it, `Application.Run` compiles on demand, and a compile error opens a modal VBE dialog that the COM call never returns from: the run hangs until it times out.
- When the copy does not compile, the result is `VBA_COMPILE_ERROR` and no test runs. `error.details.firstError.module` names the module when Access reports it.
- `Assert-TestSandboxCompileTarget` refuses to compile anything but a `dysflow-test-sandbox-*` copy directly under the temp directory that differs from the configured `.accdb` and is the database Access has open.
- `run_vba`, imports and exports never compile.

A compile error still fails the RED rule of HR-1: a RED counts only when it fails on the expected assertion.

## Blocking dialogs and stalls are reported, not waited out

While the tests run, a watcher on the sandbox Access PID looks for blocking dialogs every 500 ms (issue #2051, `scripts/lib/dysflow-modal-watcher.ps1`). The run stops at the blocked test and returns a typed error with `error.details.dialog` (title, text, buttons) and `error.details.currentTest`:

- A VBE compile-error dialog, for example from form code-behind the pre-compile cannot confirm: OK is pressed, Access enters break mode, the watcher reads the module from the VBE window title and stops the sandbox Access: `VBA_COMPILE_ERROR` with `error.details.firstError.module` (no line).
- A runtime *Debug/End* dialog: End is pressed, `VBA_RUNTIME_ERROR_DIALOG`.
- Any other dialog (`MsgBox`, `InputBox`, a modal form): the sandbox Access is stopped, `VBA_MODAL_BLOCKED`.
- Per-test bound (`stallTimeoutMs`, defaulting to the project `timeoutMs` when omitted; #2046): starts after sandbox copy and compile finish. No test finishing for that long with no dialog open stops the sandbox Access and returns `VBA_TEST_STALLED` naming `error.details.currentTest`.

An explicit run `timeoutMs` does not replace the per-test default. The first deadline wins:
the whole-run cap returns `VBA_MANAGER_TIMEOUT`; a test stall returns `VBA_TEST_STALLED`.
The host monitors tracked `running_tests` progress independently of the worker.
A deadline requests cancellation and allows up to 750 ms for the executor to respond
before finalization. Process checks and cleanup follow. Inspect `reapedProcessPids`
and `cleanupWarnings` rather than assuming that a timeout killed Access.

The watcher stops only the PID the session owns, and only when it is an `MSACCESS` process (HR-2).

## Long runs: start detached, keep working, fetch the result

A synchronous `test_vba` holds the MCP call until the last test ends. A plan that runs longer than the client's request timeout (often 60 s) needs another shape; an ad-hoc stdio client that keeps the call open is no longer needed (issue #1993).

1. **Start detached.** Call `test_vba({cwd, testsPath, apply:true, detach:true})`. It resolves the plan, applies the plan short-circuit and the allowlist gate exactly like the synchronous call, so a bad manifest still fails at once. It then starts the run in its own process and returns within a second or two:

   ```json
   { "mode": "apply", "detached": true, "operationId": "<id>", "status": "running", "testsPlanned": 12, "fetchWith": { "tool": "get_test_run", "operationId": "<id>" } }
   ```

2. **Keep working.** The run does not depend on the MCP call, the client or the session: a client timeout, a reconnect or a new session does not stop it. On Windows the runner is created through WMI, outside the MCP host's Job Object, so even a host that kills its whole job on exit leaves it running; `state.json` `launchMethod` reads `wmi`, or `spawn` where WMI certainly created no runner. A launch whose outcome is unknown never starts a second runner: if no runner records itself, the run reads `crashed` once the start grace ends, and you start it again.
3. **Fetch the result.** Call `get_test_run({cwd, operationId:"<id>", wait:45})`. It returns `status` (`running`, `passed`, `failed`, `cancelled` or `crashed`) and `progress` `{ completed, planned, currentTest, passed, failed }`. `wait` re-reads the run once a second until it ends, for at most 50 s, so repeat the call while `status` is `running`. Once the run ended, `result` is the `structuredContent` the synchronous `test_vba` returns: `passed`, `failed` and `tests[]`, or the `VBA_TESTS_FAILED` envelope with `error.details.failures[]`.

Rules the runtime enforces:

- **One Access per database.** While a detached run holds an `accessPath`, a second detached run or a synchronous `test_vba` apply on that database is refused with `TEST_RUN_ALREADY_ACTIVE`; a detached start is refused the same way while a synchronous `test_vba` drives that database. `error.details.activeOperationId` names the run and `error.details.runKind` says `detached` or `synchronous`. Wait for it and read its result. A stored result or `testProgress.phase:"completed"` does not mean Access has closed. During teardown a second detached start still gets `TEST_RUN_ALREADY_ACTIVE` with `error.retryable:true` and the original detached ID, not the inner Access operation ID. Wait for teardown before retrying. With no detached run active, the synchronous call is unchanged. Detached runs are MCP-only: HTTP `POST /vba/test` rejects `detach` and answers `409 TEST_RUN_ALREADY_ACTIVE` while a detached run holds the database.
- **Crashes are reported, not hidden.** A run whose runner process died without a result reads as `crashed`, with `crash.reason` and `crash.logTail` from `runner.log`. A runner that stored its result before dying reads as that result. A runner that could not run at all ends `failed` with `error.code` `TEST_RUN_REQUEST_UNREADABLE` or `TEST_RUN_INVOCATION_FAILED`, and frees the database. `cancelled` is reserved; stop a detached run through the cleanup tools (`list_access_operations`, then `cleanup_access_operation`), never by killing `MSACCESS.EXE` by name (HR-2 of `dysflow-arnes`).
- **Where it lives.** `<projectRoot>/.dysflow/runtime/test-runs/<operationId>/` holds `request.json` (never a password), `state.json`, `result.json` and `runner.log`. The last 20 runs are kept; `get_test_run` on a pruned run returns `TEST_RUN_NOT_FOUND`, and on a run whose state it cannot read for a moment returns the retryable `TEST_RUN_READ_FAILED`: call it again. Pruning never refuses a new run.
- **Same posture.** The detached start passes the same project write gate as a synchronous apply, and the runner replays with the server's recorded MCP session write switch, so a read-only project stays read-only. A password is never a `test_vba` argument; it reaches the runner only through its environment.
- **Same sandbox, same compile.** The detached runner calls the same `test_vba`, so everything above about the sandbox copy and its compile holds. HR-1 is unchanged: a RED counts only on the expected assertion.

## `run_vba` opens the real binary

`run_vba` maps to the `Run-Procedure` action, which opens the configured `.accdb` itself (`Invoke-RunProcedureAction`). A green `run_vba` does not reproduce the sandbox condition, so the result of record for a test is the `test_vba` result.

## Compile reminder

`humanCompilePending` is an informational save-only persistence indicator, not a gate. While it is `true`, successful `import_modules`, `import_all`, `delete_module`, `test_vba` and `run_vba` results carry a `humanCompileReminder` field (`withHumanCompileReminder` in `src/adapters/mcp/result-translation.ts`). No tool refuses a call because of it, and both `compile_binary` (`compiled:true`) and a clean `verify_code` clear it. `bootstrap-and-capabilities.md` explains when the flag turns on and off.

The TDD loop runs unattended (HR-1 of `dysflow-arnes`):

1. Import the test and run it RED without `compile_binary`. It counts only when it fails on the expected assertion, not on `VBA_COMPILE_ERROR` or a procedure that was not found.
2. Import the implementation (`import_modules`).
3. Compile the binary unattended with `compile_binary` (`apply:false` then `apply:true`); if `VBA_COMPILE_ERROR` is returned, fix the module in `src/`, re-import, and retry without asking the human to compile.
4. Run the GREEN `test_vba`.
