# v4.7.6

## Summary

- v4.7.6 adds the opt-in, plan-first `compile_binary` MCP tool, so agents can compile a delivered `.accdb` unattended without ever compiling the user's binary in place (#2053).
- It also ships the modal-dialog and stall watchdog for `test_vba` (#2051) and the documentation and agent-harness rewrite that adopts the unattended `compile_binary` + `test_vba` workflow (#2058).
- The previous published release is `v4.7.5`; this release covers `v4.7.5..v4.7.6` only.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.7.5` |
| Complete source comparison | [v4.7.5...v4.7.6](https://github.com/DysTelefonica/dysflow/compare/v4.7.5...v4.7.6) |
| Distributed artifact | `dysflow-v4.7.6.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.7.6` tag |

## Features

### `compile_binary` MCP tool (#2053)

- **Before:** agents had no unattended way to compile the delivered binary; `compile_vba` is absent by design (#759) and import only saves modules, so a human had to compile in Access.
- **Now:** `compile_binary` is plan-first (`apply:false`, then `apply:true`). The compile runs inside a `%TEMP%\dysflow-test-sandbox-*` copy under the modal watchdog (`phase: "compile"`). On a clean compile, the original is backed up as `<name>.pre-compile-<timestamp>.accdb` (SHA-256 verified), swapped in through same-volume staging, verified, and restored from the backup on mismatch.
- **Boundaries kept:** `compile_vba` stays absent; `import_modules` and `import_all` never compile.
- **Where:** `scripts/dysflow-vba-manager.ps1` (`Compile-Binary` action), `scripts/lib/dysflow-modal-watcher.ps1`, `src/adapters/mcp/**`, `src/adapters/vba-sync/**`, `src/core/runtime/commit-flag-registry.ts`, `docs/api/mcp-tools.md`, `docs/architecture/absent-by-design.md`, `skills/dysflow-usage/**`.

### `test_vba` modal-dialog watchdog (#2051)

- **Before:** a blocking VBE compile-error dialog, a Debug/End runtime dialog or a hung test could stall an unattended run.
- **Now:** a watcher scoped to the owned sandbox Access PID classifies blocking dialogs and stops the run with typed failures: `VBA_COMPILE_ERROR`, `VBA_RUNTIME_ERROR_DIALOG`, `VBA_MODAL_BLOCKED` and `VBA_TEST_STALLED`. `test_vba` accepts a new optional `stallTimeoutMs`, and failures carry `details.dialog`, `details.currentTest`, `details.action` and `details.firstError`.
- **Where:** `scripts/lib/dysflow-modal-watcher.ps1`, `scripts/dysflow-vba-manager.ps1`, `docs/api/mcp-tools.md`, `skills/dysflow-usage/**`.

## Documentation

- The `dysflow-arnes` harness (`v2.1.0`, HR-1 and HR-16), its mirrors in `AGENTS.md`, `plugin/opencode/dysflow.ts` and the Claude Code and Codex session hooks, runtime remediations and MCP tool descriptions now direct agents to `compile_binary` and `test_vba` instead of manual VBE compilation (#2058).

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2056 | `test_vba` modal watcher, typed watchdog failures and `stallTimeoutMs` (#2051) |
| #2057 | Safe copy-and-backup `compile_binary` MCP tool (#2053) |
| #2058 | Unattended `compile_binary` and `test_vba` workflow in harness, skills and docs |
| Release PR | v4.7.6 preparation and these notes |

## Verification evidence

- Each feature PR passed its focused Pester and Vitest suites; #2057 also passed a real-Access integration smoke (`2/2`, no leaked `MSACCESS.EXE`).
- Required CI runs `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget` and the full Linux Vitest suite before merge. The Access release battery runs on the self-hosted runner in the tag workflow before publication.

## Compatibility and configuration

- New MCP tool `compile_binary` and new optional `test_vba` input `stallTimeoutMs`; no new environment variables.
- No Access database or project-configuration migration is required.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.7.6`.
2. Reconnect MCP clients to load the new server.
3. To roll back, reinstall the signed `v4.7.5` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2051 | Closed by #2056 |
| #2053 | Closed by #2057; workflow documented by #2058 |
