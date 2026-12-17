# Prepare the #2089 release: reproduce and fix the two skill gate failures
Branch: fix/2089-p0-sync from f835c749 · ask-on-risk · forecast ~155 authored lines · Vitest / pnpm CI gates
Published state and the release number must be checked on the target host before stamping.

## Specs
S1. "pues tienes que averiguar de donde vienen los fallos sacar las release y también trabajarls" — isolate both failures from a clean Git snapshot, then cover the causes with deterministic controls. Keep the two pre-existing skill edits separate.
S2. Exclude machine-local .atl directories from the delivered archive and the reference inventory without excluding real Markdown or nested skill assets. Exercise a real tar file and a negative manifest.
S3. Check all five SkillsDir targets against installer behavior, including the default and the documented configurable Pi path. Reject a wrong destination rather than weakening the gate.
S4. Prepare delivery following docs/release-checklist.md. No live Access or production runtime changes. Remote credentials/session, PR strategy, version and integration remain subject to explicit authorization.
S5. The release rehearsal exposed an intermittent timeout and two unsafe-stop diagnostic failures. Isolate verify_code from the checkout without raising timeouts. Malformed process diagnostics must not mask UNSAFE-STOP or corrupt the exit status.

## Tasks
- T1 S1 inline: reproduced 2 failures and 4 passes locally; all 6 passed from the extracted HEAD snapshot. Risk: none.
- T2 S2–S3 inline: real tar and reference controls, independently verified. Risk: item 5 (packaging and CI).
- T3 S4 delegated release map and local CI; publishing pending. Risk: item 5 (delivery).
- T4 S5 inline: deterministic runner fixtures and stop-on-failure reporting. Risk: item 5 (release gate).

## Log
L1. pues tienes que averiguar de donde vienen los fallos sacar las release y también trabajarls
L2. The reference walk included four references from two nested, ignored .atl registries. The archive packs skills recursively. The local procedure expresses the Pi directory as a variable plus its fallback; the committed procedure names the literal. Vitest --root alone did not isolate process.cwd(); running from the snapshot did. No session attribution for Engram: mirror pending.
L3. A real tar included direct and nested .atl directories; a synthetic complete manifest also accepted local metadata. Both now fail closed on leaked metadata while real references ship. The SkillsDir check compares all five targets with discoverSkillTargets. Controls in the temporary snapshot produced two expected failures for a nonexistent published skill and an incorrect Pi fallback; six clean-snapshot tests passed with the new gates. No local skill edits included.
L4. Independent check: 10/10 selected tests, three positive and three negative probes. Lint, build and MCP surface budget passed. Full run: 6,878 passed, 3 failed, 1 skipped, 1 todo across 653 files. Skills checks passed. T4 addresses the 15 s strictContext timeout and H7b/H7d diagnostic JSON parse errors without weakening the stop policy.
