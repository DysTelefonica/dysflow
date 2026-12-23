# Focused VBA source comparison (#2089 A15)

Each focused check must inspect every candidate code file. It need not read the selected code twice.

In a pair of 1,000-module trees with 100 identities requested, the change removes 200 redundant full reads, or 112,780 bytes in this fixture. It does not demonstrate a wall-clock speedup.

## Reproduce

Run `node scripts/benchmark-focused-comparison.mjs` with repository development dependencies installed.

The [driver](../../scripts/benchmark-focused-comparison.mjs) transpiles checkout sources in memory and calls the real [tree comparator](../../src/core/services/vba-source-comparison.ts).

To repeat the baseline, use the same driver against checkout 88c974c9. The after run uses that revision plus this change.

Both ran on Windows x64, Core i9-13900H, Node 26.8.1, with one warm-up and five timed comparisons per row.

The deterministic generator uses sequential indices starting at zero, no random seed. Each side contains N equal-content standard modules, each with a 512-byte comment payload.

All source filenames differ from their declared identities; the export uses those identities as filenames. The first four rows vary N; the remaining rows vary selection size at N = 1,000.

No scales were skipped.

## Results

These are timings of core logic with a simulated, in-memory filesystem port, not disk or Access latency.

Each row gives before / after counts per invocation, elapsed milliseconds as median [minimum, maximum], and cumulative process peak RSS in KiB including module loading and fixture creation.

Concurrent work and garbage collection can affect timings. There were zero fixture bytes written, full file copies or child launches during any comparison.

| N | Selected | Entries = identity reads | Extra reads | Bytes read | Before ms | After ms | Peak RSS KiB |
| ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |
| 100 | 1 | 200 | 2 / 0 | 113906 / 112780 | 3.14 [3.11, 4.25] | 3.03 [2.88, 3.37] | 169456 / 169512 |
| 500 | 1 | 1000 | 2 / 0 | 565906 / 564780 | 10.34 [7.63, 12.78] | 11.03 [8.08, 16.32] | 184552 / 184844 |
| 1000 | 1 | 2000 | 2 / 0 | 1130906 / 1129780 | 11.38 [9.54, 15.18] | 12.68 [12.29, 19.98] | 205216 / 206064 |
| 5000 | 1 | 10000 | 2 / 0 | 5658906 / 5657780 | 52.75 [43.49, 67.00] | 61.15 [48.02, 87.64] | 218188 / 218088 |
| 1000 | 10 | 2000 | 20 / 0 | 1141040 / 1129780 | 11.40 [10.62, 15.67] | 16.11 [12.60, 16.96] | 218188 / 218088 |
| 1000 | 100 | 2000 | 200 / 0 | 1242560 / 1129780 | 14.68 [13.34, 27.38] | 12.55 [9.68, 15.33] | 218188 / 218088 |
| 1000 | all | 2000 | 2000 / 2000 | 2259560 / 2259560 | 23.79 [19.82, 33.03] | 29.98 [21.99, 34.67] | 218188 / 218088 |

## Why the scan remains

An identity read is a full UTF-8 read, not a short header probe.

The collector accepts `Attribute VB_Name` anywhere in code; skipping an unrelated-looking file could hide the requested name or a duplicate.

Thus the current port requires 2N full identity reads for these two trees, even for one name. Total text reads equal identity reads plus extra reads.

Equal files need no additional raw-byte evidence; the driver does not model differing encodings.

A focused comparison reuses selected text up to 524,288 UTF-16 code units per tree. Larger inputs fall back to another read. Exhaustive scans retain no text for reuse.

Every invocation rediscovers both trees: the port provides no reliable invalidation signal for edits, additions, deletions or renames.

The two trees are not an atomic snapshot. A focused check may compare text read during identity discovery even if an editor saves new content later in the same call.

If files changed while the check was running, repeat it after the edits finish before deciding what to sync.

The [regression cases](../../test/core/services/vba-source-comparison-focused-2089.test.ts) compare focused and exhaustive results for duplicate names and paired form artifacts.
