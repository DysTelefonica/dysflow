# v4.8.11

## Summary

- Raise `.github/workflows/release.yml` (`e2e-validation`) and `.github/workflows/access-e2e-manual.yml` (`e2e-battery`) `timeout-minutes` from `300` to `480` after `v4.8.10` run `48626484613` passed `87` scenarios, all four real-Access `issue-1817` journeys, and all 142-module `vba-sync` passes with zero failures before hitting the 300-minute wall-clock cap under concurrent self-hosted Windows runner load; simultaneously fix the `#1692` E2E descendant-walk snapshot cache so `takenAt` is stamped **after** synchronous PowerShell CIM probes return, project only the 4 required `Win32_Process` columns (`ProcessId,ParentProcessId,Name,CreationDate`), and deduplicate per-record zombie walks and `describe_tool` cold-boots in `E2E_testing/mcp-e2e.mjs`.
- `Close-CanonicalAccess` restores `AutomationSecurity` **before** calling `Access.Application.Quit(2)` (preventing post-`Quit` out-of-process `IDispatch` races in `combase.dll` `0xc0000005`) and arms a bounded `15 s` close watchdog for owned Access PIDs so a wedged DCOM `Quit(2)` unblocks immediately; `dysflow-vba-manager.ps1` marks read-only output actions (`Export`, `List-Objects`, `List-VbaModules`, `Exists`) as persisted before close; `WindowsMsAccessProcessInspector`, `WindowsMsAccessProcessScanner`, and `WindowsProcessKiller` retry transient `.NET CLR` startup failures with a native `taskkill.exe` fallback; and focused high-budget read-only `verify_code` exports retry once against a fresh disposable snapshot (#2079).
- `Invoke-ExportAction`, `Get-ComponentFolder`, `Get-ComponentExtension`, and `Get-AccessObjectNames` eliminate `O(N^2)` cross-process COM and DAO container enumerations during multi-module and whole-project VBA exports (`export_all`, `verify_code`, `import_all` plan, and `sync_binary` plan), cutting 142-module export wall-clock time by `8x` (`~600 s` -> `76 s`, #2078).
- `AccessOperationPreflightCleanupService.cleanup` shares a single OS process enumeration per cleanup pass across accumulated `pid_unknown` records and orphan scanning, `Close-TargetAccessDbIfOpen` skips Running Object Table (ROT) COM probes when neither `.laccdb` nor any open OS file handle exists on the database while bounding active ROT enumeration on a 5 s STA worker thread (#2076), and external Access edit helpers plus E2E sub-suites align their default budgets to `180 s` / `240 s` (#2077).
- `compile_binary` (`apply: true`, #2053) retries transient Windows antivirus and indexer sharing violations (`0x80070020` / `0x80070021`) during the final binary swap, falls back to a verified in-place copy when readers hold `FILE_SHARE_READ | FILE_SHARE_WRITE` without `FILE_SHARE_DELETE`, cleans up unneeded `.pre-compile-<ts>.accdb` backups when the original is untouched, and maps persistent locks to retryable typed `BINARY_REPLACE_LOCKED` (#2067).
- `list_objects`, `export_all`, and whole-project `verify_code` recover form and report objects from DAO `Containers("Forms"|"Reports").Documents` and VBE Type-100 `Form_<Name>` / `Report_<Name>` document modules whenever `CurrentProject.AllForms` / `AllReports` omits them (#2048), `verify_code` withholds export-warned modules from `missingInBinary` and `bulkImportable` (#2049), `test_vba` applies `timeoutMs` per test with sandbox lifecycle phase markers (#2046), and `import_modules` emits MCP progress heartbeats while tracking canonical `.accdb` transactional locks (#2047).

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.8.3` (`v4.8.4` through `v4.8.10` tags were superseded before publication) |
| Complete source comparison | [v4.8.3...v4.8.11](https://github.com/DysTelefonica/dysflow/compare/v4.8.3...v4.8.11) |
| Distributed artifact | `dysflow-v4.8.11.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.8.11` tag |

## Release E2E headroom, descendant-walk cache recovery, bounded COM teardown, linear-time VBA export, and resilient `compile_binary` swap

### Release E2E workflow headroom (`480` min) and descendant-walk snapshot cache fix

- **Before:** `.github/workflows/release.yml` (`e2e-validation`) and `.github/workflows/access-e2e-manual.yml` (`e2e-battery`) set `timeout-minutes: 300`, and `readProcessTable` in `E2E_testing/_helpers/mcp-e2e-record.mjs` stamped `takenAt` **before** running the synchronous `powershell.exe` `Win32_Process` probe (`~2.5 s` across 800+ processes), causing every snapshot to expire past its `750 ms` TTL before returning (`0%` cache hit rate) while `Win32_Process` fetched all 45 columns across every host process.
- **Now:** both workflows allocate `timeout-minutes: 480` on `dysflow-e2e`; `readProcessTable` stamps `takenAt` after `probeFn()` returns; `DESCENDANT_PROBE_SCRIPT` projects only `-Property ProcessId,ParentProcessId,Name,CreationDate`; and `E2E_testing/mcp-e2e.mjs` deduplicates per-`record()` zombie walks and repeated `describe_tool` cold-boots in `recordContract`.
- **Where:** `.github/workflows/release.yml`, `.github/workflows/access-e2e-manual.yml`, `E2E_testing/_helpers/mcp-e2e-record.mjs`, `E2E_testing/mcp-e2e.mjs`, `test/docs/release-e2e-authority-1528.test.ts`, `test/quality-gates/mcp-e2e-descendant-walk-1690.test.ts`, and `test/quality-gates/mcp-e2e-descendant-walk-cache-1692.test.ts`.

### Bounded COM `Quit(2)` teardown, CLR-resilient process reaping, and focused `verify_code` export retry (#2079)

- **Before:** `Close-CanonicalAccess` restored `$access.AutomationSecurity` inside `finally` **after** `$access.Quit(2)` and executed `CloseCurrentDatabase()` / `Quit(2)` with no timeout, racing COM apartment teardown in `combase.dll` (`0xc0000005` / RPC deadlock); simultaneously, transient `.NET CLR` startup failures under multi-agent memory pressure caused `WindowsMsAccessProcessInspector` to fail `runOwnedAccessReap` (`inspect_failed`).
- **Now:** `Close-CanonicalAccess` restores `AutomationSecurity` before `Quit(2)` and bounds synchronous COM teardown with a `15 s` per-PID close watchdog; read-only manager actions mark persisted output before teardown so a post-export `0x800706BA` teardown fault preserves `DYSFLOW_RESULT`; `WindowsMsAccessProcessInspector` and `WindowsMsAccessProcessScanner` retry transient non-timeout `powershell.exe` failures while `WindowsProcessKiller` falls back to native `taskkill.exe`; and focused (`<= 10` modules) `verify_code` calls with `timeoutMs >= 180 s` retry once against a fresh disposable snapshot.
- **Where:** `scripts/lib/dysflow-access-com.ps1`, `scripts/dysflow-vba-manager.ps1`, `src/adapters/process/windows-processes.ts`, and `src/core/services/vba-source-comparison.ts`.

### Eliminate `O(N^2)` COM and DAO catalog walks during VBA export (#2078)

- **Before:** `Get-ComponentFolder` and `Get-ComponentExtension` called `Resolve-AccessObjectInfo` before checking `$Component.Type -eq 1` (`.bas`) or `$Component.Type -eq 2` (`.cls`), and `Get-AccessObjectNames` re-enumerated `AllForms` / `AllReports` plus DAO `Containers` on every lookup (`> 400` sweeps / `~600 s` across 142 modules).
- **Now:** `Type = 1` and `Type = 2` VBE components classify directly, COM `.Count` bounds are cached once per loop, and `Invoke-ExportAction` memoizes `Get-AccessObjectNames` per `(AccessApplication, Kind)` across a single export pass (`76 s` on the 142-module fixture under concurrent Access load).
- **Where:** `scripts/dysflow-vba-manager.ps1` and `scripts/tests/dysflow-vba-manager-export-catalog-cache.Tests.ps1`.

### Single-pass preflight process scan, bounded ROT close, resilient `compile_binary` swap, form recovery, and per-test bounds (#2046, #2047, #2048, #2049, #2053, #2067, #2076, #2077)

- **Before:** preflight cleanup spawned `N + 1` sequential WMI scans; `Close-TargetAccessDbIfOpen` walked ROT monikers even on unlocked `.accdb` files; `[System.IO.File]::Replace` ran once without sharing-violation retries; headless databases with empty `CurrentProject.AllForms` omitted DAO/Type-100 forms; export-warned modules leaked into `missingInBinary`; `test_vba` shared one timeout across sandbox copy plus all tests; and long `import_modules` runs lacked MCP progress heartbeats.
- **Now:** preflight cleanup memoizes one process scan per pass; unlocked databases skip ROT walks while active ROT walks bound on a 5 s STA worker; `Replace-CompiledBinaryWithBackup` retries transient locks with copy fallback and typed `BINARY_REPLACE_LOCKED`; DAO and Type-100 forms/reports are recovered; export-warned modules are withheld from `missingInBinary` / `bulkImportable`; `test_vba` bounds each test individually with lifecycle phases; and `import_modules` emits MCP progress heartbeats.
- **Where:** `src/core/operations/access-operation-preflight.ts`, `scripts/lib/dysflow-access-com.ps1`, `scripts/dysflow-vba-manager.ps1`, `src/core/services/vba-source-comparison.ts`, `src/core/services/test-vba-progress.ts`, `src/adapters/vba-sync/vba-modules-adapter.ts`, and `src/adapters/mcp/stdio.ts`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2064 | Recover Type-100 and DAO forms in `list_objects` / `export_all` and withhold export-warned modules from `verify_code` `bulkImportable` (#2048, #2049) |
| #2065 | Bound `test_vba` per test with sandbox lifecycle phases and track long transactional `import_modules` runs across MCP client deadlines (#2046, #2047) |
| #2066 | Prepare unpublished `v4.8.4` tag (superseded before publication) |
| #2067 | Retry `compile_binary` final swap on transient sharing violations with typed `BINARY_REPLACE_LOCKED` and clean up unneeded backups (#2053) |
| #2068 | Prepare unpublished `v4.8.5` tag (superseded before publication) |
| #2075 | Raise whole-project E2E export budgets from `360 s` to `600 s` on unpublished `v4.8.6` tag |
| #2076 | Deduplicate preflight `processScanner.listProcesses()` calls per cleanup pass and skip unlocked ROT walks on unpublished `v4.8.7` tag |
| #2077 | Raise external Access edit budget to `180 s` and align E2E sub-suite timeout defaults to `>= 240 s` on unpublished `v4.8.8` tag |
| #2078 | Eliminate `O(N^2)` COM+DAO catalog walks during VBA export (`~600 s` -> `76 s`) on unpublished `v4.8.9` tag |
| #2079 | Restore `AutomationSecurity` before `Quit(2)`, bound COM close teardown to `15 s`, harden Windows process reaping against CLR failures, and retry focused `verify_code` exports on unpublished `v4.8.10` tag |
| Release PR | Raise Access E2E workflow timeout to `480` min, fix descendant-walk snapshot TTL timestamping after slow CIM probes with 4-field projection, deduplicate per-`record()` zombie walks and `describe_tool` cold-boots, and stamp `v4.8.11` |

## Verification evidence

- Windows Access release E2E run `48626484613` (`v4.8.10`) passed `87` main scenarios, all four real-Access `issue-1817` journeys (`export_modules`, `sync_binary`, `import_modules`, `sync-src-to-binary`), and all whole-project 142-module `vba-sync` passes (`export_all`, `import_all` in `219 s`, `sync_binary:empty-moduleNames` in `211 s`, `verify_code` #1–#3) with zero failures before the `300`-minute job timeout cancelled the tail.
- Vitest suites `release-e2e-authority-1528.test.ts` (2/2), `mcp-e2e-descendant-walk-1690.test.ts` (16/16), `mcp-e2e-descendant-walk-cache-1692.test.ts` (6/6), `mcp-e2e-stop-on-fail.test.ts` (11/11), `mcp-e2e-suite-contracts.test.ts` (28/28), and `install.test.ts` (86/86) passed alongside offline Pester suites (`dysflow-access-com-bounded-close.Tests.ps1`, `dysflow-vba-manager-export-catalog-cache.Tests.ps1`).
- Local release gates passed: `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget`, `check-release-notes.mjs`, and `check-documentation-quality.mjs`.

## Compatibility and configuration

- Runtime MCP schemas, CLI flags, `Close-CanonicalAccess` return contracts, and `dysflow.result/v1` envelopes remain backward-compatible with `v4.8.3`–`v4.8.10`.
- `BINARY_REPLACE_LOCKED`, `TestVbaProgress.phase`, and `completed_after_client_cancel` remain purely additive on `dysflow.result/v1` and telemetry contracts.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.11`.
2. Reconnect or reload MCP clients so active sessions pick up the `v4.8.11` runtime.
3. To roll back, reinstall the signed `v4.8.3` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2046 | Closed by #2065 — per-test `test_vba` timeout bound and sandbox preparation/compilation phase reporting |
| #2047 | Closed by #2065 — `import_modules` progress heartbeats, canonical `.accdb` transactional lock tracking, and post-cancel telemetry |
| #2048 | Closed by #2064 — DAO container and VBE Type-100 form/report enumeration recovery in `list_objects` and `export_all` |
| #2049 | Closed by #2064 — export-warned modules withheld from `missingInBinary` and `bulkImportable` in `verify_code` |
| #2053 | Follow-up swap sharing-violation retry, backup cleanup, and typed `BINARY_REPLACE_LOCKED` delivered by #2067 |
