# Agent's own anti-patterns + TDD workflow discipline with the user

These are anti-patterns of the AI agent, not of the project's code. The forms-thin-refactor session exhibited all of them and wasted the user's time.

## TDD workflow discipline (the compile/test cycle)

The agent repeatedly tried to run `dysflow.test_vba` BEFORE the binario was compiled, and the failure was hard to debug. Lesson learned.

**Compilation and testing run unattended via `compile_binary` and `test_vba`:**

| Change scope | Who compiles | How |
|---|---|---|
| **No form changes** (`.bas` / `.cls` modules) | **The agent**, unattended | `compile_binary` (`apply:false` then `apply:true`) compiles a disposable copy under the modal watcher and swaps with a pre-compile backup, followed by `test_vba` |
| **Form changes** (`.cls` form behavior, `.form.txt` layout/wiring) | **The agent**, unattended | `compile_binary` + `test_vba` under the `#2051` modal watcher, which dismisses any VBE compile dialog and reports `VBA_COMPILE_ERROR` with module/dialog details |

Hard rules:

- **Never compile the user's `.accdb` in place or ask the human to run `Debug > Compile`.** `compile_vba` remains absent and `import_modules` / `import_all` never compile in place. Always use `compile_binary` (verified temporary copy + backup) and `test_vba` (sandbox copy under the modal watcher).
- **Fix `VBA_COMPILE_ERROR` unattended.** Read `error.details.firstError.module` and `error.details.dialog`, repair the source in `src/`, re-import with `import_modules`, and rerun `compile_binary` / `test_vba`.
- **On a compile error, do not guess — follow the compile-error protocol** in `helper-naming.md`.

## Agent anti-patterns

- **Asking the user to compile manually in Access before running `test_vba`.** Run `compile_binary` and `test_vba` unattended; the modal watcher captures VBE compile dialogs without hanging COM.
- **Calling removed `compile_vba` or passing `compile:true` to `import_modules`.** `compile_vba` does not exist; use `compile_binary` (`apply:false` then `apply:true`).
- **Blaming the user's environment for the agent's own mistakes.** When a compile error appears, the first reaction must be "I made a mistake; let me check my changes first" — NOT "your binario is broken" or "you have legacy ambiguity". Only after exhausting your own changes consider the environment.
- **Inventing public function names without checking what exists.** Run the collision audit (`helper-naming.md`) or use the per-module prefix and the problem disappears.
- **Editing `.form.txt` `CodeBehindForm` blocks.** Dysflow overwrites them from the `.cls` on every import. Edit the `.cls`; the `.form.txt` block is futile.
- **Refusing to revert and start over.** When a sub-agent's work is partially wrong, it is usually faster to `git checkout` the affected files, `git stash` the salvageable work, and redo inline. Do not let sunk-cost fallacy keep you editing the wrong file.
- **Marking todos "completed" before verification.** A todo is "completed" only when (a) the diff matches the plan, (b) `compile_binary` succeeded unattended, (c) `dysflow.test_vba` is green, (d) the commit exists. Anything less is "in progress" or "blocked".
- **Delivering prose without verifiable artifacts.** Every "done" claim MUST include: file paths (absolute or repo-relative), diff stat, test count, and the Dysflow import response. "I've applied the change" without these is unverifiable; the user has to re-do your audit.
- **Writing code against assumed schema/entity/control/method shapes.** Never invent entity properties, call non-existent methods, reference unverified form controls, or write SQL against unchecked tables. See `preflight-audit.md` — the 4 audits are mandatory before any code.
