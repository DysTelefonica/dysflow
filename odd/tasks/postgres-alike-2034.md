# Warn about unescaped interpolated ALIKE patterns (#2034)

Branch: `feat/2034-postgres-alike`; one issue, one PR (`ask-on-risk`), forecast under 200 authored lines. Runner: `pnpm exec vitest run test/adapters/mcp/postgres-lint-profile-2029.test.ts`.

## Specs

S1. `ALIKE '%" & txtBuscar & "%'` produces a warning with `fichero:línea` and the `access-sql-like-portable` correction. Detect only patterns containing an interpolated expression, using existing SQL parts and sinks.
S2. `ALIKE '" & SqlAlikeContiene(txtBuscar) & "'` and fixed `ALIKE '%abc%'` do not warn. Both lint tools agree; a disabled `postgres` profile does not run the rule.
S3. “El nombre del helper se lee de `.dysflow/project.json`.” Reuse `capabilities.lint` and its normal target resolution. Default `SqlAlikeContiene`; an explicit helper name replaces the default.

## Tasks

- T1 · S1–S3 · inline sequential after #2028 · implementation verified locally; native review and delivery pending. Risk: item 3 (module and form lint share the affected config and diagnostic surfaces). The other PostgreSQL requests share or consume the same lint engine.

## Log

L1: pues pasa la  de test caro al sacar release. Mientras acaba el resto

Existing `usedSql` keeps literal and expression parts separate. Extend the shared evaluator, not the two tool front ends. Propagate a single optional lint setting through the existing config/resolution route; do not make a new tool, mode, or environment switch. No run on external consumer repositories is authorized yet. Defer extra index/build load on the active release runner.

L2: pues no has de pasar el e2e hasta que no tengas todas ascabadas, para cada una de ellas los tests baratos y al final con la release el e2e

GitHub confirmed attempt 4 cancelled before publication. No heavy Access tests in this lane.

RED: both new tool cases failed on absence of PG009, with 23 prior cases passing. The supplemental direct interpolation case also failed before the span fix. GREEN: 53 tests across the PostgreSQL profile, form lint adapters and project-root gate. Production Access and external consumer corpus not used.

Independent verification: eight file/line checks passed on real Node against the pure evaluator; default/custom helper behavior matched the two tool routes structurally. PG001/PG002/PG004/PG007 matched baseline. Added a public-tool probe for interpolation in an unrelated predicate; 26 module/form profile tests passed after adding it. Typecheck passed. Issue approval, external consumer-corpus validation and release remain pending.
