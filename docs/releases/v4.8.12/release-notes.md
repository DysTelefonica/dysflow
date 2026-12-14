# v4.8.12

## Summary

- Decouple pre-tag Access E2E validation from immutable tag publication via a deterministic executable Git tree-hash receipt (`.github/scripts/release-tree-hash-receipt.mjs`, `.github/workflows/release-e2e-authority.yml`, and `check-e2e-receipt` in `.github/workflows/release.yml`), allowing metadata-only release tag stamps to promote fail-closed without repeating multi-hour Access COM runs while falling back to full `e2e-validation` whenever no matching receipt exists (#2080, #2084).
- Cut redundant Access COM work in the release E2E battery by collapsing `E2E_testing/mcp-e2e-issue-1817-sync.mjs` from 2 outer mutation rounds to 1 mutation round plus immediate repeated-call idempotence (and removing redundant pre-apply control snapshots) across all 4 operations and 3 artifact classes, and deduplicating redundant back-to-back `verify_code` exports in `E2E_testing/mcp-e2e.mjs` (#2081, #2083).
- Update GitHub Actions and dev toolchain dependencies (`softprops/action-gh-release` 3.0.5, `actions/setup-node` 7.2.0, `@biomejs/biome` 2.6.10 with aligned `biome.json` schema, `@types/node` 26.6.11, `vite` 8.4.1, and `typebox` 1.4.8; #2069–#2074).
- Carry forward all unreleased runtime fixes accumulated between `v4.8.3` and `v4.8.11`: bounded COM `Quit(2)` teardown and CLR-resilient process reaping (#2079), linear-time `O(N)` VBA export catalog memoization (#2078), single-pass preflight cleanup and bounded ROT close (#2076), resilient `compile_binary` swap retries with typed `BINARY_REPLACE_LOCKED` (#2053, #2067), DAO/Type-100 form recovery and export-warned `bulkImportable` filtering (#2048, #2049), and per-test `test_vba` timeout bounds plus `import_modules` heartbeats (#2046, #2047).

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.8.3` (`v4.8.4` through `v4.8.11` tags were superseded before publication) |
| Complete source comparison | [v4.8.3...v4.8.12](https://github.com/DysTelefonica/dysflow/compare/v4.8.3...v4.8.12) |
| Distributed artifact | `dysflow-v4.8.12.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.8.12` tag |

## Pre-tag executable tree-hash E2E receipt and release E2E runtime budget

### Executable tree-hash E2E receipt verification (#2080, #2084)

- **Before:** `.github/workflows/release.yml` forced a full multi-hour Access E2E re-run on every release tag bump even when only release metadata (`version`, `CHANGELOG.md`, `docs/releases/**`, bundled skill `last_dysflow_version` stamps) changed.
- **Now:** `.github/scripts/release-tree-hash-receipt.mjs` computes a deterministic SHA-256 digest over tracked files in `src/`, `scripts/`, `E2E_testing/`, `pnpm-lock.yaml`, and normalized executable `package.json` fields, and verifies receipts fail-closed against `.github/workflows/release-e2e-authority.yml` provenance on `main`. `.github/workflows/release.yml` promotes matching verified receipts via `check-e2e-receipt` and falls back to full `e2e-validation` otherwise.
- **Where:** `.github/scripts/release-tree-hash-receipt.mjs`, `.github/scripts/release-tree-hash-receipt.d.mts`, `.github/workflows/release-e2e-authority.yml`, `.github/workflows/release.yml`, `test/quality-gates/release-tree-hash-receipt.test.ts`, and `test/docs/release-e2e-authority-1528.test.ts`.

### Release E2E COM invocation budget (#2081, #2083)

- **Before:** `E2E_testing/mcp-e2e-issue-1817-sync.mjs` repeated 2 outer mutation rounds and pre-apply control snapshots (~100+ cold `MSACCESS.EXE` startups), and `E2E_testing/mcp-e2e.mjs` ran 3 separate `verify_code` calls (including a redundant whole-project 142-module export) against the unchanged fixture binary.
- **Now:** `mcp-e2e-issue-1817-sync.mjs` validates all 4 operations (`export_modules`, `sync_binary`, `import_modules`, `sync-src-to-binary`) across all 3 artifact classes (`ui`, `form-code`, `class-code`) in 1 mutation round plus immediate repeated-call idempotence (`mtime` sentinel, byte-hash parity, `no_action`) and conflict guards; `mcp-e2e.mjs` reuses the focused `diagnostic: true` `verify_code` payload across `verify_code:semantic-fields`, `verify_code:single-module-shape`, and `verify_code:bulkImportable:import_modules`.
- **Where:** `E2E_testing/mcp-e2e-issue-1817-sync.mjs`, `E2E_testing/mcp-e2e.mjs`, and `test/quality-gates/issue-1817-sync-budget.test.ts`.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2069 | Bump `softprops/action-gh-release` from 3.0.4 to 3.0.5 |
| #2070 | Bump `actions/setup-node` from 7.1.0 to 7.2.0 |
| #2071 | Bump `@biomejs/biome` from 2.6.9 to 2.6.10 and align `biome.json` `$schema` |
| #2072 | Bump `@types/node` from 26.6.6 to 26.6.11 |
| #2073 | Bump `vite` from 8.4.0 to 8.4.1 |
| #2074 | Bump `typebox` from 1.4.7 to 1.4.8 |
| #2082 | Raise Access E2E budget to 480m, fix descendant-walk cache TTL, and stamp `v4.8.11` |
| #2083 | Cut redundant `issue-1817` COM rounds and duplicate `verify_code` exports (#2081) |
| #2084 | Add pre-tag E2E executable tree-hash receipt verification (#2080) |

## Verification evidence

- GitHub Actions `CI` passed on every merged PR (`#2069`–`#2074`, `#2083`, `#2084`), including full Vitest unit/quality-gate suites, `pnpm lint`, `pnpm build`, and `pnpm mcp:context-budget`.
- New quality-gate suites `test/quality-gates/issue-1817-sync-budget.test.ts` and `test/quality-gates/release-tree-hash-receipt.test.ts` plus doc-anchor `test/docs/release-e2e-authority-1528.test.ts` passed.
- Local release gates passed: `node scripts/check-release-notes.mjs v4.8.12`, `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget`, and `node scripts/check-documentation-quality.mjs`.

## Compatibility and configuration

- Runtime MCP schemas, CLI flags, and `dysflow.result/v1` envelopes remain backward-compatible with `v4.8.3`–`v4.8.11`.
- `.github/workflows/release.yml` remains fail-closed: absent a verified `main` receipt matching the exact executable tree hash, full `e2e-validation` executes before publication.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.12`.
2. Reconnect or reload MCP clients so active sessions pick up the `v4.8.12` runtime.
3. To roll back, reinstall the signed `v4.8.3` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2080 | Closed by #2084 — pre-tag executable tree-hash E2E receipt workflow and fail-closed `release.yml` verification |
| #2081 | Closed by #2083 — deduplicated `issue-1817` COM rounds/snapshots and `vba-sync` `verify_code` exports |
