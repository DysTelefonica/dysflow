# v4.8.9

## Summary

- `Invoke-ExportAction`, `Get-ComponentFolder`, `Get-ComponentExtension`, and `Get-AccessObjectNames` eliminate `O(N^2)` cross-process COM and DAO container enumerations during multi-module and whole-project VBA exports (`export_all`, `verify_code`, `import_all` plan, and `sync_binary` plan) by classifying VBE standard (`Type = 1`) and class (`Type = 2`) components directly before `Resolve-AccessObjectInfo`, caching COM collection `.Count` bounds outside tight loops, and memoizing `Get-AccessObjectNames` per `(AccessApplication, Kind)` across a single `Invoke-ExportAction` pass.
- `AccessOperationPreflightCleanupService.cleanup` shares a single OS process enumeration per cleanup pass across accumulated `pid_unknown` records and orphan scanning instead of spawning `N + 1` sequential `powershell.exe` + WMI queries under concurrent `MSACCESS.EXE` load, `Close-TargetAccessDbIfOpen` skips Running Object Table (ROT) COM probes when neither `.laccdb` nor any open OS file handle exists on the database while bounding active ROT enumeration on a 5 s STA worker thread (#2076), and external Access edit helpers plus E2E sub-suites align their default budgets to `180 s` / `240 s` (#2077).
- `compile_binary` (`apply: true`, #2053) retries transient Windows antivirus and indexer sharing violations (`0x80070020` / `0x80070021`) during the final binary swap, falls back to a verified in-place copy when readers hold `FILE_SHARE_READ | FILE_SHARE_WRITE` without `FILE_SHARE_DELETE`, cleans up unneeded `.pre-compile-<ts>.accdb` backups when the original is untouched, and maps persistent locks to retryable typed `BINARY_REPLACE_LOCKED` (#2067).
- `list_objects`, `export_all`, and whole-project `verify_code` recover form and report objects from DAO `Containers("Forms"|"Reports").Documents` and VBE Type-100 `Form_<Name>` / `Report_<Name>` document modules whenever `CurrentProject.AllForms` / `AllReports` omits them (#2048).
- `verify_code` withholds modules that encountered non-`VBA_MODULE_NOT_FOUND` export warnings from `missingInBinary` and `bulkImportable`, marks `ok: false` / `actionableOk: false`, and steers `recommendedAction` to `manual_merge` (#2049).
- `test_vba` applies the project `timeoutMs` as a **per-test** stall bound starting only after sandbox copy and sandbox compilation finish, scales the outer run-level backstop across multi-test batteries, and publishes `preparing_sandbox`, `compiling_sandbox`, `running_tests`, and `completed` phases on its operation marker (#2046).
- `import_modules` keeps multi-module calls alive past 60 s MCP client deadlines via progress heartbeats, anchors transactional operation tracking and runtime markers to the owning project root and canonical `.accdb` (`WRITE_LOCKED_BY_RUNNING_OP`), strips UTF-8 BOMs on Windows PowerShell 5.1 markers, and records `completed_after_client_cancel` in telemetry (#2047).

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.8.3` (`v4.8.4` through `v4.8.8` tags were superseded before publication) |
| Complete source comparison | [v4.8.3...v4.8.9](https://github.com/DysTelefonica/dysflow/compare/v4.8.3...v4.8.9) |
| Distributed artifact | `dysflow-v4.8.9.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.8.9` tag |

## Linear-time VBA export catalog resolution, single-pass preflight scan, resilient `compile_binary` swap, form recovery, and per-test bounds

### Eliminate `O(N^2)` COM and DAO catalog walks during VBA export

- **Before:** `Get-ComponentFolder` and `Get-ComponentExtension` called `Resolve-AccessObjectInfo` before checking `$Component.Type -eq 1` (`.bas`) or `$Component.Type -eq 2` (`.cls`), and `Get-AccessObjectNames` re-enumerated `CurrentProject.AllForms` / `AllReports` plus DAO `CurrentDb().Containers("Forms"|"Reports").Documents` on every lookup (evaluating `.Count` over COM on every loop step). Across a 142-component whole-project export (`verify_code`, `sync_binary` plan, `import_all` plan), that triggered `> 400` full COM+DAO catalog walks (`~590–620 s` under multi-session host load).
- **Now:** `Get-ComponentFolder` and `Get-ComponentExtension` classify `Type = 1` and `Type = 2` VBE components directly while preserving `Resolve-AccessObjectInfo` precedence for `Type = 100` unprefixed report documents and code-less forms/reports, `Get-AccessObjectNames` caches collection `.Count` bounds once per loop, and `Invoke-ExportAction` memoizes `Get-AccessObjectNames` per `(AccessApplication, Kind)` for the duration of a single export pass (restored in `finally`).
- **Where:** `scripts/dysflow-vba-manager.ps1` and `scripts/tests/dysflow-vba-manager-export-catalog-cache.Tests.ps1`.

### Single-pass preflight process scan, bounded ROT close, and shared-runner E2E budget alignment (#2076, #2077)

- **Before:** each SQL or query call left a `pid_unknown` record in `operations.json`, causing the next VBA operation's preflight cleanup to spawn `N + 1` sequential PowerShell WMI process scans (`>51 s` across 25 records when peer sessions held live `MSACCESS.EXE` instances); `Close-TargetAccessDbIfOpen` walked every `Access.Application` moniker in the Windows ROT even when the target `.accdb` had no `.laccdb` and no open OS handles; and external Access edits (`DEFAULT_EDIT_TIMEOUT_MS = 60000`) clipped under 8-process DCOM contention.
- **Now:** `AccessOperationPreflightCleanupService.cleanup` memoizes one `processScanner.listProcesses()` snapshot per cleanup pass, `Close-TargetAccessDbIfOpen` skips ROT enumeration when `FileShare.None` proves zero open OS handles and no `.laccdb` exists, `RotManager.CloseDatabaseIfOpen` bounds active ROT enumeration on a 5 s STA worker thread, `DEFAULT_EDIT_TIMEOUT_MS` increases to `180 s`, and E2E sub-suite defaults align to `>= 240 s`.
- **Where:** `src/core/operations/access-operation-preflight.ts`, `scripts/lib/dysflow-access-com.ps1`, `E2E_testing/_helpers/issue-1817-edit-runner.mjs`, and `E2E_testing/mcp-e2e*.mjs`.

### Resilient `compile_binary` final swap and typed `BINARY_REPLACE_LOCKED` (#2053, #2067)

- **Before:** `[System.IO.File]::Replace` ran once right after hashing the staged binary, so a transient Windows Defender or indexer handle without `FILE_SHARE_DELETE` raised raw `VBA_MANAGER_FAILED` and left an orphaned `<name>.pre-compile-<ts>.accdb` backup in the project root even when the original `.accdb` was untouched.
- **Now:** `Replace-CompiledBinaryWithBackup` retries `[System.IO.File]::Replace` up to 8 bounded attempts (`100..1500 ms`), falls back to `[System.IO.File]::Copy` when `FileAccess.ReadWrite` is permitted (protected by the verified pre-compile backup and post-write SHA-256 verification), deletes unneeded backups whenever the original is untouched or restored, and surfaces persistent locks as retryable `BINARY_REPLACE_LOCKED`.
- **Where:** `scripts/dysflow-vba-manager.ps1`, `src/core/contracts/index.ts`, and `src/adapters/vba-sync/vba-sync-adapter.ts`.

### Form and report enumeration recovery and export-warning safety (#2048, #2049)

- **Before:** when `CurrentProject.AllForms` returned empty on an Access binary whose forms still existed as DAO container documents or VBE Type-100 `Form_<Name>` modules, `list_objects` reported `forms: []` and whole-project `verify_code` classified all on-disk forms as `missingInBinary` / `bulkImportable`. Similarly, any module whose binary export warned was absent from the temporary export directory and misclassified as `missingInBinary`.
- **Now:** `Get-AccessObjectNames` supplements `AllForms` / `AllReports` with DAO container documents, `Merge-DocumentModuleObjectNames` recovers omitted Type-100 document modules across `list_objects` and whole-project `Invoke-ExportAction`, and `compareVbaSourceTrees` excludes export-warned modules from `missingInBinary` and `bulkImportable` while setting `recommendedAction: "manual_merge"`.
- **Where:** `scripts/dysflow-vba-manager.ps1` and `src/core/services/vba-source-comparison.ts`.

### Per-test `test_vba` bounds and sandbox phase reporting (#2046)

- **Before:** project `timeoutMs` bounded the entire `test_vba` PowerShell process (including multi-minute sandbox copies and all tests combined), cutting off long batteries and leaving `completed: 0` timeouts indistinguishable between sandbox preparation and a hung first test.
- **Now:** project `timeoutMs` defaults `stallTimeoutMs` per test (starting after sandbox copy and sandbox compile finish), the outer process backstop scales as `max(projectTimeoutMs, 180000) + plannedTestCount * perTestTimeoutMs` when per-call `timeoutMs` is omitted, and `New-TestRunProgress` publishes `phase` (`preparing_sandbox` -> `compiling_sandbox` -> `running_tests` -> `completed`) with `currentTest: null` before tests begin.
- **Where:** `scripts/dysflow-vba-manager.ps1`, `src/core/services/test-vba-progress.ts`, and `src/adapters/vba-sync/vba-sync-adapter.ts`.

### Long `import_modules` MCP heartbeats and background transactional tracking (#2047)

- **Before:** when a client without progress-timeout renewal abandoned a multi-module `transactional: true` `import_modules` call at 60 s while Access continued in the background, the tracked operation recorded the `.dysflow-transactional/<uuid>` staging path and `<destinationRoot>/.dysflow` marker root, hiding the active import from `WRITE_LOCKED_BY_RUNNING_OP` and leaving post-cancel completion untagged.
- **Now:** progress heartbeats keep `resetTimeoutOnProgress` MCP clients alive past 60 s, tracked operations and markers anchor to `owningProjectRoot` and the canonical `.accdb` (with UTF-8 BOM stripping in `findRunningOperations` and `cleanupStaleMarkers`), and post-cancel completions record `completed_after_client_cancel` in `invocations.jsonl`.
- **Where:** `src/core/config/execution-target.ts`, `src/adapters/vba-sync/vba-modules-adapter.ts`, `src/adapters/vba-sync/vba-sync-adapter.ts`, `src/adapters/config/project-config-diagnostic.ts`, and `src/adapters/mcp/stdio.ts`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2064 | Recover Type-100 and DAO forms in `list_objects` / `export_all` and withhold export-warned modules from `verify_code` `bulkImportable` (#2048, #2049) |
| #2065 | Bound `test_vba` per test with sandbox lifecycle phases and track long transactional `import_modules` runs across MCP client deadlines (#2046, #2047) |
| #2066 | Prepare unpublished `v4.8.4` tag (superseded before publication) |
| #2067 | Retry `compile_binary` final swap on transient sharing violations with typed `BINARY_REPLACE_LOCKED`, clean up unneeded backups, and retry transient `.NET CLR` startup failures in the #1817 E2E helper (#2053) |
| #2068 | Prepare unpublished `v4.8.5` tag (`643/644` Access E2E scenarios green; superseded before publication) |
| #2075 | Raise whole-project E2E export budgets from `360 s` to `600 s` on unpublished `v4.8.6` tag (superseded before publication) |
| #2076 | Deduplicate preflight `processScanner.listProcesses()` calls per cleanup pass, skip unlocked ROT walks with a 5 s STA bound, and raise E2E sandbox timeout budget to `240 s` (`300 s` harness) on unpublished `v4.8.7` tag |
| #2077 | Raise external Access edit budget (`DEFAULT_EDIT_TIMEOUT_MS`) to `180 s` and align E2E sub-suite timeout defaults to `>= 240 s` on unpublished `v4.8.8` tag (all 4 `issue-1817` journeys passed before `sync_binary` exposed `O(N^2)` export COM walks) |
| Release PR | Fast-path Type 1/2 VBE components in `Get-ComponentFolder` / `Get-ComponentExtension`, memoize `Get-AccessObjectNames` per `Invoke-ExportAction` pass, and stamp `v4.8.9` |

## Verification evidence

- Windows Access release E2E run `48548630818` (`v4.8.8`, 81 base + all 4 real Access `issue-1817` idempotence journeys green) isolated the `O(N^2)` COM+DAO export storm (`import_all` plan `589.5 s`, `sync_binary:empty-moduleNames` `596.8 s` timeout across 142 modules).
- Offline Pester suites `dysflow-vba-manager-export-catalog-cache.Tests.ps1` (3/3), `dysflow-vba-manager-form-enumeration-2048.Tests.ps1` (5/5), `dysflow-vba-manager-export-liveness-1917.Tests.ps1` (3/3), `dysflow-vba-manager-issue1443.Tests.ps1` (3/3), `dysflow-rot-unlocked-fastpath.Tests.ps1` (4/4), and Vitest preflight/quality-gate suites passed.
- Local release gates passed: `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget`, `check-release-notes.mjs`, and `check-documentation-quality.mjs`.

## Compatibility and configuration

- `Get-ComponentFolder`, `Get-ComponentExtension`, `Get-AccessObjectNames`, and `Invoke-ExportAction` preserve their exact parameter signatures, `#2048` DAO + Type-100 recovery semantics, and unprefixed report/form classification while bounding COM catalog sweeps to `O(1)` per export pass.
- `BINARY_REPLACE_LOCKED` is registered in `CANONICAL_RETRYABLE_CODES` (`retryable: true`) and `CANONICAL_ERROR_REMEDIATION`; existing `compile_binary` call shapes and success payloads remain unchanged.
- `test_vba` callers that pass an explicit `timeoutMs` retain strict run-level timeout capping; callers that omit `timeoutMs` get automatic run-level scaling plus per-test stall detection from `.dysflow/project.json` `timeoutMs` (overrideable per call via `stallTimeoutMs`).
- `TestVbaProgress.phase` and `completed_after_client_cancel` in `InvocationTelemetryEntry.auditEvents` are purely additive fields on existing `dysflow.result/v1` and telemetry contracts.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.9`.
2. Reconnect or reload MCP clients so active sessions pick up the `v4.8.9` runtime.
3. To roll back, reinstall the signed `v4.8.3` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2046 | Closed by #2065 — per-test `test_vba` timeout bound and sandbox preparation/compilation phase reporting |
| #2047 | Closed by #2065 — `import_modules` progress heartbeats, canonical `.accdb` transactional lock tracking, and post-cancel telemetry |
| #2048 | Closed by #2064 — DAO container and VBE Type-100 form/report enumeration recovery in `list_objects` and `export_all` |
| #2049 | Closed by #2064 — export-warned modules withheld from `missingInBinary` and `bulkImportable` in `verify_code` |
| #2053 | Follow-up swap sharing-violation retry, backup cleanup, and typed `BINARY_REPLACE_LOCKED` delivered by #2067 |
