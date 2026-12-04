import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveMcpAccessContextForInput } from "../../../src/adapters/mcp/stdio";
import { createDysflowMcpTools } from "../../../src/adapters/mcp/tools";
import type { AccessQueryRequest } from "../../../src/core/contracts/index";
import { successResult } from "../../../src/core/contracts/index";

describe("lint_module storedSql mode (#2036)", () => {
  let root: string;
  let requests: AccessQueryRequest[];
  let rows: Record<string, unknown>[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dysflow-stored-sql-"));
    await mkdir(join(root, ".dysflow"));
    requests = [];
    rows = [];
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function configure(extra: Record<string, unknown>) {
    await writeFile(
      join(root, ".dysflow", "project.json"),
      JSON.stringify({
        id: "stored",
        accessPath: "front.accdb",
        backendPath: "data/AGEDYS_DATOS.accdb",
        backendPasswordEnv: "SECRET_ENV",
        ...extra,
      }),
    );
  }

  async function run(input: Record<string, unknown> = { storedSql: true }) {
    const tool = createDysflowMcpTools({
      services: {
        vbaService: { execute: async () => successResult({}) },
        queryService: {
          execute: async (request: AccessQueryRequest) => {
            requests.push(request);
            return successResult({ rows });
          },
        },
        diagnosticsService: { run: async () => successResult({ checks: [] }) },
      },
      accessContextResolver: (i) =>
        resolveMcpAccessContextForInput(i, undefined, { cwd: root, env: { SECRET_ENV: "s3cret" } }),
    }).find(({ name }) => name === "lint_module");
    if (!tool) throw new Error("Missing lint_module");
    const result = await tool.handler({ cwd: root, ...input });
    return { result, text: result.content[0]?.text ?? "" };
  }

  const stored = [
    {
      backend: "AGEDYS_DATOS",
      table: "TbConsultasDetalle",
      columns: ["SQLConsulta", "SQLSimple"],
      key: "IDConsulta",
    },
  ];

  it("reports a warning with row key and column, reading the backend read-only", async () => {
    await configure({ stored_sql: stored });
    rows = [{ IDConsulta: 12, SQLConsulta: "SELECT * FROM T WHERE a Like '*x*'", SQLSimple: "" }];
    const { result, text } = await run();
    expect(result.isError).toBe(false);
    const report = JSON.parse(text);
    expect(report.findings).toEqual([
      expect.objectContaining({ rule: "PG002", key: 12, column: "SQLConsulta" }),
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ mode: "read", action: "query_sql", target: "backend" });
    expect(text).not.toContain("s3cret");
    expect(text).not.toMatch(/password/i);
  });

  it("does nothing and says so without stored_sql", async () => {
    await configure({});
    const { result, text } = await run();
    expect(result.isError).toBe(false);
    expect(JSON.parse(text)).toMatchObject({ configured: false, findings: [] });
    expect(text).toMatch(/stored_sql/);
    expect(requests).toEqual([]);
  });

  it("rejects an invalid stored_sql entry as a config error", async () => {
    await configure({ stored_sql: [{ backend: "X", table: "T", columns: [] }] });
    const { result, text } = await run();
    expect(result.isError).toBe(true);
    expect(text).toMatch(/stored_sql/);
  });

  it("keeps module required when storedSql is not requested", async () => {
    await configure({});
    const { result, text } = await run({});
    expect(result.isError).toBe(true);
    expect(text).toMatch(/module/);
  });
});
