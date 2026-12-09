# v4.8.5

## Summary

- `compile_binary` (`apply: true`, #2053) retries transient Windows antivirus and indexer sharing violations (`0x80070020` / `0x80070021`) during the final binary swap, falls back to a verified in-place copy when readers hold `FILE_SHARE_READ | FILE_SHARE_WRITE` without `FILE_SHARE_DELETE`, cleans up unneeded `.pre-compile-<ts>.accdb` backups when the original is untouched, and maps persistent locks to retryable typed `BINARY_REPLACE_LOCKED` (#2067).
- `list_objects`, `export_all`, and whole-project `verify_code` recover form and report objects from DAO `Containers("Forms"|"Reports").Documents` and VBE Type-100 `Form_<Name>` / `Report_<Name>` document modules whenever `CurrentProject.AllForms` / `AllReports` omits them (#2048).
- `verify_code` withholds modules that encountered non-`VBA_MODULE_NOT_FOUND` export warnings from `missingInBinary` and `bulkImportable`, marks `ok: false` / `actionableOk: false`, and steers `recommendedAction` to `manual_merge` (#2049).
- `test_vba` applies the project `timeoutMs` as a **per-test** stall bound starting only after sandbox copy and sandbox compilation finish, scales the outer run-level backstop across multi-test batteries, and publishes `preparing_sandbox`, `compiling_sandbox`, `running_tests`, and `completed` phases on its operation marker (#2046).
- `import_modules` keeps multi-module calls alive past 60 s MCP client deadlines via progress heartbeats, anchors transactional operation tracking and runtime markers to the owning project root and canonical `.accdb` (`WRITE_LOCKED_BY_RUNNING_OP`), strips UTF-8 BOMs on Windows PowerShell 5.1 markers, and records `completed_after_client_cancel` in telemetry (#2047).

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.8.3` (`v4.8.4` tag was superseded before publication to include #2067) |
| Complete source comparison | [v4.8.3...v4.8.5](https://github.com/DysTelefonica/dysflow/compare/v4.8.3...v4.8.5) |
| Distributed artifact | `dysflow-v4.8.5.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.8.5` tag |

## Resilient `compile_binary` swap, form recovery, verify safety, per-test timeouts, and long-import tracking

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
| #2066 | Prepare unpublished `v4.8.4` tag (superseded before GitHub Release publication to bundle #2067) |
| #2067 | Retry `compile_binary` final swap on transient sharing violations with typed `BINARY_REPLACE_LOCKED`, clean up unneeded backups, and retry transient `.NET CLR` startup failures in the #1817 E2E helper (#2053) |
| Release PR | Version stamps, `CHANGELOG.md`, MCP context budget baseline, and `v4.8.5` release notes |

## Verification evidence

- Offline Pester suites `dysflow-vba-manager-compile-binary-2053.Tests.ps1` (12/12), `dysflow-vba-manager-form-enumeration-2048.Tests.ps1` (5/5), and `dysflow-vba-manager-test-vba-phases-2046.Tests.ps1` (2/2) verified swap sharing-violation retries, non-`FILE_SHARE_DELETE` copy fallback, `BINARY_REPLACE_LOCKED` backup cleanup, DAO + Type-100 form enumeration recovery, and `Run-Tests` marker phase transitions.
- Vitest behavioral suites `compile-binary-2053.test.ts` (7/7), `issue-1817-edit-timeout.test.ts` (18/18), `vba-verify-export-warning-safety-2049.test.ts` (3/3), `test-vba-per-test-timeout-2046.test.ts` (4/4), and `import-modules-deadline-heartbeat-2047.test.ts` (2/2) passed alongside the full 647-file CI test matrix on PRs #2064, #2065, and #2067.
- Local release gates passed: `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget`, `check-release-notes.mjs`, and `check-documentation-quality.mjs`.

## Compatibility and configuration

- `BINARY_REPLACE_LOCKED` is registered in `CANONICAL_RETRYABLE_CODES` (`retryable: true`) and `CANONICAL_ERROR_REMEDIATION`; existing `compile_binary` call shapes and success payloads remain unchanged.
- `test_vba` callers that pass an explicit `timeoutMs` retain strict run-level timeout capping; callers that omit `timeoutMs` get automatic run-level scaling plus per-test stall detection from `.dysflow/project.json` `timeoutMs` (overrideable per call via `stallTimeoutMs`).
- `TestVbaProgress.phase` and `completed_after_client_cancel` in `InvocationTelemetryEntry.auditEvents` are purely additive fields on existing `dysflow.result/v1` and telemetry contracts.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.5`.
2. Reconnect or reload MCP clients so active sessions pick up the `v4.8.5` runtime.
3. To roll back, reinstall the signed `v4.8.3` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2046 | Closed by #2065 — per-test `test_vba` timeout bound and sandbox preparation/compilation phase reporting |
| #2047 | Closed by #2065 — `import_modules` progress heartbeats, canonical `.accdb` transactional lock tracking, and post-cancel telemetry |
| #2048 | Closed by #2064 — DAO container and VBE Type-100 form/report enumeration recovery in `list_objects` and `export_all` |
| #2049 | Closed by #2064 — export-warned modules withheld from `missingInBinary` and `bulkImportable` in `verify_code` |
| #2053 | Follow-up swap sharing-violation retry, backup cleanup, and typed `BINARY_REPLACE_LOCKED` delivered by #2067 |
