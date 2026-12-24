# Selective Mutation Check (#2089 A27)

Seven deliberate faults check that specific tests fail for the intended reason. The result is a list
of verdicts, not a repository mutation score.

## Run It

Run `node scripts/selective-mutations.mjs` with the development dependencies installed.
It exits 0 only when both unmodified controls pass and all seven mutations are killed.

The [runner](../../scripts/selective-mutations.mjs) starts one Vitest process per mutation. A
[Vitest configuration](../../scripts/selective-mutations.config.mjs) replaces one exact text in memory.

No tracked source is written, no Access process is started, and CI does not run this check.

## Verdicts

- **killed**: the named test ran alone and failed on its expected assertion.
- **survived**: the named test passed with the fault in place.
- **invalid**: the mutated module was not loaded, the named test did not run, or it failed for another reason. A build error or a timeout counts here, never as a kill.

A mutation whose target text no longer occurs exactly once is also invalid. Update the entry when the source changes.

## Mutations

| Mutation | Contract | Detecting test |
| --- | --- | --- |
| `copy-remove-publication` | Readers see a complete old or new file | [Interrupted publication](../../test/adapters/vba-sync/transactional-mode.test.ts) |
| `suppressed-publication` | A successful transaction changes the live file | [Complete replacement](../../test/adapters/vba-sync/transactional-mode.test.ts) |
| `forced-rollback-success` | Only a confirmed restore reports `rollbackApplied: true` | [Reported restore failure](../../test/core/services/vba-import-lock-persistence-1912.test.ts) |
| `bypassed-batch-lock` | An exclusive-access lock fails the whole batch | [Batch lock](../../test/core/services/vba-import-lock-persistence-1912.test.ts) |
| `cp1252-as-utf8` | Windows-1252 text is decoded exactly | [Windows-1252 module](../../test/core/services/run-vba-non-utf8-source-2026.test.ts) |
| `utf16be-as-utf8` | UTF-16BE text is decoded exactly | [UTF-16BE module](../../test/core/services/run-vba-non-utf8-source-2026.test.ts) |
| `removed-vb-name-protection` | A changed `VB_Name` stays actionable | [Changed module name](../../test/core/services/vba-semantic-classifier.test.ts) |

The batch-lock test used to fail only because its scripted responses ran out. It now offers the retry
a response and asserts the public module statuses instead.
