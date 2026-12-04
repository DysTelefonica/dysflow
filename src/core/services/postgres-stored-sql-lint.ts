import type { OperationResult } from "../contracts/index.js";
import { lintPostgresSqlText, POSTGRES_RULES, SQL_VALUE } from "./postgres-vba-lint.js";

/** One `stored_sql` entry of `.dysflow/project.json`. */
export type StoredSqlSource = {
  backend: string;
  table: string;
  columns: readonly string[];
  key?: string;
};

/** Port: read-only access to the project backend. Implemented by the adapter. */
export type StoredSqlReadPort = {
  /** Name of the backend this port reads (basename of the configured backend, no extension). */
  backend: string;
  readRows(sql: string): Promise<OperationResult<{ rows?: readonly Record<string, unknown>[] }>>;
};

// Rules that only make sense for SQL stored as data, so they live outside the VBA rule set.
const STORED_SQL_RULES = {
  PGS01: [
    "SQL calls an Access function.",
    "Replace it with a SQL-standard expression or compute it in the application.",
  ],
  PGS02: [
    "SQL compares a Yes/No field with True, False or -1.",
    "Compare with a bound Boolean parameter or a portable 0/1 expression.",
  ],
} as const;

type StoredRule = keyof typeof POSTGRES_RULES | keyof typeof STORED_SQL_RULES;

const ACCESS_FUNCTIONS =
  /\b(?:Format|Year|Month|Day|Hour|Minute|Second|Weekday|DatePart|DateAdd|DateDiff|DateSerial|DateValue|CDbl|CInt|CLng|CSng|CStr|CDate|CBool|CCur|IIf|Nz|Switch|Mid|Len|InStr|Val|Str|Chr|Asc)\s*\(/i;
const YES_NO = /(?:<>|(?<![<>!])=)\s*(?:True|False|Yes|No|-1)\b/i;

const FRAGMENTS: Record<StoredRule, RegExp> = {
  PG001: /\bMax\s*\([^)]*\)\s*\+\s*1\b/i,
  PG002: /\bLIKE\s*(['"])(?:\1\1|(?!\1).)*\1/i,
  PG003: /#[^#]*#/,
  PG004: /\b(?:Now|Date|Time)\s*\(\s*\)/i,
  PG005: /$^/,
  PG006: /$^/,
  PG007: /\b(?:FROM|JOIN)\s+\[?MSysObjects\b\]?/i,
  PG008: /$^/,
  PG009: /$^/,
  PG010: /$^/,
  PG011: /$^/,
  PGS01: ACCESS_FUNCTIONS,
  PGS02: YES_NO,
};

export type StoredSqlFinding = {
  rule: StoredRule;
  severity: "warning";
  table: string;
  keyColumn: string;
  key: unknown;
  column: string;
  fragment: string;
  message: string;
  fix: string;
};

export type StoredSqlReport = {
  configured: boolean;
  message?: string;
  findings: StoredSqlFinding[];
  skipped: { backend: string; table: string; reason: string }[];
  summary: { sources: number; rows: number; columns: number; findings: number };
};

const IDENTIFIER = /^[A-Za-z_][\w ]*$/;

function mask(sql: string): string {
  return sql.replace(SQL_VALUE, (value) => " ".repeat(value.length));
}

function rulesFor(sql: string): StoredRule[] {
  const rules: StoredRule[] = lintPostgresSqlText(sql);
  const code = mask(sql);
  if (ACCESS_FUNCTIONS.test(code)) rules.push("PGS01");
  if (YES_NO.test(code)) rules.push("PGS02");
  return rules;
}

function fragmentOf(rule: StoredRule, sql: string): string {
  const matched = FRAGMENTS[rule].exec(sql)?.[0];
  return (matched ?? sql).trim().slice(0, 80);
}

export async function lintStoredSql(
  sources: readonly StoredSqlSource[],
  port: StoredSqlReadPort,
): Promise<StoredSqlReport> {
  const report: StoredSqlReport = {
    configured: sources.length > 0,
    findings: [],
    skipped: [],
    summary: { sources: 0, rows: 0, columns: 0, findings: 0 },
  };
  if (sources.length === 0) {
    report.message =
      "No stored_sql entries are configured in .dysflow/project.json; nothing was linted.";
    return report;
  }
  for (const source of sources) {
    const skip = (reason: string) =>
      report.skipped.push({ backend: source.backend, table: source.table, reason });
    if (source.backend.toLowerCase() !== port.backend.toLowerCase()) {
      skip(`backend '${source.backend}' is not the project backend '${port.backend}'.`);
      continue;
    }
    const identifiers = [source.table, ...source.columns, ...(source.key ? [source.key] : [])];
    if (identifiers.some((name) => !IDENTIFIER.test(name))) {
      skip("table, key and column names must be plain identifiers.");
      continue;
    }
    const selected = source.key ? [source.key, ...source.columns] : [...source.columns];
    const sql = `SELECT ${selected.map((name) => `[${name}]`).join(", ")} FROM [${source.table}]`;
    const read = await port.readRows(sql);
    if (!read.ok) {
      skip(read.error.message);
      continue;
    }
    const rows = read.data.rows ?? [];
    report.summary.sources++;
    report.summary.rows += rows.length;
    report.summary.columns += source.columns.length;
    rows.forEach((row, index) => {
      for (const column of source.columns) {
        const text = row[column];
        if (typeof text !== "string" || text.trim() === "") continue;
        for (const rule of rulesFor(text)) {
          const [message, fix] = (
            rule in STORED_SQL_RULES
              ? STORED_SQL_RULES[rule as keyof typeof STORED_SQL_RULES]
              : POSTGRES_RULES[rule as keyof typeof POSTGRES_RULES]
          ) as readonly [string, string];
          report.findings.push({
            rule,
            severity: "warning",
            table: source.table,
            keyColumn: source.key ?? "(row)",
            key: source.key ? row[source.key] : index + 1,
            column,
            fragment: fragmentOf(rule, text),
            message,
            fix,
          });
        }
      }
    });
  }
  report.summary.findings = report.findings.length;
  return report;
}
