---
name: dysflow-usage
description: "Trigger: MUST-LOAD consult before any dysflow MCP call, unattended compile_binary / test_vba run (never ask the human to compile), error reading or flag choice when the cwd contains .dysflow/project.json, *.accdb, *.bas, *.cls, *.form.txt or tests/*.json. Tool names, flags, error codes, context rules and response shapes for dysflow >= 4.8. Rules live in dysflow-arnes."
license: Apache-2.0
metadata:
  author: "Andrés Román"
  version: "3.1.0"
  status: active
  last_verified: "2026-12-08"
  last_dysflow_version: "4.8.11"
  requires: "dysflow MCP >= 4.4"
  managed_by: "`dysflow install` / `dysflow update` ship this skill with the runtime; this user-owned mirror is the read-side surface and stays here for offline reference."
  scope:
    in_scope: "tool names, parameters, flags, defaults, error codes, context resolution, response envelope facts"
    out_of_scope: "the rules an agent must follow (dysflow-arnes); workflow loops (vba-workflow, vba-run-tests, access-vba-tdd-*); CodeGraph (codegraph-usage)"
  changelog: "CHANGELOG.md (in this skill directory)"
---

# dysflow — consultation source

## Recipes

Copy the call, then fill the `<...>` values. Pass `cwd`, the worktree root, to every tool whose schema takes it.

| Action | Call |
| --- | --- |
| Bootstrap the session | `bootstrap({cwd})`, then `schema({view:"index"})` |
| Check source against binary | `verify_code({cwd})`; decide on `actionableOk`, `bulkImportable`, `bulkExportable` |
| Plan an import of changed modules | `import_modules({cwd, moduleNames:["<Module>"], apply:false})`; then the same call with `apply:true`, adding `acknowledgeCodeBehindWins:true` when `wouldRefuse` names `FORM_CODE_BEHIND_DIVERGES` (a form edited only in its `.cls`) |
| Compile the binary safely (copy + backup) | `compile_binary({cwd, apply:false})`, then `compile_binary({cwd, apply:true})` |
| Export a module into the project source | `export_modules({cwd, moduleNames:["<Module>"], destinationRoot:"<worktree>/src", mutateBinary:false, apply:true})` |
| Export a module to a folder outside the project | `export_modules({cwd, moduleNames:["<Module>"], exportPath:"<folder>", mutateBinary:false, apply:true})` |
| Validate a test manifest | `validate_manifest({cwd, testsPath:"tests/tests.vba.json"})` |
| Run the tests | `test_vba({cwd, testsPath:"tests/tests.vba.json"})` |
| Run a long test plan without blocking | `test_vba({cwd, testsPath:"tests/tests.vba.json", apply:true, detach:true})`; keep working, then `get_test_run({cwd, operationId:"<id>", wait:45})` until `status` is not `running` |
| Lint a module or form before import | `lint_module({cwd, module:"<Module>"})`; for forms, `lint_form_code({cwd, moduleNames:["<Form_Name>"]})` |
| Inspect a form read-only | `analyze_form_ui({cwd, sourcePath:"<worktree>/src/forms/<Form_Name>.form.txt"})` |
| Regenerate the schema diagram | `generate_erd({cwd})` |
| Find the references to a symbol | `find_references({cwd, symbol:"<Name>", scope:"source"})` |
| List and clean one stuck Access operation | `list_access_operations({})`, then `cleanup_access_operation({cwd, operationId:"<id>", accessPath:"<worktree>/<frontend>.accdb"})` |
| Clean orphaned Access processes | `access_force_cleanup_orphaned({cwd})` lists them; after the human approves a listed `pid`, call `access_force_cleanup_orphaned({cwd, pid:<pid>, implements_check:"orphans_msaccess", confirmedRequiresConfirmation:true})` |

The parameter names above are checked against the live tool schemas by `test/docs/dysflow-usage-recipes-1871.test.ts`.

## Scope

**Load this skill before a dysflow call** when the cwd holds `.dysflow/project.json`
or Access, VBA, form or test artifacts. It answers *what the runtime accepts*.
It does not say *what you must do*: the rules are in `dysflow-arnes`, which
loads after this skill.

