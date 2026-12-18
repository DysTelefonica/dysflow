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
- T2 S2–S3 inline: 452724e0, real tar and reference controls, independently verified. Risk: item 5 (packaging and CI).
- T3 S4 delegated release map and local CI: passed locally, publication pending remote permission and integration. Risk: item 5 (delivery).
- T4 S5 inline: cc04d3c1, deterministic runner fixtures and stop-on-failure reporting; 2 RED → 133 GREEN, independently verified. Risk: item 5 (release gate).
- T5 S5 inline: restore diagnostic spawn codes; 2 RED → 13 GREEN, 431 quality-gate tests passed, independently verified. Risk: item 5 (release diagnostics).

## Log
L1. pues tienes que averiguar de donde vienen los fallos sacar las release y también trabajarls
L2. The reference walk included four references from two nested, ignored .atl registries. The archive packs skills recursively. The local procedure expresses the Pi directory as a variable plus its fallback; the committed procedure names the literal. Vitest --root alone did not isolate process.cwd(); running from the snapshot did. No session attribution for Engram: mirror pending.
L3. A real tar included direct and nested .atl directories; a synthetic complete manifest also accepted local metadata. Both now fail closed on leaked metadata while real references ship. The SkillsDir check compares all five targets with discoverSkillTargets. Controls in the temporary snapshot produced two expected failures for a nonexistent published skill and an incorrect Pi fallback; six clean-snapshot tests passed with the new gates. No local skill edits included.
L4. Independent check: 10/10 selected tests, three positive and three negative probes. Lint, build and MCP surface budget passed. Full run: 6,878 passed, 3 failed, 1 skipped, 1 todo across 653 files. Skills checks passed. T4 addresses the 15 s strictContext timeout and H7b/H7d diagnostic JSON parse errors without weakening the stop policy.
L5. T1/T2 commit 452724e0 (83 changed lines). T4 diagnostic: verify_code defaulted to the checkout; counting directory reads in memory showed 8,702 reads, fake executor at 409 ms, ok:true at 2,367 ms and 267 missing entries in one isolated run. In a disposable project: 2 reads, executor at 6 ms, ok:true at 11 ms and one expected entry. Three consecutive isolated passes and file-level pass under 15 s. Retained strict mismatch control.
L6. A separate PowerShell snapshot escaped the fake identity probe. A synthetic raw newline in the process JSON reproduced the SyntaxError before UNSAFE-STOP. The real helper now sets exit status first and treats the dump as optional; offline tests cover valid and malformed snapshots. No real process table needed.
L7. T4 commit cc04d3c1 (62 lines, 145 cumulative before this log). Independent probes covered thrown, null and nonzero diagnostics; baseline failed the malformed snapshot control. Parent recheck: 8/8 selected. RDD disabled/unmanaged. Revert each fix separately if needed.
L8. Final local run: pnpm lint, build and mcp:context-budget exited 0. Vitest --no-cache --reporter=verbose: 653/653 files, 6,881 passed, 0 failed, 1 skipped (real Access), 1 todo (#685), 583.85 s. Biome warnings remain. Local skill edits stayed byte-identical and outside the commits. Policy blocked cleanup of four temporary verification directories outside the repo. No remote query, version stamp, tag, publication or heavy release E2E performed.
L9. Next: confirm target session and delivery strategy. Integrate with green required checks, prepare release notes from the verified published range, then use the canonical release PR and exact-SHA workflow. Do not tag this branch. Mirror pending.
L10. 2026-12-18: "puedes actuvar el RDD global y para este proyecto y sigue por donde ibas" — global on, clone inherits. "granted" — review-7cf70dd2c4abd30e escalated R4-1 (unknown causality); R2-001 and R3-001 corroborated the lost spawn error code.
L11. "Te autorizo" — restore ENOENT and ETIMEDOUT and submit a new candidate. Independent Node probes confirmed both codes, exit 1, failed row, retained PID and no raw stderr or exception text. Previous review was not an approval.
