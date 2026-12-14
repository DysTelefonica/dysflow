// Cheap pin tests for the mcp-e2e suite's structural contracts. Every
// failure mode below was discovered the hard way — by running the 30-min
// `node E2E_testing/mcp-e2e.mjs` battery and watching it abort or
// silently leak MSACCESS.EXE processes. Each pin here costs <100ms and
// catches the same regression class before the heavy suite has to.
//
// Tested contracts:
//   1. `verify_code` calls pass an explicit timeout >= 180s — the
//      131-component fixture needs >30s for the Access COM round trip.
//      Regression mode: removing `timeoutMs: 180000` re-introduces the
//      30s timeout default and the battery stops at verify_code.
//   2. `compile_vba` is called with `expected: "error"` because the
//      fixture binary has documented Unicode mojibake in 117 components.
//      Regression mode: flipping to `expected: "success"` (or removing
//      the option) re-introduces the abort at compile_vba.
//   3. `tools/list` is invoked via `record()` BEFORE
//      `advertised-tool-count` reads `list.response.result.tools`. Without
//      `const list = await record(...)` first, the advertised count is
//      silently 0 (the WU-D regression that surfaced in v1.11.0).
//   4. The e2e record context (`recordCtx`) is built from sandbox paths
//      (`tempRoot`, `accessPath`, `backendPath`) and NOT from the
//      project's source fixture paths. Regression mode: pointing the
//      sandbox at the source binary would corrupt the canonical fixture.
//   5. The final `lingering-access-check` row is appended to `rows` so
//      the report documents the orphan-count invariant. Regression
//      mode: removing the final check lets zombies escape undetected.
//   6. The harness captures `childPid` from every `runMcpHarness` call
//      and registers it in `suiteOwnPids` — the predicate that the
//      zombie-check and final lingering check depend on.

// @ts-nocheck — pure source-file lint against a `.mjs`; no runtime contract.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EXPECTED_ADVERTISED_TOOL_COUNT } from "../../E2E_testing/_helpers/advertised-tool-count.mjs";

const MCP_E2E_PATH = resolve(process.cwd(), "E2E_testing/mcp-e2e.mjs");
const RECORD_PATH = resolve(process.cwd(), "E2E_testing/_helpers/mcp-e2e-record.mjs");

function readSource(p: string): string {
  return readFileSync(p, "utf8");
}

describe("mcp-e2e.mjs — verify_code timeout contracts (#fix-verify-code-timeout)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("every verify_code call passes an explicit timeoutMs >= 180000", () => {
    const calls = src.match(/record\(\s*"vba-sync"\s*,\s*"verify_code"[\s\S]*?\)/g) ?? [];
    expect(calls.length, "no verify_code record() calls found in mcp-e2e.mjs").toBeGreaterThan(0);
    for (const call of calls) {
      const timeouts = [...call.matchAll(/timeoutMs\s*:\s*(\d+)/g)].map((m) => Number(m[1]));
      expect(
        timeouts.length,
        `verify_code call missing inner+outer timeoutMs: ${call.slice(0, 200)}…`,
      ).toBeGreaterThanOrEqual(2);
      for (const timeoutMs of timeouts) {
        expect(
          timeoutMs,
          `verify_code call timeoutMs < 180000: ${call.slice(0, 200)}…`,
        ).toBeGreaterThanOrEqual(180_000);
      }
    }
  });

  it("opts the semantic-fields scenario into diagnostic evidence (#1561)", () => {
    const scenario = src.match(
      /const verifyResult = await record\([\s\S]*?tool: "verify_code:semantic-fields"/,
    )?.[0];

    expect(scenario, "verify_code semantic-fields scenario not found").toBeDefined();
    expect(scenario).toMatch(/"verify_code"[\s\S]*?diagnostic\s*:\s*true/);
    expect(scenario).toContain('"summary" in verifyData');
    expect(scenario).toContain('"hasFunctionalDifferences" in verifyData');
    expect(scenario).toContain('"actionableOk" in verifyData');
  });
});

