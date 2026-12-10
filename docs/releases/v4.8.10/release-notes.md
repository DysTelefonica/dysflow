# v4.8.10

## Summary

- `Close-CanonicalAccess` restores `AutomationSecurity` **before** calling `Access.Application.Quit(2)` (preventing post-`Quit` out-of-process `IDispatch` races in `combase.dll` `0xc0000005`) and arms a bounded `15 s` close watchdog for owned Access PIDs so a wedged DCOM `Quit(2)` unblocks immediately instead of stalling the operation until outer process timeout; `dysflow-vba-manager.ps1` marks read-only output actions (`Export`, `List-Objects`, `List-VbaModules`, `Exists`) as persisted before close; `WindowsMsAccessProcessInspector`, `WindowsMsAccessProcessScanner`, and `WindowsProcessKiller` retry transient `.NET CLR` startup failures with a native `taskkill.exe` fallback; and focused high-budget read-only `verify_code` exports retry once against a fresh disposable snapshot on transient DCOM/CLR hangs.
- `Invoke-ExportAction`, `Get-ComponentFolder`, `Get-ComponentExtension`, and `Get-AccessObjectNames` eliminate `O(N^2)` cross-process COM and DAO container enumerations during multi-module and whole-project VBA exports (`export_all`, `verify_code`, `import_all` plan, and `sync_binary` plan), cutting 142-module export wall-clock time by `8x` (`~600 s` -> `76 s`, #2078).
- `AccessOperationPreflightCleanupService.cleanup` shares a single OS process enumeration per cleanup pass across accumulated `pid_unknown` records and orphan scanning, `Close-TargetAccessDbIfOpen` skips Running Object Table (ROT) COM probes when neither `.laccdb` nor any open OS file handle exists on the database while bounding active ROT enumeration on a 5 s STA worker thread (#2076), and external Access edit helpers plus E2E sub-suites align their default budgets to `180 s` / `240 s` (#2077).
- `compile_binary` (`apply: true`, #2053) retries transient Windows antivirus and indexer sharing violations (`0x80070020` / `0x80070021`) during the final binary swap, falls back to a verified in-place copy when readers hold `FILE_SHARE_READ | FILE_SHARE_WRITE` without `FILE_SHARE_DELETE`, cleans up unneeded `.pre-compile-<ts>.accdb` backups when the original is untouched, and maps persistent locks to retryable typed `BINARY_REPLACE_LOCKED` (#2067).
- `list_objects`, `export_all`, and whole-project `verify_code` recover form and report objects from DAO `Containers("Forms"|"Reports").Documents` and VBE Type-100 `Form_<Name>` / `Report_<Name>` document modules whenever `CurrentProject.AllForms` / `AllReports` omits them (#2048), and `verify_code` withholds export-warned modules from `missingInBinary` and `bulkImportable` (#2049).
- `test_vba` applies the project `timeoutMs` as a **per-test** stall bound starting only after sandbox copy and sandbox compilation finish and publishes `preparing_sandbox`, `compiling_sandbox`, `running_tests`, and `completed` phases on its operation marker (#2046), while `import_modules` keeps multi-module calls alive past 60 s MCP client deadlines via progress heartbeats and tracks canonical `.accdb` transactional locks (#2047).

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.8.3` (`v4.8.4` through `v4.8.9` tags were superseded before publication) |
| Complete source comparison | [v4.8.3...v4.8.10](https://github.com/DysTelefonica/dysflow/compare/v4.8.3...v4.8.10) |
| Distributed artifact | `dysflow-v4.8.10.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.8.10` tag |

## Bounded COM teardown, CLR-resilient process reaping, linear-time VBA export, resilient `compile_binary` swap, form recovery, and per-test bounds

### Bounded COM `Quit(2)` teardown, CLR-resilient process reaping, and focused `verify_code` export retry

- **Before:** `Close-CanonicalAccess` restored `$access.AutomationSecurity` inside `finally` **after** `$access.Quit(2)` and executed `CloseCurrentDatabase()` / `Quit(2)` with no timeout, racing COM apartment teardown in `combase.dll` (`0xc0000005` / RPC deadlock) and freezing PowerShell after a read-only export had already closed its disposable `.accdb`; simultaneously, transient `.NET CLR` startup failures (`0xFFFF0000` / `0x80004005`) under multi-agent memory pressure caused `WindowsMsAccessProcessInspector` to fail `runOwnedAccessReap` (`inspect_failed`).
- **Now:** `Close-CanonicalAccess` restores `AutomationSecurity` before `Quit(2)` and bounds synchronous COM teardown with a `15 s` per-PID close watchdog; read-only manager actions mark their persisted output before teardown so a post-export `0x800706BA` teardown fault preserves `DYSFLOW_RESULT`; `WindowsMsAccessProcessInspector` and `WindowsMsAccessProcessScanner` retry transient non-timeout `powershell.exe` failures while `WindowsProcessKiller` falls back to native `taskkill.exe`; and focused (`<= 10` modules) `verify_code` calls with `timeoutMs >= 180 s` retry once against a fresh disposable snapshot on transient timeout or CLR failure.
- **Where:** `scripts/lib/dysflow-access-com.ps1`, `scripts/dysflow-vba-manager.ps1`, `src/adapters/process/windows-processes.ts`, and `src/core/services/vba-source-comparison.ts`.

### Eliminate `O(N^2)` COM and DAO catalog walks during VBA export (#2078)

- **Before:** `Get-ComponentFolder` and `Get-ComponentExtension` called `Resolve-AccessObjectInfo` before checking `$Component.Type -eq 1` (`.bas`) or `$Component.Type -eq 2` (`.cls`), and `Get-AccessObjectNames` re-enumerated `AllForms` / `AllReports` plus DAO `Containers` on every lookup (`> 400` sweeps / `~600 s` across 142 modules).
- **Now:** `Type = 1` and `Type = 2` VBE components classify directly, COM `.Count` bounds are cached once per loop, and `Invoke-ExportAction` memoizes `Get-AccessObjectNames` per `(AccessApplication, Kind)` across a single export pass (`76 s` on the 142-module fixture under concurrent Access load).
- **Where:** `scripts/dysflow-vba-manager.ps1` and `scripts/tests/dysflow-vba-manager-export-catalog-cache.Tests.ps1`.

### Single-pass preflight process scan, bounded ROT close, and shared-runner E2E budget alignment (#2076, #2077)

- **Before:** `AccessOperationPreflightCleanupService.cleanup` spawned `N + 1` sequential PowerShell WMI scans across `pid_unknown` records, `Close-TargetAccessDbIfOpen` walked every ROT `Access.Application` moniker even when the target `.accdb` was unlocked, and external Access edits (`DEFAULT_EDIT_TIMEOUT_MS = 60000`) clipped under 8-process DCOM load.
- **Now:** preflight cleanup memoizes one `processScanner.listProcesses()` snapshot per pass, `Close-TargetAccessDbIfOpen` skips ROT walks when `FileShare.None` proves zero open OS handles and bounds active ROT enumeration on a 5 s STA worker thread, `DEFAULT_EDIT_TIMEOUT_MS` increases to `180 s`, and E2E sub-suite defaults align to `>= 240 s`.
- **Where:** `src/core/operations/access-operation-preflight.ts`, `scripts/lib/dysflow-access-com.ps1`, `E2E_testing/_helpers/issue-1817-edit-runner.mjs`, and `E2E_testing/mcp-e2e*.mjs`.

### Resilient `compile_binary` final swap and typed `BINARY_REPLACE_LOCKED` (#2053, #2067)

- **Before:** `[System.IO.File]::Replace` ran once right after hashing the staged binary, so a transient Windows Defender or indexer handle without `FILE_SHARE_DELETE` raised raw `VBA_MANAGER_FAILED` and left an orphaned `.pre-compile-<ts>.accdb` backup.
- **Now:** `Replace-CompiledBinaryWithBackup` retries `[System.IO.File]::Replace` up to 8 bounded attempts, falls back to verified `[System.IO.File]::Copy` when `FileAccess.ReadWrite` is permitted, deletes unneeded backups when the original is untouched or restored, and surfaces persistent locks as retryable `BINARY_REPLACE_LOCKED`.
- **Where:** `scripts/dysflow-vba-manager.ps1`, `src/core/contracts/index.ts`, and `src/adapters/vba-sync/vba-sync-adapter.ts`.

### Form and report enumeration recovery, export-warning safety, per-test `test_vba` bounds, and `import_modules` heartbeats (#2046, #2047, #2048, #2049)

- **Before:** headless databases with empty `CurrentProject.AllForms` omitted persisted DAO/Type-100 forms; export-warned modules were misclassified as `missingInBinary`; `test_vba` applied `timeoutMs` across sandbox copy plus all tests combined; and abandoned transactional `import_modules` calls hid active canonical locks.
- **Now:** `Get-AccessObjectNames` and `Merge-DocumentModuleObjectNames` recover DAO and Type-100 forms/reports; `compareVbaSourceTrees` withholds export-warned modules from `missingInBinary` and `bulkImportable`; `test_vba` bounds each test individually and publishes sandbox lifecycle phases; and `import_modules` sends MCP progress heartbeats while anchoring transactional tracking to the canonical `.accdb`.
- **Where:** `scripts/dysflow-vba-manager.ps1`, `src/core/services/vba-source-comparison.ts`, `src/core/services/test-vba-progress.ts`, `src/adapters/vba-sync/vba-modules-adapter.ts`, and `src/adapters/mcp/stdio.ts`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2064 | Recover Type-100 and DAO forms in `list_objects` / `export_all` and withhold export-warned modules from `verify_code` `bulkImportable` (#2048, #2049) |
| #2065 | Bound `test_vba` per test with sandbox lifecycle phases and track long transactional `import_modules` runs across MCP client deadlines (#2046, #2047) |
| #2066 | Prepare unpublished `v4.8.4` tag (superseded before publication) |
| #2067 | Retry `compile_binary` final swap on transient sharing violations with typed `BINARY_REPLACE_LOCKED` and clean up unneeded backups (#2053) |
| #2068 | Prepare unpublished `v4.8.5` tag (superseded before publication) |
| #2075 | Raise whole-project E2E export budgets from `360 s` to `600 s` on unpublished `v4.8.6` tag (superseded before publication) |
| #2076 | Deduplicate preflight `processScanner.listProcesses()` calls per cleanup pass and skip unlocked ROT walks on unpublished `v4.8.7` tag |
| #2077 | Raise external Access edit budget to `180 s` and align E2E sub-suite timeout defaults to `>= 240 s` on unpublished `v4.8.8` tag |
| #2078 | Eliminate `O(N^2)` COM+DAO catalog walks during VBA export (`~600 s` -> `76 s`) on unpublished `v4.8.9` tag |
| Release PR | Restore `AutomationSecurity` before `Quit(2)`, bound COM close teardown to `15 s`, harden Windows process inspection/reaping against transient CLR failures, retry focused `verify_code` exports once on transient DCOM/CLR hangs, and stamp `v4.8.10` |

## Verification evidence

- Windows Access release E2E run `48600664376` (`v4.8.9`) and Windows Application Event Log (`combase.dll` `0xc0000005`) isolated the post-`Quit(2)` `AutomationSecurity` teardown race, unbounded `Quit(2)` hang, and `powershell.exe` CLR `inspect_failed` reap gap fixed in `v4.8.10`.
- Offline Pester suites `dysflow-access-com-bounded-close.Tests.ps1` (2/2), `dysflow-access-com-quit-1917.Tests.ps1` (6/6), `dysflow-vba-manager-close-1917.Tests.ps1` (6/6), `dysflow-access-com.Tests.ps1` (39/39), `dysflow-vba-manager-export-catalog-cache.Tests.ps1` (3/3), and Vitest suites `windows-processes-clr-retry.test.ts` (3/3), `windows-processes.test.ts` (39/39), `vba-verify-export-retry.test.ts` (1/1), and `vba-source-comparison.test.ts` (57/57) passed.
- Local release gates passed: `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget`, `check-release-notes.mjs`, and `check-documentation-quality.mjs`.

## Compatibility and configuration

- `Close-CanonicalAccess` preserves its existing return shape and `#1917` `QuitFailureTolerated` rules while eliminating post-`Quit` `IDispatch` calls and bounding hung real-COM teardown to `15 s`.
- `WindowsMsAccessProcessInspector`, `WindowsMsAccessProcessScanner`, and `WindowsProcessKiller` preserve `PROCESS_INSPECTOR_TIMEOUT_MS` propagation on genuine `ETIMEDOUT` errors while recovering from transient `.NET CLR` spawn failures.
- `BINARY_REPLACE_LOCKED`, `TestVbaProgress.phase`, and `completed_after_client_cancel` remain purely additive on `dysflow.result/v1` and telemetry contracts.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.10`.
2. Reconnect or reload MCP clients so active sessions pick up the `v4.8.10` runtime.
3. To roll back, reinstall the signed `v4.8.3` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2046 | Closed by #2065 — per-test `test_vba` timeout bound and sandbox preparation/compilation phase reporting |
| #2047 | Closed by #2065 — `import_modules` progress heartbeats, canonical `.accdb` transactional lock tracking, and post-cancel telemetry |
| #2048 | Closed by #2064 — DAO container and VBE Type-100 form/report enumeration recovery in `list_objects` and `export_all` |
| #2049 | Closed by #2064 — export-warned modules withheld from `missingInBinary` and `bulkImportable` in `verify_code` |
| #2053 | Follow-up swap sharing-violation retry, backup cleanup, and typed `BINARY_REPLACE_LOCKED` delivered by #2067 |
