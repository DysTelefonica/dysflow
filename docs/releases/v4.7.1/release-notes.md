# v4.7.1

## Summary

- v4.7.1 delivers the v4.7.0 content. The v4.7.0 tag was never published: its release E2E job hit the workflow time limit with every check passing.
- It is the first published release since `v4.5.10`, so it also carries the unpublished `v4.5.11` and `v4.6.0` tags.
- For those changes, read the [v4.7.0](../v4.7.0/release-notes.md), [v4.6.0](../v4.6.0/release-notes.md) and [v4.5.11](../v4.5.11/release-notes.md) notes.
- Two delivery fixes on top: a longer installer bound for `pnpm install` and a longer release E2E limit.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.5.10` |
| Complete source comparison | [v4.5.10...v4.7.1](https://github.com/DysTelefonica/dysflow/compare/v4.5.10...v4.7.1) |
| Distributed artifact | `dysflow-v4.7.1.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.7.1` tag |

## Product fixes

### Runtime install on a slow pnpm store — PR #2044

- **Before:** `dysflow install` and `dysflow update` capped the runtime's production `pnpm install` at 120 seconds. A cold store on a busy Windows host exceeded it and the install failed.
- **Now:** the runtime app and the Pi facade installs allow 10 minutes. The bound still stops a hung install.
- **Where:** `src/cli/commands/install/extractor.ts`.

## Repository, tests, and release engineering

- The release E2E job limit rises from 120 to 180 minutes. The v4.7.0 battery was still passing after 1 h 44 min when the old limit cancelled it.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2044 | Ten-minute bound for runtime `pnpm install` |
| Release PR | v4.7.1 preparation, the E2E limit and these notes |

## Verification evidence

- Installer suites passed locally: 9 files, 197 tests.
- Required CI passed on #2044: lint, build, context budget and the full Vitest suite.
- The Access release battery runs on the self-hosted runner in the tag workflow before publication.
- The native review of #2044 did not complete: its reviewer provider was unavailable.

## Compatibility and configuration

- No new settings, inputs or environment variables beyond those listed for v4.5.11 to v4.7.0.
- No Access database or project-configuration migration is required.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.7.1`.
2. Reconnect MCP clients to load the new server.
3. To roll back, reinstall the signed `v4.5.10` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| v4.7.0 release run 47329567286 | Superseded by v4.7.1; the tag stays unpublished |
