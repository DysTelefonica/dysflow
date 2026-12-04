# Install and verify Dysflow

Dysflow runs locally on Windows and exposes Microsoft Access automation through an MCP server.

Install the CLI, wire one or more supported agents, restart the client, and verify the live adapter with the read-only `get_capabilities` MCP tool.

For the complete command and tool reference, see the
[Dysflow README](../README.md). To extend an agent integration, see the
[plugin author guide](./PLUGIN-AUTHORS.md).

## Prerequisites

| Requirement | Supported value |
| --- | --- |
| Operating system | Windows |
| Node.js | 26 |
| Microsoft Access | Required for Access/VBA operations, but not for installation |
| Git and pnpm | Required only when building from source |

## Install a published release

Install the CLI from the signed asset on the [current GitHub release](https://github.com/DysTelefonica/dysflow/releases/latest).

The root package is private and is not a public npm installation channel.

The Pi package `@aroman22/dysflow-pi` ships inside the release archive and is activated only through the Dysflow command below so ownership remains explicit.

Then let Dysflow install its managed runtime and MCP integration:

```powershell
dysflow install --agents claude --no-tui
```

`--agents` accepts a comma-separated list:

```powershell
dysflow install --agents codex,opencode,claude,pi --no-tui
```

Use `--agent-all` instead when every supported integration should be installed.
Omit `--no-tui` to complete the same selection interactively.

### Dependency installation and recovery

The installer prepares a fresh app and production dependencies before replacing
the installed app. A dependency failure keeps the previous app and install-state
record unchanged. Fix the reported dependency error, then retry `dysflow install`
or `dysflow update`; do not repair the managed `node_modules` by hand.

Both dependency installs explicitly select a hoisted linker and the lockfile's
peer settings, rather than inheriting pnpm defaults. The runtime enables peer
installation; the Pi facade disables it because Pi supplies its peers.
For pnpm 12, the installer derives a staged workspace configuration from the
package's existing override pins; a supplied workspace configuration is preserved.
The facade has a separate workspace so the runtime's overrides cannot leak into it.
See `src/cli/commands/install/extractor.ts` for the shared install/update path.

> The canonical option is `--agents` (plural), and the Claude identifier is
> `claude`. `--agent claude-code` is not a supported installer form.

## Build and install from source

Use this route for Dysflow development:

```powershell
git clone https://github.com/DysTelefonica/dysflow.git
cd dysflow
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm install --global .
dysflow install --agents codex,opencode,claude,pi --no-tui
```

Do not leave an agent wired to a development checkout or `test-runtime`.
Before returning to normal work, install an official release or run
`dysflow update`, then verify the active runtime again.

## Where agent wiring is stored

The installer preserves unrelated configuration and adds the `dysflow` MCP
server to the selected clients.

| Agent identifier | Configuration destination |
| --- | --- |
| `codex` | `~/.codex/config.toml` |
| `opencode` | `~/.config/opencode/opencode.json` |
| `claude` | `~/.claude/settings.json`, or the Claude Desktop config when that file is absent |
| `pi` | `<pi-agent-dir>/mcp.json` and `<pi-agent-dir>/settings.json`, where `<pi-agent-dir>` defaults to `~/.pi/agent` |

Restart the selected client after installation so it reloads the MCP configuration.

### Environment variables

| Variable | Effect |
| --- | --- |
| `PI_CODING_AGENT_DIR` | Selects the Pi agent directory that owns every Pi-managed artifact: MCP configuration, settings, skills, and the harness pointer. Set and non-blank, its absolute resolution wins; otherwise `~/.pi/agent` applies. |
| `DYSFLOW_SKIP_GENTLE_SHELL` | Set to `1` or `true` to keep `install`, `update`, and `uninstall` off the gentle-shell Pi profile. Without it, an existing gentle-shell agent directory is reconciled next to the selected Pi profile; see [Pi agent directory selection](./pi-native-integration.md#agent-directory-selection). |
| `DYSFLOW_CHANNEL` | Selects the update channel when `--channel` is absent. See [installation channels](./installation-channels.md). |

Export `PI_CODING_AGENT_DIR` for `dysflow install`, `dysflow update`, `dysflow uninstall`, and `dysflow doctor` alike, so every command reconciles the same Pi profile.

An explicit `PI_CODING_AGENT_DIR` selects exactly that profile; gentle-shell discovery applies only when it is unset.

`dysflow uninstall` removes Dysflow-owned wiring from every additional profile `install` recorded and reports unowned references it leaves in place.

Pi users should follow the [Pi-native integration guide](./pi-native-integration.md); that page is the single source for Pi reconciliation, rendering, update, and uninstall behavior.

## Verify the installation

First verify the CLI and local environment:

```powershell
dysflow --version
dysflow doctor
```

Then open a fresh agent session and invoke the MCP tool:

```text
bootstrap({})
schema({view:"index"})
get_capabilities({view:"full"})
```

Confirm that the response reports:

- the expected `adapterVersion`;
- the expected callable/advertised tools in `toolInventory`;
- `writesProcess.enabled` and the per-project write posture you intended; and
- a healthy `projectConfig.status` and `projectConfig.writeReady` for a configured Access project.

The default compact capability view omits project diagnostics. Use the explicit full view above when checking readiness; process write gates alone do not prove that project paths are usable.

`get_capabilities` is an MCP tool, not a CLI subcommand. Do not run
`dysflow get_capabilities` in a terminal.

For OpenCode, the client-side connection can also be inspected with:

```powershell
opencode mcp list
```

## Configure an Access project

Agent installation and project configuration are separate. A working project
owns a `.dysflow/project.json` that identifies its frontend Access database and,
for split applications, its backend:

```powershell
dysflow setup --write-project --project-id my-project `
  --access-path C:\work\my-project\frontend.accdb `
  --backend-path C:\work\my-project\backend.accdb
dysflow doctor
```

Keep secrets in environment variables, not in the committed project file.

### PostgreSQL compatibility lint

For an Access project with PostgreSQL-linked tables, add
`"profile": "postgres"` under `capabilities.lint` in
`.dysflow/project.json`. Merge it into the existing configuration:

```json
{
  "capabilities": {
    "lint": { "profile": "postgres" }
  }
}
```

Run [`lint_module`](api/mcp-tools.md#lint_module) on a module or
[`lint_form_code`](api/mcp-tools.md#4-gui--forms) on a form or report.

The profile adds warnings without changing existing lint rules. Omit
`profile` to leave the lint output unchanged.

| Rule | Reports |
|---|---|
| PG001 | `Max + 1` ID generation outside `AltaConID` |
| PG002 | Access wildcards in SQL `LIKE` patterns |
| PG003 | Access date literals or dates interpolated into SQL |
| PG004 | `Now()`, `Date()`, or `Time()` inside SQL |
| PG005 | Direct recordset field assignment to a Boolean without `Nz` |
| PG006 | An editing DAO recordset opened without `dbSeeChanges` |
| PG007 | Reads from `MSysObjects` |
| PG008 | Concatenated text in a SQL write that may exceed 255 characters |
| PG009 | Interpolation in an `ALIKE` pattern without a call to the escape helper |
| PG010 | A recordset fill guarded by `IsNull(v)` without `IsEmpty(v)` or `Nz` |
| PG011 | A `Variant` written straight to a required Yes/No field without `Nz(v, 0)` |

The default helper for PG009 is `SqlAlikeContiene`. Set
`capabilities.lint.alikeEscapeHelper` to a different VBA function name if
your project uses one. Fixed `ALIKE` pattern literals are not flagged.

PG011 needs the backend schema. Pass `backendSchema` to `lint_module` or
`lint_form_code` as `{ "Table": [{ "name", "type", "nullable" }] }` (the
`get_schema` shape; a Yes/No column has type `Boolean` and `nullable: false`).
Without it the result lists PG011 under `skippedRules` with a reason. A rule
that was skipped has not passed. PG010 and PG011 do not run unless the
`postgres` profile is on. Both suggest `access-alta-con-id`.

This is a source-only check. It does not execute SQL, read the database, or
rewrite code. The schema comes from the caller.

#### Stored SQL lint

Some applications keep SQL in a backend table column. Declare those columns
at the top level of `.dysflow/project.json`:

```json
{
  "stored_sql": [
    {
      "backend": "AGEDYS_DATOS",
      "table": "TbConsultasDetalle",
      "columns": ["SQLConsulta", "SQLSimple"],
      "key": "IDConsulta"
    }
  ]
}
```

`backend` is the file name of the configured `backendPath` without its
extension. `key` is optional; without it a finding names the row position.

Run `lint_module({ storedSql: true })`. It reads the rows with a read-only
`SELECT` and applies PG002, PG003, PG004, and PG007 to each column, plus two
rules that exist only for stored SQL:

| Rule | Reports |
|---|---|
| PGS01 | An Access function such as `Format`, `Year`, `CDbl`, or `IIf` |
| PGS02 | A Yes/No comparison with `True`, `False`, `Yes`, `No`, or `-1` |

Each warning names the table, row key, column, rule, and the literal
fragment. The report lists entries it skipped, such as a backend that is not
the project backend. Without `stored_sql` the tool lints nothing and says so.
It never executes the stored queries or writes to the backend, and the report
holds no credentials. Access resolves part of what these rules flag, so
confirm a warning with the application's own tests.

It can miss SQL assembled across procedures. Check findings against the actual
execution path before changing a query.

### Select the advertised MCP tool surface

The stdio server advertises the 71-tool core surface by default. It includes bootstrap,
recovery, test, source-sync, read-only SQL/form inspection, and the guarded `query_execute` entry point.

Write-capable SQL and form specialists remain callable by name and discoverable with
`schema({ view: "index" })`; they stay hidden from core `tools/list`.

Opt in to the complete surface per project:

```json
{
  "mcp": { "toolSurface": "full" }
}
```

Or override it for one process with `dysflow mcp --tool-surface full`. The CLI flag takes
precedence over project configuration.

The only accepted values are `"core"` and `"full"`. An invalid project value fails with
`CONFIG_UNKNOWN_TOOL_SURFACE` instead of silently falling back.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Agent cannot see Dysflow tools | Restart the client and inspect its MCP configuration destination above. |
| Reported version is stale | Compare `dysflow --version` with `bootstrap({}).adapterVersion`, then run `dysflow update`. |
| OpenCode points at a checkout or `test-runtime` | Re-run `dysflow install --agents opencode --no-tui`. |
| Project diagnostics fail | Run `dysflow doctor` from the project root and repair `.dysflow/project.json`; do not bypass its path or write guards. |
