# v4.8.0

## Summary

- v4.8.0 delivers 100% unattended VBA compilation and testing via `compile_binary` (#2053) and the `test_vba` modal dialog watchdog (#2051).
- Agents no longer pause after `import_modules` to request manual compilation in Access (`Debug > Compile`).
- Bundled skills (`dysflow-arnes` v2.1.0 and `dysflow-usage` v3.1.0), triggers, and runtime remediations now route directly through `compile_binary` and `test_vba`.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.7.5` |
| Complete source comparison | [v4.7.5...v4.8.0](https://github.com/DysTelefonica/dysflow/compare/v4.7.5...v4.8.0) |
| Distributed artifact | `dysflow-v4.8.0.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.8.0` tag |

## Unattended compilation and modal watchdog

### Safe copy-and-backup binary compilation (`compile_binary`, #2053)

- **Before:** imports persisted via save-only, requiring a human operator to open Access and run `Debug > Compile` before invoking `run_vba` or shipping a compiled `.accdb`.
- **Now:** `compile_binary` (`apply:false` plan, `apply:true` execute) compiles a disposable `%TEMP%` copy under the modal watcher and writes a verified `.pre-compile-<timestamp>.accdb` backup before replacement.
- **Where:** `scripts/dysflow-vba-manager.ps1`, `src/adapters/mcp/`, `src/adapters/vba-sync/`, and `src/core/services/vba-service.ts`.

### Blocking modal dialog and stall watchdog in `test_vba` (#2051)

- **Before:** a VBE compile dialog or unexpected `MsgBox` inside `test_vba` could stall COM automation until the outer process timeout fired.
- **Now:** an owned-PID Win32 modal watcher classifies VBE compile/runtime/modal dialogs, terminates only the disposable sandbox PID, and returns `VBA_COMPILE_ERROR`, `VBA_MODAL_BLOCKED`, or `TEST_STALLED`.
- **Where:** `scripts/dysflow-vba-manager.ps1`, `src/core/contracts/index.ts`, and `src/core/services/vba-service.ts`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2056 | Modal dialog and stall watchdog for unattended `test_vba` runs (#2051) |
| #2057 | Opt-in, plan-first `compile_binary` MCP tool with copy-and-backup safety (#2053) |
| #2058 | Unattended `compile_binary` + `test_vba` workflow rollout in `dysflow-arnes` v2.1.0 and `dysflow-usage` v3.1.0 |
| Release PR | Skill trigger and companion-skill alignment, v4.8.0 version stamps, and these release notes |

## Verification evidence

- Unit, contract, Pester, and real-Access COM integration suites passed for `#2051` and `#2053` with zero leaked `MSACCESS.EXE` processes.
- Release quality gates passed locally: `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm mcp:context-budget`, `check-release-notes.mjs`, and `check-documentation-quality.mjs`.
- The tag workflow runs the full Access release E2E battery on the self-hosted Windows runner before signing and publishing the release archive.

## Compatibility and configuration

- `compile_vba` and `import_modules({compile:true})` remain absent by design; Dysflow never compiles the user's `.accdb` in place.
- `test_vba` accepts optional `stallTimeoutMs` (`5000` to `600000`); all existing `.dysflow/project.json` and `tests/*.json` manifests remain compatible without changes.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.0`.
2. Reconnect MCP clients so agents load `compile_binary` and the refreshed `dysflow-arnes` v2.1.0 / `dysflow-usage` v3.1.0 skills.
3. To roll back, reinstall the signed `v4.7.5` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2051 | Closed by #2056 — modal dialog and stall detection in `test_vba` |
| #2053 | Closed by #2057 — safe copy-and-backup `compile_binary` MCP tool |
