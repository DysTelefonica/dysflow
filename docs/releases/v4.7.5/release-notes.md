# v4.7.5

## Summary

- v4.7.5 delivers the v4.7.0 through v4.7.4 content and raises the GitHub Actions Access E2E job budget from 180 to 300 minutes across the release and manual Access E2E workflows. In v4.7.4 run `47831047372`, 173 E2E scenarios and all four `issue-1817` real-Access sync journeys passed with zero failures before the 180-minute job timeout cancelled the final ~15 minutes of tail scenarios under concurrent Windows host load.
- It is the first published release since `v4.5.10`, so it also carries the unpublished `v4.5.11`, `v4.6.0`, `v4.7.0`, `v4.7.1`, `v4.7.2`, `v4.7.3`, and `v4.7.4` tags.
- For those changes, read the [v4.7.4](../v4.7.4/release-notes.md), [v4.7.3](../v4.7.3/release-notes.md), [v4.7.2](../v4.7.2/release-notes.md), [v4.7.1](../v4.7.1/release-notes.md), [v4.7.0](../v4.7.0/release-notes.md), [v4.6.0](../v4.6.0/release-notes.md) and [v4.5.11](../v4.5.11/release-notes.md) notes.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.5.10` |
| Complete source comparison | [v4.5.10...v4.7.5](https://github.com/DysTelefonica/dysflow/compare/v4.5.10...v4.7.5) |
| Distributed artifact | `dysflow-v4.7.5.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.7.5` tag |

## Repository, tests, and release engineering

### Aligned 300-minute Access E2E job budget

- **Before:** `.github/workflows/release.yml` capped `e2e-validation` at `timeout-minutes: 180` (and `.github/workflows/access-e2e-manual.yml` remained at `120`), which left insufficient wall-clock headroom when NTFS `pnpm install` and throwaway runtime staging took ~55 minutes on a busy Windows runner.
- **Now:** both `e2e-validation` and `e2e-battery` allocate `timeout-minutes: 300`, anchored by `test/docs/release-e2e-authority-1528.test.ts` so both workflows stay aligned.
- **Where:** `.github/workflows/release.yml`, `.github/workflows/access-e2e-manual.yml`, and `test/docs/release-e2e-authority-1528.test.ts`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2044 | Ten-minute bound for runtime `pnpm install` |
| #2045 | v4.7.1 preparation and the 180-minute release E2E limit |
| #2050 | In-process Windows CIM process scan fix and v4.7.2 preparation |
| #2052 | E2E MCP progress-heartbeat keepalive fix and v4.7.3 preparation |
| #2054 | Fast read-only `doctor` runner diagnostics, in-process PowerShell CIM scan, and v4.7.4 preparation |
| Release PR | Aligned 300-minute Access E2E workflow budget, v4.7.5 preparation and these notes |

## Verification evidence

- Release workflow and authority contract suites (`5` files, `26` tests) passed locally under strict RED-to-GREEN discipline, alongside 173 green E2E scenarios and 4 green `issue-1817` journeys observed on `v4.7.4` run `47831047372`.
- Required quality checks passed locally: `pnpm lint`, `pnpm build`, and `pnpm mcp:context-budget`.
- Required CI runs the full Linux Vitest suite before merge, and the Access release battery runs on the self-hosted runner in the tag workflow before publication.

## Compatibility and configuration

- No new runtime settings, inputs or environment variables beyond those listed for v4.5.11 to v4.7.4.
- No Access database or project-configuration migration is required.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.7.5`.
2. Reconnect MCP clients to load the new server.
3. To roll back, reinstall the signed `v4.5.10` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| v4.7.4 release run 47831047372 | Superseded by v4.7.5 after hitting the 180-minute GitHub Actions job wall-clock cap at 173 passed E2E scenarios (`0` failures) |