// feat-759-no-compile (v1.19.0) — the compile_vba mojibake pin was
// retired. The runtime no longer compiles; the fixture binary's
// documented mojibake in 117 components is no longer surfaced as a
// structured runtime failure (the compile_vba tool is gone).
describe("mcp-e2e.mjs — compile_vba mojibake pin (REMOVED in v1.19.0)", () => {
  it("compile_vba is no longer called in mcp-e2e.mjs", () => {
    const src = readSource(MCP_E2E_PATH);
    const call = src.match(/record\(\s*"vba-sync"\s*,\s*"compile_vba"[\s\S]*?\)/);
    expect(
      call,
      "compile_vba should NOT be invoked in mcp-e2e.mjs after feat-759-no-compile",
    ).toBeNull();
  });
});

describe("mcp-e2e.mjs — advertised-tool-count sequence", () => {
  const src = readSource(MCP_E2E_PATH);

  it("invokes tools/list via record() before reading advertised.length", () => {
    // The WU-D regression (`da254b4`) deleted `const list = await record("protocol",
    // "tools/list");` and the try/catch silently swallowed the ReferenceError, so
    // advertised.length was always 0 and the e2e advertised-tool-count preflight
    // always failed (without stopping the battery, because preflight rows are
    // manual `rows.push` calls, not tool invocations). Pin the order via
    // regexes that match the actual code, not loose `indexOf` over the whole
    // file (which would catch comments too).
    const toolsListCallRegex = /record\(\s*"protocol"\s*,\s*"tools\/list"\s*\)/;
    const advertisedResultRegex =
      /addResult\(\{\s*area:\s*"protocol"\s*,\s*tool:\s*"advertised-tool-count"/;

    const toolsListMatch = src.match(toolsListCallRegex);
    const advertisedMatch = src.match(advertisedResultRegex);
    expect(toolsListMatch, 'no `record("protocol", "tools/list")` call found').not.toBeNull();
    expect(advertisedMatch, "no advertised-tool-count result emission found").not.toBeNull();
    // The actual record() invocation index must precede the result emission index.
    const toolsListIdx = toolsListMatch?.index ?? 0;
    const advertisedIdx = advertisedMatch?.index ?? 0;
    expect(
      toolsListIdx,
      `tools/list record() (idx ${toolsListIdx}) must precede advertised-tool-count rows.push (idx ${advertisedIdx})`,
    ).toBeLessThan(advertisedIdx);
  });

  it("expected count is sourced from the shared advertised-tool-count helper (matches the unit-test pin in advertised-tool-count.test.ts)", () => {
    // The unit test (test/adapters/mcp/advertised-tool-count.test.ts) and this
    // e2e both derive their expected count from E2E_testing/_helpers/advertised-tool-count.mjs.
    // We pin three structural contracts so drift cannot recur silently:
    //   1. mcp-e2e.mjs imports the helper module (it must use the same source of truth).
    //   2. mcp-e2e.mjs compares advertised.length against the helper constant.
    //   3. The unit pin also imports the helper instead of carrying a second numeric literal.
    //
    // If someone adds a new tool but forgets to bump the helper constant, the
    // unit test catches it at vitest speed and the e2e live gate catches it at
    // MCP server speed — both surfaces fail in the same commit.
    expect(readSource(MCP_E2E_PATH)).toMatch(
      /import\s+\{[^}]*EXPECTED_ADVERTISED_TOOL_COUNT[^}]*\}\s+from\s+["']\.\/_helpers\/advertised-tool-count\.mjs["']/,
    );
    expect(readSource(MCP_E2E_PATH)).toMatch(
      /pass:\s*advertised\.length\s*===\s*EXPECTED_ADVERTISED_TOOL_COUNT/,
    );
    expect(Number.isSafeInteger(EXPECTED_ADVERTISED_TOOL_COUNT)).toBe(true);
    const unitPinSource = readSource(
      resolve(process.cwd(), "test/adapters/mcp/advertised-tool-count.test.ts"),
    );
    expect(unitPinSource).toMatch(
      /import\s+\{[^}]*EXPECTED_ADVERTISED_TOOL_COUNT[^}]*\}\s+from\s+["']\.\.\/\.\.\/\.\.\/E2E_testing\/_helpers\/advertised-tool-count\.mjs["']/,
    );
    expect(unitPinSource).not.toMatch(/\.toBe\(\s*\d+\s*\)/);
  });
});

