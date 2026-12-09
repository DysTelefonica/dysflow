# `compile_binary`

> **Phase**: tests  ·  **Access**: conditional-write  ·  **Status**: preferred (_meta["dysflow/workflow"].status)

## What it does

Compile the configured Access binary safely through a verified temporary copy under the #2051 modal watcher, writing a pre-compile backup before replacing the original (#2053).

## When to use

- Compile the delivered `.accdb` binary unattended after `import_modules` (for example before `run_vba` or before handing off a compiled frontend) without opening the user's `.accdb` in place.

## Required flags

- *(none — `apply` defaults to plan mode; pass `apply: true` to execute)*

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
    - `apply`
    - `diff`
    - `implements_check`
    - `confirmedRequiresConfirmation`
    - `timeoutMs`
    - `cwd`
    - `projectChoiceReason`
    - `recoveryToken`

## Optional flags (most common)

- `cwd`
- `apply`
- `timeoutMs`

## Pre-flight checks

The configured `.accdb` must not be held exclusively by another process (`ACCESS_DATABASE_LOCKED`). In plan mode (`apply` omitted or `false`), Dysflow opens only a disposable `%TEMP%` copy and writes nothing.

## Call shape

```json
{
  "tool": "compile_binary",
  "arguments": {
    "cwd": "C:/Projects/MyAccessApp",
    "apply": false
  }
}
```

```json
{
  "tool": "compile_binary",
  "arguments": {
    "cwd": "C:/Projects/MyAccessApp",
    "apply": true
  }
}
```

## Result shape (always schemaVersion: "dysflow.result/v1")

Plan (`apply: false` or omitted):

```json
{
  "dryRun": true,
  "willExecute": false,
  "targetPath": "C:\\Projects\\MyAccessApp\\MyAccessApp.accdb",
  "backupPath": "C:\\Projects\\MyAccessApp\\MyAccessApp.pre-compile-20261208-103000000.accdb",
  "currentlyCompiled": false
}
```

Apply (`apply: true`):

```json
{
  "dryRun": false,
  "compiled": true,
  "verified": true,
  "targetPath": "C:\\Projects\\MyAccessApp\\MyAccessApp.accdb",
  "backupPath": "C:\\Projects\\MyAccessApp\\MyAccessApp.pre-compile-20261208-103000000.accdb"
}
```

## Typed errors

- `ACCESS_DATABASE_LOCKED` — another live process holds the `.accdb` open; refused before any copy or backup is written.
- `BINARY_REPLACE_LOCKED` — the temporary copy compiled cleanly, but an exclusive external lock blocked the final swap across bounded retries; the original `.accdb` is preserved (`details.originalUntouched`) and unneeded backup/staging files are cleaned up.
- `VBA_COMPILE_ERROR` — the temporary copy failed to compile (`details.firstError.module` / `line` and `details.dialog` when a VBE compile dialog was dismissed by the watcher); the original `.accdb` is untouched.
- `MCP_WRITES_DISABLED` — `apply: true` was called while project or session writes are disabled.
