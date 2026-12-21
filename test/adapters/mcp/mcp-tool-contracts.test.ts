import { describe, expect, it } from "vitest";
import {
  getMcpToolContract,
  MCP_TOOL_CONTRACTS,
} from "../../../src/adapters/mcp/mcp-tool-contracts";
import { createDysflowMcpTools, MODERN_TOOL_NAMES } from "../../../src/adapters/mcp/tools";
import { successResult } from "../../../src/core/contracts/index";

class FakeVbaService {
  async execute() {
    return successResult({ returnValue: "ok" });
  }
}
class FakeQueryService {
  async execute() {
    return successResult({ rows: [] });
  }
}
class FakeDiagnosticsService {
  async run() {
    return successResult({ checks: [] });
  }
}

describe("MCP tool contract metadata", () => {
  it("centralizes modern and legacy cleanup write-gate metadata", () => {
    expect(getMcpToolContract("cleanup_access_operation")).toMatchObject({
      access: "conditional-write",
      writeGate: "conditional",
    });
    expect(getMcpToolContract("cleanup_access_operation")).toMatchObject(
      getMcpToolContract("cleanup_access_operation"),
    );
  });

  it("classifies modern query execution as read/write with dry-run protection", () => {
    expect(getMcpToolContract("query_execute")).toMatchObject({
      access: "read-write",
      writeGate: "conditional",
      dryRunDefault: true,
    });
  });

  it("reclassifies run_vba as conditional-write honoring the strict-mode allowlist and apply:false plan (#621, #1833)", () => {
    // #777 (Opción A cont.) — only `run_vba` survives; the legacy
    // `dysflow_vba_execute` contract was folded into `aliasContracts.run_vba`.
    expect(getMcpToolContract("run_vba")).toMatchObject({
      access: "conditional-write",
      writeGate: "conditional",
    });
    // #1833 — run_vba has no dryRun input; the plan path is apply:false and
    // enforcement depends on procedureStrictMode (see
    // discovery-contract-truth-1833.test.ts for the runtime-derived anchors).
    const summary = getMcpToolContract("run_vba").summary;
    expect(summary).toContain("allowedProcedures");
    expect(summary).toContain("procedureStrictMode");
    expect(summary).toContain("apply:false");
  });

  it("reclassifies test_vba contract metadata to conditional-write (PR1a #621, runtime gate deferred to PR1b)", () => {
    expect(getMcpToolContract("test_vba")).toMatchObject({
      access: "conditional-write",
      writeGate: "conditional",
    });
    const summary = getMcpToolContract("test_vba").summary;
    expect(summary).toContain("allowedProcedures");
    expect(summary).toContain("procedureStrictMode");
  });

  it("defines contract metadata for every modern tool", () => {
    for (const toolName of MODERN_TOOL_NAMES) {
      expect(getMcpToolContract(toolName), `${toolName} contract`).toMatchObject({
        access: expect.any(String),
        writeGate: expect.any(String),
        summary: expect.stringContaining("MCP contract"),
      });
    }
  });

  it("advertises each modern tool contract in its description", () => {
    const tools = createDysflowMcpTools({
      services: {
        vbaService: new FakeVbaService(),
        queryService: new FakeQueryService(),
        diagnosticsService: new FakeDiagnosticsService(),
      },
    });

    for (const toolName of MODERN_TOOL_NAMES) {
      const advertised = tools.find((tool) => tool.name === toolName);
      expect(advertised?.description, `${toolName} description`).toContain(
        MCP_TOOL_CONTRACTS[toolName].summary,
      );
    }
  });

  it("advertises modern tool safety footguns and key arguments (#593 + PR1a #621)", () => {
    const { descriptions, orphanParameters } = modernToolDescriptions();

    // #777 (Opción A cont.) — `dysflow_vba_execute` was REMOVED and its
    // alias `run_vba` (registered in alias-tools.ts) is NOT in
    // `MODERN_TOOL_NAMES` anymore. The `run_vba` description assertions
    // are removed — the modern-tool safety footguns contract for
    // `run_vba` is covered by the canonical-handlers test instead.

    expect(descriptions.query_execute).toContain('mode: "read"');
    expect(descriptions.query_execute).toContain('mode: "write"');
    expect(descriptions.query_execute).toContain("dryRun");
    expect(descriptions.query_execute).toContain("apply");
    expect(descriptions.query_execute).toContain("MCP_WRITES_DISABLED");

    expect(descriptions.doctor).toContain("projectId");
    expect(descriptions.doctor).toContain("includeEnvironment");
    expect(descriptions.doctor).toContain("accessPath");

    // #777 (Opción A cont.) — `list_access_operations` and
    // `cleanup_access_operation` were REMOVED from MODERN_TOOL_NAMES;
    // they are pre-existing aliases in `alias-tools.ts`. Their
    // description assertions live in `alias-tools.test.ts` instead.

    for (const parameter of ["pid", "implements_check", "confirmedRequiresConfirmation"]) {
      expect(orphanParameters).toHaveProperty(parameter);
      expect(descriptions.access_force_cleanup_orphaned).toContain(parameter);
    }
    expect(orphanParameters).not.toHaveProperty("confirmPid");
    expect(descriptions.access_force_cleanup_orphaned).not.toContain("confirmPid");
    expect(descriptions.access_force_cleanup_orphaned).toContain("list");
    expect(descriptions.access_force_cleanup_orphaned).toContain("headless");
    // Issue #1862 — the listing and a confirmed retire need no allowWrites, so
    // the description no longer advertises the write-gate refusal.
    expect(descriptions.access_force_cleanup_orphaned).toContain("needs no allowWrites");
    expect(descriptions.access_force_cleanup_orphaned).not.toContain("MCP_WRITES_DISABLED");
  });
});

function modernToolDescriptions() {
  const tools = createDysflowMcpTools({
    services: {
      vbaService: new FakeVbaService(),
      queryService: new FakeQueryService(),
      diagnosticsService: new FakeDiagnosticsService(),
    },
  });

  const orphanParameters = tools.find((tool) => tool.name === "access_force_cleanup_orphaned")
    ?.inputSchema?.properties;
  const descriptions = Object.fromEntries(
    MODERN_TOOL_NAMES.map((toolName) => {
      const tool = tools.find((candidate) => candidate.name === toolName);
      expect(tool, `${toolName} must be advertised`).toBeDefined();
      return [toolName, tool?.description ?? ""];
    }),
  ) as Record<(typeof MODERN_TOOL_NAMES)[number], string>;
  return { descriptions, orphanParameters };
}
