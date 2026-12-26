import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

function workflowJobBlock(workflow: string, job: string): string {
  const lines = workflow.split(/\r?\n/);
  const start = lines.indexOf(`  ${job}:`);
  if (start < 0) throw new Error(`release.yml declares no "${job}" job`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

describe("release E2E authority documentation (#1528)", () => {
  it("pins operator and agent guidance to the tag-triggered publication gate", async () => {
    const [agents, checklist, workflow] = await Promise.all([
      readFile("AGENTS.md", "utf8"),
      readFile("docs/release-checklist.md", "utf8"),
      readFile(".github/workflows/release.yml", "utf8"),
    ]);
    const e2e = workflowJobBlock(workflow, "e2e-validation");
    const publication = workflowJobBlock(workflow, "release");

    expect(e2e).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(e2e).toContain("run: pnpm test:e2e:mcp:release");
    expect(publication).toContain(
      "needs: [build, quality-authority, check-e2e-receipt, e2e-validation]",
    );

    for (const policy of [agents, checklist]) {
      expect(policy).toContain("sole heavy release E2E authority");
      expect(policy).toContain("pnpm test:e2e:mcp:release");
      expect(policy).toContain("must not run it locally as a pre-tag gate");
    }

    expect(checklist).toContain("exact-SHA `main` CI");
    expect(checklist).toContain("GitHub Release is published only after");
    expect(checklist).not.toContain("it is NOT run by CI");
    expect(checklist).not.toContain("Run the heavy E2E only at the very end");
  });

  it("skips the battery only for an explicit manual waiver that defaults to off", async () => {
    const workflow = (await readFile(".github/workflows/release.yml", "utf8")).replace(
      /\r\n/g,
      "\n",
    );
    const waived = "github.event_name == 'workflow_dispatch' && inputs.skip_e2e";

    expect(workflow).toMatch(
      /\n {2}workflow_dispatch:\n {4}inputs:\n {6}skip_e2e:\n(?: {8}.*\n)* {8}default: false\n/,
    );
    expect(workflowJobBlock(workflow, "e2e-validation")).toContain(`&& !(${waived})`);
    const publication = workflowJobBlock(workflow, "release");
    expect(publication).toContain(`(needs.e2e-validation.result == 'skipped' && ${waived})`);
    expect(publication).toContain("needs.quality-authority.result == 'success' &&");
  });

  it("allocates at least 480 minutes and keeps release and manual Access E2E budgets aligned", async () => {
    const [releaseWorkflow, manualWorkflow] = await Promise.all([
      readFile(".github/workflows/release.yml", "utf8"),
      readFile(".github/workflows/access-e2e-manual.yml", "utf8"),
    ]);
    const releaseE2e = workflowJobBlock(releaseWorkflow, "e2e-validation");
    const manualE2e = workflowJobBlock(manualWorkflow, "e2e-battery");

    const releaseTimeout = Number(/^\s*timeout-minutes:\s*(\d+)\s*$/m.exec(releaseE2e)?.[1] ?? NaN);
    const manualTimeout = Number(/^\s*timeout-minutes:\s*(\d+)\s*$/m.exec(manualE2e)?.[1] ?? NaN);

    expect(releaseTimeout).toBeGreaterThanOrEqual(480);
    expect(manualTimeout).toBe(releaseTimeout);
  });
});
