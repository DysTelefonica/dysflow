# PostgreSQL compatibility lint profile (#2029)
Target: v4.6.0 · Branch: feat/postgres-lint-2029 · Delivery: ask-on-risk (local work units; no publication).
Runner: Vitest via pnpm · Forecast: approximately 600–850 authored lines, including fixtures, project wiring, and docs.

## Specs

- S1 — "un perfil de reglas `postgres` en `lint_module` y `lint_form_code`, activable por proyecto"; "Sin el perfil, la salida del lint no cambia (test que lo fije)." No automatic fixes or schema rules.
- S2 — "`PG001` generador `Max + 1` fuera de `AltaConID` (receta `access-alta-con-id`);" "`PG002` `LIKE` con comodines de Access (`*`, `?`, `#`) en SQL (`ALIKE`);" "`PG003` literal de fecha `#…#` o fecha concatenada en SQL (`SqlFechaIso`, skill `access-sql-fechas-portables`);" "`PG004` `Now()`, `Date()` o `Time()` dentro de una cadena SQL;"
- S3 — "`PG005` asignación de un campo de recordset a una variable o propiedad `Boolean` sin `Nz` (H22);" "`PG006` `OpenRecordset` que edita (`AddNew`/`Edit`) sin `dbSeeChanges`;" "`PG007` lectura de `MSysObjects`;" "`PG008` texto concatenado en `UPDATE`/`INSERT` que puede pasar de 255 caracteres (H10), como aviso."
- S4 — "Con el perfil `postgres` activo, cada regla PG001–PG008 da su hallazgo en un fixture que la contiene y ninguno en su forma corregida." "No hay falsos positivos en comentarios ni en cadenas que no son SQL." "La salida JSON incluye `rule`, `severity`, `file`, `line` y `fix`."
- S5 — "Después, una pasada sobre `src/` de Condor y de No Conformidades, comparada con lo que ya mide `risk-patterns.py`." Corpus access is separately scoped; no remote reads of other repositories without authorization.

## Tasks

- [ ] T1 — S1–S4 — inline (one dependent behavior unit, read-only mapping delegated) — Status: implementation and REG-001 follow-up verified locally; fresh native review pending. See commits and evidence below. One shared rule engine, project-scoped opt-in at both ports, tests and docs.
- [x] T2 — S5 — inline — Status: verified; evidence in 77670f67. Compare the profile's corpus findings with the reference scanner.

## Log

- L1: "quiero que entre en la siguiente release"
- L2: "ya que salga con la v4.6.0"
- L3: "6 luna si"
- L4: Mapped the two lint ports with the authorized read-only explorer. Both consume textual source before analysis, so keep PostgreSQL findings in one pure service and resolve activation from each call's selected project.
- L5: Expected RED: PG001–PG008 absent (eight failing assertions); the negative and disabled-profile tests already passed.
- L6: Direct corpus comparison used 132 tracked non-test .bas/.cls files from Condor at 97b9873 and 136 from No Conformidades at 08a0816, with the reference scanner from access2web-blueprint at bc8a05b4. Both scanners ran on the same isolated copy, excluding repeated form/report serialization. No Access or database was opened.
- L7: The reference scan found 874 broader risk matches; the profile produced 56 Condor and 106 No Conformidades warnings. It recovered a PG001 match in every file identified by the reference Max + 1 check after adding DAO/query-def value tracking. PG006 counted 43/49 edits versus 42/52 in the reference; these are not claimed as row-for-row matches. General concatenation and extra Access functions intentionally included by the reference are not profile rules.
- L8: Independent probes exposed incremental SQL, Boolean property/shadowing, and per-value text-bound gaps. The bounded correction added public-port regression cases for each, plus real corpus-derived MAX and Format cases. Focused post-correction run: 53 tests passed.
- L9: Risk item 3 — managed VBA source resolution is shared with get_procedure and list_procedures. A separately built baseline and candidate produced identical stdout, stderr, and exit 0 for both existing procedure readers and both profile-off lint ports. The first comparison's stderr warning was isolated to a missing version in scratch metadata; the corrected comparison used identical package metadata.
- L10: Full pnpm lint passed with three warnings in unchanged files. The context-budget command reports a two-byte full-capability overage on this host; separately built baseline and candidate have identical values for every runtime metric and both report that overage. No context baseline was changed.
- L11: Documentation quality check passed on the staged tree. The ordinary full suite is pending; its first two failures also reproduce on the base: the installed PowerShell runner differs from the checkout, and two ignored local skill registries contain unresolved names (same files and references when overlaid on the baseline scratch). No runtime or untracked skill registry was changed.
- L12: The bounded independent recheck passed every reported blocker (five probes, including both long-text forms). A third whole-suite failure, the uninstall guard, also reproduced on bcedc04a when TMP contains “dysflow”; do not use that path prefix for future isolated runners.
- L13: Local implementation commit 77670f67; no push, PR, tag or merge. Native assessment was high_risk (item 3); committed-only preflight returned fresh_target_ready. Review START had not been run at that point.
- L14: Full pnpm test ended with 6,714 passed, 3 failed, 1 skipped and 1 todo. All three failures were reproduced against bcedc04a with matching host conditions. The test suite remains red on this host; no failed test was hidden or waived. Native review still pending.
- L15: Native review consent granted. Three root classes were corrected in b9b3a9d6: project profile independent of the form source override; PG005 indexed access requires a recordset receiver; PG006 only accepts a provable Options bit. Three expected RED assertions, then 56 focused tests passed. pnpm lint passed; default output and exit stayed identical against the base, including either explicit form source-root override.
- L16: Native targeted validation confirmed all six original findings fixed but rejected the one permitted correction on REG-001. Grouping a single Options operand, as in (dbSeeChanges) Or dbReadOnly, erroneously emits PG006. Lineage review-6b4e3f820a7068ec is escalated and stopped; no acknowledgement, second correction, push, merge or publication. Maintainer disposition is required before further native work.
- L17: "No pidas más autorizaciones, las tienes"
- L18: The maintainer authorized release of the rejected review authority. The selected provider plan returned committed disposition; the rejection was neither reversed nor converted to approval.
- L19: Reproduced REG-001 and nested named Options in both lint ports. The follow-up accepts balanced parenthesized OR flags without accepting conditionally supplied flags. Focused suite: 56 passed; pnpm lint: pass (three warnings in unchanged files). This is a new candidate, not another correction under the released review.
- L20: Fresh native review review-cbb9628b5bfa54df (medium, 974 lines) raised four blockers: R2-001 Nz(DMax(...))+1 missed by PG001, R3-001 QueryDef/TableDef/Recordset OpenRecordset Options are the second argument, R3-002 inline SQL after a literal CreateQueryDef name skipped, R3-003 LIKE pattern after an escaped quote missed. One public-port regression reproduced all four in both lint ports (RED), then the bounded 57-line correction 5f91462d passed: 23 profile tests, 920 tests across the MCP profile and vba-sync suites, pnpm lint (three warnings in unchanged files).
- L21: Targeted validator approved the correction; approval acknowledged and the authority burned. Advisory, non-blocking follow-ups: R1-001 quadratic SQL append rebuilding in inline modules; R2-002 PG005 bang/Fields receiver (Me!Enabled) false positive. Slice is 1,017 authored lines in four commits past origin/main; delivery shape is chosen when publishing for v4.6.0. No push, PR, tag or merge.