describe("mcp-e2e.mjs — recovery-token observer vantage point (#1673)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("starts from the config-less observer without presenting it as an explicit cwd override", () => {
    const journey = src.match(
      /async function recordRecoveryTokenTrioJourney\(\) \{([\s\S]*?)\n\}/,
    )?.[1];

    expect(journey, "recovery-token trio journey not found").toBeDefined();
    expect(journey).toMatch(
      /fixtureRoot = join\(\s*dirname\(tempRoot\),\s*`\$\{basename\(tempRoot\)\}-recovery-token-trio`,?\s*\)/,
    );
    expect(journey).toMatch(/spawn\(cliCommand, mcpCliArgs, \{[\s\S]*?cwd: observerRoot/);
    expect(journey).toMatch(/env: \{[\s\S]*?\.\.\.process\.env,[\s\S]*?INIT_CWD: observerRoot/);
    expect(journey).toContain('callTool("resolve_project", {})');
    expect(journey).not.toContain('callTool("resolve_project", { cwd: observerRoot })');
    expect(journey).toMatch(/const trio = \{\s*cwd: chosenRoot,/);
    expect(journey).toMatch(
      /finally \{[\s\S]*?await removeRecoveryTokenTrioFixtureWithRetry\(fixtureRoot\)/,
    );
    expect(
      journey.match(/await removeRecoveryTokenTrioFixtureWithRetry\(fixtureRoot\)/g),
    ).toHaveLength(2);
    expect(journey).not.toContain("await rm(fixtureRoot, { recursive: true, force: true })");
  });
});

describe("mcp-e2e.mjs — sandbox isolation", () => {
  const src = readSource(MCP_E2E_PATH);

  it("never writes the tool output to the project's real src/ directory", () => {
    // Regression mode: accidentally wiring `destinationRoot: "src"` would
    // make `export_all --prune` write/delete files in the canonical fixture
    // source tree. The suite must route ALL output through the sandbox's
    // destinationRoot (built by buildMcpE2eSandboxPlan).
    const exportAllCalls = src.match(/["']export_all["'][\s\S]{0,400}/g) ?? [];
    expect(exportAllCalls.length).toBeGreaterThan(0);
    for (const call of exportAllCalls) {
      // Allow `exportPath:` (sandbox-only) and the per-call destinationRoot
      // override. Forbid any literal `destinationRoot: "src"` or
      // `destinationRoot: "./src"` or absolute `E2E_testing/src` paths.
      expect(
        call,
        `export_all call appears to bypass the sandbox destinationRoot: ${call.slice(0, 200)}`,
      ).not.toMatch(/destinationRoot\s*:\s*["']\.?\/?src["']/);
      expect(
        call,
        `export_all call appears to point at the fixture source: ${call.slice(0, 200)}`,
      ).not.toMatch(/E2E_testing[\\/]src/);
    }
  });
});

describe("mcp-e2e.mjs — sync_binary plan fixture (#1280)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("keeps the mandated Anexo record backed by a source fixture", () => {
    expect(src).toMatch(
      /record\(\s*"vba-sync"\s*,\s*"sync_binary:plan-mode"\s*,\s*\{[^}]*moduleNames:\s*\["Anexo"\][^}]*\}\s*\)/,
    );
    expect(existsSync(resolve(process.cwd(), "E2E_testing/src/modules/Anexo.bas"))).toBe(true);
  });
});

describe("mcp-e2e.mjs — whole-project sync_binary timeout budget (#1286)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("gives the whole-project plan the same >= 600s runtime and harness budget as whole-project verify_code", () => {
    const call = src.match(
      /record\(\s*"vba-sync"\s*,\s*"sync_binary:empty-moduleNames"[\s\S]*?\);/,
    )?.[0];
    expect(call, "no sync_binary:empty-moduleNames record() call found").toBeDefined();
    expect(call).toMatch(/moduleNames\s*:\s*\[\]/);
    const timeouts = [...(call ?? "").matchAll(/timeoutMs\s*:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(timeouts).toHaveLength(2);
    expect(timeouts[0]).toBe(timeouts[1]);
    expect(timeouts[0]).toBeGreaterThanOrEqual(600_000);
  });
});

