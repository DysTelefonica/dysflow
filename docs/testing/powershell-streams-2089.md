# PowerShell stream retention (#2089)

## What callers need

[The sync adapter](../../src/adapters/vba-sync/vba-sync-adapter.ts) parses a complete
stdout payload and uses both streams for failure diagnostics. The public
[spawn helper](../../src/adapters/powershell/default-executor.ts) therefore returns
both decoded streams, even with callbacks. Neither stream has a size cap.
Truncating stdout could turn valid JSON into an apparent worker failure.

The default executor needs the same stdout but consumes stderr as lines.
It retains diagnostics without line endings, dispatches progress and ownership
markers, and carries the unfinished line until newline or settlement.
It no longer accumulates a second raw stderr transcript. An unterminated line
can still grow with the input; only newly arrived text is scanned for newlines.
Outstanding ownership callbacks must still settle before the executor returns.

## Retained bytes

Run `node node_modules/vitest/vitest.mjs run --no-cache test/adapters/powershell/default-executor`.
The [stream cases](../../test/adapters/powershell/default-executor-streams-2089.test.ts)
measure UTF-8 payload bytes, not JS string allocation. Payloads of 1,024, 65,536
and 1,048,576 bytes retained exactly the payload plus 14 bytes of JSON framing
on stdout and the payload size in unterminated stderr diagnostics. The respective
16, 1,024 and 16,384 progress records contributed zero returned bytes.

A separate local Node 26.8.1 probe with `--expose-gc` compared both ports using
an EventEmitter child. After one warm-up, each received 128 chunks of 512 CRLF
progress records (percent 42, message of 78 ASCII characters). Forced-GC
`heapUsed` deltas from just before delivery to just before close were 8,131,752
bytes raw versus 26,328 filtered. Returned stderr was 8,126,464 versus zero
bytes. Heap deltas are illustrative, not portable thresholds or peak RSS.

## Termination

Normal close, child error, timeout and cancellation each delivered 1,048,579
UTF-8 bytes from 1 MiB of ASCII and an incomplete two-byte prefix: the decoder
flushes one replacement character. The error result also included its six-byte
diagnostic. Both interruption cases requested termination on the fake child;
all four released the abort listener and ignored late output. These checks do
not measure real Windows process-tree teardown.
