import { ALIAS_TOOL_NAME_LIST, type AliasToolName } from "./alias-tools.js";
import { type GeneratedDispatchToolName, MCP_TOOL_ROUTES } from "./dispatch-routes.js";
import type { DysflowMcpToolName } from "./mcp-tool-registry.js";
import type { ModernDysflowMcpToolName } from "./modern-tool-registry.js";

export type McpToolAccess = "read-only" | "read-write" | "conditional-write";
export type McpToolWriteGate = "none" | "conditional";

export type McpToolContract = {
  access: McpToolAccess;
  writeGate: McpToolWriteGate;
  dryRunDefault?: boolean;
  summary: string;
};

type ContractToolName = DysflowMcpToolName | ModernDysflowMcpToolName;

function contractFromGeneratedRoute(name: GeneratedDispatchToolName): McpToolContract {
  const route = MCP_TOOL_ROUTES[name];
  if (route.kind === "query-read") {
    return { access: "read-only", writeGate: "none", summary: "Read-only MCP contract." };
  }
  if (route.kind === "query-maintenance" && route.queryMode === "read") {
    return { access: "read-only", writeGate: "none", summary: "Read-only MCP contract." };
  }
  if (route.kind === "vba-sync" && !route.mutatesBinary && !route.mutatesFilesystem) {
    return { access: "read-only", writeGate: "none", summary: "Read-only MCP contract." };
  }
  // Every write-class dispatch route defaults to plan mode (`dryRun: true`).
  // The dispatcher path honors that default — `resolveIsDryRun` for query
  // aliases, `buildMaintenanceRequest` for query-maintenance, and
  // `VbaModulesAdapter.execute`'s `params.dryRun !== false` rule for vba-sync.
  // vba-sync tools are NOT an exception: they default to dry-run just like the
  // rest, and the snapshot surface must agree with AGENTS.md and the CHANGELOG
  // v1.14 promise of "standardized dryRun defaults".
  return {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Write-capable MCP contract; write execution is write-gated.",
  };
}

const generatedContracts = {
  ...Object.fromEntries(
    (Object.keys(MCP_TOOL_ROUTES) as GeneratedDispatchToolName[]).map((name) => [
      name,
      contractFromGeneratedRoute(name),
    ]),
  ),
  // `test_vba` uses an opt-in whitelist gated by `procedureStrictMode`
  // (issue #1833): only a project declaring
  // `capabilities.procedures.strictMode: true` enforces a non-empty
  // `allowedProcedures` list, atomically, with `error.allowedProcedures` +
  // `error.remediation`. The dispatcher route stays `mutatesBinary: false` so
  // the tool remains conditional-write.
  test_vba: {
    access: "conditional-write",
    writeGate: "conditional",
    summary:
      "Conditional-write MCP contract; the procedure gate is default-allow. allowedProcedures is enforced only when procedureStrictMode is true (the project declares capabilities.procedures.strictMode); when it is false or unresolved, list membership restricts nothing and the write gate alone decides. Under strict mode a non-empty list must contain every planned procedure, and a missing or empty list imposes no restriction. Plan mode (apply:false) remains non-executing.",
  },
  verify_code: {
    access: "read-only",
    writeGate: "none",
    summary:
      "Read-only source/binary drift contract. The default response is compact and actionable; pass diagnostic:true to include full noise arrays, classifications, and snippets.",
  },
  sync_binary: {
    ...contractFromGeneratedRoute("sync_binary"),
    summary: "Source/binary sync.",
  },
  compile_binary: {
    ...contractFromGeneratedRoute("compile_binary"),
    summary:
      "Opt-in plan-first binary compilation through a verified temporary copy under the modal watcher, with a pre-compile backup before replacement.",
  },
} as Record<GeneratedDispatchToolName, McpToolContract>;

