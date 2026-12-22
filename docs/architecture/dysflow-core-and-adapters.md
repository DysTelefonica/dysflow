# Dysflow Core and Adapters

Dysflow is built inside-out: adapters depend inward on `src/core/**`, and the core never knows which protocol is calling it.

## Dependency direction

```text
CLI / MCP stdio / HTTP
  -> src/adapters/*
  -> src/core/services/*
  -> src/core/runner/access-runner.ts
  -> PowerShell / Access process
```

`src/core/**` MUST NOT import MCP or HTTP adapters. Core returns protocol-neutral `OperationResult` values with typed errors, diagnostics, data, and duration. Adapters translate that result at the boundary: MCP returns text content blocks, the HTTP adapter returns JSON/status codes, and the CLI prints human-readable summaries.

Long-running Access workflows follow the same inward dependency rule. For example,
[`relink_directory`](./relink-directory-orchestration.md) keeps traversal, planning, sequencing,
and partial-failure policy in core while PowerShell implements filesystem and DAO primitives.

## Adapter-to-adapter boundary

Adapters MUST NOT import from sibling adapters for shared request validation, schema atoms, or protocol-neutral helpers. Use `src/shared/**` for protocol-neutral shared kernels, or move domain behavior into `src/core/**` when it is part of the product model.

The shared validation kernel lives in `src/shared/validation/**`. HTTP and MCP adapters reuse its
request schemas and `validateInput()` behavior without a lateral dependency.

MCP and CLI share [diagnostic metadata](../../src/core/contracts/doctor-check-metadata.ts).
The CLI owns presentation labels and exit codes.

The [boundary check](../../scripts/check-core-adapter-boundary.mjs) rejects direct MCP imports from `src/cli` in the default lint run.

## Import cycles

At `dcec0d20`, [the static reporter](../../scripts/report-ts-import-cycles.mjs) counted four strongly connected components.

It counts type imports, not dynamic imports. None of those four components alone demonstrated a startup failure.

