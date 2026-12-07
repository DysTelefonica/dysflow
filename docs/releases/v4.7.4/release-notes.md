# v4.7.4

## Summary

- v4.7.4 delivers the v4.7.0 through v4.7.3 content plus an Access runner fix for `doctor` diagnostics and PowerShell `MSACCESS.EXE` enumeration under concurrent host load. The v4.7.3 tag was cancelled on fail-fast after `diagnostics/doctor#1` hit the 90-second runner timeout.
- It is the first published release since `v4.5.10`, so it also carries the unpublished `v4.5.11`, `v4.6.0`, `v4.7.0`, `v4.7.1`, `v4.7.2`, and `v4.7.3` tags.
- For those changes, read the [v4.7.3](../v4.7.3/release-notes.md), [v4.7.2](../v4.7.2/release-notes.md), [v4.7.1](../v4.7.1/release-notes.md), [v4.7.0](../v4.7.0/release-notes.md), [v4.6.0](../v4.6.0/release-notes.md) and [v4.5.11](../v4.5.11/release-notes.md) notes.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.5.10` |
| Complete source comparison | [v4.5.10...v4.7.4](https://github.com/DysTelefonica/dysflow/compare/v4.5.10...v4.7.4) |
| Distributed artifact | `dysflow-v4.7.4.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.7.4` tag |

## Runtime fixes

### Fast read-only `doctor` diagnostics and in-process PowerShell CIM scan

- **Before:** `scripts/dysflow-access-runner.ps1` ran `Get-MsAccessProcesses` (via `Start-Job` in `scripts/lib/dysflow-access-com.ps1`) and DAO read-write `Disable-StartupFeatures` before returning from `if ($Operation -eq 'diagnostics')`, causing 90-second `RUNNER_TIMEOUT` failures when concurrent Windows agents contended on WMI or DAO.
- **Now:** `diagnostics` validates only `Test-Path -LiteralPath $AccessDbPath` and returns immediately at the start of the runner block, and `Get-MsAccessProcessesBounded` queries `Get-CimInstance -OperationTimeoutSec` in-process after a `Get-Process -Name 'MSACCESS'` probe on the default production path.
- **Where:** `scripts/dysflow-access-runner.ps1` and `scripts/lib/dysflow-access-com.ps1`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2044 | Ten-minute bound for runtime `pnpm install` |
| #2045 | v4.7.1 preparation and the 180-minute release E2E limit |
| #2050 | In-process Windows CIM process scan fix and v4.7.2 preparation |
| #2052 | E2E MCP progress-heartbeat keepalive fix and v4.7.3 preparation |
| Release PR | Fast read-only `doctor` runner diagnostics, in-process PowerShell CIM scan, v4.7.4 preparation and these notes |

## Verification evidence

- Vitest runner static and read-lock suites (`2` files, `8` tests) and Pester Access COM/runner/manager suites (`155` tests) passed locally under strict RED-to-GREEN discipline.
- Required quality checks passed locally: `pnpm lint`, `pnpm build`, and `pnpm mcp:context-budget`.
- Required CI runs the full Linux Vitest suite before merge, and the Access release battery runs on the self-hosted runner in the tag workflow before publication.

## Compatibility and configuration

- No new runtime settings, inputs or environment variables beyond those listed for v4.5.11 to v4.7.3.
- No Access database or project-configuration migration is required.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.7.4`.
2. Reconnect MCP clients to load the new server.
3. To roll back, reinstall the signed `v4.5.10` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| v4.7.3 release run 47818623459 | Superseded by v4.7.4 after fail-fast cancellation on `doctor` `RUNNER_TIMEOUT` |