const aliasContracts: Record<AliasToolName, McpToolContract> = {
  list_access_operations: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  cleanup_access_operation: {
    access: "conditional-write",
    writeGate: "conditional",
    summary:
      "Conditional-write MCP contract; cleanup is read-only without force and write-gated when force can kill a process.",
  },
  run_vba: {
    access: "conditional-write",
    writeGate: "conditional",
    summary:
      "Conditional-write MCP contract; execution is write-gated and the procedure gate is default-allow. allowedProcedures is enforced only when procedureStrictMode is true (the project declares capabilities.procedures.strictMode); when it is false or unresolved, list membership restricts nothing. Under strict mode a procedure outside the list refuses with MCP_PROCEDURE_NOT_ALLOWED and a missing or empty list refuses with MCP_ALLOWLIST_NOT_CONFIGURED. apply:false plans without executing.",
  },
  query_sql: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  exec_sql: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Write-capable MCP contract; write execution is write-gated.",
  },
  run_script: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Atomic apply; preview is non-mutating with statementCount.",
  },
  create_table: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Write-capable MCP contract; write execution is write-gated.",
  },
  drop_table: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Write-capable MCP contract; write execution is write-gated.",
  },
  seed_fixture: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Write-capable MCP contract; write execution is write-gated.",
  },
  teardown_fixture: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Write-capable MCP contract; write execution is write-gated.",
  },
};

