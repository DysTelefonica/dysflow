# Transaction I/O: staged imports (#2089 A16)

At batch size 1, the 100-change replay dropped from 100 stages and 100 publications before A02 to one each.

A16 keeps both integrity reads but replaces whole-file allocations with one reusable 256 KiB buffer per pass.

On a 50 MB fixture, process peak RSS fell from 270 to 82 MiB against the replayed base, at a higher median elapsed time (151 to 196 ms). This is not a throughput claim.

## Reproduce

Run `node scripts/benchmark-transaction-io.mjs` from the repository root with Node 24+ and the listed commits available locally.

The script prints the disposable system-temp directory containing its 50 MB fixture. No Access, PowerShell, production binary, credentials or network required.

The [harness](../../scripts/benchmark-transaction-io.mjs) loads the actual [transaction service](../../src/core/services/transactional-write.ts) from each revision.

This models ownership, not the full adapter. Before A02, `runSyncBinary` forwarded transactional imports per chunk.

After A02, the [sync adapter](../../src/adapters/vba-sync/vba-sync-adapter.ts) dispatches inner imports with `transactional: false` on one stage.

The [scope tests](../../test/adapters/vba-sync/sync-binary-scope-2089.test.ts) exercise that wiring, including cancellation and external changes.

Both modes apply the same changes to a 100-byte token (index 0–99 from zero to one). Model mode hashes the token.

Disk-hash mode actually reads and hashes 50,000,000 bytes of 0x5a through the Node adapter and checks the digest against a single-update SHA-256. No random seed is needed.

Larger sizes are modeled only: two guarded passes over 1,000 MB for six runs would read 12 GB per revision and stress the shared machine.

## Results

Windows x64, Node 26.8.1. Working = 88c974c9 plus A16. Each row uses one fresh Node worker, one warm-up and five timed samples. Peak RSS includes startup and warm-up.

Independent workloads ran concurrently; disk cache and GC were uncontrolled. The pre-edit run on 88c974c9 also measured 225 MiB peak and 374 ms median (295–497 ms) on disk.

Stages are simulated full copies; commits are renames, not copies. Logical decimal MB read = (stages + hashes) × MB, written = stages × MB.

Only the disk-hash integrity reads are real binary I/O, not staging or publication. Imports count simulated dispatches.

Child launches within each timed transaction and separate backup copies are both zero: the original remains until rename.

The pre-compile backup in [the manager](../../scripts/dysflow-vba-manager.ps1) is a different operation. A failed rename still retains the stage for recovery.

| Revision | Mode | Batch | MB | Stages | Hashes | Commits | Imports | Read MB | Write MB | Median/min/max ms | Peak MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bf7b1c1c | model | 1 | 50 | 100 | 100 | 100 | 100 | 10000 | 5000 | 8.011/6.575/11.667 | 78 |
| bf7b1c1c | model | 10 | 50 | 10 | 10 | 10 | 10 | 1000 | 500 | 0.605/0.570/1.578 | 81 |
| bf7b1c1c | model | 50 | 50 | 2 | 2 | 2 | 2 | 200 | 100 | 0.496/0.343/0.666 | 81 |
| bf7b1c1c | model | 100 | 50 | 1 | 1 | 1 | 1 | 100 | 50 | 0.147/0.129/0.398 | 81 |
| bf7b1c1c | model | 100 | 250 | 1 | 1 | 1 | 1 | 500 | 250 | 0.318/0.302/0.380 | 80 |
| bf7b1c1c | model | 100 | 1000 | 1 | 1 | 1 | 1 | 2000 | 1000 | 0.137/0.103/0.527 | 80 |
| bf7b1c1c | disk-hash | 100 | 50 | 1 | 1 | 1 | 1 | 100 | 50 | 92.856/83.667/93.923 | 158 |
| 73eaf756 | model | 1 | 50 | 1 | 2 | 1 | 100 | 150 | 50 | 0.305/0.197/0.567 | 81 |
| 73eaf756 | model | 10 | 50 | 1 | 2 | 1 | 10 | 150 | 50 | 0.251/0.179/0.422 | 81 |
| 73eaf756 | model | 50 | 50 | 1 | 2 | 1 | 2 | 150 | 50 | 0.390/0.243/0.563 | 81 |
| 73eaf756 | model | 100 | 50 | 1 | 2 | 1 | 1 | 150 | 50 | 0.272/0.164/0.448 | 81 |
| 73eaf756 | model | 100 | 250 | 1 | 2 | 1 | 1 | 750 | 250 | 0.330/0.250/0.539 | 81 |
| 73eaf756 | model | 100 | 1000 | 1 | 2 | 1 | 1 | 3000 | 1000 | 0.281/0.239/0.515 | 81 |
| 73eaf756 | disk-hash | 100 | 50 | 1 | 2 | 1 | 1 | 150 | 50 | 177.392/165.775/1071.841 | 250 |
| 88c974c9 | model | 1 | 50 | 1 | 2 | 1 | 100 | 150 | 50 | 0.298/0.223/0.942 | 81 |
| 88c974c9 | model | 10 | 50 | 1 | 2 | 1 | 10 | 150 | 50 | 0.452/0.208/0.573 | 81 |
| 88c974c9 | model | 50 | 50 | 1 | 2 | 1 | 2 | 150 | 50 | 0.369/0.197/0.461 | 81 |
| 88c974c9 | model | 100 | 50 | 1 | 2 | 1 | 1 | 150 | 50 | 0.480/0.331/0.929 | 81 |
| 88c974c9 | model | 100 | 250 | 1 | 2 | 1 | 1 | 750 | 250 | 0.253/0.215/0.627 | 81 |
| 88c974c9 | model | 100 | 1000 | 1 | 2 | 1 | 1 | 3000 | 1000 | 0.274/0.253/0.362 | 81 |
| 88c974c9 | disk-hash | 100 | 50 | 1 | 2 | 1 | 1 | 150 | 50 | 150.553/145.356/171.491 | 270 |
| working | model | 1 | 50 | 1 | 2 | 1 | 100 | 150 | 50 | 0.160/0.110/0.319 | 81 |
| working | model | 10 | 50 | 1 | 2 | 1 | 10 | 150 | 50 | 0.162/0.114/0.285 | 81 |
| working | model | 50 | 50 | 1 | 2 | 1 | 2 | 150 | 50 | 0.128/0.106/0.251 | 81 |
| working | model | 100 | 50 | 1 | 2 | 1 | 1 | 150 | 50 | 0.235/0.204/0.300 | 81 |
| working | model | 100 | 250 | 1 | 2 | 1 | 1 | 750 | 250 | 0.168/0.125/0.264 | 81 |
| working | model | 100 | 1000 | 1 | 2 | 1 | 1 | 3000 | 1000 | 0.489/0.308/1.155 | 81 |
| working | disk-hash | 100 | 50 | 1 | 2 | 1 | 1 | 150 | 50 | 196.198/174.412/518.454 | 82 |
