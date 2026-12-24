# Integrity controls for #2089 — locks, publication and recovery
Branch: fix/2089-p0-sync from f02ff424 · ask-on-risk · forecast ~900 authored lines · Vitest --no-cache
Local only. Extend the P0 checks, not the scope of any deployment. Use isolated state, no real Access or backend.

## Specs
S1. "haz lo que propones" — **A04 · R — Prevent stale lock owners from releasing or renewing a successor.** [Lock lifecycle](https://github.com/DysTelefonica/dysflow/blob/99d5d5810594103f490fa93063624b2c4a7bfbd1/src/core/runner/cross-process-lock.ts#L207), `test/core/runner/cross-process-lock.test.ts`.
  - Drive the public lock wrapper over a controlled clock and filesystem. Pause A, advance beyond the configured stale threshold, let B acquire, run A's queued heartbeat and late cleanup, then attempt C while B still holds the lock. Include the same PID reacquiring and an interleaving where ownership changes during cleanup.
  - **Done:** B's identity and expiry are not changed by A. C cannot enter until B releases or legitimately expires. Normal renewal, crash recovery and repeated cleanup still work. Use per-acquisition ownership, not PID alone; document how the implementation avoids a check-then-delete race. Scope the claim to the affected runner.
S2. **A22 · R (test gap) — Detect non-atomic publication.** [Filesystem adapter](src/adapters/vba-sync/node-transactional-file-system.ts#L14), [current tests](test/adapters/vba-sync/transactional-mode.test.ts#L461). Extend A02 rather than building a second transaction system.
  - On a disposable same-volume filesystem, stage distinguishable complete versions. Introduce a deterministic interruption at publication and exercise a failed replace with an existing destination. Check what a reader can observe and compare bytes, outcome and recovery artifacts. Include successful replacement and a concurrent external change.
  - **Negative control:** replace rename with copy-then-remove in an isolated mutation run. The old selection stayed green. A file-identity probe discriminated these implementations on the audit host; identity alone is not proof of atomicity. Use a controlled partial-copy fault or externally visible observer rather than asserting a private function name.
  - **Done:** the control fails for partial/missing publication or incorrect failure state; unchanged production code passes the new test or the discovered defect is fixed. Readers see only a complete old or new version. Failure before commit preserves the original and reports the real cause. Attach the fault timeline and state matrix.
S3. **A23 · R (test gap) — Report failed rollback truthfully.** [Orchestrator](src/core/services/vba-import-orchestration.ts#L262), [fixtures](test/core/services/vba-import-lock-persistence-1912.test.ts#L133).
  - Drive a failed import requiring recovery. Supply a successful restore, a reported restore failure and a thrown I/O failure through the rollback port. Include a no-rollback-needed control. Observe the public result, persisted bytes where applicable, original failure, recovery diagnostics and remaining backup.
  - **Done:** only a verified successful restore can report `rollbackApplied:true`. A failed restore must not erase the import error or claim the original is intact; surface the recovery failure and available recovery evidence without secrets. Forcing `applied:true` must fail a substantive assertion, not exhaust a mock response queue.
S4. Adversarial review of P0 (A01–A03, odd/tasks/p0-sync-2089.md): test the selection, failure and publication invariants with disposable data and report limitations. No product scope changes.

## Tasks
- T1 S1 delegated: 36f2abce, 2 RED → 47 GREEN, independently verified. Risk: items 3, 4 (port, concurrency).
- T2 S2 delegated: 10afa71f, missing EBUSY and copy mutation RED → 20 GREEN, independently verified. Risk: items 1, 3, 4 (publication).
- T3 S3 delegated: afa5ac4d, 4 RED → 27 GREEN, independently verified. Risk: items 1, 3 (recovery contract).
- T4 S4 independent review: isolated probes passed (36f2abce, 10afa71f, afa5ac4d); two unrelated workspace gates still fail. Risk: items 1, 4 (integrity).

## Log
L1. haz lo que propones
L2. The accepted immediate block is A04, A22, A23 plus adversarial P0 review. Three independent behaviors require multi-file changes or substantial deterministic tests: parallel bounded writers, parent owns commits. Preserve the two unrelated skill edits. Engram mirror pending host session confirmation. Local #2089 plan snapshot; no remote authority.
L3. Previous full unit run timed out at 478 s without counts; the adapter file subsequently passed 71/71. No live COM or heavy release tests.
L4. Ownership uses unique marker names and empty-only directory cleanup; existing custom ports must migrate. Interrupted-copy mutation exposed an eight-byte prefix. Forced rollback success failed six assertions. Recovery guarantees here concern the TypeScript port, not independent verification by Access. Combined targeted run 94/94 and test typecheck passed. Five empty fixture directories removed. Mirror unavailable.
L5. Independent verification 138/138 plus three additional probes (repeated release with a waiting contender, unexpected rollback identity, module error under continue). All three retained in the respective suites. The interrupted copy control failed at the reader hash as intended. No real Access or crash-durability claim.
L6. Seam check: first 284 files still progressing at 719 s (supervisor limit), then 369 remaining plus the interrupted file. All 653 paths represented across runs, not one green run. Three failures: fixed the constructor visibility issue in the heartbeat fixture; unresolved local skill registries under ignored .atl/ and pre-existing procedure.md changes are outside this scope. Final 143/143 across nine files including that architecture gate; test typecheck passed. Host blocked cleanup of seam-91703f75659d and seamr-15edd38e4dae.
L7. Keep T1 as a single unit despite 776 changed lines: lock protocol, adapter migration, deterministic in-memory and real filesystem tests must move together. Separate T2 and T3 commits. Revert each as a unit; drain old runner processes before changing lock protocols.
L8. granted
L9. sigue
L10. 2
L11. desactiva el revisor
L12. T1 (807 changed lines including tracking): native review unavailable. Both start and the candidate-specific decline stopped before mutation on managed_assets_outdated. No upstream report. Global review mode disabled at user request and confirmed off. T2 (154 lines) and T3 (241 lines): disabled/unmanaged. Implementation commits total 1,202 changed lines.
L13. Recheck before local commits: 143/143 tests in nine files and test TypeScript compilation passed. The two workspace-specific failures from L6 remain unresolved. No push, PR or real Access run. Mirror pending host session confirmation.
