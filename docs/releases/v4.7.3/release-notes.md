# v4.7.3

## Summary

- v4.7.3 delivers the v4.7.0, v4.7.1, and v4.7.2 content plus MCP keepalive progress-heartbeat support in the release E2E harness. The v4.7.2 tag was cancelled on fail-fast after `get_schema` exceeded the legacy 60-second fixed E2E client deadline under concurrent Windows host load.
- It is the first published release since `v4.5.10`, so it also carries the unpublished `v4.5.11`, `v4.6.0`, `v4.7.0`, `v4.7.1`, and `v4.7.2` tags.
- For those changes, read the [v4.7.2](../v4.7.2/release-notes.md), [v4.7.1](../v4.7.1/release-notes.md), [v4.7.0](../v4.7.0/release-notes.md), [v4.6.0](../v4.6.0/release-notes.md) and [v4.5.11](../v4.5.11/release-notes.md) notes.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.5.10` |
| Complete source comparison | [v4.5.10...v4.7.3](https://github.com/DysTelefonica/dysflow/compare/v4.5.10...v4.7.3) |
| Distributed artifact | `dysflow-v4.7.3.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.7.3` tag |

## Repository, tests, and release engineering

### MCP E2E harness keepalive progress heartbeats and deadline alignment

- **Before:** `runMcpHarness` and `runMcpSession` omitted `_meta.progressToken` on `tools/call` (leaving the server's 15-second keepalive heartbeat inactive), counted cold Node startup inside a fixed 30–60-second client timer, and defaulted below the sandbox's 90-second runner timeout.
- **Now:** both E2E transports send `_meta.progressToken`, reset their inactivity timer on `initialize` completion and matching `notifications/progress` frames, and default `DYSFLOW_E2E_TIMEOUT_MS` to 120 seconds across the main battery and sub-suites.
- **Where:** `E2E_testing/_helpers/mcp-harness.mjs` and `E2E_testing/mcp-e2e*.mjs`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2044 | Ten-minute bound for runtime `pnpm install` |
| #2045 | v4.7.1 preparation and the 180-minute release E2E limit |
| #2050 | In-process Windows CIM process scan fix and v4.7.2 preparation |
| Release PR | E2E MCP progress-heartbeat keepalive fix, v4.7.3 preparation and these notes |

## Verification evidence

- E2E harness watchdog and contract suites passed locally: 4 files, including `FakeChild` progress-heartbeat deadline reset tests for both `runMcpHarness` and `runMcpSession`.
- Required quality checks passed locally: `pnpm lint`, `pnpm build`, and `pnpm mcp:context-budget`.
- Required CI runs the full Linux Vitest suite before merge, and the Access release battery runs on the self-hosted runner in the tag workflow before publication.

## Compatibility and configuration

- No new runtime settings, inputs or environment variables beyond those listed for v4.5.11 to v4.7.2.
- No Access database or project-configuration migration is required.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.7.3`.
2. Reconnect MCP clients to load the new server.
3. To roll back, reinstall the signed `v4.5.10` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| v4.7.2 release run 47807910782 | Superseded by v4.7.3 after fail-fast cancellation on `get_schema` harness deadline |
