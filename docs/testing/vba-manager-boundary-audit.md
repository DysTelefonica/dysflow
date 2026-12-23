# VBA manager boundary audit (#2089 A25)

Reviewed at `e17aa940`. Paths and line numbers below refer to that revision, before the
exceptional-close correction. History uses the audit baseline
`99d5d5810594103f490fa93063624b2c4a7bfbd1`. Frequency prioritizes inspection; it is not a defect count.

## History

Run the following separately for each path. Count all lines, then subjects matching
`^fix(\([^)]*\))?!?:` after removing the hash and space. Path histories overlap.

```sh
git log --no-merges --format='%h %s' 99d5d5810594103f490fa93063624b2c4a7bfbd1 -- <path>
```

| Path | Non-merge commits | Fix subjects |
|---|---:|---:|
| scripts/dysflow-vba-manager.ps1 | 121 | 90 |
| scripts/lib | 32 | 20 |
| scripts/tests | 163 | 115 |
| src/adapters/vba-sync/vba-sync-adapter.ts | 79 | 47 |
| src/adapters/vba-sync/vba-modules-adapter.ts | 77 | 41 |
| src/adapters/powershell/default-executor.ts | 8 | 6 |

Manual classification by primary failure mode (mixed fixes counted once):

| Manager operation and failure family | Fixes | Example commits |
|---|---:|---|
| Import: save, identity, rollback, truncation | 26 | 120a1e2c, ebf3bf04, 637031ba |
| Export: enumeration, idempotence, encoding, prune | 16 | 238d69ad, 1701fb2f, a1c6d9a1 |
| COM: ownership, startup restoration, hangs, teardown | 15 | d0b5626c, 25dc4b89, 4bf73e86 |
| Compile/test/execution: replacement locks, sandbox, arguments | 12 | 845469ed, 82a5050d, c1df9539 |
| Results: encoding, sentinel, diagnostics, schema | 12 | 08d7a448, ae9aa3fa, dbaf5852 |
| Other mutations: deletes, paths, hardening | 9 | c4737096, 62a4096f, 07f206ee |

Version-only changes are not operational fixes. Labels alone cannot identify them:
`783625d3` adds Fix-Encoding output, `07f206ee` changes security behavior and `d0b5626c`
combines a version stamp with teardown changes. A non-fix subject can still change behavior.

## Operation matrix

M = `scripts/dysflow-vba-manager.ps1`. Under `src/adapters/vba-sync/`, S =
`vba-sync-adapter.ts`, V = `vba-modules-adapter.ts`, E = `vba-execution-adapter.ts`.

| Operation | Caller and inputs | Target, early returns and failures |
|---|---|---|
| Import (A01–A03) | V:484–617,2405–2458 → M:6601–6725; source and module selection via import transport | Transactional chunks share a staged database; a failed chunk prevents publication. Live imports can partially write. Per-module rollback and final save failures are separate. M:6805 signals failure; S:1861 also checks structured output. |
| Export (A01) | V:1588–1661 → M:5740–6049; selected modules or full inventory | Recovers document names at M:5886–5899. Writes source unless read-only. Warnings block pruning; a partial inventory cannot prove absence. |
| Compare | V:991–1007,2199 → core `compareSourceAgainstBinary`; source and binary export | Not a dedicated manager action. Comparison must not publish the temporary export. Incomplete staged evidence cannot authorize a safe import. |
| Compile (A02) | V:214,885 → M:6459–6563; database and apply mode | Check-only returns without replacement. Apply checks availability and compiles a watched copy. Unverified results do not swap. Close precedes replacement. M:2480–2677 verifies backup and replacement, retries sharing violations and reports `BINARY_REPLACE_LOCKED`. |
| Test | E:39,129–141 → M:6370–6457; procedure JSON or file | Compile and run on a sandbox copy. Publish progress markers and one final test result. Local cleanup handles unclaimed copies; session close owns transferred copies and targets the opened database, not the original. |

S:769–875,1809–1818,2254–2322 selects script, timeout, effective target, arguments and
password environment. M:6743–6855 resolves inputs and dispatches additional actions such
as delete, list, exists, procedure, ERD and encoding. Static references alone cannot
establish that a dynamically dispatched entry point is unused.

### Ownership, cancellation and terminal output

- `scripts/lib/dysflow-access-com.ps1`:816,999,1105 owns startup, failed-open cleanup and
  close. PID-specific stop is at :280. S:925–1085,1290–1348 separately checks whether
  a process belongs to the run before reaping it and records refusals (A04).
- `src/adapters/powershell/default-executor.ts`:211–248,297–339 distinguishes timeout
  and abort, terminates the child tree and buffers markers. S:2088–2205 observes progress
  and timers. A child termination is not proof of COM cleanup.
- M:340–375 defers the single result until M:2987–3062. The outer finally at M:6900
  closes even on early return. S:1108,1851–1858 rejects missing, duplicate or malformed
  terminal output. See A05 for split streams and A06 for protocol isolation.

## Ranked register

R = reproduced with a fake boundary; T = traced, not proof of a defect; U = unverified.
Test filenames refer to `scripts/tests/` for Pester and `test/` for Vitest.

| Rank / grade | Trigger and impact | Evidence and next action |
|---|---|---|
| P1 / R | M:3010,3025: thrown close leaves no classified Quit result. Deferred success escaped despite unconfirmed persistence. | `dysflow-vba-manager-close-1917.Tests.ps1`: previously one success and no exit override. Now one error and exit 1. Preserve an earlier failure; never infer rollback. Real COM frequency unknown. |
| High / T | M:6679–6725: mixed import and final save refusal can leave partial live changes. | `dysflow-vba-import-lock-1912.Tests.ps1` and `vba-import-lock-persistence-1912.test.ts`. Check per-module rollback separately from transactional publication (A02–A03). |
| High / U | M:6480–6545,2507–2548: external edits between copy and replacement could be lost. Availability checks alone do not prove continuous exclusion. | `dysflow-vba-manager-compile-binary-2053.Tests.ps1`. Probe a disposable concurrent writer before swap; require refusal or preserved bytes. No live race claimed. |
| Medium / U | M:2956,6900 and forced timeout: restoration or teardown may not finish. | `dysflow-vba-manager-test-vba-close-1911.Tests.ps1`, `run-owned-access-reap-1911.test.ts`. Verify interrupted startup and restoration only with isolated COM fixtures. |
| Medium / T | V:1588–1661,991–1007: warnings plus absent artifacts risk unsafe pruning or import. | `core/services/vba-verify-export-warning-safety-2049.test.ts` and form enumeration #2048. Retain warning and missing-artifact refusal checks. |

## Offline reproduction

On Windows with pinned dependencies, run `pnpm build` then `pnpm test:ps1`. For the P1
case alone use the guarded entry point:

```powershell
pwsh -NoProfile -File scripts/tests/Invoke-OfflinePester.ps1 -Path scripts/tests/dysflow-vba-manager-close-1917.Tests.ps1
```

The test substitutes the close boundary and observes stdout and the exit decision.
No live database, production runtime, process kill or Access E2E is required. The
[manager error contract](../api/mcp-tools.md#access-session-close-errors) explains
why a failed close is not permission to replay a write.
