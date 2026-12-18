import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverSkillTargets,
  SKILL_AGENT_IDS,
} from "../../src/cli/commands/install/skills-installer.js";

const repoRoot = process.cwd();

async function text(relativePath: string): Promise<string> {
  return await readFile(path.join(repoRoot, relativePath), "utf8");
}

describe("dysflow-codegraph-update ownership contract", () => {
  it("separates release-owned runtime skills from canonical personal consumers", async () => {
    const skill = await text("skills/dysflow-codegraph-update/SKILL.md");

    expect(skill).toMatch(/exactly six Dysflow-owned runtime skills/i);
    for (const name of [
      "access-form-ui-builder",
      "dysflow-arnes",
      "dysflow-usage",
      "dysflow-codegraph-update",
      "dysflow-examples-sync",
      "dysflow-pointer-rollout",
    ]) {
      expect(skill).toContain(`\`${name}\``);
    }
    expect(skill).toMatch(/\$PERSONAL_SKILLS_DIR.*~\/personal-skills\/skills/is);
    expect(skill).toMatch(/installed mirrors are read-only evidence/i);
  });

  it("pins the five runtime adapter SkillsDirs without assigning Dysflow ownership elsewhere", async () => {
    const procedure = await text("skills/dysflow-codegraph-update/references/procedure.md");

    expect(procedure).toMatch(/exactly five runtime adapter SkillsDirs/i);
    const home = path.resolve("fixture-home");
    const targets = discoverSkillTargets(home, { only: SKILL_AGENT_IDS }, {});
    expect(targets).toHaveLength(5);
    const bullets = procedure.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
    for (const { agentId, skillsDir } of targets) {
      const expected = `~/${path.relative(home, skillsDir).replaceAll("\\", "/")}/`;
      const line = bullets.find((item) => item.toLowerCase().startsWith(`- ${agentId}: `));
      const documented = line?.split("`")[1];
      if (agentId === "pi" && documented?.includes("<pi-agent-dir>")) {
        // The procedure may specify a Pi profile root and a relative skills directory.
        expect(line).toContain("`PI_CODING_AGENT_DIR`");
        const fallback = /otherwise `([^`]+)`/.exec(line ?? "")?.[1];
        expect(documented.replace("<pi-agent-dir>", fallback ?? "")).toBe(expected);
      } else {
        expect(documented, `Default SkillsDir for ${agentId}`).toBe(expected);
      }
    }
    expect(procedure).toMatch(
      /not Dysflow targets.*~\/\.agents\/skills\/.*~\/\.opencode\/skills\//is,
    );
  });

  it("delegates personal propagation to the personal-skills repository", async () => {
    const procedure = await text("skills/dysflow-codegraph-update/references/procedure.md");

    expect(procedure).toContain(
      "testing/suites/refresh-personal-symlinks/refresh-personal-symlinks.sh",
    );
    // #1769: the PowerShell driver moved to bin/legacy/, so the preview must name the live
    // reconciler. The negative half is the actual regression guard: a command that still runs the
    // moved PS1 as the entry point fails file-not-found for every auditor.
    expect(procedure).toContain("bash bin/link-personal-skills.sh --dry-run");
    expect(procedure).not.toMatch(/pwsh -File bin\/link-personal-skills\.ps1/);
    expect(procedure).toMatch(/post-commit hook/i);
    expect(procedure).not.toMatch(/\b\d+ personal skills\b/i);
  });

  it("requires a schema-derived audit of personal Dysflow consumer skills", async () => {
    const skill = await text("skills/dysflow-codegraph-update/SKILL.md");
    const procedure = await text("skills/dysflow-codegraph-update/references/procedure.md");

    expect(skill).toMatch(/consumer-skill semantic audit/i);
    for (const evidence of ["schema index", "inputSchema", "resultContract", "migrationNotes"]) {
      expect(procedure).toContain(`\`${evidence}\``);
    }
    expect(procedure).toMatch(/historical examples.*separately/is);
    expect(procedure).toMatch(/dirty.*do not edit/is);
    expect(procedure).toMatch(/unknown tool.*unknown parameter.*invalid enum/is);
  });
});
