import { describe, expect, it } from "vitest";
import {
  createDysflowError,
  failureResult,
  successResult,
} from "../../../src/core/contracts/index";
import {
  lintStoredSql,
  type StoredSqlReadPort,
  type StoredSqlSource,
} from "../../../src/core/services/postgres-stored-sql-lint";

const source: StoredSqlSource = {
  backend: "AGEDYS_DATOS",
  table: "TbConsultasDetalle",
  columns: ["SQLConsulta", "SQLSimple"],
  key: "IDConsulta",
};

function port(rows: Record<string, unknown>[], backend = "AGEDYS_DATOS"): StoredSqlReadPort {
  return { backend, readRows: async () => successResult({ rows }) };
}

describe("stored SQL postgres lint (#2036)", () => {
  it("does nothing and says so when no stored_sql is configured", async () => {
    const report = await lintStoredSql([], port([]));
    expect(report).toMatchObject({ configured: false, findings: [] });
    expect(report.message).toMatch(/stored_sql/);
  });

  it("names table, row key, column, rule and fragment for a Like wildcard (PG002)", async () => {
    const report = await lintStoredSql(
      [source],
      port([{ IDConsulta: 7, SQLConsulta: "SELECT * FROM T WHERE a Like '*x*'", SQLSimple: null }]),
    );
    expect(report.findings).toEqual([
      expect.objectContaining({
        rule: "PG002",
        severity: "warning",
        table: "TbConsultasDetalle",
        key: 7,
        keyColumn: "IDConsulta",
        column: "SQLConsulta",
        fragment: "Like '*x*'",
      }),
    ]);
  });

  it("flags Access functions, Yes/No comparisons, dates, Now and MSysObjects", async () => {
    const rows = [
      { IDConsulta: 1, SQLConsulta: "SELECT Format([FechaContabilizacion],'dd/mm/yyyy') FROM T" },
      { IDConsulta: 2, SQLConsulta: "SELECT * FROM T WHERE Activo=False" },
      { IDConsulta: 3, SQLConsulta: "SELECT * FROM T WHERE F > #01/02/2026#" },
      { IDConsulta: 4, SQLConsulta: "SELECT * FROM T WHERE F < Now()" },
      { IDConsulta: 5, SQLConsulta: "SELECT Name FROM MSysObjects" },
      { IDConsulta: 6, SQLConsulta: "SELECT * FROM T WHERE a Like 'x%' AND b >= -1" },
    ];
    const report = await lintStoredSql([source], port(rows));
    const byKey = Object.fromEntries(report.findings.map((f) => [f.key, f.rule]));
    expect(byKey).toEqual({ 1: "PGS01", 2: "PGS02", 3: "PG003", 4: "PG004", 5: "PG007" });
    expect(report.findings.find((f) => f.key === 1)?.fragment).toBe("Format(");
  });

  it("ignores Access-looking text inside string literals", async () => {
    const report = await lintStoredSql(
      [source],
      port([{ IDConsulta: 1, SQLConsulta: "SELECT 'Format(x)' AS a, 'Activo=False' AS b FROM T" }]),
    );
    expect(report.findings).toEqual([]);
  });

  it("summarizes without row content and skips a source whose backend is not the project's", async () => {
    const report = await lintStoredSql(
      [source, { ...source, backend: "OTRO", table: "Otra" }],
      port([{ IDConsulta: 1, SQLConsulta: "SELECT 1", SQLSimple: "" }]),
    );
    expect(report.summary).toEqual({ sources: 1, rows: 1, columns: 2, findings: 0 });
    expect(report.skipped).toEqual([
      expect.objectContaining({ table: "Otra", reason: expect.stringContaining("OTRO") }),
    ]);
  });

  it("reports a read failure as skipped without leaking the error detail beyond its message", async () => {
    const failing: StoredSqlReadPort = {
      backend: "AGEDYS_DATOS",
      readRows: async () => failureResult(createDysflowError("ACCESS_FAILED", "no such table")),
    };
    const report = await lintStoredSql([source], failing);
    expect(report.skipped).toEqual([
      expect.objectContaining({ table: "TbConsultasDetalle", reason: "no such table" }),
    ]);
  });

  it("rejects identifiers that are not plain column or table names", async () => {
    const calls: unknown[] = [];
    const spy: StoredSqlReadPort = {
      backend: "AGEDYS_DATOS",
      readRows: async (sql) => {
        calls.push(sql);
        return successResult({ rows: [] });
      },
    };
    const report = await lintStoredSql([{ ...source, table: "T]; DROP" }], spy);
    expect(calls).toEqual([]);
    expect(report.skipped).toHaveLength(1);
  });

  it("builds a read-only SELECT of key and columns", async () => {
    const seen: string[] = [];
    await lintStoredSql([source], {
      backend: "AGEDYS_DATOS",
      readRows: async (sql) => {
        seen.push(sql);
        return successResult({ rows: [] });
      },
    });
    expect(seen).toEqual([
      "SELECT [IDConsulta], [SQLConsulta], [SQLSimple] FROM [TbConsultasDetalle]",
    ]);
  });
});