| Component | Original edges and disposition (#2089) |
| --- | --- |
| HTTP | `server.ts` calls the factory. The factory imported the service type from the server. Both now use [HTTP service types](../../src/adapters/http/http-service-types.ts). |
| VBA forms and sync | The sync adapter loads the forms and modules adapters. Their return edges were executor types, now in [sync types](../../src/adapters/vba-sync/vba-sync-types.ts). |
| CLI serve | Both edges were types. [Command types](../../src/cli/commands/types.ts) owns the startup signature; `serve.ts` re-exports it. |
| Comparison | [Comparison](../../src/core/services/vba-source-comparison.ts) calls [chunking](../../src/core/services/vba-source-comparison-chunking.ts). Passing the comparison callback removes the dynamic return import. The seven comparison types stay with their owner rather than duplicating the result and filesystem contracts. |

After #2089 A14, the compiled graph had 295 modules and no cycles, including its two local dynamic imports.

Fresh Node processes loaded comparison and chunking in both orders. The emitted chunking module no longer imports comparison.
HTTP, VBA sync and CLI serve also loaded independently.

The [remaining static pair](../../scripts/baselines/ts-import-cycles.json) has no emitted return import.

Run `node scripts/report-ts-import-cycles.mjs --check scripts/baselines/ts-import-cycles.json` to check the inventory.

### MCP write policy

The previous lazy edge ran from `dispatch-common` through `write-execution-dispatch`, `mcp-tool-risks` and `mcp-tool-contracts` to `alias-tools`, which loaded dispatch again.

[Contracts](../../src/adapters/mcp/mcp-tool-contracts.ts) now use [alias names](../../src/adapters/mcp/alias-tool-names.ts) without loading handlers.

This allows a static policy import covered by the [cycle test](../../test/quality-gates/ts-import-cycle-report.test.ts).

Fresh processes imported both dispatch modules in either order. For `import_modules`, `requestRequiresWriteReady` returned true on apply and false on preview.

## MCP stdio adapter

The MCP adapter registers tools over core services:

- `dysflow_vba_execute` -> `AccessVbaService`
- `query_execute` -> `AccessQueryService`
- `doctor` -> `AccessDiagnosticsService`

MCP startup must not write product logs to stdout. Stdout belongs to the stdio protocol; safe messages belong in returned tool content or stderr on startup failure.

## CLI wiring

- `dysflow mcp` starts the MCP stdio adapter and returns empty CLI stdout. SQL write tools are **enabled by default** (the stdio surface is process-ownership-trusted); pass `dysflow mcp --disable-writes` to run read-only.
- `dysflow setup` resolves core configuration and prints only redacted values.
- `dysflow doctor` calls core diagnostics and formats check results.
- `dysflow serve` starts the HTTP adapter and listens on the configured port.

## VBA sync timeout

`VbaSyncAdapter` resolves the execution timeout with this priority:

1. **Explicit per-call `timeoutMs`** — the caller passes `timeoutMs` in the tool params (e.g. from MCP input). Takes precedence over everything.
2. **Project config `timeoutMs`** — loaded from `.dysflow/project.json` via `loadDysflowConfig`. This is the primary mechanism for repos with slow VBA test suites (e.g. `"timeoutMs": 180000`).
3. **Service-level `timeoutMs`** — the value passed to `VbaSyncAdapter` at construction (default 30 000 ms). Used when no project config is resolved.

The MCP startup timeout is only a fallback. Once `resolveExecutionTarget` loads a real project config, `timeoutMs` from that config governs the call.

```jsonc
// .dysflow/project.json
{
  "id": "my-project",
  "accessPath": "MyDb.accdb",
  "timeoutMs": 180000   // applied to all VBA tools in this repo
}
```

A per-call override (rarely needed):
```jsonc
{ "projectId": "my-project", "testsPath": "tests/tests.vba.json", "timeoutMs": 300000 }
```

## Sync and import ownership

Paths in this #2089 map refer to [VBA adapters](../../src/adapters/vba-sync/) or [core services](../../src/core/services/).

| Rule | Before | Current owner |
| --- | --- | --- |
| Select sync inputs | Directory and named requests could reach different comparisons. | `sync-directory-selection.ts` bounds directory identities. `sync-binary.ts` scopes both comparisons to the selected or explicit names. |
| Select bulk imports | Preview read explicit names while execution walked disk. | `prepareBulkImport` in `import-modules-bulk.ts` discovers once per request. The adapter passes the same selection to validation and execution. Named imports skip discovery. |
| Plan and batch | Sync and bulk split ordered names separately. | `buildSyncBinaryPlan` owns directions and conflicts. `vba-import-plan.ts` builds import previews. Both execution paths use `chunkArray` in `import-modules-bulk.ts`, after their own size defaults and validation. |
| Decide whether to stage | Each adapter checked apply and dry-run flags. | `needsImportStage` in `sync-import-policy.ts` governs sync and directory imports. The modules adapter prevents nested stages. |
| Decide whether to publish | Chunk failure conversion was repeated; final sync refusal lived in the transport. | `sync-import-policy.ts` interprets staged results. A failed chunk or unresolved post-sync comparison prevents publication even when processing continues. |
| Execute and publish | A batch could own its own write. | `withStagedImports` in `vba-modules-adapter.ts` owns the outer snapshot and deferred baseline updates. `transactional-write.ts` coordinates replacement through filesystem ports. A standalone named write keeps its single-operation transaction. |
| Route exports | Staging could select a different output directory. | `vba-modules-adapter.ts` preserves the validated export destination when the binary path changes. |

The [scope and publication fixtures](../../test/adapters/vba-sync/sync-binary-scope-2089.test.ts) exercise persisted effects.

The [bulk adapter fixtures](../../test/adapters/vba-sync/vba-modules-adapter-import-bulk.test.ts) compare plans with dispatched names.

## VBA import orchestration

VBA import policy follows the same inward dependency direction as the protocol adapters:

```text
scripts/dysflow-vba-manager.ps1
  -> scripts/lib/dysflow-vba-import-transport.psm1
  -> src/cli/vba-import-orchestration.ts
  -> src/core/services/vba-import-orchestration.ts
  -> ordered PowerShell/Access COM primitive pass
```

The pure core service owns ordered pass selection, progress-based retry, rollback policy,
save-only decisions, typed per-module error mapping, and the terminal result projection.

The PowerShell boundary retains the one live Access session and implements only the raw mutation
and save primitives.

This keeps COM out of `src/core/**` without opening a new Access process for each module.

The observable contract is preserved:

- Retries target failed modules only after another module made progress.
- Mutation failures request rollback to the pre-import snapshot.
- New components and re-imported forms/reports request `RunCommand(280)`.
- A post-import save failure is a warning and does not replace successful module results.

Import never compiles VBA. The human still compiles in Access before running tests.

Review the executable behavior matrix first:
[`test/fixtures/vba-import-orchestration-contract.json`](../../test/fixtures/vba-import-orchestration-contract.json).

For the full boundary contract, continue with
[`vba-import-orchestration.md`](./vba-import-orchestration.md).

## Compatibility reference

The existing implementation at `<workflow-repo>/skills/dysflow` is a compatibility reference. The productized adapter in this repository (`src/adapters/mcp`) is the active implementation.

That boundary matters: replacing an operating Access automation path without tests is how you break production.