const modernContracts: Record<ModernDysflowMcpToolName, McpToolContract> = {
  query_execute: {
    access: "read-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "Read/write MCP contract; write mode is write-gated and honors dryRun/apply.",
  },
  doctor: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // #777 (Opción A cont.) — `list_access_operations` and
  // `cleanup_access_operation` were REMOVED from this group; they
  // are pre-existing aliases in `aliasContracts` (alias-tools.ts).
  access_force_cleanup_orphaned: {
    access: "conditional-write",
    writeGate: "conditional",
    summary:
      "Conditional-write MCP contract; orphan cleanup is read-only when listing and requires confirmation to retire a verified orphan by pid.",
  },
  // Round-3 Item 1 — `resolve_project` re-resolves
  // `.dysflow/project.json` from disk so a consumer can ask "what would
  // the MCP think if I passed THIS projectId?" without round-tripping
  // through the MCP restart cycle. Read-only.
  resolve_project: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // Issue #1484 — `bootstrap` is the minimal first-call surface for
  // adapter identity, write gates, and workflow routing. It deliberately
  // omits project resolution and heavy per-tool metadata. It never opens
  // Access, never spawns PowerShell, and is never write-gated.
  bootstrap: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // PR-1 (issue #656) — `get_capabilities` is the read-only gate
  // introspection surface (#655 umbrella). It aggregates the static contract
  // metadata with the live process- and project-level state. It never opens
  // Access, never spawns PowerShell, and is never write-gated.
  get_capabilities: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // issue #701 — read-only VBA procedure introspection
  list_procedures: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  get_procedure: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  find_references: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // issue #705 — `detect_dead_code` is the read-only dead-code
  // analysis surface. The handler is the modern MCP counterpart to the
  // pure `detectDeadCode` core function: it never opens Access, never
  // spawns PowerShell, and never mutates the filesystem. Like its #701
  // siblings it is never write-gated and stays available in --disable-writes.
  detect_dead_code: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // issue #703 — read-only VBA test manifest validation before `test_vba`.
  validate_manifest: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // issue #704 — read-only VBA module pre-import linting.
  lint_module: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // Issue #971 — runtime contract discovery. The `schema` tool exposes
  // the documented parameter / return / error-code / cross-reference
  // surface for every advertised MCP tool. It is read-only: it never
  // opens Access, never spawns PowerShell, never mutates state, and is
  // never write-gated. The catalog is built from `MCP_TOOL_CONTRACTS`,
  // `MCP_TOOL_SCHEMAS`, and `MCP_TOOL_ROUTES`, so the static contract
  // stays aligned with the dispatcher by construction.
  schema: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // Issue #1057 (F5) — `describe_tool` is the single-tool sibling of
  // `schema`: on-demand introspection of ONE tool's params, description,
  // error codes, and useCases. Read-only by construction: never opens
  // Access, never spawns PowerShell, never mutates state, never
  // write-gated.
  describe_tool: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // Issue #965 — `diagnose` is the single-call aggregated project health
  // surface (projectConfig + filesystem + runtime). It replaces the
  // 4-5 round-trip pattern AI consumers hit today when bringing a
  // project into scope (get_capabilities + resolve_project +
  // list_access_operations + access_force_cleanup_orphaned listing +
  // filesystem stat). Read-only by construction: never opens Access,
  // never spawns PowerShell, never writes to disk. The
  // dispatcher layer treats `diagnose` like `resolve_project` and
  // `schema` — always available, never write-gated.
  diagnose: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // Round-12 (#976) — `clean_stale_markers`. Companion to #967 auto-cleanup.
  // Conditional-write: dry-run (default) is read-class, apply requires
  // confirm:true AND writes enabled. The handler refuses
  // `dryRun: false` without `confirm: true` BEFORE any service call.
  clean_stale_markers: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary:
      "Conditional-write MCP contract; dry-run is read-class (default), apply requires confirm:true and is write-gated when markers would transition on disk.",
  },
  // Round-12 (#978) — `state` runtime operational state. Read-only:
  // aggregates the access operation registry + `.dysflow/runtime/markers/`
  // into `{ operations, markers, locks, counters }`. Never opens Access,
  // never spawns PowerShell, never mutates state. Pairs with `diagnose`
  // (current health), `logs` (event timeline), `resolve_project` (config).
  state: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // Issue #973 — AI-aware log access. The `logs` tool returns a
  // structured view of `.dysflow/runtime/` (operations.json + per-op
  // markers) with filters / pagination / ordering. It is read-only: it
  // never opens Access, never spawns PowerShell, never mutates state,
  // and is never write-gated. Pairs with `get_capabilities` (live
  // state), `schema` (static contract catalog), and the rest of the
  // read-only family.
  logs: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  // Issue #1993 D4 — reads a detached test_vba run from its own files under
  // `.dysflow/runtime/test-runs/`; never opens Access, never takes a lock.
  get_test_run: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract.",
  },
  setup_project: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary: "MCP contract for worktree config creation/import.",
  },
  register_worktree: {
    access: "read-only",
    writeGate: "none",
    summary: "Read-only MCP contract; eagerly scans and caches one canonical worktree context.",
  },
  clear_worktree_cache: {
    access: "read-only",
    writeGate: "none",
    summary:
      "Read-only MCP contract; clears process-local worktree context state without changing project files.",
  },
  // Issue #1177 — `migrate_project_config` exposes a one-shot read /
  // apply seam for legacy `.dysflow/project.json` migrations. The
  // default empty call is a pure read-class diff preview; `apply: true`
  // is write-class and is gated by the standard write-execution policy.
  migrate_project_config: {
    access: "conditional-write",
    writeGate: "conditional",
    dryRunDefault: true,
    summary:
      "Conditional-write MCP contract; the default empty call plans a legacy config migration without writing, apply:true rewrites .dysflow/project.json atomically and is write-gated.",
  },
};

export const MCP_TOOL_CONTRACTS = {
  ...generatedContracts,
  ...aliasContracts,
  ...modernContracts,
} as const satisfies Record<ContractToolName, McpToolContract>;

for (const name of ALIAS_TOOL_NAME_LIST) {
  if (MCP_TOOL_CONTRACTS[name] === undefined) {
    throw new Error(`Missing MCP alias contract metadata: ${name}`);
  }
}

export function getMcpToolContract(name: ContractToolName): McpToolContract {
  return MCP_TOOL_CONTRACTS[name];
}
