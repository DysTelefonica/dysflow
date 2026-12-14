import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ISSUE_1817_PATH = resolve(process.cwd(), "E2E_testing/mcp-e2e-issue-1817-sync.mjs");
const MCP_E2E_PATH = resolve(process.cwd(), "E2E_testing/mcp-e2e.mjs");

describe("#2081 issue-1817 sync journey and vba-sync COM invocation budget", () => {
  it("covers all 4 operations and 3 artifact classes with repeated-call idempotence in one mutation round", () => {
    const src = readFileSync(ISSUE_1817_PATH, "utf8");

    // Must keep all 4 operations
    expect(src).toContain('"export_modules"');
    expect(src).toContain('"sync_binary"');
    expect(src).toContain('"import_modules"');
    expect(src).toContain('"sync-src-to-binary"');

    // Must keep all 3 artifact classes
    expect(src).toContain('"ui"');
    expect(src).toContain('"form-code"');
    expect(src).toContain('"class-code"');

    // Must preserve repeated-call idempotence assertions (mtime sentinel, byte-hash parity, no_action)
    expect(src).toContain("946684800");
    expect(src).toContain("mtimeMs");
    expect(src).toContain("assert.deepEqual(twice, after");
    expect(src).toContain("assertNoAction(repeated)");

    // Must preserve both-changed conflict guard
    expect(src).toContain("BINARY_CONFLICT_1817");
    expect(src).toContain("SOURCE_CONFLICT_1817");
    expect(src).toContain('"manual_merge"');

    // Must NOT repeat outer mutation rounds ([1, 2])
    expect(src).not.toMatch(/for\s*\(\s*const\s+round\s+of\s*\[\s*1\s*,\s*2\s*\]\s*\)/);

    // Must NOT spawn a redundant pre-apply snapshot inside the artifact loop
    const artifactLoop = src.match(
      /for\s*\(\s*const\s+\[\s*index\s*,\s*action\s*\]\s+of\s+\["ui",\s*"form-code",\s*"class-code"\]\.entries\(\)\s*\)\s*\{([\s\S]*?)\n\s*\}\n\s*if\s*\(operation\.includes\("sync"\)\)/,
    )?.[1];
    expect(
      artifactLoop,
      "artifact-class loop not found in mcp-e2e-issue-1817-sync.mjs",
    ).toBeDefined();
    const snapshotCalls = artifactLoop?.match(/edit\(\s*caseRoot\s*,\s*"snapshot"/g) ?? [];
    expect(
      snapshotCalls.length,
      "expected at most 1 control snapshot per artifact class (post-repeat verification only)",
    ).toBe(1);
  });

  it("deduplicates redundant vba-sync verify_code calls while preserving all contract assertions", () => {
    const src = readFileSync(MCP_E2E_PATH, "utf8");

    // Must preserve every vba-sync plan and verify assertion
    expect(src).toContain('"import_all"');
    expect(src).toContain('"sync_binary:empty-moduleNames"');
    expect(src).toContain('tool: "verify_code:semantic-fields"');
    expect(src).toContain('tool: "verify_code:single-module-shape"');
    expect(src).toContain('tool: "verify_code:bulkImportable:import_modules"');

    // Isolate the vba-sync verify_code section between sync_binary:empty-moduleNames and delete_module
    const verifySection = src.match(
      /"sync_binary:empty-moduleNames"[\s\S]*?const deleteModuleMissingResult = await record\(/,
    )?.[0];
    expect(verifySection, "vba-sync verify_code section not found in mcp-e2e.mjs").toBeDefined();

    // Only one focused verify_code record() call should serve semantic-fields, single-module-shape,
    // and bulkImportable shape checks (no redundant second single-module or whole-project verify_code).
    const verifyCalls = verifySection?.match(/record\(\s*"vba-sync"\s*,\s*"verify_code"/g) ?? [];
    expect(
      verifyCalls.length,
      `expected 1 deduplicated verify_code call in vba-sync section, found ${verifyCalls.length}`,
    ).toBe(1);
  });
});