The runtime is authoritative. Route with `bootstrap({})`, then
`schema({ view: "index" })`, then `describe_tool({ name, sections: ["parameters"] })`
for the one tool you will call. Expand `get_capabilities` only for the fields the
next step needs.

## First calls

`get_capabilities` is never the first call: start with `bootstrap({})`, then the schema index.

| Step | Call | Use it for |
|---|---|---|
| 1 | `bootstrap({})` | identity, write gates, advertised surface, workflow routing, `humanCompilePending` (an informational persistence indicator, never a block) |
| 2 | `schema({ view: "index", phase, toolName })` | every callable tool, `advertised` flag, phases |
| 3 | `describe_tool({ name, sections })` | parameters and result contract of one tool |
| 4 | `get_capabilities({ view: "compact" \| "full", include })` | per-tool commit flags, `effectiveDryRunDefault`, `projectConfig` |

Details and every field: `references/bootstrap-and-capabilities.md`.

## Where each question is answered

| Question | Read |
|---|---|
| Which flag commits a write, and what a rejected flag means | `references/commit-flags.md`, `assets/write-flags-matrix.md` |
| Which project a call uses (cwd, session, startup) | `references/context-resolution.md` |
| Which parameters each tool needs from the caller | `references/context-resolution.md` (matrix), `describe_tool` |
| Multi-worktree targets, `destinationRoot`, legacy config | `references/worktrees-and-destinations.md` |
| Write policy `developer` vs `safe-by-default` | `references/write-policy.md` |
| Response envelope and `structuredContent` | `references/transport-and-envelopes.md` |
| `verify_code` fields and the committed ERD | `references/schema-and-verify.md` |
| Form UI tools and source and binary sync | `references/form-ui-and-sync.md` |
| Import order, retries, saves and exit codes; `Tag` values | `references/form-ui-and-sync.md` |
| Facts to confirm before a call | `references/call-checks.md` |
| What `test_vba` opens, detached runs, and what `humanCompilePending` means | `references/test-runs.md` |
| A typed error code | `references/error-codes.md` |
| Functionality-by-functionality friction | `references/agent-friction-map.md` |
| Footguns with a canonical example | `assets/anti-patterns.md` |

## Form UI tools

Form tools read and write `.form.txt` through FormIR. Perceive: `analyze_form_ui`, `analyze_form_layout`, `render_form_preview`, `map_form_behavior`. Plan: `generate_form_design_plan`, `copy_form_ui_pattern`. Act: `apply_form_design_plan`, `form_align_controls`, `form_distribute_controls`. Verify: `verify_form_ui`, `verify_form_bindings`, `diff_form_preview`. The phase table and write behavior are in `references/form-ui-and-sync.md`.

## Examples

`assets/examples/` is the canonical per-tool index: one Markdown file per advertised tool with the JSON call, the result fields worth reading, and the typed errors it can return.
`assets/example-hashes.json` tracks the bytes of every example. Verify a file
against the live runtime with `assets/scripts/verify-examples-vs-runtime.ps1`.

## Response envelope in one line

Every response carries `schemaVersion: "dysflow.result/v1"`. A failure carries
`isError: true` and `error.code`. `structuredContent` holds the complete payload;
`content[0].text` may hold a bounded summary. The full contract is in
`references/transport-and-envelopes.md`.

## Context in one line

Pass `cwd`, the worktree root, on every call. Without it a call falls back to
the MCP startup cwd. `references/context-resolution.md` lists the order and the
parameters each tool still requires.

## Cross-reference

- **Rules:** `dysflow-arnes` (loaded after this skill).
- **Anti-patterns with examples:** `assets/anti-patterns.md`
- **Write-flag matrix:** `assets/write-flags-matrix.md`
- **Error codes:** `references/error-codes.md`
- **Verification script:** `assets/scripts/verify-examples-vs-runtime.ps1`
- **Retired:** `dysflow-protocol` (its rules are in `dysflow-arnes`, its facts here).
