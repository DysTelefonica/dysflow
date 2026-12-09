# `test_vba`

> **Phase**: tests  ·  **Access**: conditional-write  ·  **Status**: preferred (_meta["dysflow/workflow"].status)

## What it does

Execute the validated VBA test manifest on a temporary copy of the frontend.

## When to use

- Run a RED test right after importing it, with no compile. It counts only when it fails on the expected assertion.
- Run the GREEN test unattended after compiling the imported implementation with `compile_binary` (`apply:false` then `apply:true`) (HR-1 of `dysflow-arnes`). `humanCompilePending` only adds a `humanCompileReminder`; it never refuses this call.

## Sandbox copy

The runner copies the `.accdb` to `%TEMP%\dysflow-test-sandbox-<guid>\` and opens the copy (`Get-TestSandboxPath`, issue #1013). Paths relative to the `.accdb`, such as `src\` and `tests\`, do not exist during the run. Before any test runs, the runner compiles the copy; when it does not compile the result is `VBA_COMPILE_ERROR` and no test runs (#1911). `run_vba` opens the real binary and never compiles. Details: `../../references/test-runs.md`.

## Required flags

- `testsPath`

## All input properties (live `inputSchema.properties` keys)

    - `projectId`
    - `contextId`
    - `accessPath`
    - `backendPath`
    - `destinationRoot`
    - `projectRoot`
    - `strictContext`
    - `expectedAccessPath`
    - `expectedProjectRoot`
    - `expectedDestinationRoot`
    - `proceduresJson`
    - `filter`
    - `testsPath`
    - `apply`
    - `diff`
    - `implements_check`
    - `confirmedRequiresConfirmation`
    - `detach`
    - `stallTimeoutMs`
    - `timeoutMs`
    - `cwd`
    - `projectChoiceReason`
    - `recoveryToken`


## Optional flags (most common)

- `apply`
- `testsPath`
- `proceduresJson`
- `filter` — one parameter, two shapes (#1442, #1833). A string (`"smoke"` or `"smoke|regression"`) matches name, procedure or tags by case-insensitive substring; an object `{ "tag": "issue-82" }` matches tags only. The live schema advertises both as `anyOf`, and `describe_tool` reports `type: "union"`.
- `timeoutMs`
- `detach` — with `apply:true`, start the run in its own process and return `{ operationId, testsPlanned, status: "running" }` at once (#1993). Read it with `get_test_run`. Without `apply:true` it stays a plan with `willDetach: true`.
- `stallTimeoutMs` — stop the sandbox Access and return `VBA_TEST_STALLED` when no test finishes for this many milliseconds and no dialog is open (#2051, #2046). Omitted: defaults to the effective per-test timeout (project `timeoutMs`, starting after sandbox copy and compile finish). Blocking dialogs are always reported.

## Call shape

```json
{
  "tool": "test_vba",
  "arguments": {
    "apply": false
  }
}
```

A long run, detached (#1993): start it, keep working, then fetch the result.

```json
{
  "tool": "test_vba",
  "arguments": {
    "testsPath": "tests/tests.vba.json",
    "apply": true,
    "detach": true
  }
}
```

It returns `{ "mode": "apply", "detached": true, "operationId": "<id>", "status": "running", "testsPlanned": 12, "fetchWith": { "tool": "get_test_run", "operationId": "<id>" } }`. While that run holds the database, another detached run or a synchronous apply on it gets `TEST_RUN_ALREADY_ACTIVE` with `error.details.activeOperationId`.

## Result shape (always schemaVersion: "dysflow.result/v1")

```json
{
  "ok": true,
  "schemaVersion": "dysflow.result/v1",
  "isError": false,
  "...": "see describe_tool({name:'test_vba'}) for the live result contract"
}
```
On failure, `env.error.code` is one of the codes below; `error.remediation` and `error.toolName` are also present.

## Common errors

| Code | Description | Fix |
|---|---|---|
| `DESTINATION_ROOT_NOT_FOUND` | destinationRoot missing or unconfigured. | see `references/error-codes.md` |
| `OUTSIDE_PROJECT_ROOT` | Operation target outside configured project root. | see `references/error-codes.md` |
| `WRITE_LOCKED_BY_RUNNING_OP` | A concurrent dysflow operation holds the write lock. | see `references/error-codes.md` |
| `CAPABILITIES_DISALLOW_WRITE` | Project capabilities.allowWrites is false. | see `references/error-codes.md` |
| `PROJECT_ID_MISMATCH` | Caller-supplied projectId does not match the configured id. | see `references/error-codes.md` |
| `MCP_WRITES_DISABLED` | Process-level writes are disabled. | see `references/error-codes.md` |
| `MCP_INPUT_INVALID` | Input does not satisfy the tool's schema. | see `references/error-codes.md` |
| `TEST_RUN_ALREADY_ACTIVE` | A detached run already drives this database. | see `references/error-codes.md` |
| `TEST_RUN_SPAWN_FAILED` | The detached runner did not start; nothing ran. | see `references/error-codes.md` |
| `VBA_RUNTIME_ERROR_DIALOG` | An unhandled runtime error opened the Debug/End dialog; End was pressed (#2051). | see `references/error-codes.md` |
| `VBA_MODAL_BLOCKED` | A MsgBox or other modal blocked a test; the sandbox Access was stopped (#2051). | see `references/error-codes.md` |
| `VBA_TEST_STALLED` | No test finished within `stallTimeoutMs` (#2051). | see `references/error-codes.md` |


## Cross-reference

- Canonical contract: `../../SKILL.md` section 3 Decision Gates and section 4 Execution Steps.
- Full error taxonomy: `../../references/error-codes.md` (relative to the skill bundle).
- Write-flag semantics: `../write-flags-matrix.md`.
- Anti-patterns: `../anti-patterns.md`.
- Detached runs: `../../references/test-runs.md` and `get-test-run.md`.
- Live schema: `schema({view:"full"})` or `describe_tool({name:'test_vba'})`.

## TODO before production use

Replace these placeholders with values from your worktree (HR-10, HR-11):

- `projectId`: TODO -- your resolved `<project-id>` (or the human-selected entry on ambiguity via `resolve_project({outcome:"ambiguous"})`).
- `cwd`: TODO -- worktree root, or omit for the startup worktree.
- `accessPath` / `backendPath`: TODO -- only if resolving a non-default frontend/backend.
- `apply`: TODO -- `false` to plan, `true` to commit (default plans in `safe-by-default`).
- `filter` (string OR `{ tag }` object): TODO -- a string for name/procedure/tag substring match, or `{ "tag": "..." }` for tags only. There is no separate `testFilter` input.
- For `query_execute`: `mode` is REQUIRED (`read` or `write`, never omitted).
- For confirmation flags: `implements_check` + `confirmedRequiresConfirmation:true` paired (NEVER legacy `dryRun:true` / `options.confirm:true` / `confirmPid:N` -- HR-9, migration map in `dysflow-usage` section 6).
- Other tool-specific runtime values per `describe_tool({name:'test_vba'})`.

The live `inputSchema.properties` (read once per session via `describe_tool`) is authoritative. This file is a scaffold, not a frozen contract.