describe("mcp-e2e.mjs — linked-table target selection (#924)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("targets list_linked_tables at the frontend without leaking backendPath", () => {
    const call = src.match(
      /record\(\s*["']query["']\s*,\s*["']list_linked_tables["']\s*,\s*\{([^}]*)\}\s*\)/,
    );
    expect(call, "no list_linked_tables record() call found").not.toBeNull();
    expect(call?.[1]).toMatch(/\bprojectId\b/);
    expect(call?.[1]).toMatch(/\baccessPath\b/);
    expect(call?.[1]).not.toMatch(/\bbackendPath\b|\.\.\./);
  });

  it("preserves backend targeting for the surrounding backend-oriented queries", () => {
    expect(src).toMatch(
      /record\(\s*["']query["']\s*,\s*["']count_rows["']\s*,\s*\{[^}]*\bbackendPath\b[^}]*\}\s*\)/,
    );
    expect(src).toMatch(
      /record\(\s*["']query["']\s*,\s*["']distinct_values["']\s*,\s*\{[^}]*\bbackendPath\b[^}]*\}\s*\)/,
    );
    expect(src).toMatch(
      /record\(\s*["']query["']\s*,\s*["']compare_backends["']\s*,\s*\{[^}]*\bcomparePath\s*:\s*backendPath\b[^}]*\}\s*\)/,
    );
  });
});

describe("mcp-e2e.mjs — orphan-detection invariants", () => {
  const src = readSource(MCP_E2E_PATH);

  it("appends a final lingering-access-check row to document the orphan count", () => {
    // The final row is what proves "0 MSACCESS.EXE lingered after the
    // battery". Removing it lets the orphan-count invariant regress
    // silently. Must contain `lingering-access-check`.
    expect(src).toContain("lingering-access-check");
    // The final audit must be emitted through the unchecked reporting port:
    // it records the failure before the controller persists and throws it.
    const finalOperation = src.match(/tool:\s*"inspect_form:miss-remediation-no-path-scrub"/);
    const audit = src.match(
      /appendUnchecked\(\{\s*area:\s*"zombies"\s*,\s*tool:\s*"lingering-access-check"/,
    );
    expect(finalOperation, "final battery operation not found").not.toBeNull();
    expect(audit, "final lingering-access-check audit not found").not.toBeNull();
    expect(audit?.index).toBeGreaterThan(finalOperation?.index ?? Number.MAX_SAFE_INTEGER);
  });
});

describe("mcp-e2e-record.mjs — aggregate ordinary failures and preserve safety stops", () => {
  const src = readSource(RECORD_PATH);

  it("continues after an ordinary expectation mismatch but throws for unsafe zombie state", () => {
    expect(src).toContain("continuing after ordinary failure");
    expect(src).toMatch(/if \(!zombiePass\)/);
    expect(src).toMatch(/throw new Error\(`mcp-e2e: UNSAFE-STOP/);
    expect(src).toContain("processObj.exitCode = 1");
  });

  it("registers every harness childPid in suiteOwnPids (the zombie-check predicate depends on this)", () => {
    // Without the registration, every "zombie-check" row would say "clean"
    // because the predicate `result.childPid ? ctx.isOwnPidAlive(pid) :
    // false` would always be false. The preflight post-tool zombie check
    // would be a no-op. Pin that the registration exists and is not gated
    // behind a conditional.
    expect(src).toMatch(/ctx\.suiteOwnPids\.add\(result\.childPid\)/);
  });
});

describe("mcp-e2e.mjs — failure aggregation safety boundary (#1305)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("fails fast when an ordinary mismatch leaves a mutating postcondition unknown", () => {
    expect(src).toMatch(/!toolRow\.pass\s*&&\s*hasUnknownMutatingPostcondition/);
    expect(src).toContain("mutating postcondition is unknown");
  });

  it("does not treat an entire mixed read/write area as mutating", () => {
    expect(src).toContain("args.apply === false || args.dryRun === true");
    expect(src).not.toMatch(/!toolRow\.pass\s*&&\s*mutatingAreas\.has\(area\)/);
  });

  it("persists all failures and computes the terminal exit after the final cleanup audit", () => {
    expect(src).toMatch(/resumeController\.syncFailures\(rows\.filter\(\(row\) => !row\.pass\)\)/);
    expect(src).toMatch(/process\.exitCode = computeE2eExitCode\(rows, abortedDueToFailure\)/);
    expect(src.indexOf("lingering-access-check")).toBeLessThan(
      src.lastIndexOf("computeE2eExitCode"),
    );
  });
});

describe("mcp-e2e.mjs — ACCESS_VBA_PASSWORD pre-flight", () => {
  const src = readSource(MCP_E2E_PATH);

  it("refuses to run without ACCESS_VBA_PASSWORD (or DYSFLOW_ACCESS_PASSWORD / DYSFLOW_BACKEND_PASSWORD)", () => {
    // Regression mode: silently running the battery without a password
    // would let every Access call fail with the same error string and
    // produce 117 FAIL rows (one per tool), masking the real failure.
    // The pre-flight should bail with exit(1) and an actionable message.
    const passwordResolution = src.match(
      /(?:ACCESS_VBA_PASSWORD|DYSFLOW_ACCESS_PASSWORD|DYSFLOW_BACKEND_PASSWORD)/,
    );
    expect(passwordResolution, "no password env var resolution found").not.toBeNull();
    expect(src).toMatch(/Missing Access password|process\.exit\(1\)/);
  });
});

describe("mcp-e2e.mjs — write-readiness error contract (#1272)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("pins the typed primary code, legacy alias, and remediation", () => {
    const scenario = src.match(
      /if \(tool === "project_config_not_write_ready_has_remediation"\) \{([\s\S]*?)\n {2}\}\n {2}if \(tool === "migrate_project_config"\)/,
    );
    expect(scenario, "write-readiness release scenario not found").not.toBeNull();
    expect(scenario?.[1]).toContain('error?.code === "CAPABILITIES_DISALLOW_WRITE"');
    expect(scenario?.[1]).toContain(
      'error.message.includes("[legacy: PROJECT_CONFIG_NOT_WRITE_READY]")',
    );
    expect(scenario?.[1]).toMatch(
      /error\.remediation !== undefined\s*&&\s*error\.remediation !== null/,
    );
  });
});

describe("mcp-e2e.mjs — form plan result contract (#1292)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("does not require a valid form_set_property dry-run to violate its result contract", () => {
    expect(src).not.toContain("form_set_property:result-contract-violation-shape");
  });
});

