# v4.8.14

## Summary

- The Pi MCP entry that Dysflow writes loads again. Pi rejected it because it carried `type: "local"` (#2134).
- `install` and `update` repair existing entries that carry that value.
- The release workflow accepts an explicit owner waiver of the Access E2E battery (#2134). **This release uses it: the battery did not run for v4.8.14.**

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.8.13` |
| Complete source comparison | [v4.8.13...v4.8.14](https://github.com/DysTelefonica/dysflow/compare/v4.8.13...v4.8.14) |
| Distributed artifact | `dysflow-v4.8.14.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | Manual `.github/workflows/release.yml` run on the `v4.8.14` tag, with `skip_e2e` enabled |

## Pi MCP entry (#2134)

- **Before:** a new Pi entry carried `type: "local"`, a value that belongs to OpenCode. Pi reported that the server needs either `command` or `url` and did not load it.
- **Now:** the entry has no `type`, so Pi infers stdio from `command`. Other `type` values, other servers and the OpenCode entry are unchanged.
- **Where:** `src/cli/commands/install/mcp-configurator.ts` and `docs/pi-native-integration.md`.

## Release workflow (#2134)

- **Before:** publication required a passing Access E2E battery or a verified receipt.
- **Now:** a manual run on a version tag can also set `skip_e2e`. It defaults to `false`, and a tag push ignores it. Quality checks, checksums and signing still apply.
- **Where:** `.github/workflows/release.yml` and `docs/release-checklist.md`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2134 | Pi MCP entry fix and the E2E waiver |

## Verification evidence

- The required `CI` check passed on #2134, with Linux coverage and offline Pester on Windows.
- The semantic audit of the candidate runtime reported no drift and no runtime gaps.
- **Not run:** the Access E2E battery, waived by the owner for this release. The last release that required it is `v4.8.13`.

## Compatibility and configuration

- MCP tool names, parameters and the `dysflow.result/v1` envelope are unchanged.
- No Access, VBA synchronization or query code changed since `v4.8.13`.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.14`.
2. Restart Pi, or reconnect the server from `/mcp`, so it loads the repaired entry.
3. To roll back, reinstall the signed `v4.8.13` archive. An entry that is already repaired keeps working.

## Closure register

| Issue | Disposition |
| --- | --- |
| None | The defect was reported directly by the owner and fixed in #2134 |
