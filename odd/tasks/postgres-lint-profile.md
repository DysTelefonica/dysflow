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

- [ ] T1 — S1–S4 — inline (one dependent behavior unit, read-only mapping delegated) — Status: in progress; commit pending. Add one shared rule engine, project-scoped opt-in at both ports, tests and docs.
- [x] T2 — S5 — inline — Status: verified; in the T1 work unit. Compare the profile's corpus findings with the reference scanner.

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