describe("mcp-e2e.mjs — validate_manifest allowlist rejection (#1296)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("treats the intentional allowlist miss as typed evidence, not a harness failure", () => {
    const scenario = src.match(
      /if \(tool === "validate_manifest:allowlist-check-not-noop"\) \{([\s\S]*?)\n {2}\}/,
    );

    expect(scenario, "validate_manifest allowlist release policy not found").not.toBeNull();
    expect(scenario?.[1]).toContain('expected: "error"');
    expect(scenario?.[1]).toContain("parsed?.valid === false");
    expect(scenario?.[1]).toContain('candidate?.procedure === "GetMaxOrdinalE2E"');
    expect(scenario?.[1]).toContain('entry?.reason === "allowlist_miss"');
    expect(src.match(/validate_manifest:allowlist-check-not-noop/g)).toHaveLength(2);
    expect(src).not.toContain('"validate_manifest:allowlist-check"');
  });
});

describe("mcp-e2e.mjs — release telemetry regressions (#1212)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("runs unknown-tool, missing-param, and conflicting-write-flag probes through record()", () => {
    expect(src).toMatch(
      /record\(\s*["']release-telemetry["']\s*,\s*["']DysflowMcpE2EUnknownTool["']/,
    );
    expect(src).toMatch(
      /record\(\s*["']release-telemetry["']\s*,\s*["']delete_module["']\s*,\s*\{\s*projectId\s*\}/,
    );
    expect(src).toMatch(
      /record\(\s*["']release-telemetry["']\s*,\s*["']delete_module["'][\s\S]*?apply:\s*true[\s\S]*?diff:\s*true/,
    );
  });

  it("asserts exact logs filters and aggregate telemetry after the error probes", () => {
    expect(src).toMatch(/tool:\s*["']delete_module["']/);
    expect(src).toMatch(/action:\s*["']vba["']/);
    expect(src).toMatch(/groupBy:\s*["']tool["']/);
    expect(src).toContain("rejectedParams");
    expect(src).toContain("missingParams");
  });

  it("pins privacy sentinels and restores opt-out config byte-for-byte", () => {
    expect(src).toContain("DYSFLOW_E2E_TELEMETRY_SECRET");
    expect(src).toContain("DYSFLOW_E2E_TELEMETRY_SQL_SECRET");
    expect(src).toMatch(/readFile\(projectConfigPath, ["']utf8["']\)/);
    expect(src).toMatch(/writeFile\(projectConfigPath, projectConfigBefore, ["']utf8["']\)/);
    expect(src).toMatch(/Buffer\.compare/);
  });

  it("snapshots release telemetry config until the opt-out write is restored", () => {
    const mutatingAreas = src.match(/const mutatingAreas = new Set\(\[([^\]]*)\]\);/);
    expect(mutatingAreas?.[1]).toContain('"release-telemetry"');
    expect(src).toMatch(
      /createPhaseSnapshots\(tempRoot,\s*\[[\s\S]*?join\(tempRoot, ".dysflow", "project.json"\)/,
    );
  });
});

describe("mcp-e2e.mjs — release harness runtime contracts (#1343)", () => {
  const src = readSource(MCP_E2E_PATH);

  it("uses one canonical Access target for the ordinary compact_repair plan", () => {
    expect(src).toContain(
      'await record("maintenance", "compact_repair", { projectId, accessPath, apply: false, backupFirst: false });',
    );
    expect(src).not.toContain(
      'await record("maintenance", "compact_repair", { projectId, accessPath, databasePath: backendPath, apply: false, backupFirst: false });',
    );
  });

  it("accepts the stricter project-root guard for the bad backend probe", () => {
    const scenario = src.match(
      /if \(tool === "delete_module:bad-backendPath"\) \{([\s\S]*?)\n {2}\}/,
    );

    expect(scenario, "delete_module bad-backendPath policy not found").not.toBeNull();
    expect(scenario?.[1]).toContain('code === "OUTSIDE_PROJECT_ROOT"');
    expect(scenario?.[1]).toContain(
      'expected: "OUTSIDE_PROJECT_ROOT, BACKEND_PATH_INVALID, or FILE_NOT_FOUND"',
    );
  });

  it("invalidates the worktree cache after the allowlist edit and its restoration", () => {
    const start = src.indexOf("// v2.34-regressions — #1324 / R-S02");
    const end = src.indexOf("const syncPlan =", start);
    const block = src.slice(start, end);
    const clearCall =
      'await record("v2.34-regressions", "clear_worktree_cache", { cwd: tempRoot });';
    const temporaryWrite = block.search(
      /await writeFile\(projectConfigPath, `\$\{JSON\.stringify\(regressionConfig/,
    );
    const firstClear = block.indexOf(clearCall);
    const testVbaPlan = block.indexOf("testVbaPlan =");
    const finallyStart = block.indexOf("} finally {");
    const restoreWrite = block.indexOf(
      'await writeFile(projectConfigPath, regressionConfigText, "utf8");',
    );
    const secondClear = block.lastIndexOf(clearCall);
    const finallyClose = block.indexOf('\n}\nassertPlanApplyResolverPair("test_vba"', finallyStart);
    const parityAssertion = block.indexOf('assertPlanApplyResolverPair("test_vba"');

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(block).toContain("regressionConfig.capabilities = {");
    expect(block).toContain("...(regressionConfig.capabilities ?? {}),");
    expect(block).toContain("procedures: {");
    expect(block).toContain("...(regressionConfig.capabilities?.procedures ?? {}),");
    expect(block).toContain('allow: ["Test_MotivoNoRequiereControlEficacia_DomainFields_Atomic"],');
    expect(block.match(/Test_MotivoNoRequiereControlEficacia_DomainFields_Atomic/g)).toHaveLength(
      3,
    );
    expect(block).not.toContain("GetMaxOrdinalE2E");
    expect(block).not.toContain("allowedProcedures:");
    expect(block).toContain('apply?.mode === "apply"');
    expect(block).toContain("Array.isArray(apply?.tests)");
    expect(
      block.match(new RegExp(clearCall.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")),
    ).toHaveLength(2);
    expect(temporaryWrite).toBeGreaterThanOrEqual(0);
    expect(firstClear).toBeGreaterThan(temporaryWrite);
    expect(testVbaPlan).toBeGreaterThan(firstClear);
    expect(finallyStart).toBeGreaterThan(testVbaPlan);
    expect(restoreWrite).toBeGreaterThan(finallyStart);
    expect(secondClear).toBeGreaterThan(restoreWrite);
    expect(finallyClose).toBeGreaterThan(secondClear);
    expect(parityAssertion).toBeGreaterThan(finallyClose);
  });
});
