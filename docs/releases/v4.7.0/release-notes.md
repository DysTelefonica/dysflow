# v4.7.0

## Summary

- The opt-in **PostgreSQL lint profile** grows: an ALIKE rule (PG009), two rules for `Empty` values written to Yes/No fields (PG010, PG011), and a `storedSql` mode that lints SQL kept in backend table columns.
- Four runtime fixes: transient operation-marker reads, `run_vba` on UTF-16 or ANSI module files, MCP progress heartbeats for slow tools, and an invocation record for calls the client abandons.
- Without a lint profile, lint output is unchanged. No Access database or project-configuration migration is required.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.6.0` |
| Complete source comparison | [v4.6.0...v4.7.0](https://github.com/DysTelefonica/dysflow/compare/v4.6.0...v4.7.0) |
| Distributed artifact | `dysflow-v4.7.0.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.7.0` tag |

## New features

### ALIKE patterns built from unescaped input — PR #2038, closes #2034

- **Before:** the `postgres` profile did not flag `ALIKE` patterns that interpolate user input without escaping `%` and `_`.
- **Now:** PG009 warns on unescaped `ALIKE` interpolation, including grouped operands.
- **Where:** `src/core/services/postgres-vba-lint.ts`.

### Empty values written to Yes/No fields — PR #2041, closes #2035

- **PG010:** a recordset field fill guarded by `IsNull(v)` without `IsEmpty(v)` or `Nz`.
- **PG011:** a `Variant` assigned straight to a required Yes/No field without `Nz(v, 0)`. It needs `backendSchema` in the call (the `get_schema` shape).
- Without a schema, the result lists PG011 under `skippedRules` instead of reporting it as passed.
- **Where:** `src/core/services/postgres-vba-lint.ts`; documented in `docs/SETUP.md`.

### SQL stored in backend table columns — PR #2042, closes #2036

- **Now:** `lint_module({ storedSql: true })` reads the columns declared under `stored_sql` in `.dysflow/project.json` and applies the SQL rules of the profile.
- Each finding names table, row key, column, rule and fragment. Two stored-SQL rules are new: PGS01 (Access functions) and PGS02 (Yes/No comparisons).
- The read uses the read-only `query_sql` backend path. Without `stored_sql` the mode does nothing and says so.
- **Where:** `src/core/services/postgres-stored-sql-lint.ts`; documented in `docs/SETUP.md` and `docs/api/mcp-tools.md`.

## Product fixes

### Transient operation-marker reads — PR #2037, closes #2028

- **Before:** while `get_test_run` polled a detached `test_vba`, `runner.log` repeated swallowed `EBUSY` errors on the marker read.
- **Now:** transient marker reads are retried.
- **Where:** `src/adapters/vba-sync/vba-sync-adapter.ts`.

### run_vba on UTF-16 or ANSI module files — PR #2039, closes #2026

- **Before:** the apply-path preflight read module files as UTF-8 only, so a UTF-16 or Windows-1252 `.bas` gave `PROCEDURE_NOT_FOUND` after a successful import.
- **Now:** the resolver detects UTF-16 (BOM or NUL pattern), UTF-8 and Windows-1252.
- **Where:** `src/adapters/services/node-vba-source-resolver.ts`. The dry run never read source, so it is unchanged.

### Slow tools and the client deadline — PR #2040, closes #2027

- **Now:** while a tool runs, the server sends `notifications/progress` every 15 s when the request carries a `progressToken` (`DYSFLOW_PROGRESS_HEARTBEAT_MS`, `0` disables it). `test_vba` keeps its own progress.
- A call the client cancels and the tool does not finish within a grace period gets an `MCP_REQUEST_CANCELLED` record (`DYSFLOW_ABANDONED_RECORD_GRACE_MS`, default 3 s).
- **Where:** `src/adapters/mcp/stdio.ts`; documented in `docs/api/mcp-tools.md`.

## Repository, tests, and release engineering

- Dependency updates: vite, Biome 2.6.9 (schema aligned with the CLI pin), typebox, `@types/node`, CodeQL actions.
- The MCP context-budget baseline was regenerated twice for the new `backendSchema` and `storedSql` properties.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2014, #2015, #2016, #2025, #2032, #2033 | Dependency updates |
| #2037 | Marker-read retry (#2028) |
| #2038 | ALIKE rule (#2034) |
| #2039 | run_vba source decoding (#2026) |
| #2040 | Progress heartbeat and abandoned-call record (#2027) |
| #2041 | PG010 and PG011 (#2035) |
| #2042 | Stored SQL lint (#2036) |
| Release PR | v4.7.0 preparation and these notes |

## Verification evidence

- Each fix and rule landed test-first: the new test was observed failing on its expected assertion before the change.
- Required CI passed on every merged PR: lint, build, context budget and the full Vitest suite.
- A semantic audit of the candidate runtime reported no drift and no runtime contract gap.
- The Access release battery runs on the self-hosted runner in the tag workflow before publication.
- Not verified against live Access projects: the Condor rc1/rc2 pass for PG010/PG011 and the AGEDYS stored-SQL counts.

## Compatibility and configuration

- New optional project setting: `stored_sql`. A malformed entry fails config loading with `CONFIG_PROJECT_FILE_INVALID`.
- New optional inputs: `backendSchema` on `lint_module` and `lint_form_code`, `storedSql` on `lint_module`. `module` stays required unless `storedSql` is set.
- New environment variables: `DYSFLOW_PROGRESS_HEARTBEAT_MS`, `DYSFLOW_ABANDONED_RECORD_GRACE_MS`.
- `invocations.jsonl` keeps its record shape; an abandoned call can add an `MCP_REQUEST_CANCELLED` entry.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.7.0`.
2. Reconnect MCP clients to load the new server.
3. Optional: declare `stored_sql` sources in projects that keep SQL in backend tables.
4. To roll back, reinstall the signed `v4.6.0` archive. Remove `stored_sql` if you added it.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2028 | Closed by #2037 |
| #2034 | Closed by #2038 |
| #2026 | Closed by #2039; the cause is unconfirmed against the reporter's file bytes |
| #2027 | Closed by #2040; no typed phase timeout below the client deadline, which is unknown per client |
| #2035 | Closed by #2041 |
| #2036 | Closed by #2042 |
| #2017 | Closed; already fixed by #2021 in v4.5.11/v4.6.0 |
| #1918 | Closed as investigated; no dysflow shutdown sequence reproduces the `combase.dll` crashes |
