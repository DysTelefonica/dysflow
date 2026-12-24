# v4.8.13

## Summary

- Directory imports and exports now act on exactly the modules they preview, and a transactional import publishes only after every batch verifies (#2100, #2101, #2102, #2114, #2115).
- `verify_code` no longer hides changes inside string literals, explicit enum arguments or blank lines in strict mode (#2086, #2087, #2088).
- `test_vba` enforces its run and stall limits from outside a blocked Access worker (#2097). A closing detached run is reported as active (#2099), and an abandoned operation no longer blocks later writes (#2098).
- Process cleanup, lock release and rollback now need matching evidence before they act or report success (#2103, #2105, #2130, #2131).
- This release completes the 28-item runtime audit in #2089.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.8.12` |
| Complete source comparison | [v4.8.12...v4.8.13](https://github.com/DysTelefonica/dysflow/compare/v4.8.12...v4.8.13) |
| Distributed artifact | `dysflow-v4.8.13.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.8.13` tag |

## Synchronization

### One selection for preview, comparison and writes (#2100, #2114, #2115)

- **Before:** a directory scope could expand to unrelated modules, a bulk preview could list different modules from the import, and a staged export could lose its planned destination.
- **Now:** each request uses one selection. Empty or ambiguous scopes are refused, and a relative `exportPath` resolves against the selected project.
- **Where:** `src/adapters/vba-sync/`, `src/core/services/import-modules-bulk.ts` and `docs/api/mcp-tools.md`.

### Transactions publish once, after verification (#2101, #2102, #2104, #2105)

- **Before:** a multi-batch import could publish a partial result, and an unconfirmed rollback could hide the original import error.
- **Now:** all batches stay on a staging copy until verification passes. Publication failures keep their cause, and only a confirmed restore reports `rollbackApplied: true`.
- **Where:** `src/core/services/transactional-write.ts` and `src/core/services/vba-import-orchestration.ts`.

## Comparison accuracy (#2086, #2087, #2088)

- **Before:** semantic comparison treated some changed messages and enum arguments as equal, and strict comparison ignored inserted blank lines.
- **Now:** string contents stay exact, an omitted argument matches an explicit one only when the local declaration proves it, and strict mode counts blank lines.
- **Where:** `src/core/services/vba-semantic-classifier.ts` and `src/core/services/vba-verify-base.ts`.

## Test runs and Access ownership

### Time limits that hold (#2097)

- **Before:** `timeoutMs` had no effect while `Application.Run` was blocked.
- **Now:** the host enforces the run and stall deadlines, keeps the current test in the result and checks the recorded Access owner before cleanup.
- **Where:** `src/adapters/vba-sync/vba-sync-adapter.ts`.

### Locks that report and clear their real state (#2098, #2099, #2103)

- **Before:** a stale readiness verdict could block every write, a closing detached run looked like an unknown lock, and an old lock owner could release its successor's lock.
- **Now:** readiness is checked again on each request, a second detached start returns `TEST_RUN_ALREADY_ACTIVE`, and renewal and release belong to one acquisition.
- **Where:** `src/core/runner/cross-process-lock.ts` and the MCP worktree cache.

### No success or cleanup on conflicting evidence (#2130, #2131)

- **Before:** an exception while closing Access could still return `ok: true`, and a marker from another operation could lead to the cleanup of that operation's process.
- **Now:** the first case returns `ACCESS_SESSION_CLOSE_FAILED` with exit code 1. The second is ignored unless the operation ID matches.
- **Where:** `scripts/dysflow-vba-manager.ps1` and `src/adapters/vba-sync/vba-sync-adapter.ts`.

## Protocol, performance and structure

- PowerShell output is decoded incrementally, so split UTF-8 characters survive (#2107). Recoverable I/O diagnostics go to stderr, never to the MCP protocol stream (#2108).
- Focused comparisons avoid repeated reads (#2119), and binary integrity checks stream with bounded memory (#2120). The linked benchmarks make no general speed claim.
- Runtime import cycles are removed, and MCP no longer depends on the CLI implementation (#2116, #2117, #2118, #2128).

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2090, #2091, #2092, #2122, #2123, #2124 | GitHub Actions updates |
| #2093 | Biome 2.6.11, with its formatting |
| #2094, #2095, #2096, #2127 | `@types/node`, `vite` and `typebox` updates |
| #2125 | `@modelcontextprotocol/sdk` 1.32.3 |
| #2126 | TypeScript 7.1.2; architecture checks keep the TypeScript 6 API |
| #2100, #2101, #2102 | Directory scope, transaction and bulk import boundaries |
| #2103, #2104, #2105, #2106 | Lock ownership, publication, rollback and release gates |
| #2107, #2108 | Output decoding and protocol stdout |
| #2109, #2110 | Comparison accuracy and exact source decoding tests |
| #2111, #2112, #2113 | Detached runs, abandoned operations and test deadlines |
| #2114, #2115, #2116 | Import previews, export destinations and shared staging decisions |
| #2117, #2118, #2119, #2120 | Diagnostics boundary, import cycles, comparison and hashing cost |
| #2121 | Coverage and offline Pester required in CI |
| #2128, #2129, #2130 | Shared primitives, portable instructions and the VBA manager audit |
| #2131, #2132 | Marker ownership, critical branch tests and the mutation check |

## Verification evidence

- The required `CI` check passed on every merged pull request. It now includes Linux coverage and offline Pester on Windows.
- Issue #2089 links the evidence for each audit item, including the complete coverage report and the seven mutation outcomes.
- The Access E2E battery runs on the self-hosted runner. Publication is blocked until it passes for this executable tree.

## Compatibility and configuration

- MCP tool names, parameters and the `dysflow.result/v1` envelope are unchanged.
- `verify_code` can report differences that earlier versions hid. Review them before synchronizing.
- Let running operations finish before updating. Older runners use the previous lock ownership protocol.
- Callers that matched on success after a failed Access close must handle `ACCESS_SESSION_CLOSE_FAILED`.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.8.13`.
2. Reconnect or reload MCP clients so active sessions pick up the new runtime.
3. To roll back, stop active operations and reinstall the signed `v4.8.12` archive.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2086, #2087, #2088 | Closed by #2109 |
| #2089 | Closed with the evidence for A01–A28 |
| #2097 | Closed by #2113 |
| #2098 | Closed by #2112 |
| #2099 | Closed by #2111 |
