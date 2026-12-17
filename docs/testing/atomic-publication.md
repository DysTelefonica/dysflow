# Atomic Publication: Reader and Recovery Checks

[The transaction tests](../../test/adapters/vba-sync/transactional-mode.test.ts)
run [transactionalWrite](../../src/core/services/transactional-write.ts) with the
[Node file adapter](../../src/adapters/vba-sync/node-transactional-file-system.ts).

Run `node node_modules/vitest/vitest.mjs run --no-cache test/adapters/vba-sync/transactional-mode.test.ts`.
The fixtures use synthetic bytes in one temporary directory on one volume. They do not open Access.

## Fault Timeline

1. Record the SHA-256 of the existing 4 KiB file. Stage a complete, distinguishable replacement beside it on the same volume.
2. After staging, interrupt the filesystem operation targeting the live path. A refused replace writes nothing. A direct copy writes only the first eight bytes before the fault.
3. Read the live path **before** raising `EBUSY`. Compare its hash with the original. A later repair cannot hide a torn read.
4. After the operation returns, check the live file again and read the complete candidate at the reported recovery path.

## State Matrix

| Scenario | Reader at checkpoint | Final live bytes | Result | Staging |
| --- | --- | --- | --- | --- |
| Successful replace | Original while staging | Complete replacement | Success | Removed |
| Replace refused | Original at interruption | Original | `TRANSACTIONAL_COMMIT_FAILED`, `details.causeCode: EBUSY` | Complete candidate retained |
| External write before the guard | External version at recheck | External version | `TRANSACTIONAL_CONFLICT` | Removed |
| Interrupted copy-then-remove control | Eight-byte prefix | Prefix unless repaired | Reader assertion fails before result checks | Copy interrupted before source removal |

For the negative control, run only the `interrupted publication` test with a Vitest pre-transform
that substitutes `await copyFile(src, dest); await rm(src);` for the adapter's replace operation in memory.

The control exposed `complete` instead of the original file. The successful case also checks a hard link to the previous file. That proves the previous bytes survived, not atomicity by itself.

## Limits

`guardPublication` detects a change visible at its final read. It does not lock the target or exclude a writer between the read and replacement.

These are controlled observations, not proof of crash durability or of atomic replacement on every filesystem. The injected refusal is not an operating-system sharing violation.
