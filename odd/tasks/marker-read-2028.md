# Retry temporarily unavailable VBA operation markers (#2028)

Branch: `fix/2028-marker-read`; delivery: one issue, one PR (`ask-on-risk`); forecast: under 100 authored lines. Runner: `pnpm exec vitest run test/adapters/vba-sync/test-vba-progress-1990.test.ts`.

## Specs

S1. Fix “repeated `swallowed-io` EBUSY lines with no effect on the outcome”: retry transient `EBUSY` on an isolated marker read; leave persistent and unrelated I/O errors visible.
S2. Preserve “Detached runs and `get_test_run` progress reporting”; “Do not change the `get_test_run` response contract or the `result.json` shape that consumers read from disk.”
S3. “pasa la  de test caro al sacar release”: the existing tag workflow runs the release E2E; this worktree only runs local deterministic checks.

## Tasks

- T1 · S1–S3 · inline single behavior · local fix verified · RED: 1 expected assertion failure; GREEN: 98 focused tests, then 10 focused marker tests after the verifier’s two-retry case. CI, full suite, native review and delivery pending. Risk: item 4 (reader/writer timing on a shared operation marker).

## Log

L1: pues pasa la  de test caro al sacar release. Mientras acaba el resto

An isolated Windows exclusive file handle produced `EBUSY` from Node `fs.readFile`; releasing the handle returned the original marker. This does not prove that `get_test_run` polling caused the reported overlap. The shared reader is called from operation start, watch, and finish.

Checks: `pnpm exec tsc -p tsconfig.test.json --noEmit`, targeted Biome and `git diff --check` passed. The verifier reproduced real contention independently: recovered EBUSY logged nothing and persistent/unrelated errors remained visible. A replay of the original intermittent consumer run was not available. Full suite deferred to avoid resource contention with the active release E2E on the Windows host. Verifier scratch cleanup was blocked by the execution policy; no removal performed.
