# v4.7.2

## Summary

- v4.7.2 delivers the v4.7.0 and v4.7.1 content plus an in-process Windows Access process scan fix. The v4.7.1 tag was never published: its release E2E job hit `PROCESS_SCAN_FAILED` while concurrent headless Access processes were active on the Windows host.
- It is the first published release since `v4.5.10`, so it also carries the unpublished `v4.5.11`, `v4.6.0`, `v4.7.0`, and `v4.7.1` tags.
- For those changes, read the [v4.7.1](../v4.7.1/release-notes.md), [v4.7.0](../v4.7.0/release-notes.md), [v4.6.0](../v4.6.0/release-notes.md) and [v4.5.11](../v4.5.11/release-notes.md) notes.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.5.10` |
| Complete source comparison | [v4.5.10...v4.7.2](https://github.com/DysTelefonica/dysflow/compare/v4.5.10...v4.7.2) |
| Distributed artifact | `dysflow-v4.7.2.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.7.2` tag |

## Product fixes

### Windows Access process scan under concurrent load

- **Before:** `buildAccessProcessQueryScript` spawned a second PowerShell host via `Start-Job` when any `MSACCESS.EXE` existed on the machine, and capped the outer process probe at 10 seconds. Under concurrent multi-agent Access load, spawning two PowerShell processes exceeded 10 seconds before the built-in `Get-Process` fallback could run, failing `access_force_cleanup_orphaned` with `PROCESS_SCAN_FAILED`.
- **Now:** `Get-CimInstance` runs in-process with `-OperationTimeoutSec 4`, falls back to `Get-Process` with a normalized `MSACCESS.EXE` image name on CIM timeout, and allows 30 seconds for cold outer PowerShell startup under heavy host contention.
- **Where:** `src/adapters/process/windows-processes.ts` and `src/core/operations/windows-processes.ts`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2044 | Ten-minute bound for runtime `pnpm install` |
| #2045 | v4.7.1 preparation and the 180-minute release E2E limit |
| Release PR | In-process Windows CIM process scan fix, v4.7.2 preparation and these notes |

## Verification evidence

- Windows process and orphan-cleanup suites passed locally: 4 files, 86 tests, including real Windows PowerShell 5.1 fallback and mid-scan exit execution.
- Required quality checks passed locally: `pnpm lint`, `pnpm build`, and `pnpm mcp:context-budget`.
- Required CI runs the full Linux Vitest suite before merge, and the Access release battery runs on the self-hosted runner in the tag workflow before publication.

## Compatibility and configuration

- No new settings, inputs or environment variables beyond those listed for v4.5.11 to v4.7.1.
- No Access database or project-configuration migration is required.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.7.2`.
2. Reconnect MCP clients to load the new server.
3. To roll back, reinstall the signed `v4.5.10` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| v4.7.1 release run 47631888156 | Superseded by v4.7.2; the tag stays unpublished |
