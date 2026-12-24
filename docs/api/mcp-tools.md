# Dysflow MCP Tool Reference

Every visible MCP tool dysflow advertises over stdio, with its parameters and result contract.

The transport strategy lives in [MCP protocol](../mcp-protocol.md). Copy-pasteable payloads live in [MCP examples](../mcp-examples.md).

[Back to README](../../README.md)

## Access session close errors

When `Close-AccessDatabase` throws before returning a close outcome, the PowerShell manager
replaces deferred success with `ACCESS_SESSION_CLOSE_FAILED` and exits with code 1. An existing
operation error keeps its code and gains a close diagnostic. Check the target before retrying:
this failure does not prove that earlier writes rolled back.

This is the manager's single terminal result, not a new MCP transport error. See
`Complete-AccessSessionClose` in `scripts/dysflow-vba-manager.ps1` and the guarded contracts in
`scripts/tests/dysflow-vba-manager-close-1917.Tests.ps1`.

## Large results

A result larger than 16 KiB is published once, in `structuredContent`. Its `content[0].text` becomes a bounded summary (`src/adapters/mcp/response-envelope.ts`).

The summary keeps the field list and adds `summary.projection`, a copy that fits the same 16 KiB (#2020):

- Every scalar and nested object is kept; each list and string is capped.
- Failing entries come first: `passed: false`, `ok: false`, an `error` string or a failing `status`.
- `summary.truncated` maps each shortened list path to its full length.
- `matched`, `diffs` and `runtimeDiagnostics` collapse to a length first.

A client that reads only the text, like the Pi facade, still sees the verdict:

- `verify_code`: `actionableOk`, `summaryStructured`, `recommendedAction` and the `actionableDifferent[]` names.
- `get_test_run`: `status`, `progress` and `result.passed`/`result.failed`, failing tests first.

Read `structuredContent` for the complete payload.

## Rejected input

Every schema rejection returns `MCP_INPUT_INVALID` with a structured `error`
block naming the field at fault:

- `missingParam` — a required parameter the caller omitted.
- `rejectedFlag` — one the caller supplied that the schema does not accept.

**An unknown parameter is reported before a missing required one (#1668).**

When a call both omits a required parameter and passes a key the schema does
not declare, the unknown key is almost always the cause.

`lint_module({ moduleName })` is `module` misspelled, not a forgotten second
parameter.

The rejection therefore names the unknown key, lists the schema's valid
parameters, and appends a `Did you mean '<param>'?` hint.

Calls that omit a required parameter without passing anything unknown are
unaffected and still report `missingParam`.

## Common Input Parameters

Many MCP tools share common context and override parameters:
* **Context / Identity**:
  - `projectId` (string, optional): Canonical project identity for traceability. Best matched to the Engram project name when available.
  - `contextId` (string, optional): Optional run/context id for distinct executions.
* **Access Database Path Overrides**:
  - `accessPath` / `databasePath` / `sourcePath` (string, optional): Paths to the frontend Access database. Overrides `.dysflow/project.json` settings.
  - `backendPath` / `comparePath` (string, optional): Paths to the backend database.
  - `target` selects a semantic database role for project-aware DAO tools. Database-wide reads (`query_sql`, `list_tables`, `get_relationships`) accept `frontend | backend`; table-aware reads (`get_schema`, `count_rows`, `distinct_values`) also accept `auto`, which probes both configured databases by `tableName` and rejects missing or ambiguous matches. Frontend-only linked-table and QueryDef tools accept only `frontend` and default to the configured `accessPath`. Explicit `databasePath` / `sourcePath` overrides the role for general reads. Unresolvable roles surface as `CONFIG_MISSING_TARGET_PATH` before execution.
* **Workspace Overrides**:
  - `destinationRoot` (string, optional): Directory for VBA module source exports (usually `src`). Override precedence and the gate contract are described in [`destinationRoot override`](#destinationroot-override-contract) below.
  - `projectRoot` (string, optional): Root directory of the repository/worktree.
* **Operation Safeguards**:
  - `timeoutMs` (number, optional): Operation timeout override in milliseconds.
  - `apply` (boolean, optional): Pass `false` to preview or `true` to apply write actions. The removed `dryRun` input is not accepted.
  - `dryRunWithPreflight` (boolean, optional, on supported tools): Validate project readiness without executing a write. When combined with `apply:true`, apply takes precedence and retains every normal write and project-readiness guard. A missing or non-write-ready project cannot be bypassed by adding preflight. The legacy `dryRun:true` combination is rejected.
  - `forceSpecialized` (boolean, optional): Available on specialized write-capable and legacy tools. Suppresses additive preferred-tool guidance for an intentional granular call; the dispatcher consumes the flag and never forwards it to the implementation.

### Preferred-tool warning contract

The runtime compares each specialized write-capable or legacy call with the in-memory workflow catalog before returning. When a preferred tool covers every phase of a specialized call, the successful response appends a `PREFERRED_TOOL_AVAILABLE` item to `warnings[]` with `severity`, `called`, `preferred`, `rationale`, `docsAnchor`, and the runtime `release`. The warning is informational and never changes a successful call into an error. Read-only specialized calls and calls to preferred tools remain silent.

Legacy tools use the escalated `LEGACY_TOOL_AVAILABLE` code with `severity: "warning"` and point to their explicit `supersededBy` replacement. Intentional granular or compatibility calls may pass `forceSpecialized:true`. Aggregate adoption evidence is available at `logs({options:{groupBy:"tool"}}).aggregate.warnings.byCode` without recording argument values.

Evidence: `src/core/runtime/preferred-tool-warning.ts`, `src/adapters/mcp/preferred-tool-warning.ts`, and `test/adapters/mcp/preferred-tool-warning-1536.test.ts`.

### `destinationRoot` override contract

Override precedence, path normalization, and the pre-flight gate contract for `destinationRoot` are uniform across every write-class tool that reads or writes managed source files.

The contract covers `export_modules`, `export_all`, `import_modules`, `import_all`, `delete_module`, `sync_binary`, `form_serialize`, and `form_deserialize`.

| Aspect | Contract | Evidence |
|---|---|---|
| Precedence | Caller-supplied `destinationRoot` wins over the configured value from `.dysflow/project.json` for the duration of the call. The configured value stays in `projectConfig.destinationRoot` for audit. | `src/adapters/vba-sync/destination-root-override.ts:98-119` |
| Path normalization | Forward slashes, backslashes, and mixed separators are accepted on Windows; relative paths resolve against the worktree root; case-insensitive comparison. A relative override is absolutized by the resolver itself, so passing `destinationRoot: "src"` when `src` is also the configured root writes to `<root>/src/`, never `<root>/src/src/` (#1478). Absolute overrides are kept byte-identical so the containment check still sees the caller's path. | `src/core/config/execution-target.ts:36-60`, `test/core/config/execution-target-relative-destination-root.test.ts`, `src/adapters/config/project-config-diagnostic.ts:460-470` |
| Pre-flight gate (v2.37.2+) | `existsSync` checks the EFFECTIVE path (override OR configured), so the `git rm -r src/ && mkdir -p src/{classes,forms,modules,reports}` flow plus an `export_all` call with `destinationRoot: "<absolute>/src"` succeeds when the override exists. | `test/adapters/config/issue-1438-destination-root-gate.test.ts`, `src/adapters/config/project-config-diagnostic.ts:587-593` |
| Containment | An override that escapes the worktree fails with `OUTSIDE_PROJECT_ROOT` (typed), not the generic `DESTINATION_ROOT_NOT_FOUND`. The round-14 containment check (#1228) runs **before** the existence check so escape paths get the typed verdict. | `src/adapters/config/project-config-diagnostic.ts:555-587` |
| Error envelope | `DESTINATION_ROOT_NOT_FOUND` references the exact path the gate tried to read, post-normalization. The legacy wording "Configured destinationRoot" is gone. | `src/adapters/config/project-config-diagnostic.ts:587-593`, `src/core/contracts/remediation.ts:144-156` |
| Spawn cwd (#1914) | An explicit `exportPath` or `destinationRoot` override is also the VBA worker's spawn cwd. If that folder is missing when the worker would start, the call fails before spawning with `DESTINATION_ROOT_NOT_FOUND`, naming the parameter and the path, never `POWERSHELL_SPAWN_FAILED`. A missing PowerShell executable still yields `POWERSHELL_SPAWN_FAILED`. | `src/adapters/vba-sync/vba-sync-adapter.ts` (`missingExplicitDestinationRoot`), `test/adapters/vba-sync/export-path-missing-1914.test.ts` |

For `export_all` and `export_modules`, each destination-declaring call refreshes filesystem readiness before its write gate.

An explicit `exportPath` takes precedence over `destinationRoot` for both commands. The [export adapter](../../src/adapters/vba-sync/vba-modules-adapter.ts) keeps the planned destination when it opens a temporary binary copy and rejects runtime destinations before export.

Configured opt-in, explicit `destinationRoot`, and `exportPath` therefore check the current effective directory, not a cached existence verdict.

Creating or deleting it is visible on the next export.

Evidence: `src/adapters/config/worktree-context-cache.ts` and `test/adapters/mcp/issue-1814-destination-root-coherence.test.ts`.

This does not refresh every capability snapshot or add a configuration-authorship requirement.

The success envelope adds two stable fields for every write-class tool that resolved the override path.

`resolvedDestinationRoot` names the path the pure runner wrote to. `destinationRootSource` is one of `override | config | projectRoot | cwd | default`.

Consumers can audit override-vs-configured precedence without re-running the resolver. `resolvedDestinationRoot` reports the effective absolute path, not the caller's raw input.

A relative override reads back as the resolved root, so the envelope is the audit record of where the write landed (#1478, `test/adapters/vba-sync/destination-root-override-effective-1478.test.ts`).

Reference: issue #1438, section "What changes" in the v2.37.2 CHANGELOG entry.

---

## Core MCP Tools

### `run_vba`
Execute a public VBA procedure via COM automation. The procedure gate is default-allow:

`allowedProcedures` is enforced only when the project declares `capabilities.procedures.strictMode: true`, in which case execution requires a non-empty list containing the requested procedure.

When `procedureStrictMode` is false or unresolved, list membership restricts nothing.

Plan mode (`apply:false`) remains non-executing, and the write gate is authoritative either way.

* **Parameters**: - `procedureName` (string, **required**):

Public VBA procedure name to execute. - `moduleName` (string, optional): Target module containing the procedure. - `arguments` (array, optional):

Positional arguments passed to the procedure. - `projectId`, `contextId` (optional) - `accessPath`, `backendPath`, `destinationRoot`, `projectRoot`, `timeoutMs` (optional overrides)

### `query_execute`
Run arbitrary SQL statements. Writes are guarded by the write-safety model.
* **Parameters**:
  - `sql` (string, **required**): SQL query to run.
  - `mode` (string, **required**): Execution mode (`read` or `write`).
  - `projectId`, `contextId` (optional)
  - `accessPath`, `backendPath`, `databasePath`/`sourcePath`, `target` (`frontend | backend | auto`) (optional)

The database the SQL runs on is resolved the same way for `mode: "read"` and `mode: "write"` (#1942):

1. An explicit `databasePath`/`sourcePath` wins.
2. `target: "backend"` runs on `backendPath`, then the configured backend. `accessPath` names the frontend and is never used as the backend database.
3. Otherwise `accessPath` is the database; without it, `target` and then the project config choose.

A `databasePath`/`sourcePath` naming the configured backend is a backend selector. `accessPath: <frontend>` + `databasePath: <backend>` is accepted for a write as for a read.

Two different frontend paths, or a `databasePath` naming any other file, still return `CONFLICTING_TARGET_ALIASES`.

Evidence: `pickQueryExecutionTarget` in `src/core/mapping/access-query-request-mapper.ts` and `test/adapters/mcp/query-execute-backend-target-1942.test.ts`.

`mode: "read"` opens only the resolved database, read-only through DAO, and never starts Access.

When the SQL runs on another file, the `accessPath` frontend is not opened and its bytes stay unchanged (#1944).

Evidence: the early read dispatch in `scripts/dysflow-access-runner.ps1` and `scripts/tests/dysflow-access-runner-read-frontend-untouched-1944.Tests.ps1`.

An applied `mode: "write"` on the frontend itself runs through DAO with the frontend password (#2017). It never starts Access.

The frontend startup form, AutoExec and VBA do not run, so a write can repair the local table that breaks that startup.

Evidence: `Invoke-FrontendDirectWrite` in `scripts/dysflow-access-runner.ps1` and `scripts/tests/dysflow-access-runner-frontend-direct-write-2017.Tests.ps1`.

The write gates are unchanged: without `apply: true` a write is a plan, and disabled writes return `MCP_WRITES_DISABLED`.

The project-config write gate still applies. Writing to a production backend remains the caller's responsibility (HR-3).

`allowTables` and `denyTables` are intentionally unsupported for arbitrary SQL. Supplying either returns `MCP_INPUT_INVALID`.

To restrict writes, omit these fields and use a structured table action such as `seed_fixture` or `teardown_fixture`. Dysflow does not claim complete table discovery without a full Jet/ACE SQL parser.

### `doctor`
Run diagnostics on the MCP connection, Access installation, and configuration.
* **Parameters**:
  - `includeEnvironment` (boolean, optional): True to query environment settings and logs.
  - `projectId`, `contextId` (optional)
  - `accessPath`, `backendPath`, `destinationRoot`, `projectRoot`, `timeoutMs` (optional overrides)

### `list_access_operations`
Retrieve active and completed Access operation handles managed by Dysflow.
* **Parameters**: None.

While a tracked run is in flight, Dysflow re-reads its operation marker
(`<projectRoot>/.dysflow/runtime/markers/<operationId>.json`) about once a
second. The record moves to `status: "running"` with the runner's `accessPid`
as soon as Access opens, and `updatedAt` follows each marker change (#1990).
A transient Windows sharing violation (`EBUSY`) on marker reads is retried
briefly; persistent and unrelated I/O errors remain in diagnostics (#2028).

The VBA manager adapter accepts PID and progress evidence only from marker objects whose
`operationId` exactly matches the tracked operation. A missing or mismatched ID cannot
authorize process cleanup or supply another run's test results.

A `test_vba` record also carries `metadata.testProgress`:
`{ total, completed, passed, failed, currentTest, results[] }`. Each
`results[]` entry is `{ procedure, ok, durationMs?, error? }` for a finished
test, `error` capped at 500 characters. `currentTest` is `null` once the plan
finished.

A run that times out or is cancelled keeps `metadata.testProgress` on its
`timed_out` / `failed` record, so the tests it already finished stay readable
here. A `completed` record is purged from the persistent registry as before;
its results are in the `test_vba` response.

### `cleanup_access_operation`
Inspect a tracked operation or safely clean up eligible `MSACCESS.EXE` processes owned by Dysflow.
* **Parameters**:
  - `operationId` (string, **required**): Handle ID of the operation to clean.
  - `accessPath` (string, **required**): Database file path associated with the target operation.
  - `force` (boolean, optional): Explicit `false` reads the registered operation without changing it, inspecting processes, or terminating anything. Omitting `force` retains eligible-operation cleanup. `true` requests forced cleanup and requires writes to be enabled (`MCP_WRITES_DISABLED` otherwise); ownership and running-process guards still apply.

Successful results carry `cleanup: { operationId, accessPid, status }` and
`registryHealth`.

Inspection preserves the recorded status and nullable PID. It never reports
`cleaned` merely because inspection succeeded.

Missing IDs return `CLEANUP_OPERATION_NOT_FOUND`; a mismatched database returns
`CLEANUP_ACCESS_PATH_MISMATCH`.

A failed process probe returns `CLEANUP_INSPECTION_FAILED` and kills nothing (#2017). Retry, or list candidates with `access_force_cleanup_orphaned`.

An Access that dysflow started through COM has the command line `MSACCESS.EXE -Embedding`, which names no database. Its recorded PID and start time identify it instead.

The executable schema accepts these recovery payloads without requiring a
synthetic root `mode`, `ok`, or `dryRun`.

Evidence: `handleMcpAccessCleanup` in `src/adapters/mcp/canonical-handlers.ts`
and `cleanupAccessOperationResultContract` in
`src/adapters/mcp/contracts/bootstrap-result-contracts.ts`.

Public dispatch regression coverage lives in
`test/adapters/mcp/cleanup-inspection-1830.test.ts`.

A `WRITE_LOCKED_BY_RUNNING_OP` refusal is not proof of an orphan. Check `list_access_operations({})` and wait for live owners. The next write rechecks registry entries and markers even when project discovery is cached. An `abandoned` entry alone does not block writes; after Access exits, retry without editing `operations.json` or calling `clear_worktree_cache`.

### `access_force_cleanup_orphaned`
List orphaned headless `MSACCESS.EXE` processes and leftover `pwsh.exe` workers that per-process evidence ties to the project's `accessPath`, plus unattributed headless COM-launched Access in `unattributed[]`, or kill exactly one verified orphan only when `pid` and the required confirmation are provided.
* **Parameters**:
  - `projectId` / `accessPath` (optional): Resolve the frontend database whose lock holders should be inspected.
  - `pid` (number, optional): When omitted or `null`, the tool lists candidates only and needs no `allowWrites`. When a listed positive PID is given, the tool retires that one process without `allowWrites` (#1862) once `implements_check:"orphans_msaccess"` and `confirmedRequiresConfirmation:true` are passed. It still refuses non-headless, wrong-path, non-MSACCESS, or Dysflow-owned processes, and a process that names an Access database outside the project.
* **Attribution (#1991)**: the listing returns `{ orphans, totalCount, unattributed }`. An orphan's `accessPath` comes from evidence about that process, never from the caller's project: either its command line names the project's `accessPath`, or a finished Dysflow operation of this project (`timed_out`, `failed`, `cleanup_pending`, ...) recorded its PID with the same start time. A start time unknown on either side, the record's or the live process's, is no evidence, because Windows reuses PIDs. A COM-launched `MSACCESS.EXE -Embedding` names no database, so without such a record it is reported in `unattributed[]` with `accessPath: null`. It may be another session's live run.
  - A PID recorded by a live operation (`starting`, `running`, `running_untracked`) is never listed and a retire refuses it with `ORPHAN_CLEANUP_REGISTRY_OWNED`. This covers the operation's `pwsh.exe` worker as well as its Access PID.
  - A `pwsh.exe` worker is listed only when the most recent record of this project that tracked it is finished and its start time does not show a recycled PID.
  - A retire of an `MSACCESS.EXE` PID without that evidence fails closed with `ORPHAN_CLEANUP_PATH_UNVERIFIED`, including one whose record or live process has no start time. The `-Embedding` profile alone no longer proves ownership; that relaxation (#1016) was withdrawn.

### `bootstrap`
Minimal first-call read-only surface. Returns adapter version, write-gate state,
write policy, and unambiguous callable/advertised `toolInventory`.

It also returns the active surface, human-compile state, and the
`preferredAgentWorkflows` map.

This is the recommended first call. Route next through
`schema({ view: "index" })`; expand capabilities or one tool only when needed.

Pure read-only; never opens Access, never spawns PowerShell, never mutates state. Reuses the capabilities snapshot pipeline but omits per-tool metadata.
* **Parameters**: optional `cwd`; omit to use the MCP startup worktree. Optional `phase` filter for `preferredAgentWorkflows`.
* **Compile-pending state is startup-scoped, not a readiness verdict (#1668)**: `bootstrap` never resolves a project, so `humanCompilePending` is evaluated against the frontend the MCP process started with. `humanCompilePendingScope` says which of the two very different `false` values you received — `"project-in-scope"` means a project was evaluated and nothing is pending, `"no-project-in-scope"` means the flag was never evaluated at all. A `false` alone does not imply that `resolve_project` can target your `cwd`; call `resolve_project` for that.

### `get_capabilities`
Return the aggregated capabilities snapshot for the live Dysflow MCP adapter. Read-only — does not open Access, does not spawn PowerShell, does not mutate state.

Call `bootstrap({})` first. Use `get_capabilities` when the selected step needs:

- The running version, live write gates, and project resolution.
- Effective defaults and canonical commit flags.
- Six machine-readable `preferredAgentWorkflows`.

The default `{}` response is compact. Use `{ "view": "compact" }` explicitly
in agent-authored calls and `{ "view": "full" }` only for the complete snapshot.

`compact:true` remains a compatibility alias.

Use `describe_tool({ "name": "<tool>", "sections": ["parameters"] })` for
one-tool details.

Every MCP response, including this one, carries top-level `schemaVersion: "dysflow.result/v1"`.

Consumers must defensively parse a stringified host-wrapper result before requiring that discriminator.
* **Parameters**: optional `cwd`; omit it to use the MCP startup worktree. An empty `{}` remains valid.
* **Progressive parameters**: `view:"compact"` returns the bounded projection; `view:"full"` opts into every block. Compact always includes base identity/gates and, by default, compact `tools`, `sharedBlockSupport`, `effectiveDryRunDefault`, `migrationNotes`, and the resolver-provided three-key `documentationBundle`. `include` selects blocks and `toolNames` filters per-tool maps.
* **Count semantics**: `toolInventory` always distinguishes `{callable, advertised, surface}`. Legacy `toolsVisible` means callable registry count here, while bootstrap retains its advertised-count compatibility meaning.
* **Preferred workflows**: `bootstrap`, `sync`, `tests`, `sql`, `forms`, and `recovery`; every listed tool is classified as `preferred` in the schema catalog. `resolve_project` intentionally belongs to both `bootstrap` and `recovery`.
* **Per-tool advertisement**: the default core `tools/list` is a bounded advertised subset; non-advertised contracts remain callable by name. Every listed entry carries a compact, routing-safe description, complete callable `inputSchema.properties`, standard MCP annotations, and namespaced workflow metadata. Use schema index for the complete callable inventory and each entry's `advertised` state.

- **Inspection promotion**: the core subset includes all 28 read-only SQL/form tools plus `query_execute`.
- **Write boundary**: the exact allow-list in `src/adapters/mcp/agent-workflow-registry.ts` does not widen SQL or form phases.

The compact advertisement is derived from the same canonical contracts as the deep
catalog. It removes issue-history and migration prose from the hot path without
removing a callable property.

With `additionalProperties:false`, clients MUST NOT infer that an omitted
description means an omitted parameter.

Use the property keys from `tools/list`, then call `describe_tool` for the
complete parameter contract.

### `setup_project`
Plan or atomically create `.dysflow/project.json` for a fresh Git worktree.

- Omitting `apply` returns the resolved config without writing.
- `apply:true` requires process writes to be enabled and the candidate `capabilities.allowWrites` to be true.
- Unlike ordinary write tools, bootstrap does not require a pre-existing write-ready project config.
- The tool also accepts the complete `projectId` + `projectChoiceReason` + `recoveryToken` trio after an ambiguous `resolve_project` result.
- Recovery mode only caches the selected existing project and returns `mode: "resolution"`. It never creates or overwrites project config, regardless of `apply`.
* **Parameters**: bootstrap mode requires `frontendFile` (basename), plus an explicit `projectId` unless the selected WorktreeContext already has an id that can be reused. It accepts optional `cwd`, `backendPath`, `destinationRoot`, `capabilities`, `timeoutMs`, and `apply`. With no explicit or reusable id it returns `MCP_INPUT_INVALID` (`projectId is required`) and never derives one from the cwd basename. Recovery mode requires the complete recovery trio, which is consumed before collision detection.

### `register_worktree`
Eagerly scan and cache one canonical worktree context without changing files or
opening Access. The result exposes `cache.status` (`hit` or `miss`) plus bounded
cache telemetry.

A subsequent `resolve_project` for that exact `cwd` uses the valid pre-warmed
context instead of scanning sibling worktrees again.
* **Parameters**: `cwd` (string, **required**).

### `clear_worktree_cache`
Clear one canonical worktree cache entry or every process-local entry. The next
cwd-bound operation performs a fresh scan; project files and Access are never
modified.
* **Parameters**: optional `cwd`; omit it to clear all entries.

### `list_procedures`
List VBA procedures from inline or managed source, or directly from an Access binary. Read-only.

The tool parses inline `source` when supplied. Otherwise, it resolves `module` from the configured source root (`modules/`, `classes/`, `forms/`, or `reports/`).

The literal `source: "binary"` reads the live VBComponent through `list_vba_modules` without exporting files. It requires an explicit `.accdb`/`.mdb` `accessPath` and `allowExternalAccessPath:true`.
* **Parameters**:
  - `module` (string, **required** unless `storedSql` is true): VBA module name without extension.
  - `storedSql` (boolean, optional): Lint the SQL stored in the backend columns declared under `stored_sql` instead of a module. See [Stored SQL lint](../SETUP.md#stored-sql-lint).
  - `filter` (string, optional): Substring filter for procedure names.
  - `kind` (string, optional): `Sub`, `Function`, `Property`, or `both`.
  - `source` (string, optional): Inline VBA source text, or `binary` for direct binary inspection.
  - `accessPath`, `allowExternalAccessPath` (optional together): Explicit binary target and read-only external-path opt-in.
  - `projectId`, `contextId`, `destinationRoot`, `projectRoot` (optional context/overrides)

### `get_procedure`
Retrieve one VBA procedure body from inline or managed source, or directly from an Access binary. Read-only.

The literal `source: "binary"` follows the same explicit `accessPath` and `allowExternalAccessPath:true` contract as `list_procedures`. It does not export files.

Required parameters by `source` (the same table applies to `list_procedures` and `lint_module`):

| `source` | Required with `module` | Notes |
| --- | --- | --- |
| omitted | `projectId` or `cwd` | Resolves the module under the configured source root. |
| inline VBA text | nothing else | Parsed in process; no project needed. |
| `"binary"` | `accessPath` (`.accdb`/`.mdb`) and `allowExternalAccessPath:true` | Add `projectId` or `cwd` to select the project. `databasePath` is not accepted; pass that path as `accessPath`. |

An incomplete binary call is rejected once with `MCP_INPUT_INVALID`, naming every missing parameter together (#1801).
* **Parameters**:
  - `module` (string, **required**): VBA module name without extension.
  - `procedure` (string, **required**): Procedure name to retrieve.
  - `source` (string, optional): Inline VBA source text, or `binary` for direct binary inspection.
  - `accessPath`, `allowExternalAccessPath` (optional together): Explicit binary target and read-only external-path opt-in.
  - `projectId`, `contextId`, `destinationRoot`, `projectRoot` (optional context/overrides)

### `find_references`
Find all references to a given symbol across a set of modules. Read-only.

The tool parses inline `modules` when supplied.

Binary/all scopes inspect live module bytes through `list_vba_modules`. An
external binary requires explicit `accessPath` and `allowExternalAccessPath:true`.

* **Parameters**:
  - `symbol` (string, **required**): Symbol name to find references for.
  - `scope` (string, optional): `module`, `binary`, `source`, or `all` (default).
  - `module` (string, optional): Search only in this specific module.
  - `modules` (object, optional): Key-value pair of module names to their inline VBA source code.
  - `accessPath`, `allowExternalAccessPath` (optional together): Explicit binary target and read-only external-path opt-in.
  - `projectId`, `contextId`, `destinationRoot`, `projectRoot` (optional context/overrides)

### `detect_dead_code`
Find VBA procedures and module-level declarations defined but never referenced. Read-only.

Inline `modules` use pure string-in / string-out analysis.

With `scope:"binary"`, an explicit `accessPath` plus
`allowExternalAccessPath:true` loads live binary module bytes before running
the same pure analyser. It never mutates files.

* **Parameters**:
  - `scope` (string, **required**): `binary`, `source`, or `module`. Echoed back on the report for caller introspection.
  - `modules` (object, optional): Key-value pair of module names to their inline VBA source code. When omitted, the tool resolves modules from the configured source root.
  - `module` (string, optional): Module-name constraint; restricts the analysis to a single module and elevates risk for surviving private-procedure findings.
  - `accessPath`, `allowExternalAccessPath` (optional together): Explicit binary target and read-only external-path opt-in.
  - `projectId`, `contextId`, `destinationRoot`, `projectRoot` (optional context/overrides)

### `validate_manifest`
Validate a VBA test manifest before running `test_vba`. Read-only.

The tool parses an inline `manifest` or reads `testsPath`/`path`, and resolves VBA source modules from the configured source root unless inline `modules` are supplied.

It returns `valid`, separate `errors`/`warnings`, and a `summary`.
* **Parameters**:
  - `testsPath` / `path` (string, optional): VBA test manifest path. Relative paths resolve against the project root.
  - `manifest` (object or array, optional): Inline test manifest object with a `tests` array, or an array of test entries.
  - `modules` (object, optional): Key-value pair of module names to inline VBA source code.
  - `projectId`, `contextId`, `destinationRoot`, `projectRoot` (optional context/overrides)

### `get_test_run`
Read a detached `test_vba` run (#1993). Read-only.

The tool reads only the run's own files under `<projectRoot>/.dysflow/runtime/test-runs/<operationId>/`. It never opens Access and never takes the operation registry lock, so it answers while the run is still driving Access.

It returns `operationId`, `status` (`running`, `passed`, `failed`, `cancelled` or `crashed`), `progress` `{ completed, planned, currentTest, passed, failed }`, `runner`, `createdAt`, `updatedAt` and `finishedAt`. While the run is `running`, its runner refreshes `updatedAt` every 15 s.

Once the run ended, `result` holds the `structuredContent` the synchronous `test_vba` returned for the same plan: `mode`, `passed`, `failed` and `tests[]` for a passing run, or the `VBA_TESTS_FAILED` error envelope with `error.details` `{ failedCount, failures[], results[] }` for a failing one. The final `progress` is counted from that result, so `completed`, `passed` and `failed` always match it and `currentTest` is `null`; a result that counts no tests (a configuration error, say) keeps the progress reached.

A run whose runner process died, or whose runner never recorded itself within 60 s, reads as `crashed` with `crash.reason` and `crash.logTail` (the end of `runner.log`). When the OS reports no start time for the runner, its PID alone cannot tell it from a recycled one, so the run stays `running` only while `updatedAt` is less than 60 s old. A runner that stored its result and died before marking the run finished reads as that result (`passed` or `failed`), not `crashed`. A runner that cannot run at all ends the run `failed`, never `running`: `error.code` is `TEST_RUN_REQUEST_UNREADABLE` when its `request.json` is missing or unreadable, and `TEST_RUN_INVOCATION_FAILED` when `test_vba` could not be called (its in-process MCP server failed to start, say). Either way the database is released. A runner spawn that fails after it was started (an asynchronous `error`, such as `ENOENT`) crashes the run at once with `error.code` `TEST_RUN_SPAWN_FAILED` and releases the database. `cancelled` is reserved and not produced today; stop a detached run through the cleanup tools.
* **Parameters**:
  - `operationId` (string, **required**): the `operationId` that `test_vba` returned with `detach:true`.
  - `wait` (number, optional): seconds to wait for the run to end, re-reading it once a second. Capped at 50 s, so a 60 s client timeout is never reached. Omit it to read once.
  - `projectId` (optional): the project whose runs are read; defaults to the session project. A `projectId` that does not resolve returns its own project error (for example `CONFIG_PROJECT_NOT_REGISTERED`), never `TEST_RUN_NOT_FOUND`.
* **Errors**: `TEST_RUN_NOT_FOUND` when the project has no such run directory (never started, or pruned: the last 20 runs are kept). A run pruned while `wait` was polling also answers `TEST_RUN_NOT_FOUND`, with `error.details.removedWhileWaiting: true`, never the last view it read. A run whose directory exists but whose `state.json` stays unreadable through a few quick re-reads (the runner replacing it, an antivirus holding it) answers `TEST_RUN_READ_FAILED` with `error.details.retryable: true`; call again. While `wait` polls, an unreadable moment keeps the last state read and the poll goes on. `MCP_INPUT_INVALID` when `operationId` is not a run id.

### `lint_module`
Lint one `.bas`/`.cls` VBA module before importing it into Access. Read-only.

The tool parses inline `source` when supplied. Otherwise it resolves `module`
from the configured source root.

The literal `source:"binary"` reads an explicitly opted-in external binary. It
never mutates files.

* **Parameters**:
  - `module` (string, **required**): VBA module name without extension.
  - `source` (string, optional): Inline VBA source text, or `binary` for direct binary inspection.
  - `accessPath`, `allowExternalAccessPath` (optional together): Explicit binary target and read-only external-path opt-in.
  - `rules` (array, optional): Filter to any of `option-declaration`, `identifier-safety`, `declaration-order`, `arg-type-match`, `forbidden-name` (F22 — flags identifiers that shadow VBA / Access / DAO globals).
  - `projectId`, `contextId`, `destinationRoot`, `projectRoot` (optional context/overrides)
* **Returns**: `{ module, rules, isClean, diagnostics, flatDiagnostics, summary }`, where `diagnostics` groups findings by rule name, `flatDiagnostics` is a flat array for backward compatibility, and `summary` counts `errors` and `warnings`.

The [PostgreSQL compatibility profile](../SETUP.md#postgresql-compatibility-lint)
adds PG001–PG008 to the lint report. Each finding has
`rule`, `severity`, `file`, `line`, and `fix`.

For inline or binary source, `file` is the module name.

### `resolve_project`
Read `.dysflow/project.json` from the supplied `cwd` and return a structured diagnosis. It never writes files, opens Access, or spawns PowerShell.

Companion to `get_capabilities`: the snapshot tool reports the `projectId` captured at factory construction, while this tool re-checks the project config on disk.

When `register_worktree` has already cached a valid context for the exact
`cwd`, `resolve_project` treats that context as the implicit target.

On a cache miss it retains sibling-worktree discovery and the recovery-token
flow below.

On ambiguity it creates a short-lived, process-local recovery token, so an exact human choice can be cached without editing project config.

**Sibling worktrees that share a project id (#1668).**

In a `worktree-per-change` fleet every sibling commits the same `id`, so the id
cannot discriminate and a recovery envelope built from it would offer N
identical choices.

When exactly one discovered project is rooted AT the requested `cwd`,
`resolve_project` resolves it directly instead of reporting ambiguity.

That is the same `sameProjectRoot` rule the envelope already applies when it
consumes a trio.

A `cwd` that owns no `.dysflow/project.json` is still genuinely ambiguous and
still returns the full envelope.

See [worktree-fleet project resolution](../architecture/worktree-fleet-project-resolution.md).
* **Parameters**:
  - `projectId` (string, optional): The projectId to test for an explicit match.
  - `cwd` (string, optional): Working directory to resolve from. Defaults to the current working directory.
  - `projectChoiceReason` (`"user_selected_after_ambiguous_project"`, optional): Exact acknowledgement that a human selected the supplied project from the recovery envelope.
  - `recoveryToken` (string, optional): Opaque one-shot token returned by the ambiguous call. Supply it only with `projectId` and `projectChoiceReason`.
  - `clearResolution` (boolean, optional): Drop cached choice and outstanding tokens before resolving again.
* **Returns**: `{ projectId, outcome, reason, accessPath, projectRoot, sourceRoot }`. `outcome` is `resolved`, `unresolved`, or `ambiguous`. The ambiguous branch additionally returns `{ availableProjects, recoveryToken, recoveryInstruction }`. A valid trio passed to `resolve_project` commits the in-memory choice even though the tool remains filesystem-read-only; every write-class dispatcher accepts the same trio. See [`assets/examples/resolve-project-recovery.md`](../../assets/examples/resolve-project-recovery.md).
* **Rejected trio diagnostics (#1668)**: a rejection names the one field at fault instead of restating the whole contract. A trio member the caller omitted arrives as `error.missingParam` (`projectId`, `projectChoiceReason`, or `recoveryToken`); a member supplied with an unusable value arrives as `error.rejectedFlag` (a `projectChoiceReason` that is not the exact literal, a `recoveryToken` this process never issued or already consumed, a `cwd` outside the envelope, or a `projectId` that is not in it).
* **Token lifetime (#1668)**: the token is consumed by a *successful* resolution, not by a rejected attempt. A malformed or mis-targeted selection leaves the outstanding token usable, so a consumer can correct one field and retry without re-entering the whole recovery flow. Expiry and a change to the visible project configuration still invalidate it, and a replay after a successful selection is still refused.

### `clean_stale_markers`
Sweep `<projectRoot>/.dysflow/runtime/markers/` and either plan or apply marker transitions to `status: "abandoned"`.

- Stale `status: "running"` markers are always reap candidates.
- Stale `status: "failed"` markers are included only when `keepFailed` is false.
- User-callable companion to the #967 auto-cleanup.
- Safe-by-default: dry-run is the default. Any apply call requires `options.confirm: true` AND writes enabled (returns `MCP_WRITES_DISABLED` when writes are off).
* **Parameters**:
  - `projectId` (optional): Trace identity; `accessPath` resolves from `.dysflow/project.json` when omitted.
  - `options.olderThanMinutes` (number, optional, default `30`): Stale cutoff in minutes. Markers with `updatedAt` older than this are reap candidates.
  - `options.dryRun` (boolean, optional, default `true`): When true (default), return the plan without writing. When false, perform real transitions (requires `confirm: true`).
  - `options.keepFailed` (boolean, optional, default `true`): When true, markers from failed operations are NEVER transitioned regardless of age. Set false to also reap stale failed markers.
  - `options.confirm` (boolean, optional): Required for any non-dry-run call. Literal `true` is the only acceptable value; omitting it or passing false leaves the tool in dry-run mode.
* **Returns**: `{ ok, scanned, removed, kept, removedMarkerIds, keptMarkerIds, errors }`. `scanned` counts every `*.json` file inspected; `removed` + `kept` partition successful decisions; `errors[]` carries per-file failures that did not abort the sweep.

### `migrate_project_config`
Read `.dysflow/project.json` and, optionally with `apply:true`, rewrite it in place.

- Drives legacy config migrations deterministically — no more hand-editing absolute `accessPath` vs basename `frontendFile`, or top-level `allowWrites` vs `capabilities.allowWrites`.
- The read-only default returns `{ current, proposed, diff, remediation[] }` for review.
- The apply path atomically rewrites the file and refuses with `MCP_WRITES_DISABLED` when writes are off.
- Idempotent: an already-migrated config returns an empty diff and `applied:false`.
* **Parameters**:
  - `projectId` (string, optional): Reserved for cross-worktree parity — currently informational.
  - `cwd` (string, optional): Per-call cwd override (#1057 F10). Must be an existing directory containing `.dysflow/project.json`. Omit to use the MCP factory cwd.
  - `apply` (boolean, optional, default `false`): When `true`, atomically rewrites `.dysflow/project.json` with the proposed migration. Refuses with `MCP_WRITES_DISABLED` when writes are disabled. When omitted (or `false`), returns the proposed diff without writing — pure introspection.
* **Returns**: `{ outcome, configPath, current, proposed, diff, remediation[], applied }`. `applied` is `true` only when an `apply:true` call produced a non-empty diff; idempotent re-runs return `applied:false` and an empty `diff`.
* **The `diff` field is a unified-diff string, never an object (#1668)**: every `outcome:"ok"` response carries all six fields, and `diff` is `""` — not absent, not `null` — when the config needs no migration. Read `remediation[]` for the per-field rationale and `applied` for whether anything was written; do not test `diff` for truthiness to decide whether the call succeeded.
* **The plan path has no resolver side effects (#1668)**: `apply:false` reads the config and returns the proposal. It does not warm, commit, or clear a project resolution, so a `resolve_project` outcome observed before the call is the same one observed after it.

### `schema`
Return static tool contracts in progressive views. Read-only — never opens Access, never spawns PowerShell, never mutates state.

- `index` — routing-only entries with optional `phase`, `status`, and `toolName` filters.
- `compact` — low-context discovery across every callable tool.
- `full` — complete input JSON Schema, canonical aliases, errors, use cases, references, and tool-specific result contracts.

Omitting `view` fails closed with typed `SCHEMA_VIEW_REQUIRED`.

This runtime-required parameter is exposed through machine metadata without adding JSON Schema
`required:["view"]`, so the handler preserves the typed error envelope.

All views are deterministic and support `toolName`; index also supports workflow filters.
* **Parameters**:
  - `projectId` (string, optional): Reserved for a future per-project scoping extension. The current catalog is global.
  - `toolName` (string, optional): Filter to one exact callable tool name.
  - `view` (`"index" | "compact" | "full"`, runtime-required): Select routing-only, low-context, or complete discovery. Omission returns `SCHEMA_VIEW_REQUIRED`.
  - `phase` (`"bootstrap" | "sync" | "tests" | "sql" | "forms" | "recovery"`, optional): Filter routing views by canonical workflow phase.
  - `status` (`"preferred" | "specialized" | "legacy"`, optional): Filter routing views by canonical workflow status.
* **Index returns**: `{ projectId, tools: [{ name, purpose, access, phases, status, preferredFor, annotations, advertised }] }` for every callable contract.
* **Compact returns**: `{ projectId, tools: [{ name, purpose, access, annotations, _meta, agentWorkflow, requiredParameters, requiredParameterGroups, defaults, writeIntent, primaryResult, recommendations }] }`.
* **Full returns**: `{ projectId, tools: [{ name, description, access, annotations, _meta, agentWorkflow, inputSchema, parameters, returns, errorCodes, crossReferences, requiredCapabilities, safeByDefault, useCases, compositionConstraints, resultContract }] }`.
* **Workflow classification**:
  - `preferred`: belongs to a declared golden path or is the preferred batch wrapper.
  - `specialized`: `specializedWhen` states when its focused contract is better than a broader preferred wrapper.
  - `legacy`: `supersededBy`, `migrationGuidance`, and `deprecationPolicy` provide a terminal migration path. `query_sql` and `exec_sql` remain callable compatibility tools; new SQL consumers use `query_execute`.
  - `useCases` is copied from `agentWorkflow.preferFor`, so compact, full, and one-tool discovery cannot drift.
* **Recommended discovery path**:
  1. `bootstrap({})` for live version, gates, surface, phase routing, and human-compile state.
  2. `schema({ "view": "index" })` to choose a callable tool and inspect advertisement state.
  3. `describe_tool({ "name": "<tool>" })` for the preferred one-tool deep view.
  4. `get_capabilities({ "view": "compact" })` for bounded write/tool metadata, or full capability/schema views only for deliberate bulk analysis.

### `describe_tool`
Preferred one-tool deep introspection view. Read-only — never opens Access, never spawns PowerShell, never mutates state.

It returns the same complete entry generated for
`schema({ "view": "full", "toolName": "<tool>" })`, plus `params` as an
alias of `parameters`.

Pass `sections` for a bounded response. Selected `parameters` are exposed once
under `parameters` without the legacy `params` duplicate.

Use it after compact discovery instead of fetching the complete tool catalog.
* **Parameters**:
  - `name` (string): Tool name to describe (canonical param).
  - `toolName` (string, optional): Alias of `name` for symmetry with the `schema` filter.
  - `projectId` (string, optional): Reserved for a future per-project scoping extension. The current catalog is global.
  - `sections` (array, optional): Any of `summary`, `parameters`, `returns`, `errors`, `references`, `workflow`, or `resultContract`. Omit for the full backward-compatible response.
* **Returns**: the full single-tool contract — `{ name, description, access, annotations, _meta, agentWorkflow, inputSchema, parameters, params, returns, errorCodes, crossReferences, requiredCapabilities, safeByDefault, useCases, compositionConstraints, resultContract }`. Unknown tool → `TOOL_NOT_FOUND`; missing `name` → `MCP_INPUT_INVALID`.
* **Result validation policy**: the stdio runtime validates every successful JSON payload against this executable `resultContract` before serialization. The active policy is reported by `get_capabilities.resultValidationPolicy` and defaults to `"enforce"`. A handler/contract mismatch fails closed with `RESULT_CONTRACT_VIOLATION`; the invalid payload is not returned or included in diagnostics. The violation envelope names the differing keys (`actualShape`, `expectedShape`, `details.schemaPaths`) and, for tools in the generated route table, `binaryMutated`: `true` when a binary-mutating tool reported a non-plan success, so the write already happened and the caller must re-read the binary before retrying. Typed tool errors continue to use the published `errorEnvelope`, and callable compatibility aliases project the canonical tool's payload contract.
* **Consumer pattern**: obtain `describe_tool({ "name": "<tool>" })`, call the tool, then validate success against `resultContract.dataSchema` or failure against `resultContract.errorEnvelope.shape`. Do not maintain a second result-schema registry in the consumer.

### `diagnose`
Return aggregated project health (`projectConfig` + `filesystem` + `runtime`) in a single call. Read-only — does not open Access, does not spawn PowerShell, does not mutate state.

It replaces the 4-5 round-trip pattern: `get_capabilities` + `resolve_project` + `list_access_operations` + `access_force_cleanup_orphaned` listing + filesystem stat.

Pairs with `get_capabilities` (live adapter state) and `schema` (static contract). `diagnose` surfaces the unified "is this project healthy?" verdict every consumer wants.
* **Parameters**:
  - `projectId` (string, optional): ProjectId to verify against `.dysflow/project.json`. Mirrors `resolve_project` semantics.
  - `accessPath` (string, optional): Explicit Access target override. Reserved for v2.16.x.
  - `contextId` (string, optional): Reserved for a future per-context scoping extension (#966 follow-up).
  - `verbose` (boolean, optional): Reserved for v2.16.x — currently always reports the default stale-marker threshold (5 minutes).
* **Returns**: `{ projectConfig: { status, projectId, writeReady, diagnostics[], owningWorktree }, filesystem: { accessPath, backendPath, destinationRoot, projectRoot }, runtime: { staleMarkers, activeOps, orphans, dysflowVersion, writeExecutionPolicy } }`. Each `filesystem.X` block carries `{ path, exists, hint? }` so the consumer can detect missing-directory footguns (the `destinationRoot.hint` includes the `git rm -r` remediation).

### `state`
Return the runtime operational state of a dysflow project as `{ operations, markers, locks, counters }`. Read-only — never opens Access, never spawns PowerShell, never mutates state.

- `operations` lists every persisted record from the access operation registry (cross-ref `list_access_operations`), normalized to `{ operationId, tool, status, startedAt, updatedAt, metadata }`.
- `markers` enumerates `<cwd>/.dysflow/runtime/markers/*.json` with `ageMinutes` computed against the wall clock.
- `counters` reports `totalOperations` plus `succeededLast24h` / `failedLast24h` / `abandonedLast24h` slices over the registry's persisted records.
- `locks` is reserved for a future lock-registry split (#967 follow-up); today it is an empty array.

Pairs with `resolve_project` (config), `diagnose` (current health), and `logs` (event timeline). `state` answers "what is happening right now?".
* **Parameters**:
  - `projectId` (string, optional): Reserved for a future per-project scoping extension. The current snapshot is global.
* **Returns**: `{ operations, markers, locks, counters }`. Each `operations[]` entry carries `operationId`, `tool` (= action), `status`, `startedAt`, `updatedAt`, and `metadata`. Each `markers[]` entry carries `operationId`, `action`, `status`, `updatedAt`, and `ageMinutes`. `counters.totalOperations` is the registry's full cardinality; `*Last24h` slices the registry's persisted records (terminal `completed` / `cleaned` records are ephemeral by design — see `logs` for the full audit trail).

### `logs`

With `options.groupBy: "tool"`, `aggregate.warnings.byCode` reports runtime warning-code counts from invocation telemetry.

The warning aggregate appears alongside per-tool calls, errors, latency, and rejected or missing parameter frequencies.

Return runtime log entries from `.dysflow/runtime/` as a structured envelope. Read-only — never opens Access, never spawns PowerShell, never mutates state.

Sources are `invocations.jsonl`, `operations.json`, and per-operation markers.

Invocation entries identify the exact MCP tool, while the legacy operation ledger remains unchanged and joinable by `operationId`.
* **Parameters**:
  - `projectId` (string, optional): Canonical project identity for traceability. The runtime dir is always `<cwd>/.dysflow/runtime/`; `projectId` is echoed back in the response for future per-project scoping.
  - `options` (object, optional): Filters and pagination.
    - `since` (string, ISO 8601, optional): Lower bound on `timestamp`.
    - `until` (string, ISO 8601, optional): Upper bound on `timestamp`.
    - `level` (string, optional): One of `error`, `warning`, `info`, `debug`. Status mapping: `failed` / `timed_out` / `abandoned` → `error`; `cleanup_pending` → `warning`; `completed` / `cleaned` → `info`; everything else → `debug`.
    - `operationId` (string, optional): Narrow to a single operationId.
    - `tool` (string, optional): Filter by the exact MCP tool name (e.g. `query_sql` or `import_modules`).
    - `action` (string, optional): Filter by the coarse compatibility family (`vba`, `query`, `diagnostics`, `import`, `test`, or `run`).
    - `groupBy` (`"tool"`, optional): Add per-tool calls, split contract/runtime errors, p50/p95 latency, last-use timestamps, rejected-parameter frequencies, and omitted-required-parameter frequencies.
    - `limit` (number, optional, 1..1000): Maximum entries to return. Defaults to `100`.
    - `orderBy` (string, optional): `asc` or `desc`. Defaults to `desc` (most recent first).
* **Returns**: `{ entries, totalCount, truncated, aggregate? }` where each entry carries exact `tool`, separate `action`, nullable `operationId`, and privacy-safe invocation context. With `groupBy:"tool"`, `aggregate` contains `calls.confirmationRequired`, `calls.confirmationProvided`, `tools[]`, `rejectedParams[]`, and `missingParams[]`; it is computed across all filtered invocation entries rather than the paginated raw slice.

---

## MCP Tools

### 1. VBA Lifecycle & Testing
* **`export_modules`**: Export VBA source code modules to disk.
  - Parameters: `moduleNames` (array, optional), `filter` (string, optional), `destinationRoot` (string, optional), `verbose` (boolean, optional), `timeoutMs` (number, optional), `strictContext` (boolean, optional), `expectedAccessPath`/`expectedProjectRoot`/`expectedDestinationRoot` (string, optional)
  - With `verbose:true`, `verbose[]` contains one entry per exported module: `{ module, binary, file, classification, reason, srcUniqueFunctionalLines, binaryUniqueFunctionalLines, recommendation, actionable, classifierRules }`. `binary` is captured before export and `file` after the write; both snapshots contain `{ lines, bytes, sha256 }`. Hidden `Attribute VB_Name` metadata omitted by `CodeModule.Lines` is normalized before comparison. The verdict uses the same semantic classifier as `verify_code`, so line endings, trailing whitespace, and identifier case outside strings can be non-actionable while string literal and procedure-body changes remain actionable. The field is absent when `verbose` is false or omitted.
  - **Sidecar manifest** (Refs #1724, WU-4): after every non-readOnly apply run, Dysflow emits `<destinationRoot>/export-manifest.json` with one per-artifact record `{ moduleName, fileType, relativePath, codec, sha256, byteLength }`. `codec` is BOM-driven (`utf-8` / `utf-16le` / `utf-16be` / `unsupported`); `sha256` covers the raw bytes including the BOM. ReadOnly / plan mode skips emission. Consumers of the destination directory should expect this file alongside the per-module artifacts.
* **`export_all`**: Export all VBA modules (including code-less forms and reports visual layouts) and saved queries from the database.
  - Parameters: `filter` (string, optional), `diff` (boolean, optional), `prune` (boolean, optional), `verbose` (boolean, optional), `timeoutMs` (number, optional), `strictContext` (boolean, optional)
  - `verbose:true` returns the same per-module `binary`/`file` snapshots and canonical semantic verdict as `export_modules`; omitted or false keeps `verbose` absent.
  - **Sidecar manifest** (Refs #1724, WU-4): same shape as `export_modules` — `<destinationRoot>/export-manifest.json` with one per-artifact record. `prune` cleans up the sidecar alongside the managed module files because it shares the destination root.
  - **`prune`**: when `true`, after a **fully clean** export, deletes on-disk source files (`.bas`/`.cls`/`.form.txt`/`.report.txt`) whose module no longer exists in the binary, so the destination mirrors the binary. It deletes directly and lists the removed paths under `prune.deleted`. Guarantees:
    - **Never prunes after a warning.** If any module failed to serialize (e.g. a form open in design view) it is still live, so its file is kept; the response is `prune: { applied: false, reason: "export-had-warnings", deleted: [] }`.
    - **Incompatible with `filter`.** A filtered export only lists the matching modules, so pruning would delete every other on-disk file — this combination is rejected with `INVALID_INPUT`.
    - **Saved queries are never pruned.** Only the managed module/class/form/report folders are scanned.
    - **A file that cannot be deleted is reported, not thrown.** A locked file (Access or an editor holding a handle) rejects with `EPERM`/`EBUSY`; `force:true` suppresses only `ENOENT`. Such an entry is recorded under `prune.failed` as `{ path, message }` and the sweep continues, so `prune.deleted` stays a complete record of what was actually removed. `prune.failed` is `[]` on a clean sweep; a non-empty `failed` alongside `applied: true` means the destination does not yet fully mirror the binary — release whatever holds the listed paths and re-run.
* **`import_modules`**: Import VBA source modules from disk. Before a real import, each module is linted with the default rules (#1863): `apply:true` is refused with `LINT_FINDINGS_ERROR` only for a new error-severity finding; a finding the committed version already had is reported as an inherited warning. `apply:false` lists every finding, marked new or inherited. A form whose `CodeBehindForm` copy differs from its `.cls` is refused on `apply:true` with `FORM_CODE_BEHIND_DIVERGES` (#1865); the `apply:false` plan names that refusal in `wouldRefuse[]` (`code`, `requiredFlags: ["acknowledgeCodeBehindWins"]`, `files`, `remediation`), apart from the lint warnings (#2018). `wouldRefuse` is empty when the call already passes the flag.
  - Parameters: `moduleNames` (array, optional), `importMode` (string, optional), `dryRun` (boolean, optional), `verbose` (boolean, optional), `timeoutMs` (number, optional), `strictContext` (boolean, optional)
  - Dry-run (`dryRun:true` or `apply:false`) classifies each planned module against the binary with the verify_code comparison: `moduleClassifications[]` with `{ module, classification, actionable, recommendation }`, where `classification` is `sourceNewer`, `binaryNewer`, `bothChanged`, `matched`, `missingInBinary` or `missingInSource`. A `binaryNewer` or `bothChanged` module adds a warning, because an import would overwrite binary-only changes. The dry-run reads the binary through a read-only Export of a database copy and never writes Access; if the comparison fails, the plan keeps its module list and adds a warning instead.
  - Applied imports preserve caller order in the terminal `DYSFLOW_RESULT`. Multi-module calls retry only failed names after a pass that made progress; a single-module failure or a no-progress pass is terminal. Terminal failures keep top-level `VBA_IMPORT_FAILED` plus typed per-module phase, rollback, lock-owner, fallback, and remediation evidence.
  - A module that fails because Access has no exclusive access to the database ("You do not have exclusive access...", localized as "No tiene acceso exclusivo...") carries `error.code:"ACCESS_DATABASE_LOCKED"` with a lock remediation that points at `list_access_operations` and `access_force_cleanup_orphaned`, never the parser remediation of `VBA_IMPORT_PHASE_FAILED` (#1912).
  - Persistence is save-only: new components (including `CopyObject` clones) and modified existing modules are saved by name (`DoCmd.Save`), and re-imported forms/reports request `RunCommand(280)`. A module is `status:"ok"` only after its save was issued. When the batch also has failed modules, the successful ones are saved before the call fails; if that save only warns, they are reported as `VBA_IMPORT_SAVE_FAILED` instead of `ok`. After a fully successful import, a form or report post-import save failure is returned as a warning while the successful module results remain authoritative. A save that reports missing exclusive access fails every module of the batch (#1912).
  - Before opening Access, `import_modules` / `import_all` refuse with `ACCESS_DATABASE_LOCKED` when another live process holds the `.accdb` open, because Access would accept the edits but could not save them. The probe opens the `.accdb` itself, so a leftover `.laccdb` without a live holder does not block. The probe treats only a handle that writes the `.accdb` (a sharing or lock violation that survives a short retry) as a holder; a reader that shares the file, such as an antivirus scan or a backup copy, does not block. A lock reported by any module during a pass or by the save fails every module of that batch with `ACCESS_DATABASE_LOCKED`, rolls back the modules already imported (`rollbackAttempted` / `rollbackApplied` per module) and reports none `ok` (#1912). When Access opens the `.accdb` without exposing a VBA project for it, the call is refused before any module is touched with the retryable `VBA_PROJECT_UNAVAILABLE` and a remediation, instead of a raw PowerShell binding error on `VbProject` (#1945). Import never compiles in place; run `compile_binary` (`apply:false` then `apply:true`) for verified copy-and-backup compilation or `test_vba` for sandbox test compilation. See [VBA import orchestration](../architecture/vba-import-orchestration.md).
  - With `verbose:true`, every successful module entry gains `{ source, destination, truncated, mismatchReason, classification, reason, srcUniqueFunctionalLines, binaryUniqueFunctionalLines, recommendation, actionable, classifierRules }`. Source comparison evidence comes from the original UTF-8 file before Access-compatible ANSI serialization, so lossy glyph changes inside strings remain actionable. A raw SHA mismatch may still retain legacy `mismatchReason:"content_hash"`, but consumers decide remediation from the canonical semantic fields. Raw module bodies are private classifier inputs and never appear in public success or failure envelopes. `IMPORT_TRUNCATED` remains fatal and rolls the module back; it is never downgraded to a semantic warning.
  - With `sourceDir` and no explicit names, `apply:false` or `dryRun:true` lists the selected identities in `modulesPlanned` and their count in `modulesCount` without starting Access.
    Recursion, filename patterns, test and form filters match execution. Check `errors`, `warnings` and `wouldRefuse` before applying. Execution repeats discovery and validation; the plan does not freeze files.
  - With `sourceDir`, no explicit names, `apply:true` and `transactional:true`, all chunks share one copy of the binary. Dysflow replaces the original once, only after every chunk succeeds.
    An incomplete directory scan (`BULK_IMPORT_SOURCE_MISSING`), cancellation, a failed module or a plan-only chunk prevents publication. A staging failure never falls back to direct writes.
    `onChunkError:"continue"` gathers more errors, not partial commits. On chunk failure, inspect `error.details.chunkFailures` and `stagedSummary`: staged imports were **not** published.
    Without a transaction, earlier chunks can persist. Inspect the returned summary even on success. See [the bulk import adapter](../../src/adapters/vba-sync/vba-modules-adapter.ts).
  - Long imports (#2040, #2047): when the MCP client supplies `_meta.progressToken`, `import_modules` emits periodic `notifications/progress` heartbeats so clients with `resetTimeoutOnProgress` (including the Dysflow Pi plugin) keep multi-minute imports alive past the default 60 s client deadline. When a client without progress renewal cancels or abandons the call early, the non-cancellable Access import continues tracked against the canonical `.accdb` (even under `transactional:true`), blocks concurrent writes with `WRITE_LOCKED_BY_RUNNING_OP`, remains visible in `list_access_operations`, and records its post-cancel completion (`completed_after_client_cancel`) in `logs`.
* **`import_all`**: Bulk import all local modules into the Access project.
  - Parameters: `importMode` (string, optional), `dryRun` (boolean, optional), `timeoutMs` (number, optional), `strictContext` (boolean, optional)
  - Uses the same ordered retry, rollback, save-only, and warning contract as `import_modules`; the failure prefix remains `Import-all` in the terminal error message.
* **`fix_encoding`**: Normalize leading UTF-8 BOM artifacts in source files and round-trip affected module encoding in the binary. It does not restore lossy mojibake characters.
  - Parameters: `location` (string, optional), `timeoutMs` (number, optional)
* **`compile_binary`**: Compile the configured Access binary through a verified temporary copy and a pre-compile backup (#2053).
  - Parameters: `apply` (boolean, optional), `accessPath` (string, optional), `timeoutMs` (number, optional), `strictContext` (boolean, optional), `expectedAccessPath`/`expectedProjectRoot`/`expectedDestinationRoot` (string, optional)
  - Plan-first by default (`apply` omitted or `false`, even under `developer` write-execution policy): copies the `.accdb` to a disposable `%TEMP%\dysflow-test-sandbox-*` path, opens only the copy headless, reports `{ dryRun: true, willExecute: false, targetPath, backupPath, currentlyCompiled }`, removes the disposable copy, and writes nothing to the project directory.
  - With `apply:true` (write-gated): probes exclusive availability first (`ACCESS_DATABASE_LOCKED` before any copy), compiles a temporary copy headless (`RunCommand(126)` + `Application.IsCompiled`) under the #2051 modal watcher, closes Access, writes `<name>.pre-compile-<timestamp>.accdb` byte-identical to the previous original, and replaces the original (same-volume atomic replace with bounded sharing-violation retries and a write-compatible copy fallback for antivirus/indexer readers lacking `FILE_SHARE_DELETE`, verified by size and SHA-256) only when `IsCompiled` is true, returning `{ dryRun: false, compiled: true, verified: true, targetPath, backupPath }`. If a persistent exclusive lock still blocks replacement, returns retryable `BINARY_REPLACE_LOCKED` (`error.details.originalUntouched`), removes the unneeded pre-compile backup whenever the original binary is confirmed untouched, and removes the temporary staging file.
  - On a compile error (either headless `IsCompiled = False` or a VBE compile dialog dismissed by the #2051 watcher), returns `VBA_COMPILE_ERROR` with `error.details.firstError` (`module`, `line` when available) and `error.details.dialog`, deletes the temp copy, and leaves the original byte-identical. When the project contains form or report code-behind that Access cannot verify as compiled headlessly (#543/#547), returns `{ dryRun: false, compiled: false, verified: false, targetPath, backupPath: null, reason }` without touching the original.
* **`test_vba`**: Execute VBA unit tests.
  - Parameters: `proceduresJson` (string, optional), `filter` (string or `{ tag }` object, optional), `testsPath` (string, optional), `apply` (boolean, optional), `detach` (boolean, optional), `stallTimeoutMs` (number, optional), `timeoutMs` (number, optional)
  - `filter` accepts a string (`"smoke"` or `"smoke|regression"`, case-insensitive substring over name, procedure and tags) or an object `{ "tag": "smoke" }` (tags only). The inputSchema declares both shapes as `anyOf`; the `schema` and `describe_tool` parameter projections report `type: "union"` with the same `anyOf` alternatives. Any other object is rejected with `MCP_INPUT_INVALID`.
  - With writes disabled, `MCP_WRITES_DISABLED` recovery is `apply:false` (plan without executing); `test_vba` has no `dryRun` input.
  - `proceduresJson` is a JSON-encoded **string** that parses to an array of tests (or an object with a `tests` array). Each test is either a procedure-name string — shorthand for no args — or an object `{ "procedure": "Test_Name", "args": [...], "tags": [...] }` (`proc` is accepted as an alias for `procedure`). Both forms are equivalent: `"[\"Test_A\",\"Test_B\"]"` and `"[{\"procedure\":\"Test_A\",\"args\":[\"fixture\",1]}]"`. The same shapes apply to a `testsPath` manifest file.
  - Stdio `test_vba` enforces `allowedProcedures` only under `capabilities.procedures.strictMode: true` (`procedureStrictMode` in `get_capabilities`); when it is false or unresolved, no list restricts the plan. Under `strictMode`, a missing or empty list still imposes no restriction and a non-empty list is a whitelist applied atomically to the resolved plan. HTTP `/vba/test` ignores `strictMode` and remains default-deny because it is a network surface.
  - Before any test runs, the runner compiles the temporary sandbox copy (`RunCommand(126)`, then `Application.IsCompiled`; an already compiled copy is not recompiled). When the copy does not compile, the result is `ok: false` with code `VBA_COMPILE_ERROR`, no test runs, and `error.details.firstError.module` names the module when Access reports it. Without this step `Application.Run` compiles on demand and a compile error blocks the run on a modal VBE dialog until it times out. The compile is guarded to the sandbox copy; Dysflow never compiles the user's binary, and `run_vba`, imports and exports never compile (#1911).
  - While the tests run, a watcher on the sandbox Access PID finds blocking `#32770` dialogs and enforces a per-test bound instead of cutting off a multi-test battery at the project `timeoutMs` (#2051, #2046). It reads the dialog title, text and buttons into `error.details.dialog` and names the blocked test in `error.details.currentTest`; `error.details.action` says what it did. A VBE compile-error dialog (for example from form or report code-behind, which the pre-compile cannot confirm headless) has its OK pressed; Access then enters break mode and never returns the call, so the watcher reads the failing module from the VBE window title, stops the sandbox Access and returns `VBA_COMPILE_ERROR` with `error.details.firstError.module` (no line: the VBE line is not readable once the PID is stopped). A runtime *Debug/End* dialog has End pressed and returns `VBA_RUNTIME_ERROR_DIALOG`. Any other dialog, such as a `MsgBox`, stops the sandbox Access and returns `VBA_MODAL_BLOCKED`. The per-test stall bound (`stallTimeoutMs`, defaulting to the project `timeoutMs` when omitted; #2046) starts only after sandbox copy and sandbox compile finish: a test that finishes nothing for that long with no dialog open stops the sandbox Access and returns `VBA_TEST_STALLED` with `error.details.stallTimeoutMs` and `error.details.currentTest`. When per-call `timeoutMs` is omitted, the outer run-level PowerShell backstop scales as `max(projectTimeoutMs, 180000) + plannedTestCount * perTestTimeoutMs`; passing an explicit `timeoutMs` caps the whole run. The watcher only ever stops the PID the session owns, and only when it is an `MSACCESS` process.
  - On failure the result is `ok: false` with code `VBA_TESTS_FAILED`. The message names the failing procedures, and `error.details` carries the structured per-procedure report: `{ failedCount, failures[], results[] }`, where each failure keeps `procedure`, `error`, `logs`, `durationMs`, and `payload`.
  - Each plan name goes to `Access.Application.Run` through the same resolution as `run_vba` (#1787, #1823). A `<module>.<procedure>` name whose module is in this project's source and declares the procedure is sent bare; any other qualifier, such as a referenced database, is sent verbatim. The plan, the allowlist, `data.tests[]`, `error.details.results[]` and `failures[]` keep the caller's name in `procedure`; `invokedProcedureName` appears only when the wire name differs.
  - A `PROCEDURE_NOT_CALLABLE` cause is diagnosed from the source, not the name's shape. A procedure declared in a module of the same name gets `retryable: false` and a rename remediation, because Access resolves that name to the module and recompiling cannot help. An unverified qualifier is named as the suspect; otherwise the recompile remediation stands. `run_vba` gives the same diagnosis.
  - A procedure whose arguments `Application.Run` refuses fails with `cause.code: "RUN_ARGUMENT_MARSHALING_FAILED"`; its `error` names the argument position, the parameter, and its declared `ByVal`/`ByRef` mode (#1940).
  - An atom whose output opens as a JSON object (`{"` or `{}`) but does not parse fails on its own with `cause.code: "ATOM_OUTPUT_UNPARSABLE"` (`retryable: false`). Its failure entry names the procedure, carries the parser message in `error`, and adds `outputExcerpt`: at most 240 characters of the raw output around the failing position. Every other atom of the run is still reported in `failures[]` and `results[]`. A plain non-JSON return value such as `"OK"` or a braced GUID keeps passing (#1850).
  - `error.details` is redacted leaf by leaf: paths, secrets and connect-string passwords are stripped from each string, and a string holding JSON, such as `returnValue`, stays valid JSON and is kept byte-for-byte unless redaction changed it. Text read from files in an atom's output can no longer turn the call into a generic `MCP_TOOL_ERROR` (#1850).
  - Limitation: when a single procedure is an aggregate entry point (e.g. a VBA `RunAll`), Dysflow can only identify the inner failures if `RunAll` itself returns them in its JSON payload (`ok: false` plus `error`/`logs`). Dysflow does not parse VBA assertion output on its own.
  - Deadline enforcement (#2097): an explicit run cap does not replace the project per-test timeout. The host can cancel an unresponsive worker at the run deadline or when tracked `running_tests` progress stalls. Repeated markers with no completed test do not reset the stall timer. After up to 750 ms for worker acknowledgement, normal ownership checks and cleanup run. A PID reused by another process is not reaped. See [test runs](../../skills/dysflow-usage/references/test-runs.md).
  - Progress (#1990, #2046): when the request carries `_meta.progressToken`, `test_vba` sends one `notifications/progress` per finished test, with `progress` counting from 1, `total` set to the plan size and `message` set to `"<procedure> passed"` or `"<procedure> failed"`. A client that resets its request timeout on progress keeps a long run alive. The operation record in `list_access_operations` (`metadata.testProgress`) and timeout/abort envelopes also carry `phase` (`"preparing_sandbox"` -> `"compiling_sandbox"` -> `"running_tests"` -> `"completed"`), keeping `currentTest: null` until tests actually begin.
  - Cancellation (#1990): cancelling the request (`notifications/cancelled`, which an MCP client sends on its own request timeout) stops the run, because it only touches the temporary sandbox copy. The result is `VBA_MANAGER_ABORTED`. Both `VBA_MANAGER_ABORTED` and `VBA_MANAGER_TIMEOUT` carry `error.details.testProgress` with the tests that already finished, and the operation record keeps the same block.
  - Detached runs (#1993): `detach:true` with `apply:true` runs the same plan resolution, plan short-circuit, allowlist gate and project write gate, so input errors and a read-only project (`capabilities.allowWrites: false`) still return at once, exactly as for a synchronous apply. It then starts the run in its own process and returns `{ mode: "apply", detached: true, operationId, status: "running", testsPlanned, accessPath, fetchWith: { tool: "get_test_run", operationId } }` without waiting for Access. Read the progress and the final result with `get_test_run`. `detach:true` without `apply:true` stays a plan and adds `willDetach: true`. On Windows the runner is created through WMI `Win32_Process.Create`, outside any Job Object of the MCP host, so a host that kills its job on exit (an agent harness, an IDE) does not kill the run; the environment, the password included, reaches it through a bootstrap's stdin, never a command line or a file, and the bootstrap is Windows PowerShell by absolute path under `%SystemRoot%`, never a `PATH` lookup. Where WMI certainly created no runner (no bootstrap, a failure before `Win32_Process.Create`, a non-zero `ReturnValue`) it falls back to a detached spawn; `state.json` `launchMethod` records `wmi` or `spawn`. A WMI launch whose outcome is unknown (a bootstrap timeout) never falls back: a runner that exists records itself, and a run whose runner never does reads `crashed` once the start grace ends. A run has exactly one runner: a second runner for the same `operationId` exits without touching Access or the lock. A synchronous `test_vba` refreshes its registry record at least every 30 s while it runs, so it blocks a detached start through a long test even before its Access PID is known. The runner replays the request with the server's recorded MCP session write switch, never a forced one.
  - Closing a detached run (#2099): a result can be available before Access releases the database. A second detached apply waits on the client side: when the sole blocker is the identified detached run, the server refuses with `TEST_RUN_ALREADY_ACTIVE`, `error.retryable:true` and the outer `error.details.activeOperationId`. Retry after teardown. Mixed or unidentified blockers retain the generic write lock.
  - One Access per database (#1993): while a detached run holds an `accessPath`, a second detached run or a synchronous `test_vba` apply on that database is refused with the retryable `TEST_RUN_ALREADY_ACTIVE`, whose `error.details.activeOperationId` names the run and `error.details.runKind` reads `detached`. A detached start is also refused while a synchronous `test_vba` drives that database (a live `starting`/`running` tracked operation whose Access process is alive, or which has recorded no Access PID yet and was updated within the last 120 s): `runKind` reads `synchronous` and `activeOperationId` names that operation. A record with no Access PID that has not moved for 120 s was left by a server that died and no longer blocks. The database is matched case- and separator-insensitively, on the binary the run drives. With no detached run active, the synchronous call behaves exactly as before; a synchronous guard that cannot read the detached lock (for example `EPERM`) logs it and runs. A failed runner start returns `TEST_RUN_SPAWN_FAILED` and releases the database. Detached runs are MCP-only: HTTP `POST /vba/test` rejects `detach`.
* **`validate_manifest`**: Pre-validate a VBA test manifest before `test_vba`.
  - Parameters: `testsPath`/`path` (string, optional), `manifest` (object or array, optional), `modules` (object, optional), `destinationRoot`/`projectRoot` (optional)
  - Relative `testsPath` values resolve from the project root, matching `test_vba` manifest resolution.
  - Returns a validation report with `valid`, separate `errors` and `warnings` arrays, and a `summary` containing test and diagnostic counts.
* **`lint_module`**: Lint a `.bas`/`.cls` source module before import.
  - Parameters: `module` (string, required), `source` (string, optional), `rules` (array, optional), `destinationRoot`/`projectRoot` (optional)
  - Rules: `option-declaration`, `identifier-safety`, `declaration-order`, `arg-type-match` (same-module signatures only; detects clear literal-argument / declared-type mismatches only; no cross-module type inference or variable-flow analysis), and `forbidden-name` (F22 — flags identifiers that shadow VBA / Access / DAO / Scripting globals such as `Err`, `Date`, `Name`, `Form`, `DoCmd` — case-insensitive — on `Dim` / `Const` / `Type` / `Enum` / `Sub` / `Function` / `Property` / parameter declarations, with a project-convention recommendation like `errMsg` / `fechaAlta` / `db` / `rs` / `qdf`).
  - Returns `{ module, rules, isClean, diagnostics, flatDiagnostics, summary }` — diagnostics grouped by rule name, flatDiagnostics for backward compatibility, `isClean` true when no findings, and `summary` with error/warning counts.
* **`verify_code`**: The single dry-run tool that compares exported VBA/Form source against the disk tree. It NEVER mutates Access. One tool covers every comparison scope:
  - **Whole project** — omit `moduleNames`.
  - **A subset or a single module** — pass `moduleNames`. The filter is sent to the export phase, so the Access export targets only the requested modules (plus their normal form/report/code-behind artifacts), then the disk comparison is filtered to the same module names. It is not a broad whole-project export followed only by a filtered compare. If `moduleNames` is explicitly provided as an empty list, the request is rejected with `INVALID_INPUT`; omit `moduleNames` for a whole-project verify. If a non-empty `moduleNames` filter matches nothing in either side, it returns `MODULE_NOT_FOUND`.

  It always classifies each differing module semantically (see [Semantic diff classification](#semantic-diff-classification)), separating non-functional noise from actionable functional differences.

  The MCP response is compact by default. Pass `diagnostic:true` for the complete comparison evidence without changing classifier semantics.

  - Noise covers line endings/whitespace, `Attribute VB_*` headers, `.form.txt` serialization metadata, and encoding/mojibake.
  - The compact default reports `summaryStructured` as `{ matched, actionableTotal, nonActionableTotal }`, actionable `summaryByCategory`, non-actionable `nonActionableByCategory`, `bulkImportable[]`/`bulkExportable[]`, warnings, version/rule fingerprints, and the `hasFunctionalDifferences` / `actionableOk` decision.
  - `nonActionableByCategory` reports `{ caseOnly, whitespaceOnly, attributeOnly, formSerializationOnly, encodingOnly, commentOnly, continuationOnly, statementBoundaryOnly, nonActionableMixed }` — 9 named buckets, the reason `ok` can be false while `actionableOk` is true. A response with `actionableOk:true` and `nonActionableByCategory.whitespaceOnly:3` means three compared artifacts differ only in line endings, indentation, or trailing whitespace and must not be synced. `nonActionableMixed` is the catch-all for diffs that equalize only under a combination of non-actionable normalizers (case + comment, etc.). Both category maps are absent in strict mode, which carries no classification.
  - Both category maps are aggregate counts. They do not identify which module belongs to each category. Never assign a category to a named module by aligning totals with another array or report; use one whole-scope `diagnostic:true` call and read `actionableDifferent[]` and `nonActionableDifferent[]` when membership matters.
  - One logical Access form or report can emit separate `.cls` and `.form.txt` entries for code-behind and layout. They are classified independently and can both contribute to the aggregate counts while sharing the same module name.
  - The compact machine `recommendedAction` (`no_action`, `import_to_binary`, `export_to_src`, or `manual_merge`) gives the sync direction in one shot. The human-readable `recommendation` remains available in diagnostic mode.
  - `ok` remains raw source/binary parity for compatibility and may be false for non-actionable noise. Consumers decide whether to sync from `actionableOk` / `recommendedAction`, never from raw `ok` alone.
  - `diagnostic:true` restores `matched`, missing/different arrays, `diffs`, `actionableDifferent`, `nonActionableDifferent`, `moduleCounts`, `summaryUnits`, per-entry `classification`/`reason`/`recommendation`, and inline snippets. Diagnostic mode implies snippet generation; `diff` remains a compatibility input rather than the response-detail switch.
  - Parameters: `moduleNames` (array, optional), `diff` (boolean, optional), `diagnostic` (boolean, optional — return full raw evidence and snippets), `strict` (boolean, optional — restore byte/text-exact comparison), `timeoutMs` (number, optional), `strictContext` (boolean, optional)
  - Timeout contract: `timeoutMs` is the overall operation budget. `verify_code` keeps a small reserve before that deadline so preflight/export/compare stalls fail with a typed Dysflow error instead of falling through to the outer MCP request timeout. Export stalls return `VBA_MANAGER_TIMEOUT`; preflight and compare stalls return `VERIFY_CODE_PHASE_TIMEOUT`. All typed errors include `error.details` with `tool: "verify_code"`, `phase`, `moduleName`/`moduleNames`, `operationTimeoutMs`, and `phaseTimeoutMs`. Export-phase errors additionally carry `error.details.durationMs` (how long PowerShell had been running before the stall). Post-timeout Access orphan cleanup and temporary-directory cleanup are each bounded; if either exceeds its bound, the result returns promptly with a warning diagnostic instead of waiting indefinitely, and an export-phase stall where post-timeout cleanup also stalled additionally sets `error.details.cleanupTimedOut: true` and `error.details.cleanupTimeoutMs` so consumers can distinguish "the export stalled" from "the export stalled AND we could not reap the orphan within the bound".

  - A focused `verify_code` may reuse file text read during discovery. If you edit files while it runs, repeat the check before syncing. See [comparison limits](../testing/focused-comparison-benchmark.md).

  > **Migration note:** `verify_binary`, `reconcile_binary`, and `compare_module` were four names over this one engine and have been **removed**. Use `verify_code` for all of them: omit `moduleNames` for the whole project (old `verify_binary`), pass a single module for the old `compare_module`, and read `recommendation`/`recommendedAction` for the old `reconcile_binary` plan.
* **`delete_module`**: Delete one or more modules from the VBA project. `apply:false` plans; `apply:true` additionally requires `implements_check:"delete_module_precheck"` and `confirmedRequiresConfirmation:true`. Pass `moduleNames` (array) to delete a batch in one Access session; `moduleName` remains accepted for one module. A successful apply returns `operation:"delete_module"`, `dryRun:false`, `willModifyAccess:true`, `deleted` (the requested module names that the runner removed), `modulesCount`, and `results` (the runner's per-module entries, whose `deleted` is the removed Access object name), for any batch size. When deletion fails with corruption HRESULT `0x800ADEB9`, `force:true` attempts the guarded fallback. See [`docs/diagnostics/hresult-guide.md`](../diagnostics/hresult-guide.md).

Typed error envelopes expose a top-level `error.remediation` when the runtime has a canonical next action.

This field is independent of `get_capabilities.projectConfig.remediation`, whose existing diagnostic contract is unchanged.

See the shipped [`references/error-codes.md`](../../references/error-codes.md) for the canonical catalog.
  - Parameters: `moduleNames` (array, optional), `moduleName` (string, optional — single-module shorthand), `force` (boolean, optional — applies to the whole batch), `timeoutMs` (number, optional)
* **`list_objects`**: List all forms, reports, modules, and macros.
  - Parameters: `filter` (string, optional), `timeoutMs` (number, optional)
* **`list_vba_modules`** (issue #807 Feature 1): Enumerate every VBA project component with a binary-vs-source cross-reference. The runner walks `VBProject.VBComponents` once and releases every COM reference in `finally { FinalReleaseComObject }`; the TS side walks the source tree once to pair each binary row with its on-disk counterpart. The result is `{modules: [{name, type, fileType, sourcePath, binaryPath, sourceExists, binaryExists, contentMatch?}], summary: {total, inBinaryOnly, inSourceOnly, inBoth}}`. Read-only. Filters: `typeFilter` (one of `standard`, `class`, `form`, `report`, `document`), `namePattern` (single `*` wildcard at either end — `Test_*` matches any prefix, `*Issue*` matches any substring).
  - Parameters: `typeFilter` (string, optional), `namePattern` (string, optional), `timeoutMs` (number, optional)
* **`list_access_operations`**: Alias for listing tracked Access operations and their current registry status.
  - Parameters: none
* **`cleanup_access_operation`**: Alias for safely reconciling or force-cleaning a tracked Access operation.
  - Parameters: `operationId` (string, required), `force` (boolean, optional), `accessPath`/`backendPath`/`projectRoot`/`destinationRoot` (optional)
* **`exists`**: Verify if an object or module exists.
  - Parameters: `name` (string, optional), `moduleName` (string, optional), `timeoutMs` (number, optional)
* **`run_vba`**: Execute a public VBA procedure in an already compiled project (allowlisted, when the project opted into `capabilities.procedures.strictMode`). For one-shot code, use the version-controlled [`_Temp_*.bas` migration workflow](../vba-execution.md): preview/apply the import, stop for the human compile checkpoint, preview/apply `run_vba`, preview/apply `delete_module`, delete the source, and verify no orphan or unexpected drift remains.
  - Parameters: `procedureName` (string, required), `argsJson` (string, optional), `accessPath`/`backendPath`/`projectRoot`/`destinationRoot` (optional)
  - `argsJson` values go to `Access.Application.Run` by reference, up to 30, so `ByVal` and `ByRef` parameters both bind; `test_vba` shares the same helper (`scripts/lib/dysflow-access-run.ps1`). When Run still refuses a value, the result is `RUN_ARGUMENT_MARSHALING_FAILED` (`retryable: false`) naming the 1-based `argsJson` position, never `RUNNER_FAILED`. The procedure was not reached, so recompiling does not apply (#1940).
* **`vba_orphan_audit`**: Audit the VBA project for orphan/placeholder modules — modules with no on-disk source counterpart and modules whose names match the Access placeholder pattern (`Módulo1`, `Module1`, `Class1`, `Form1`, …). Each entry carries `isSuspicious` and `sourcePath` (or `null` for orphans). Read-only.
  - Parameters: none (uses the active project context)

### Semantic diff classification

`verify_code` compares exported VBA/Form source against the disk tree.

By default it runs in **semantic mode**: each differing module is classified so that non-functional noise does not drown out the changes that actually need action.

This avoids the common false-positive flood where dozens of modules report as "different" but only a handful require any work.

Each differing module is assigned one `classification`:

| Category | Meaning | Actionable |
| --- | --- | --- |
| `matched` | No functional difference | No |
| `whitespaceOnly` | Only line endings (CRLF/LF), trailing whitespace, trailing blank lines, or leading indentation. Indentation is folded for code modules (`.bas`/`.cls`/`.frm`) only; structural indentation in a `.form.txt`/`.report.txt` still reaches the functional diff | No |
| `attributeOnly` | Only module/class header boilerplate differs — `Attribute VB_*` lines (in code modules and a form's embedded `CodeBehindForm`) or the `VERSION x.x CLASS` + `BEGIN…END` instancing block that an Access export may emit on one side only. `VB_Name` is functional whenever the two sides disagree — a real rename (both name it, values differ) OR one side omitting it entirely (a dropped-identity import defect, #646); non-functional only when both sides carry the same name or both omit it | No |
| `caseOnly` | Only identifier/keyword casing differs (`Me.Name` vs `Me.name`). VBA is case-insensitive and the VBE re-cases identifiers project-wide on import. String-literal and comment bodies are compared **case-sensitively**, so a runtime-visible text change is NOT absorbed here. A pair that differs only in indentation is reported as `whitespaceOnly`, never as `caseOnly` (#1669) | No |
| `formSerializationOnly` | Only `.form.txt` serialization metadata differs (`Checksum`, `PrtDevMode*`, `PrtDevNames*`, `PrtMip`, `RecSrcDt`, `LayoutCached*`, `PublishOption`, `NoSaveCTIWhenDisabled`, `NameMap`, a `GUID` identity blob (#2019)), **or** a toggle property uses an equivalent serialization (`Visible =0` ≡ `Visible = NotDefault`). Access only writes a property when it differs from its default, so a written toggle value is always the same non-default — only the `NotDefault`/`0`/`-1` representation varies. A real change shows up as a line being present vs absent, which stays functional | No |
| `encodingOnly` | Difference disappears after normalizing encoding/mojibake artifacts — a leading BOM or its mojibake remnant (`?Attribute VB_Name…`, U+FEFF, U+FFFD) on one side only, or lossy out-of-codepage glyphs that Access export replaced with `?` (e.g. `►` → `?`). Lossy/case normalization is applied **outside string literals only**, so a glyph or casing change inside a quoted string stays functional | No |
| `commentOnly` | Only whole-line `'` or `Rem` comment body differs (case, content, or both). The VBE never reads comment bodies at runtime, so a comment-only reflow or content update is non-functional. String literals are untouched by this normalization | No |
| `continuationOnly` | Only VBA line-continuation reflow differs (`<spaces>_<EOL>` joining the next physical line). Source splitting an expression across two physical lines and binary keeping it on one is non-functional under the VBA grammar | No |
| `statementBoundaryOnly` | Only colon-separated vs newline-separated statement boundaries differ (e.g. `Dim a: Dim b` vs two physical lines). The classifier preserves `:=`, date literals, and string-literal colons so the rewrite is always safe | No |
| `nonActionableMixed` | Two or more distinct non-actionable families contributed to equalize the texts (e.g. case in an identifier PLUS case in a comment). The single-family detectors above remain the preferred path for single-family diffs; this bucket is the catch-all for compound diffs | No |
| `sourceNewer` | Functional lines unique to disk source, or a `bothChanged` tie where the binary still matches the last-synced base | Yes → `import_to_binary` |
| `binaryNewer` | Functional lines unique to the Access binary, or a `bothChanged` tie where the source still matches the last-synced base | Yes → `export_to_src` |
| `bothChanged` | Both sides have unique functional lines and no base names one side as unchanged | Yes → `manual_merge` |

**Direction from the last-synced base (#1890).**

A changed value (`Width =2000` in the source, `Width =1500` in the binary) is one unique line on each side. Two texts alone report it as `bothChanged`.

A third state breaks that tie: the state both sides last provably agreed on.

- A base is recorded only when a `verify_code` run reads both sides and sees identical normalized text for an artifact. That run's start time dates the entry.
- Every `import_modules`, `import_all`, `delete_module`, `export_modules` or `export_all` call that writes invalidates the base of the modules it names, or of every module when it names none. A form named `frmX` or `Form_frmX` invalidates both its files. Form-design writes that import a form do the same. An entry observed at or before an invalidation of its module is ignored, so a write landing late never restores a stale base.
- The base is a SHA-256 of each artifact's normalized text, the same non-functional folds the classifier applies. Serialization noise such as `Checksum` never makes a side look changed.
- It is keyed by the target binary path, the source root, the module name and the file type. A rename, another `accessPath` or another source root never reuses it.
- The base only breaks a `bothChanged` tie. When exactly one side still matches the base, the other side changed: `sourceNewer` (`import_to_binary`) or `binaryNewer` (`export_to_src`).
- A two-text `sourceNewer` or `binaryNewer` is never overridden. Both sides differing from the base stays `bothChanged` (`manual_merge`). Without a base, the result is the two-text verdict.

**A base-resolved direction is reported, never applied unasked.** A base can be wrong: an `.accdb` backup restored at the same path, or a write made outside dysflow.

- The entry carries `resolvedBy: "base"` on `actionableDifferent[]` and `diffs[]`, and its `reason` asks for confirmation.
- Its module is in neither `bulkImportable[]` nor `bulkExportable[]`, because an import or export moves the whole module. It is listed in `baseResolved[]` (with `baseResolvedCount`) instead, also in the compact response.
- The top-level `recommendedAction` counts it as `bothChanged`, so a comparison whose only differences are base-resolved recommends `manual_merge`. The per-entry `recommendation` still names the inferred direction.
- `sync_binary` plans it exactly like `bothChanged`: see that tool below.

The base is local, unversioned state in `<project>/.dysflow/runtime/verify-base/`, which is gitignored. It is written only when a `.dysflow/` folder exists in the project root.

Each observation and each invalidation is stored as its own new file, and older observations of the same artifact are pruned.

Two writers racing on one artifact therefore never overwrite each other. Whatever order their files land in, the newest observation wins when the base is read (#1939).

A failed base write never fails `verify_code` or the write that triggered it; it adds a `verify-base` warning diagnostic.

`verify_code` never writes Access or source files; the base is its only write. Deleting the folder only falls back to the two-text direction.

A form's **code-behind is verified through its `forms/*.cls`, not its `.form.txt`.**

- The code lives canonically in the `.cls`: dysflow's export writes it from `CodeModule.Lines`, and import syncs it back into the document module.
- The same code is also serialized — via `SaveAsText` — into the `.form.txt` `CodeBehindForm` section.
- The classifier strips everything from the `CodeBehindForm` marker onward and compares a `.form.txt` for its **UI/layout only**.
- A real form change (control/property/layout) stays actionable, while code-behind churn in the `.form.txt` is non-actionable — the `.cls` owns it.
- Casing and encoding normalization never collapse a genuine content change: identifier casing is folded only outside string literals/comments, so any runtime-visible difference still surfaces as functional.
- The `.form.txt` and the `.cls` of one form are **one module**, reported under ONE `moduleName`. This applies to `.cls`, `.form.txt` and `.report.txt` files under `forms/` or `reports/`, at any depth; they pair on their Access component name (`Form_<form>` / `Report_<report>`), so `frmX.form.txt`, `Form_frmX.cls` and `FORM_FRMX.cls` are the same form. A module elsewhere keeps its `VB_Name`, even one starting with `Form_`, and never pairs with a form.
- The reported name is the file stem of the first file found in this order: the source layout file, the source `.cls`, the binary layout file, the binary `.cls`. Import resolves that name to every file of the form, and export rewrites the source files in place under it (`frmX` for `frmX.form.txt`, `Form_Clientes` for the `export_all` layout).
- `verify_code` and `sync_binary` `moduleNames` accept the name with or without the `Form_`/`Report_` prefix.
- When one side holds more than one file of the same kind for one component (two `.cls`, or two layout files), for example a stale `Form_X.cls` left next to `X.cls`, or two Access forms literally named `X` and `Form_X`, the files are compared by exact file name and each entry carries `ambiguousDocument: true`. Every name in that group is a conflict: it is in neither bulk list, `recommendedAction` is `manual_merge`, and `sync_binary` does not plan it unless `acceptBothChanged: true` is passed with a one-way `direction`. A `DUPLICATE_IDENTITY_KEY` warning lists every file of the group so the stale one can be deleted.
- A folder nested below `forms/` or `reports/` (`forms/sub/`) is a document folder too, so a conflict on any file of a nested form blocks the whole form (#1962). dysflow's export never nests them; a nested folder elsewhere (`classes/sub/`) keeps each file's `VB_Name`.
- A module with a `bothChanged` file, or whose files point in opposite directions (a newer source `.form.txt` with a newer binary `.cls`), is in neither `bulkImportable[]` nor `bulkExportable[]`, and `sync_binary` does not plan it unless `acceptBothChanged: true` is passed with a one-way `direction`. Importing a form also loads its `.cls`, so a newer `.form.txt` must not carry a conflicted or stale `.cls` into the binary. Module names are compared case-insensitively.

The result adds:

- A flat `summary` (count per category) and `summaryStructured` (nested actionable/non-actionable counts).
- `actionableDifferent` / `nonActionableDifferent` lists.
- `bulkImportable[]` and `bulkExportable[]` module-name lists.
- A `hasFunctionalDifferences` / `actionableOk` signal, so an automated consumer decides what to act on without re-exporting and diffing the binary by hand.
- `dysflowVersion` (the runtime package version that produced the result) and `classifierRules` (a fingerprint of the active rule set).

Agents build sync calls from the bulk lists (`bulkImportable` → `import_modules.moduleNames`, `bulkExportable` → `export_modules.moduleNames`) instead of parsing raw `different[]`.

Reserve `manual_merge` / `bothChanged` entries for human conflict resolution.

`dysflowVersion` and `classifierRules` tell a consumer *which* version classified a diff, separating "fix not loaded into the running MCP" from "fix loaded but does not cover this case".

When `diff: true`, each per-module entry in both `actionableDifferent[]` and `nonActionableDifferent[]` carries:

- `classification`, `reason`, and `isActionable`.
- `recommendedAction` (mirrors `recommendation`).
- The unique-line counts.

Pass `strict: true` to disable classification and fall back to byte/text-exact comparison.
Blank lines, line endings and trailing spaces count in strict mode.

In semantic mode, a procedure name or enum spelling never proves an optional default.
`src/core/services/vba-semantic-classifier.ts` recognizes only direct calls to a local
private Long function with one optional ByVal Long argument and the same decimal
literal as its default, in simple parameterless standard-module Subs containing
only assignments or Debug.Print calls. Receiver methods and project-specific enum
defaults remain actionable without binding evidence. Quoted messages are data.
Older canonical hashes are ignored until the next agreement (verify-base-canon/v5).

### 2. SQL Maintenance
* **`query_sql`**: Legacy read-only SQL compatibility wrapper. New consumers use `query_execute({ mode: "read" })`; it remains callable throughout the v2.x line and cannot be removed without a documented deprecation window and migration release note.
  - Parameters: `sql` (string, optional), `query` (string, optional), `projectId`, `contextId`, `accessPath`, `databasePath`, `sourcePath`, `target` (`frontend | backend`)
  - Resolution priority: the same as `query_execute` — an explicit `databasePath`/`sourcePath` wins, `target: "backend"` resolves to `backendPath` or the configured backend, otherwise `accessPath` is the query database, and calls without an override keep the configured default. Raw SQL is not parsed to infer a table or database. Successful responses include `resolvedAccessPath` so callers can audit the selected database.
  - For a conservative simple `SELECT` against one table, Dysflow verifies the resolved database schema and returns `TABLE_NOT_IN_DATABASE` or `COLUMN_NOT_IN_TABLE` with `resolvedAccessPath` in `error.details`. Joins, subqueries, expressions, wildcards, and other complex SQL retain the database engine's existing generic error classification rather than guessing.
* **`exec_sql`**: Legacy write SQL compatibility wrapper. New consumers use `query_execute({ mode: "write", apply: false | true })`; it remains callable throughout the v2.x line under the same documented deprecation policy.
  - Parameters: `sql` (string, optional), `query` (string, optional), `dryRun`, `apply`, `accessPath`/`backendPath` (optional)
  - `allowTables`/`denyTables` (and their singular aliases) are rejected with `MCP_INPUT_INVALID`; arbitrary SQL is not parsed to infer every referenced table.
* **`run_script`**: Execute SQL statements from a disk script file.
  - Parameters: `scriptPath` (string, optional), `path` (string, optional), `dryRun`, `apply`
  - Preview never opens a transaction or executes SQL and returns `statementCount`. Apply executes every statement in one transaction owned by an isolated DAO workspace; success commits once, while any statement failure rolls back the whole script.
  - Failure messages identify the one-based statement position and total count without echoing SQL text. If rollback itself fails, the error says atomicity could not be confirmed rather than claiming a successful rollback.
  - `allowTables`/`denyTables` (and their singular aliases) are rejected with `MCP_INPUT_INVALID`; use a structured table action when table scoping is required.
  - Script grammar: semicolons split statements only outside single- or double-quoted literals. Doubled quotes (`''` or `""`) escape the matching quote inside a literal.
  - `--` line comments are removed while preserving their terminating newline, and empty or comment-only fragments are ignored. Block comments (`/* ... */`) are rejected; use `--` comments instead.
* **`create_table`**: Programmatically create a table in the database.
  - Parameters: `tableName` (string, optional), `definition` (string, optional), `dryRun`, `apply`
* **`drop_table`**: Drop a table.
  - Parameters: `tableName` (string, optional), `apply`; committing with `apply:true` requires `implements_check:"drop_table_precheck"` and `confirmedRequiresConfirmation:true`.
* **`seed_fixture`**: Populates mock rows in a table.
  - Parameters: `tableName` (string, optional), `rows` (array of objects, optional), `dryRun`, `apply`
* **`teardown_fixture`**: Clears only fixture rows inside a validated numeric test-id range. Unbounded teardown is rejected before Access is opened for mutation, and every generated `DELETE` includes a `WHERE ... BETWEEN ... AND ...` clause.
  - Parameters: `tableName` (string, required; `table` alias), `predicate` (required object: `column`, inclusive integer `min`, inclusive integer `max`; both bounds must be at or above `TEST_ID_BASE` 900000), `allowTables`/`denyTables` (optional), `apply`; committing requires `implements_check:"teardown_fixture_precheck"` and `confirmedRequiresConfirmation:true`.
  - Preview returns the exact bounded SQL under `sql` and the structured values under `plan`; apply repeats the same validation at the PowerShell runner boundary.

Structured table and column identifiers used by schema, count, distinct, and fixture operations share one contract.

Unicode letters and digits, spaces, hyphens, underscores, leading digits, and reserved words are accepted and bracket-quoted for SQL.

Empty or whitespace-only names and either bracket character are rejected before schema lookup or SQL execution. Dysflow does not apply an unverified closing-bracket escape.

### 3. Database Schema & Links
* **`list_tables`**: List tables in one selected database. Use `projectId` plus `target="frontend"` or `target="backend"`; `auto` is intentionally invalid because the operation has no `tableName` to drive lookup.
  - Parameters: `accessPath`, `backendPath`, `databasePath`, `sourcePath`, `target` (optional) — see [`target`](#common-input-parameters) for the projectId-first path
* **`list_linked_tables`**: List only frontend linked tables. The role is explicitly frontend-only; omit `target` or pass `target="frontend"`.
  - Parameters: `accessPath`, `backendPath`, `target` (optional)
* **`get_schema`**: Retrieve column types, sizes, and properties for a table. Read the committed ERD (`docs/erd/ERD.md`, see `generate_erd`) first; it already carries every table, field, type, size, required flag, key and relation. Use `get_schema` only for a property the ERD lacks.
  - Parameters: `tableName` (string, optional), explicit path aliases, and `target="frontend" | "backend" | "auto"`. With `projectId`/`contextId`, `auto` probes backend then frontend by table identity and fails on ambiguity instead of guessing.
  - Every call reads the database live; there is no schema cache. The result carries `schemaSource` (#1943): `table-definition` for a local table and `linked-source` for an Access link, which is read from the source database (`sourceDatabase`, `sourceTableName`) because a link's own field list is a snapshot that goes stale until the link is refreshed.
  - `schemaSource.kind = "link-metadata"` with `live: false` means the source could not be opened (or the link is not an Access link): the columns are that cached snapshot, `linkLastUpdated` gives its age, and `warning` names the refresh path (`relink_tables`, or `databasePath` on the source).
* **`count_rows`**: Get row count for a table or SQL query.
  - Parameters: `tableName` (string, optional), `sql`/`query` (string, optional), `accessPath` (optional), `target` (optional)
* **`distinct_values`**: List distinct values of a column.
  - Parameters: `tableName` (string, optional), `columnName` (string, optional), `sql`/`query` (string, optional), `accessPath` (optional), `target` (optional)
* **`compare_backends`**: Compare structural differences between two backends.
  - Parameters: `accessPath`, `backendPath`, `comparePath` (string, optional), `target` (optional)
* **`generate_erd`** (#1861): Generate the project ERD, the single schema source for agents. The Markdown file lists every table with its fields, types, sizes, required flags, primary keys and foreign keys (`Tabla.Campo`), plus a relations table.
  - The header carries `Generado: YYYY-MM-DD` and `Fingerprint: sha256:<64 hex>`. The fingerprint is a SHA-256 over the schema body only, so an unchanged schema keeps the same value.
  - Read the committed ERD first; regenerate it when it is missing or stale; call `get_schema` only for gaps.
  - `generate_erd({})` resolves the project and writes `<projectRoot>/docs/erd/ERD.md`. It needs no `destinationRoot` and writes nothing else.
  - The documented backend is the explicit `backendPath` argument, else the project config's `backendPath` (#1913), even when it lives outside the project root. When neither resolves, the worker scans its working directory for `*_Datos.accdb`/`.mdb`; if that also fails, the error names the missing `backendPath` parameter and `.dysflow/project.json` key.
  - It is a documentation export: when the resolved output file is inside the project root, the call runs with writes disabled. With writes disabled, any other target is refused with `OUTSIDE_PROJECT_ROOT`; with writes enabled an outside target keeps working as before.
  - Parameters: `erdPath` (optional Markdown output file resolved against the project root; default `docs/erd/ERD.md`; `.md` is appended when omitted; never a directory), `accessPath`/`backendPath`/`destinationRoot`/`projectRoot` (optional; `destinationRoot` never selects the ERD location).
* **`get_relationships`**: List foreign keys and relation constraints.
  - Parameters: `accessPath` (optional), `target` (optional)
* **`list_access_files`**: Search for `.accdb` files recursively in a directory.
  - Parameters: `rootPath` (string, optional), `directory` (string, optional)
* **`list_links`**: Get target connections of all linked tables.
  - Reads the frontend read-only through DAO, without starting Access; the frontend bytes stay unchanged (#1944).
  - Parameters: `accessPath` (optional), `target` (optional)
* **`link_tables`**: Link tables to a backend file.
  - Parameters: `accessPath`, `backendPath` (optional), `dryRun`
* **`relink_tables`**: Rebind existing linked tables to a backend file.
  - Parameters: `accessPath`, `backendPath` (optional), `dryRun`
* **`localize_backend_links`**: Convert absolute linked paths to local relative links.
  - Parameters: `accessPath`, `backendPath` (optional), `apply`; committing requires `implements_check:"localize_backend_precheck"` and `confirmedRequiresConfirmation:true`.
* **`unlink_table`**: Delete a linked table definition.
  - Parameters: `tableName` (string, optional), `accessPath` (optional), `dryRun`
* **`export_queries`**: Export Access QueryDefs.
  - Reads the frontend read-only through DAO, without starting Access; the frontend bytes stay unchanged (#1944). Only the optional `exportPath` file is written.
  - Parameters: `exportPath`/`path`/`queryDefinitions` (optional), `accessPath` (optional), `dryRun`
* **`import_queries`**: Bulk import Access QueryDefs.
  - Parameters: `queryDefinitions`/`queries` (optional), `accessPath` (optional), `dryRun`
* **`compact_repair`**: Execute compact and repair operations. `apply:true` requires `implements_check:"compact_repair_precheck"` and `confirmedRequiresConfirmation:true`; `apply:false` plans. `target` defaults to `frontend`; use `target:"backend"` for the configured backend. Explicit paths override the semantic target with deterministic precedence: `databasePath`, then `sourcePath`, then `accessPath`.
  - Parameters: `accessPath`/`databasePath`/`sourcePath` (optional), `backupFirst` (boolean, optional), `dryRun`
* **`relink_directory`**: Bulk relink table references recursively under a directory root.
  - Parameters: `rootPath` (string, required), `apply`, `backup` (boolean, optional), `recursive` (boolean, optional), `maps` (array, optional), `denyPrefixes` (array, optional), `strictLocal` (boolean, optional), `removeUnresolved` (boolean, optional), `timeoutMs` (number, optional), `accessPath`/`backendPath`/`destinationRoot`/`projectRoot` (optional overrides). `apply:true` requires `implements_check:"relink_directory_precheck"` and `confirmedRequiresConfirmation:true`.
  - Traversal, relink planning, action order, cycle handling, and partial-failure reporting are core-owned; PowerShell supplies filesystem and DAO primitives. See [relink-directory orchestration](../architecture/relink-directory-orchestration.md).

### 4. GUI & Forms
* **`validate_form_spec`**: Parse and lint a JSON specification for form generation.
  - Parameters: `specPath` (string, optional), `spec` (object, optional)
* **`generate_form`**: Write a `.form.json` stub from a form spec. Does not create or compile a live Access form.
  - Parameters: `specPath` (string, optional), `spec` (object, optional), `kind` (string, optional), `name` (string, optional), `replace` (boolean, optional), `dryRun`
* **`catalog_add_control`**: Insert controls into a UI catalog definition.
  - Parameters: `catalogPath` (string, optional), `controlName` (string, optional), `controlType` (string, optional)
* **`harvest_form_catalog`**: Index controls from existing forms into a catalog.
  - Parameters: `catalogPath` (string, optional), `filter` (string, optional)
* **`inspect_form`**: Parse a version-controlled `.form.txt` (SaveAsText format) and return its control tree and form-level events as structured JSON. Works offline — Access is not required. Read-only.
  - Parameters: `sourcePath` (string, path to the `.form.txt` file), `path` (string, alias for `sourcePath`)
* **`compare_form`**: Compare two version-controlled `.form.txt` files and return a structured drift report (added/removed controls, changed properties, layout-bound changes), each classified as actionable or noise against the FORM_NOISE_KEYS floor (Checksum, PrtDevMode*, PrtDevNames*, PrtMip, RecSrcDt, LayoutCached*, PublishOption, NoSaveCTIWhenDisabled, NameMap, GUID). Works offline — Access is not required. Read-only.
  - Parameters: `sourcePath`/`path` (string, left `.form.txt` file), `targetPath` (string, right `.form.txt` file). The legacy `target` path alias remains accepted for compatibility, but is deprecated; role-shaped values (`frontend`, `backend`, `auto`) are rejected with guidance to use `targetPath`.
* **`lint_form_code`**: Static-analyze a form/report `.cls` against its parsed `.form.txt` without opening Access.
  The selected project's [PostgreSQL profile](../SETUP.md#postgresql-compatibility-lint)
  also checks its `.cls` for PG001–PG008. As with other warnings, `strict: true`
  elevates these findings to errors.
  - Parameters: `formName` or `moduleNames` (optional), `rules` (array, optional), `strict` (boolean, optional), `destinationRoot`/`sourceRoot` (optional overrides; without them the source root comes from `projectId` or from the project at `cwd`, #1992)
* **`form_add_control`**: Add one control to a version-controlled `.form.txt` through FormIR. Defaults to dry-run; `apply:true` writes the source and requires the `import_modules` LoadFromText gate to pass.
  - Parameters: `sourcePath`, `controlName`, `controlType`, `properties` (optional), `targetSectionName` (optional), `dryRun`, `apply`
* **`form_move_control`**: Move one existing control by updating `Left` and/or `Top` only. Coordinates are whole twips; a fractional value fails with `FORM_PROPERTY_VALUE_INVALID`. Defaults to dry-run; `apply:true` writes and validates through the import_modules/LoadFromText gate.
  - Parameters: `sourcePath`, `controlName`, `left` (optional), `top` (optional), `dryRun`, `apply`
* **`form_rename_control`**: Rename one existing control while preserving its type, properties, and opaque metadata. Controls with `[Event Procedure]` bindings are rejected rather than silently breaking Access event procedure names. Defaults to dry-run; `apply:true` writes and validates through the import_modules/LoadFromText gate.
  - Parameters: `sourcePath`, `controlName`, `newName`, `dryRun`, `apply`
* **`form_set_property`** (#813 phase 6): Set one named layout/property entry on a control in a version-controlled `.form.txt` through the FormIR `setProperty` primitive. Refuses to mutate protected/metadata keys (`Checksum`, `PrtDevMode*`, `Format`) and refuses to change a control's `Name` (identity changes belong to `form_rename_control`). When the existing entry for the target property is blob-kind (e.g. `PrtMip`, `PrtDevNamesW`, `FormatConditions`), the primitive refuses with `FORM_PROPERTY_NOT_SCALAR` rather than pushing a duplicate scalar entry. Defaults to dry-run; `apply:true` writes and validates through the import_modules/LoadFromText gate. Never touches code-behind (the sibling `.cls` owns code-behind). Write-gated.
  - Parameters: `sourcePath`, `controlName`, `property`, `value` (string|number|boolean), `dryRun`, `apply`
* **`form_delete_control`** (#813 phase 6): Delete one named control from a version-controlled `.form.txt` through the FormIR `deleteControl` primitive. Fail-closed when the control (or any descendant) has an `[Event Procedure]` binding (`FORM_CONTROL_HAS_EVENT_BINDING` — handlers live in the sibling `.cls`) or when it has named child controls (`FORM_CONTROL_HAS_CHILDREN` — delete children first). This primitive protects ONLY property-sheet-declared event bindings visible to FormIR — it does not detect code-only references such as `WithEvents` in the `.cls` or `Me!ControlName`. Defaults to dry-run; `apply:true` writes and validates through the import_modules/LoadFromText gate. Destructive — Write-gated.
  - Parameters: `sourcePath`, `controlName`, `dryRun`, `apply`
* **`form_align_controls`** (#816, Phase 3 — Ergonomic actions): Align N named controls in a version-controlled `.form.txt` to a common edge using the MEDIAN of the selection (preserves the spread of off-median outliers; not min/max). Edges: `left` | `right` | `top` | `bottom` | `center-horizontal` | `center-vertical`. Identity-preserving: only the moved axis property (`Left` for horizontal verbs; `Top` for vertical verbs) and its `LayoutCached*` copies change. The value is rounded to whole twips (#1868); `LayoutCachedLeft`/`LayoutCachedTop` take the new position and `LayoutCachedWidth`/`LayoutCachedHeight` the new far edge (position + extent), when the control carries them; Name, type, Width, Height, other layout properties, event bindings, and code-behind are preserved verbatim. Refuses unknown control names (`FORM_CONTROL_NOT_FOUND`) and missing geometry (`FORM_MUTATION_INVALID`). Routes through the `applyGuardedFormWrite` seam. Defaults to dry-run; `apply:true` writes and validates through the import_modules/LoadFromText gate. Write-gated.
  - Parameters: `sourcePath`/`path` (string, required), `controlNames` (string[] | comma-separated string, required), `edge` (enum, required), `dryRun`, `apply`, `outputMode`
* **`form_distribute_controls`** (#816, Phase 3 — Ergonomic actions): Distribute N named controls in a version-controlled `.form.txt` evenly along an axis. Without `spacing`, distributes across the bounding box of the selection (first control stays at start, last at end, middle ones spaced evenly). With `spacing` (twips) provided, uses the exact gap between consecutive control edges. Identity-preserving: only the moved axis property and its `LayoutCached*` copies change, rounded to whole twips as in `form_align_controls` (#1868); everything else is preserved. Refuses `<2` controls (`FORM_MUTATION_INVALID` — issue acceptance criterion), unknown control names (`FORM_CONTROL_NOT_FOUND`), and missing geometry (`FORM_MUTATION_INVALID`). Routes through the `applyGuardedFormWrite` seam. Defaults to dry-run; `apply:true` writes and validates through the import_modules/LoadFromText gate. Write-gated.
  - Parameters: `sourcePath`/`path` (string, required), `controlNames` (string[] | comma-separated string, required), `axis` (`"horizontal"` | `"vertical"`, required), `spacing` (number, optional), `dryRun`, `apply`, `outputMode`
* **`form_serialize`** *(slice 3, #616)*: Read-only round-trip serializer. Parses a `.form.txt` at `sourcePath`, runs it through `parseFormTxt` → `serializeFormTxt`, and returns the serialized text with `byteEqual` + `metadataReport` (preservedKeys, byteDiff, opaqueCount). Use it to verify that a form has round-trip-safe serialization before any mutation or clone attempt. Access is never opened. `apply` is ignored — this tool is intentionally read-only.
  - Parameters: `sourcePath` (string, required), `formName` (string, optional; derived from filename when omitted), `dryRun`/`apply` (ignored)
* **`form_deserialize`** *(slice 3, #616)*: Write a `FormIR` to `sourcePath` after re-serializing it, then invoke the `import_modules` LoadFromText gate. Defaults to dry-run (no write, no import). `apply:true` writes the `.form.txt` and requires the LoadFromText gate to pass; if the gate fails the original source is restored best-effort. Write-gated.
  - Parameters: `sourcePath` (string, required), `ir` (object, required — the slice-1 FormIR), `formName` (string, optional), `dryRun`/`apply`
* **`create_form_from_template`** *(slice 5, #618)*: Clone a source `.form.txt` into a new target form by applying a `{{Token}}` token map (e.g. `{{FormName}}` → `Form_FormNuevaAuditoria`). Resolves `sourceForm`/`targetForm` via bench-cache first, then `projectRoot`. Defaults to dry-run — returns the post-replacement preview plus the applied/missing token summary; `apply:true` writes the target and routes through the `import_modules` LoadFromText gate, restoring the original target on gate failure. Use `overwrite:true` to replace an existing target. `missingTokenPolicy` accepts `warn-pass-through` (default) or `strict`. Write-gated.
  - Parameters: `sourceForm` (string, required — form name without `.form.txt`), `targetForm` (string, required — target form name), `tokenMap` (object, required — `{ Token: replacement }`), `missingTokenPolicy` (string, optional — `warn-pass-through` | `strict`), `strictMissingTokens` (boolean, optional), `overwrite` (boolean, optional — default `false`), `dryRun`/`apply`
* **`analyze_form_ui`**: Analyze a version-controlled `.form.txt` into an AI-oriented semantic UI report: controls, roles, captions, bindings, events, and warnings. Read-only; Access is not opened.
  - Parameters: `sourcePath`/`path` (string, `.form.txt` source), `outputMode` (optional)
* **`map_form_behavior`** *(#830)*: Merge `analyze_form_ui` output with CodeGraph-VBA evidence so agents can connect controls/events to handlers, call paths, and table effects. Read-only. Two equivalent paths:
  - **Explicit (default contract)**: pass `codegraphEvidence` (array) yourself. The legacy contract — every entry keyed by `handler` + `callPath` (optional `tables`/`effects`) is bucketed onto its matching control by `${controlName}_` prefix (case-insensitive); unmatched entries land in `unmappedEvidence`.
  - **Internal fetch (opt-in, issue #830)**: pass `autoFetchCodeGraph: true` to relax the no-MCP-to-MCP boundary one-way (dysflow → codegraph-vba). The adapter invokes codegraph-vba internally and merges the result with any caller-supplied `codegraphEvidence`. On any invoker failure (no `.codegraph/` index, codegraph-vba CLI missing, parse error), the adapter falls back to the `.form.txt`-declared events alone and appends a warning — never throws.
  - Parameters: `sourcePath`/`path` (string, required), `codegraphEvidence` (array, **optional** since #830), `autoFetchCodeGraph` (boolean, optional, default `false` — opt-in to the internal-fetch path), `outputMode` (optional)
* **`generate_form_design_plan`**: Generate a traceable form UI design plan from a behavior map and proposed operations/reference pattern. Read-only.
  - Parameters: `behaviorMap` (object, required), `plan` (object, optional), `outputMode` (optional)
* **`apply_form_design_plan`** (#813 phase 6): Apply or preview an AI form UI design plan against a version-controlled `.form.txt` through the `applyGuardedFormWrite` seam (single accumulated write, single `import_modules` LoadFromText gate, single rollback on import failure). Defaults to dry-run and returns the would-be-written source plus advisories without writing; `apply:true` writes the source and requires the LoadFromText gate to pass. Source path resolved out-of-band via `sourcePath`/`path` (mirrors `form_add_control`). `plan.formName` is non-empty-checked and matched case-insensitively against the parsed form name; mismatch returns `FORM_UI_PLAN_FORM_MISMATCH` with no write. `note` operations are counted as advisories, never silently dropped; unknown kinds fail closed with `FORM_UI_UNSUPPORTED_OPERATION`. Values are written by the property's type, with the same rule as `form_set_properties`: `set-property` `value`, `move-control` `left`/`top` and `add-control` `properties` accept numeric strings (`{ property: "Width", value: "7500" }` writes `Width =7500`) as well as numbers, and a value that does not fit the type (`"abc"`, a fractional twip) fails with `FORM_PROPERTY_VALUE_INVALID` and its `details`, with no write. Write-gated.
  - Parameters: `plan` (object, required), `sourcePath`/`path` (string, required for `apply:true`), `dryRun`, `apply`, `outputMode`
* **`copy_form_ui_pattern`**: Convert a reference form UI pattern into explicit design-plan intent without erasing target behavior. Read-only preview.
  - Parameters: `behaviorMap` (object, required), `referencePattern` (object, required), `outputMode` (optional)
* **`verify_form_ui`**: Verify an applied form UI contract against the source behavior map and return actionable drift findings. Read-only.
  - Parameters: `sourceContract` (object, required), `appliedContract` (object, required), `outputMode` (optional)
* **`render_form_preview`** (#814, Phase 2 — Perception): Compute a geometric layout from a `.form.txt` and emit a deterministic, byte-stable artifact — SVG (primary, browser-friendly) and an ASCII grid (terminal/agent fallback) — without opening Access. The output shape `{ svg, ascii, viewport, warnings }` is the single primitive the sibling `diff_form_preview` (#817) composes pairs of frames from. Honors role taxonomy (action/input/display/container) for color coding. Read-only and offline — pure renderer, no Access, no COM, no filesystem mutation.
  - Parameters: `sourcePath`/`path` (string, required), `output` (`"svg"` | `"ascii"` | `"both"`, default `"svg"`), `viewportScale` (number, default `0.05`), `outputMode` (optional)
* **`analyze_form_layout`** (#815, Phase 2 — Perception): Run a geometry lint over a single `.form.txt` and report overlap, alignment (visual rows), off-section, tab-order vs visual order, and missing-geometry smells. Pure read-class — parses the `.form.txt` through FormIR, builds a behavior map, and delegates to the pure `lintFormLayout` core service. No Access, no COM, no filesystem mutation. Returns `{ findings, controls, sections }` where every finding carries severity `warning` (informational; never gating). The default `alignmentThresholdTwips` is 50; pass a smaller value to tighten the alignment net. Supply `sectionBounds` + `controlSection` together to enable the off-section check.
  - Parameters: `sourcePath`/`path` (string, required), `alignmentThresholdTwips` (number, optional, default `50`), `sectionBounds` (object, optional), `controlSection` (object, optional), `outputMode` (optional)
* **`diff_form_preview`** (#817, Phase 2 — Perception cont.): Compose a before/after visual diff of two `.form.txt` files. Pure read-class — reads both files through the fileSystem port, parses both through FormIR, and delegates to the pure `diffFormPreview` core service. Returns `{ changes: { added, removed, moved, resized }, warnings, beforeForm, afterForm, svg?, ascii? }` where each `added`/`removed` entry carries a `box` BoundingBox and each `moved`/`resized` entry carries `before` + `after` BoundingBoxes. The SVG frame is the same `render_form_preview` artifact with `data-diff="added|removed|moved|resized|same"` on every control rect and a `<g data-section="removed">` group of dashed-stroke ghost rects for removed controls. The ASCII frame prepends a diff-marker legend (`+` added, `-` removed, `*` moved/resized) and annotates per-cell markers in the grid. `output` selects the payload (`"svg"` | `"ascii"` | `"both"`); the structured envelope is always returned. `epsilon` (twips) loosens the moved/resized classifier. Read-only and offline — no Access, no COM, no filesystem mutation.
* **`verify_form_bindings`** (#818, Phase 2 — Perception cont.): Validate every `ControlSource` + `RowSource` binding in a `.form.txt` against a caller-supplied database schema. Pure read-class — reads the file through the fileSystem port, parses to FormIR, and delegates to the pure `validateBindings` core service. Returns `{ formName, controls, findings[] }` where each finding carries a typed `code` (`FORM_BINDING_MISSING_TABLE` / `FORM_BINDING_MISSING_COLUMN` / `FORM_BINDING_EMPTY` / `FORM_BINDING_SQL_UNPARSEABLE` / `FORM_BINDING_TYPE_MISMATCH`), `severity:"warning"` (informational; never gating), `controlName`, and structured `data` (table, column, binding). The `schema` parameter accepts either a multi-table `Record<tableName, ColumnSchema[]>` aggregate (fan out one `get_schema` per table upstream) or a single-table `get_schema` payload `{schema:[{name,type,nullable}], tableName:"..."}` — the adapter normalizes both. The adapter itself never fetches the schema; the caller owns the upstream `get_schema` calls. Read-only and offline — no Access, no COM, no filesystem mutation, no schema fetch.
  - Parameters: `beforePath`/`before` (string, required unless `projectId`+`beforeName`), `afterPath`/`after` (string, required unless `projectId`+`afterName`), `output` (`"svg"` | `"ascii"` | `"both"`, default `"both"`), `viewportScale` (number, default `0.05`), `ascii` (object, default `{cellWidth:80, cellHeight:24}`), `epsilon` (number, default `0`), `outputMode` (optional)
* **`sync_binary`** (#809, workflow tool): Compose the three existing primitives `verify_code` + `import_modules` + `export_modules` into a single round-trip: `verify -> plan -> execute -> re-verify -> recommend`. Omitting `apply` or sending `apply: false` (the MCP preview; `dryRun` is an output field) populates `plan.toImport` / `plan.toExport` / `plan.skipped` and skips execute; `apply: true` performs the chunked import / export and re-runs `verify_code`. `direction` is `"src-to-binary"` (import), `"binary-to-src"` (export), or `"both"` (default). `scope.actionableOnly: true` (default) excludes nonActionable noise; `scope.includeBothChanged: true` surfaces bothChanged in `plan.skipped` with `reason: "bothChanged_acknowledged"`. `batchSize` (default 10) slices `toImport` / `toExport` before each inner sub-call so a single chunk failure never aborts the whole sync; `onChunkError: "abort"` short-circuits on the first failed chunk. `moduleNames` / `directoryPath` narrow the verify scope (mirrors `import_modules` #807 semantics). Both `mutatesBinary: true` AND `mutatesFilesystem: true` so the dispatch write-gate fires for any direction; `apply: true` requires writes-enabled (MCP_WRITES_DISABLED on the standard write-gate path). Sync never compiles in place — run `compile_binary` afterwards for verified copy-and-backup binary compilation, or `test_vba` to compile and test in a disposable sandbox copy. Returns the full `SyncBinaryResult` envelope: `{ ok, dryRun, preSync, plan: { toImport, toExport, skipped, totalActionable }, execution: { startedAt, finishedAt, durationMs, importResult, exportResult, chunksExecuted } | null, postSync: <verify_summary> | null, recommendation: "no_action" | "import_to_binary" | "export_to_source" | "manual_merge" }`. `returnFullDiff: true` opts in to the full verify_code `diffs` array on `preSync` / `postSync`.
  - Parameters: `direction` (`"src-to-binary"` | `"binary-to-src"` | `"both"`, default `"both"`), `scope` (`{ actionableOnly: bool, includeBothChanged: bool }`, default `{ actionableOnly: true, includeBothChanged: false }`), `moduleNames` (array), `directoryPath` (string), `recursive` (boolean, default true), `includeTests` (boolean, default true), `includeForms` (boolean, default true), `dryRun` (boolean), `apply` (boolean), `batchSize` (1..200, default 10), `onChunkError` (`"continue"` | `"abort"`, default `"continue"`), `parallelChunks` (1..8, default 1), `returnFullDiff` (boolean), `timeoutMs` (number), plus all CTX_PROPS / ACCESS_OVERRIDE / STRICT_CTX surfaces (`projectId`, `contextId`, `accessPath`, `strictContext`, `expectedAccessPath`, etc.)
  - Base-resolved entries (#1890): a module whose `verify_code` entry has `resolvedBy: "base"` is planned exactly like `bothChanged`. It is never put in `plan.toImport` / `plan.toExport` automatically, it counts as `bothChanged`, and the recommendation is `manual_merge`.
  - Such a module always appears in `plan.skipped` with `reason: "baseResolved_unconfirmed"`, its `inferredDirection`, and a `detail` asking to confirm before applying. `acceptBothChanged: true` with a one-way `direction` applies it, like any acknowledged conflict.
* **`form_set_properties`** (#872 F1 — Form UX frictions): Atomically write a map of properties (`{ Left: 100, Top: 200, Width: 4536, Height: 500, Caption: '"Tile 1"' }`) against one named control in a version-controlled `.form.txt`. Collapses N `form_set_property` calls into one IR mutation — the typical full-geometry case (Left+Top+Width+Height) drops from 4 round trips to 1. Each value is written by the property's type (#1868): numeric, toggle, enum and colour properties are raw tokens (`Width: "7400"` writes `Width =7400`), text properties are quoted (`Caption: "7400"` writes `Caption ="7400"`). The MCP schema takes every value as a string, so the property decides the shape: the type table first, then a short list of other raw-token properties (`FontSize`, `ListRows`, `ColumnCount`, ...), then the shape of the value the control already stores. A value that does not fit the type (`Width: "abc"`, a fractional twip), or a numeric-looking string for a property none of those sources can type, throws `FORM_PROPERTY_VALUE_INVALID`; wrap text in double quotes (`'"42"'`) to write it as text. Toggles take `NotDefault` or a number; a bare `true`/`false` is refused because `LoadFromText` cannot parse it. `form_set_property`, the `form_duplicate_control` overrides and the properties of an added control (`form_add_control`, `apply_form_design_plan` `add-control`), and the `apply_form_design_plan` `set-property` value and `move-control` coordinates use the same rule. LayoutCached* keys are silently dropped (#872 F3 — Access IDE serialisation noise; never written, regenerated on next save). All other per-key guards carry over: `Name` is refused (use `form_rename_control`), protected/metadata keys (`Checksum`, `Format`, `PrtDevMode*`) throw `FORM_PROPERTY_PROTECTED`, blob-kind entries refuse scalar replacement with `FORM_PROPERTY_NOT_SCALAR`. The batch is atomic — any per-key throw aborts the whole operation before any IR mutation lands. Refuses unknown controls with `FORM_CONTROL_NOT_FOUND`. Routes through the `applyGuardedFormWrite` seam — defaults to dry-run; `apply:true` writes the source and validates through the `import_modules` LoadFromText gate. Write-gated.
  - Parameters: `sourcePath` (string, required), `controlName` (string, required), `properties` (object, required — `{ key: string|number|boolean, ... }`), `dryRun` (boolean), `apply` (boolean), `outputMode` (optional)
* **`form_duplicate_control`** (#872 F2 — Form UX frictions): Deep-clone an existing control under a new name in a version-controlled `.form.txt`. The source control's type, entries, children, event bindings (`[Event Procedure]`), tab order, GUID, and metadata are copied verbatim — a duplicated control is pre-wired with the source's behaviour. Caller can override any scalar on top via the `overrides` map (`Caption`, `Left`, `Top`, `Width`, `Height`, …). `Name` is always ignored in overrides (identity wins via `newName`); protected/metadata keys throw `FORM_PROPERTY_PROTECTED`; blob-kind entries refuse scalar replacement; LayoutCached* keys are silently dropped (#872 F3). Optional `targetSectionName` pushes the clone into a different section (mirrors `form_add_control`'s section resolution). Refuses unknown source controls (`FORM_DUPLICATE_SOURCE_MISSING`) and name collisions (`FORM_DUPLICATE_CONTROL`) — both before any IR mutation lands. Routes through the `applyGuardedFormWrite` seam — defaults to dry-run; `apply:true` writes the source and validates through the `import_modules` LoadFromText gate. Write-gated.
  - Parameters: `sourcePath` (string, required), `sourceControlName` (string, required), `newName` (string, required), `targetSectionName` (string, optional), `overrides` (object, optional — `{ key: string|number|boolean, ... }`), `dryRun` (boolean), `apply` (boolean), `outputMode` (optional)
* **`form_get_geometry`** (#872 F5 — Form UX frictions): Read-only geometry helper. Returns the `Left`/`Top`/`Width`/`Height` box (twips) of one named control in a version-controlled `.form.txt`, plus the `LayoutCached*` values for symmetry with the source artifact. Refuses unknown controls with `FORM_CONTROL_NOT_FOUND`; refuses missing `sourcePath` with `FORM_SPEC_MISSING`. Pure read-class — never opens Access, never writes to disk. Path resolution mirrors the Phase 2 Perception siblings (`sourcePath`/`path` or `projectId`+`formName`). Stops agents from parsing `.form.txt` by hand — this is the canonical "where is this control on the canvas?" verb.
  - Parameters: `sourcePath`/`path` (string, required unless `projectId`+`formName`), `controlName` (string, required), `formName`/`name` (string, optional, used with `projectId`), `projectId` (string, optional)
* **`form_list_controls`** (#872 F5 — Form UX frictions): Read-only inventory helper. Returns the flat list of every named control in a version-controlled `.form.txt` (optionally scoped to one section via `section`), with each control's name, type, geometry box, and `hasEventBinding` bit (reflects whether the control carries any `OnXxx = [Event Procedure]` entry verbatim). Pure read-class — never opens Access, never writes to disk. Path resolution mirrors the Phase 2 Perception siblings. Stops agents from parsing `.form.txt` by hand — this is the canonical "what controls does this form have?" verb.
  - Parameters: `sourcePath`/`path` (string, required unless `projectId`+`formName`), `section` (string, optional), `formName`/`name` (string, optional, used with `projectId`), `projectId` (string, optional)

## MCP protocol and maintenance

The MCP stdio adapter uses `@modelcontextprotocol/sdk` v1.29.0. Protocol version negotiation, framing, and spec compliance are handled by the SDK.

The server currently derives its default negotiated protocol version from the SDK (`2025-03-26` with this pinned SDK), and the SDK supports up to `2025-11-25`.

Custom behaviors layered on top of the SDK (preserved from the previous hand-rolled adapter):

- Tool handler exceptions are absorbed into `{ isError: true }` results — they never propagate as JSON-RPC `-32603` internal errors.
- Error messages have Windows/UNC/POSIX paths scrubbed before reaching the client.
- A 1 MiB per-line size guard (`SizeLimitTransform`) sits between `process.stdin` and the SDK transport.

### Request cancellation (#1834)

The SDK request signal (`notifications/cancelled`) reaches `McpToolContext.signal`. Evidence: `src/adapters/mcp/stdio.ts`.

- A request already cancelled when its handler would start does not run the tool and starts no I/O.
- Only read SQL is interruptible: `query_execute` with `mode:"read"` and `query_sql`. The signal flows through `AccessQueryService.execute` and `AccessPowerShellRunner.run` to the PowerShell executor, which terminates the PowerShell child it owns. Evidence: `src/core/runner/access-runner.ts`.
- A read cancelled while queued behind the per-database lock still waits for its turn, then returns without spawning PowerShell. Lock waiting itself is not interrupted.
- Cancellation reports `RUNNER_ABORTED`; a timeout still reports `RUNNER_TIMEOUT`. The two are never merged.
- Every other tool, including `query_execute` with `mode:"write"`, is non-cancellable. An active write runs to completion and its real outcome is recorded; cancellation never claims a rollback.
- Cancellation never kills a process by name. Only the PowerShell child spawned by that request is terminated.

### Client request deadline keepalive and abandoned calls (#2027)

Evidence: `src/adapters/mcp/stdio.ts`, `test/adapters/mcp/stdio-client-deadline-2027.test.ts`.

- When the request carries `_meta.progressToken`, every tool except `test_vba` sends a heartbeat `notifications/progress` every 15 s while it runs (`progress` counts from 1, `message` is `"<tool> still running (<n>s elapsed)"`, no `total`). A client that resets its request timeout on progress, as `test_vba` already relies on (#1990), keeps a long `verify_code` or `import_modules` on a large front alive instead of ending in `-32001`. Without a token nothing is sent.
- `DYSFLOW_PROGRESS_HEARTBEAT_MS` sets the cadence in milliseconds; `0` turns the heartbeat off. An invalid value keeps 15 s.
- `test_vba` keeps its own per-test progress and gets no heartbeat.
- When the client cancels, the tool still records its own actual outcome once (`RUNNER_ABORTED` when the cancellation reached the executor, #1834). Only when the handler is still running 3 s after the abort (`DYSFLOW_ABANDONED_RECORD_GRACE_MS`) does the server append a fallback `invocations.jsonl` entry with `outcome: "error"` and `errorCode: "MCP_REQUEST_CANCELLED"`; the tool's real outcome is still recorded when it finishes. The record shape is unchanged.
- A client that neither sends a progress token nor tolerates the tool's duration still receives its result only when the tool finishes; the typed phase-aware timeout is governed by `timeoutMs`.

---

[Next: HTTP API](./http-api.md)


## Synchronization freshness and completion

Unchanged `export_modules` artifacts retain bytes and timestamps. Export
normalization happens in memory before a final equal-byte write check.

Evidence: `scripts/dysflow-vba-manager.ps1` (`Export-VbaModule`) and
`E2E_testing/mcp-e2e-issue-1817-sync.mjs` (real Access timestamp sentinel).

With `sync_binary`, preview first using `apply: false`. On `apply: true`,
`transactional: true` stages a single binary for comparison, all imports and
post-verification. Publishing uses one same-volume rename. Failed or plan-only
batches prevent publication even with `onChunkError: "continue"`. A cancelled
operation, incomplete verification or residual actionable drift also prevents
publication. Empty plans leave the original in place.

The transaction does not cover exported files. A transactional apply with any
planned exports (including mixed plans) returns `INVALID_INPUT` before writing
either side. Separate exports from the transactional import. Before publication,
a changed original digest returns `TRANSACTIONAL_CONFLICT`; re-plan against the
latest binary. This check is not an exclusive lock against external writers.
On `TRANSACTIONAL_COMMIT_FAILED` inspect the retained copy at
`error.details.stagingPath`. A cleanup warning after publication is not a rollback.

For `sync_binary`, `directoryPath` selects modules inside the resolved source root;
it does not change the export destination. Do not combine it with nonempty
`moduleNames`. Selection uses the same module identities as comparison and is
fixed for both verifications and all write batches. `recursive`, `includeTests`
and `includeForms` default to true. Set them to false to omit descendants,
`Test_*.bas`, or form/report layouts and code-behind, respectively.
An empty, unreadable or ambiguous directory selection returns `INVALID_INPUT`
before any writes; it never falls back to the full project.

`sync_binary` compares live source and binary content before its plan and after
apply.

Manual Access and filesystem edits do not require a process restart or
worktree-cache cleanup to refresh that comparison.

The workflow payload's `ok` preserves the post-sync outcome. A processed request
is not proof of parity.

Inspect `postSync` and `recommendation` before reporting
completion.

An unchanged successful repeat has no actionable drift or mutation
chunks.

Evidence: `src/adapters/vba-sync/vba-sync-adapter.ts`,
`src/adapters/vba-sync/sync-binary.ts` and
`test/adapters/vba-sync/issue-1817-sync-freshness.test.ts`.
