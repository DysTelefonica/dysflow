# v4.6.0

## Summary

- New opt-in **PostgreSQL compatibility lint profile**. A project that sets `lint.profile: "postgres"` gets PG001–PG008 warnings for VBA and SQL constructs that break when an Access backend moves to PostgreSQL.
- This release also ships the v4.5.11 fixes. The v4.5.11 tag was never published as a release, so v4.6.0 is the first release that contains them: bounded projection for large results, GUID-only form deltas classified as noise, the import plan naming its refusal, and frontend repair/cleanup of a left-behind Access.
- Without a lint profile, lint output is unchanged. No Access database migration or project-configuration migration is required.

## Provenance

| Item | Value |
| --- | --- |
| Previous published release | `v4.5.10`, tag commit `530fc466` |
| Unpublished intermediate tag | `v4.5.11` (release workflow failed before publication; its content is included here) |
| Complete source comparison | [v4.5.10...v4.6.0](https://github.com/DysTelefonica/dysflow/compare/v4.5.10...v4.6.0) |
| Distributed artifact | `dysflow-v4.6.0.tar.gz`, with `SHA256SUMS` and `SHA256SUMS.sig` in the release assets |
| Release authority | `.github/workflows/release.yml` run for the `v4.6.0` tag |

## New feature

### PostgreSQL compatibility lint profile — PR #2030, closes #2029

- **Before:** lint had no way to flag Access-only constructs that a PostgreSQL backend rejects or interprets differently.
- **Now:** set `lint.profile: "postgres"` in the project configuration. `lint_module` and the forms lint port then add these warnings (errors in strict mode):

  | Rule | Detects |
  | --- | --- |
  | PG001 | `Max + 1`, `DMax(...) + 1` or `Nz(DMax(...), 0) + 1` ID generation outside `AltaConID`, including values read through DAO recordsets and QueryDefs |
  | PG002 | Access `LIKE` wildcards (`*`, `?`, `#`), including after an escaped quote |
  | PG003 | Access `#date#` literals and dates interpolated into SQL |
  | PG004 | `Now()`, `Date()` or `Time()` inside SQL, including `CreateQueryDef(name, sql)` |
  | PG005 | Boolean assignment from a recordset field |
  | PG006 | `OpenRecordset` followed by `Edit`/`AddNew` without a provable `dbSeeChanges` option. The option is the third argument on a Database, the second on a QueryDef, TableDef or Recordset, or `Options:=` |
  | PG007 | Queries or recordsets on `MSysObjects` |
  | PG008 | Long text interpolated into `UPDATE`/`INSERT` |

- **Where:** `src/core/services/postgres-vba-lint.ts`, used by both lint ports. The profile is read from the project configuration, independently of a form source-root override. See `docs/SETUP.md` and `docs/api/mcp-tools.md`.

## Product fixes (first published here, tagged as v4.5.11)

### Bounded projection for large results — PR #2021, closes #2020

- **Before:** a result over 16 KiB carried only its field names in `content[0].text`. A text-only client could not see `actionableOk` from `verify_code` or the final counts from `get_test_run`.
- **Now:** `summary.projection` holds a copy of the payload that fits the same 16 KiB. Lists are capped, failing entries come first, and `summary.truncated` names each shortened list.
- **Where:** `src/adapters/mcp/response-envelope.ts`. `structuredContent` is unchanged.

### GUID-only form deltas are serialization noise — PR #2021, closes #2019

- **Before:** a regenerated control or form `GUID` made `verify_code` report `binaryNewer` and recommend a merge.
- **Now:** `GUID` is in `FORM_NOISE_KEYS`, so a GUID-only delta is `formSerializationOnly`. A changed control still differs through its own lines.
- **Where:** `src/core/services/form-noise-keys.ts`. `classifierRules` and the verify-base canonical version change, so stored bases are recomputed.

### The import plan names the refusal — PR #2021, closes #2018

- **Before:** `FORM_CODE_BEHIND_DIVERGES` appeared only among the warnings of an `apply:false` plan.
- **Now:** the plan carries `wouldRefuse[]` with the code, `requiredFlags: ["acknowledgeCodeBehindWins"]`, the files and the remediation.
- **Where:** `import_modules` and `import_all` dry runs, and the `dysflow-usage` import recipe.

### Frontend repair and cleanup of a left-behind Access — PR #2021, refs #2017

- **Before:** an applied frontend write started Access and opened the frontend with the backend password. Cleanup could not identify the Access that dysflow had started.
- **Now:** the write runs through DAO with the frontend password and never starts Access. Cleanup reads the probe's start time and accepts a bare `MSACCESS.EXE -Embedding` command line. A failed probe is `CLEANUP_INSPECTION_FAILED` and kills nothing.
- **Where:** `scripts/dysflow-access-runner.ps1` and `src/core/operations/access-operation-cleanup.ts`.

## Repository, tests, and release engineering

- **Crash-event collector — PR #2021, refs #1918:** the collector opened its window one UTC offset early, so series collected on the UTC+1 runner could include an hour of prior events.
- **Context budget:** text-fallback wire ceilings rose by the measured projection delta; logical ceilings are unchanged. See `docs/testing/mcp-context-budget.md`.
- **Release notes for v4.5.10 and v4.5.11 — PRs #2013, #2022:** documentation for earlier tags.

## Integrated pull requests

| PR | Included change |
| --- | --- |
| #2013 | Reader-oriented release notes for v4.5.10 and their checker |
| #2021 | Fixes for #2017, #2018, #2019, #2020 and the #1918 collector |
| #2022 | v4.5.11 preparation (tagged, not published) |
| #2030 | PostgreSQL compatibility lint profile (#2029) |
| Release PR | v4.6.0 preparation and these notes |

## Verification evidence

- Each fix and each PostgreSQL rule landed test-first: the new test was observed failing on its expected assertion before the change.
- PostgreSQL profile: 23 public-port regression tests covering both lint ports. Default-profile stdout, stderr and exit code were identical to the base. A corpus comparison on two production Access projects (268 tracked VBA files) found a PG001 warning in every file the reference Max + 1 scan flagged. PG006 counts were close to the reference but are not claimed as row-for-row matches.
- Native review of #2030 raised blockers that were fixed with regression tests. The final candidate was approved.
- Required CI passed for PRs #2021 and #2030: lint, build, context budget and the full Vitest suite.
- A semantic audit of the candidate runtime reported no drift and no runtime contract gap.
- The release battery runs on the self-hosted Access runner before publication.

## Compatibility and configuration

- The PostgreSQL profile is opt-in per project (`lint.profile: "postgres"`). Without it, lint results are unchanged.
- `verify_code` results change for forms whose only difference is a `GUID` block. Consumers that pinned `classifierRules` see the new value.
- Large-result text grows up to the existing 16 KiB threshold. `structuredContent` is unchanged.
- Frontend writes without a `databasePath` use the frontend password, not the backend password.

## Upgrade and rollback

1. Run `dysflow update --channel stable` and check that `dysflow --version` prints `4.6.0`.
2. Reconnect MCP clients to load the new server.
3. Optional: add `"lint": { "profile": "postgres" }` to the project configuration of projects that are migrating to PostgreSQL.
4. To roll back, reinstall the signed `v4.5.10` archive. No project data needs changing; remove the `lint.profile` setting if you added it.

## Closure register

| Issue | Disposition |
| --- | --- |
| #2029 | Closed by #2030 |
| #2018 | Closed by #2021; the optional "no refusal" point is declined, because the verify base does not record the code-behind copy |
| #2019 | Closed by #2021 |
| #2020 | Closed by #2021 |
| #2017 | Closed by #2021; the defects that blocked the repair are fixed, though the hang trigger was not reproduced |

### Remaining work

- **#1918 remains open.** A quiet-machine experiment of 40 COM activations produced no crash, and the collector bug is fixed. The crash cause is not established.
- **PostgreSQL profile follow-ups from review:** repeated `&` SQL appends are rebuilt in full on each step (quadratic on very large inline modules), and PG005 can flag form controls such as `Me!Enabled`.
