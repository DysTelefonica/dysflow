export const POSTGRES_RULES = {
  PG001: [
    "Max + 1 can issue duplicate identifiers.",
    "Use AltaConID or a database-generated identifier.",
  ],
  PG002: [
    "LIKE uses Access wildcards.",
    "Use ALIKE with ANSI wildcards for ACE, or LIKE with ANSI wildcards for PostgreSQL.",
  ],
  PG003: [
    "SQL uses an Access date literal or an interpolated date.",
    "Bind a date parameter or use the SqlFechaIso recipe.",
  ],
  PG004: [
    "SQL invokes an Access date/time function.",
    "Use a SQL-standard date/time expression or bind the value.",
  ],
  PG005: [
    "A recordset field can be Null when assigned to a Boolean.",
    "Use Nz with an explicit Boolean default before assigning.",
  ],
  PG006: [
    "An editing recordset was opened without dbSeeChanges.",
    "Pass dbSeeChanges in the DAO OpenRecordset Options argument.",
  ],
  PG007: [
    "The query reads the Access system catalog.",
    "Use a portable catalog interface instead of querying MSysObjects.",
  ],
  PG008: [
    "Concatenated text in a write can exceed the Access limit.",
    "Bind the text as a parameter instead of concatenating it.",
  ],
  PG009: [
    "An ALIKE pattern contains an interpolated value that is not escaped.",
    "Use the project's ALIKE escape helper (see access-sql-like-portable).",
  ],
  PG010: [
    "A recordset fill helper guards a value with IsNull but not IsEmpty, so an Empty Variant reaches the field.",
    "Treat Empty as well as Null (IsNull(v) Or IsEmpty(v)) or use Nz; see access-alta-con-id.",
  ],
  PG011: [
    "A Variant that can be Empty is assigned straight to a required Yes/No field.",
    "Assign Nz(v, 0) or handle Empty explicitly before the write; see access-alta-con-id.",
  ],
} as const;

export type PostgresRule = keyof typeof POSTGRES_RULES;

/**
 * Backend table schema, as `get_schema` reports it. The caller supplies it:
 * the lint never reads a database. A rule that needs it is reported as
 * skipped, never as passed, when it is absent.
 */
export type BackendSchema = Readonly<
  Record<string, ReadonlyArray<{ name: string; type: string; nullable: boolean }> | undefined>
>;
export type SkippedPostgresRule = { rule: PostgresRule; reason: string };

/** Keep only well-formed columns; anything else is treated as "no schema". */
export function parseBackendSchema(value: unknown): BackendSchema | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const schema: Record<string, Array<{ name: string; type: string; nullable: boolean }>> = {};
  for (const [table, columns] of Object.entries(value)) {
    if (!Array.isArray(columns)) continue;
    schema[table] = columns.flatMap((column) =>
      typeof column?.name === "string" &&
      typeof column.type === "string" &&
      typeof column.nullable === "boolean"
        ? [{ name: column.name, type: column.type, nullable: column.nullable }]
        : [],
    );
  }
  return schema;
}

export function skippedPostgresRules(schema: BackendSchema | undefined): SkippedPostgresRule[] {
  return schema !== undefined && Object.keys(schema).length > 0
    ? []
    : [
        {
          rule: "PG011",
          reason: "No backend schema was provided (pass backendSchema); the rule was not run.",
        },
      ];
}
export type PostgresFinding = {
  rule: PostgresRule;
  severity: "warning" | "error";
  file: string;
  line: number;
  column: number;
  message: string;
  fix: string;
};

type Statement = { code: string; literals: string[]; line: number };

// Keep strings as indexed placeholders so VBA-looking text inside them is
// never mistaken for a statement. Comments and statement separators are only
// recognized outside strings.
function statements(source: string): Statement[] {
  const result: Statement[] = [];
  let code = "";
  let literals: string[] = [];
  let start = 1;
  const flush = () => {
    if (code.trim()) result.push({ code: code.trim(), literals, line: start });
    code = "";
    literals = [];
  };
  for (const [index, raw] of source.split(/\r\n|\n|\r/).entries()) {
    if (!code) start = index + 1;
    for (let i = 0; i < raw.length; i++) {
      const char = raw[i];
      if (char === "'" || (!code.trim() && /^Rem(?:\s|$)/i.test(raw.slice(i)))) break;
      if (char === ":" && raw[i + 1] !== "=") {
        flush();
        start = index + 1;
      } else if (char === '"') {
        let value = "";
        for (++i; i < raw.length; i++) {
          if (raw[i] === '"') {
            if (raw[i + 1] !== '"') break;
            i++;
          }
          value += raw[i];
        }
        code += `\uE000${literals.push(value) - 1}\uE001`;
      } else {
        code += char;
      }
    }
    if (/\s_$/.test(code.trimEnd())) code = code.trimEnd().slice(0, -1);
    else flush();
  }
  flush();
  return result;
}

const NAME = "[a-z_][a-z0-9_]*";
const PLACEHOLDER = /\uE000(\d+)\uE001/g;
const SQL_START = /^\s*(?:SELECT|UPDATE|INSERT|DELETE|TRANSFORM)\b/i;
const SQL_SINK = /(?:\b(?:Execute|RunSQL|OpenRecordset|CreateQueryDef)\s*\(?|\.SQL\s*=)\s*$/i;
const VBA_OPEN = new RegExp(`^Set\\s+(${NAME})\\s*=.*\\bOpenRecordset\\s*\\(`, "i");
const VBA_EDIT = new RegExp(`^(${NAME}|)\\.(?:AddNew|Edit)\\b`, "i");
const VBA_WITH = new RegExp(`^With\\s+(${NAME})$`, "i");
const RECORDSET_FIELD = new RegExp(
  `^(?:${NAME})?(?:\\s*!\\s*(?:${NAME}|\\[[^\\]]+\\])|\\s*\\.Fields\\s*\\()`,
  "i",
);
const INDEXED_FIELD = /^([a-z_]\w*)\s*\(\s*\uE000\d+\uE001\s*\)/i;

type FieldAssignment = { field: string | undefined; rhs: string };

const FIELD_ASSIGNMENT = new RegExp(
  `^(?:${NAME})?\\s*(?:!\\s*(?:(${NAME})|\\[([^\\]]+)\\])|\\.\\s*Fields\\s*\\(\\s*(?:\\uE000(\\d+)\\uE001|[^)]*)\\s*\\)(?:\\s*\\.\\s*Value)?)\\s*=(?!=)\\s*(.+)$`,
  "i",
);
const INDEXED_ASSIGNMENT = new RegExp(
  `^(${NAME})\\s*\\(\\s*(?:\\uE000(\\d+)\\uE001|[^)=]*)\\)\\s*=(?!=)\\s*(.+)$`,
  "i",
);

// Assignments to a recordset field: rs!x, rs![x], rs.Fields(n)[.Value], and
// rs(n) when the receiver is a known recordset. A With block has no receiver.
function fieldAssignment(
  code: string,
  literals: readonly string[],
  isRecordset: (name: string) => boolean,
): FieldAssignment | undefined {
  const named = FIELD_ASSIGNMENT.exec(code);
  if (named?.[4] !== undefined) {
    const literal = named[3] === undefined ? undefined : literals[Number(named[3])];
    return { field: named[1] ?? named[2] ?? literal, rhs: named[4] };
  }
  const indexed = INDEXED_ASSIGNMENT.exec(code);
  if (indexed?.[1] && indexed[3] !== undefined && isRecordset(indexed[1].toLowerCase())) {
    const literal = indexed[2] === undefined ? undefined : literals[Number(indexed[2])];
    return { field: literal, rhs: indexed[3] };
  }
  return undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// PG010: an IsNull guard (no IsEmpty, no Nz) whose branches write the guarded
// value to a recordset field.
function emptyGuardRows(
  rows: readonly Statement[],
  isRecordset: (name: string) => boolean,
): Statement[] {
  const flagged: Statement[] = [];
  for (const [index, row] of rows.entries()) {
    const guard = /^(?:ElseIf|If)\b(.*?)\bThen\b(.*)$/i.exec(row.code);
    if (guard?.[1] === undefined) continue;
    const condition = guard[1];
    const guarded = [...condition.matchAll(/\bIsNull\s*\(\s*([^()]+?)\s*\)/gi)]
      .map((match) => match[1] as string)
      .filter(
        (value) =>
          !new RegExp(`\\bIsEmpty\\s*\\(\\s*${escapeRegExp(value)}\\s*\\)`, "i").test(condition),
      );
    if (guarded.length === 0 || /\bNz\s*\(/i.test(condition)) continue;
    const inline = (guard[2] ?? "").trim();
    const body: string[] = inline ? inline.split(/\bElse\b/i) : [];
    if (!inline) {
      let depth = 0;
      for (const next of rows.slice(index + 1)) {
        if (/^End (?:Sub|Function|Property)\b/i.test(next.code)) break;
        if (/^If\b.*\bThen$/i.test(next.code)) depth++;
        else if (/^End If\b/i.test(next.code)) {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0) body.push(next.code.replace(/^Else\s+/i, ""));
      }
    }
    const writesValue = body.some((part) => {
      const rhs = fieldAssignment(part.trim(), row.literals, isRecordset)?.rhs.trim();
      return (
        rhs !== undefined &&
        !/^Nz\s*\(/i.test(rhs) &&
        guarded.some((value) =>
          new RegExp(`(?<![\\w.])${escapeRegExp(value)}(?![\\w(])`, "i").test(rhs),
        )
      );
    });
    if (writesValue) flagged.push(row);
  }
  return flagged;
}

function isRequiredYesNo(schema: BackendSchema, table: string | undefined, field: string) {
  return Object.entries(schema).some(
    ([name, columns]) =>
      (table === undefined || name.toLowerCase() === table.toLowerCase()) &&
      columns?.some(
        (column) =>
          column.name.toLowerCase() === field.toLowerCase() &&
          column.nullable === false &&
          /^(?:boolean|yes\/no|yesno|bit|dbboolean)$/i.test(column.type),
      ),
  );
}

// Options is the third OpenRecordset argument on Database and Connection, but
// the second on QueryDef, TableDef and Recordset receivers.
function guaranteesSeeChanges(args: string, optionsIndex: number): boolean {
  const parameters = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < args.length; i++) {
    const char = args[i];
    if (char === "(") depth++;
    else if (char === ")" && depth > 0) depth--;
    else if (depth === 0 && (char === "," || char === ")")) {
      parameters.push(args.slice(start, i).trim());
      start = i + 1;
      if (char === ")") break;
    }
  }
  const named = parameters.find((part) => /^Options\s*:=/i.test(part));
  const positional = parameters[optionsIndex];
  if (!named && positional?.includes(":=")) return false;
  const options = named?.replace(/^Options\s*:=\s*/i, "") ?? positional ?? "";
  // Only accept an OR of atoms. A flag inside a call, And, or Xor does not
  // establish that the option is set. Parentheses only group this expression.
  let expectsOperand = true;
  let groups = 0;
  let hasFlag = false;
  for (const token of options.toLowerCase().match(/\w+|\S/g) ?? []) {
    if (token === "(" && expectsOperand) {
      groups++;
    } else if (token === ")" && !expectsOperand && groups > 0) {
      groups--;
    } else if (token === "or" && !expectsOperand) {
      expectsOperand = true;
    } else if (token !== "or" && expectsOperand && /^\w+$/.test(token)) {
      hasFlag ||= token === "dbseechanges";
      expectsOperand = false;
    } else {
      return false;
    }
  }
  return hasFlag && !expectsOperand && groups === 0;
}

type SqlPart = { text: string } | { expression: string };
type Query = { origin: Statement; parts: SqlPart[]; text: string };

function splitSqlParts(code: string, literals: readonly string[]): SqlPart[] {
  const parts: SqlPart[] = [];
  let start = 0;
  let depth = 0;
  const add = (end: number) => {
    const piece = code.slice(start, end).trim();
    const literal = /^\uE000(\d+)\uE001$/.exec(piece);
    if (literal?.[1] !== undefined) parts.push({ text: literals[Number(literal[1])] ?? "" });
    else if (piece) parts.push({ expression: piece });
  };
  for (let index = 0; index < code.length; index++) {
    const char = code[index];
    if (char === "(") depth++;
    else if (char === ")") {
      if (depth === 0) {
        add(index);
        return parts;
      }
      depth--;
    } else if (depth === 0 && char === "&") {
      add(index);
      start = index + 1;
    } else if (depth === 0 && char === ",") {
      add(index);
      return parts;
    }
  }
  add(code.length);
  return parts;
}

function makeQuery(origin: Statement, parts: SqlPart[]): Query {
  return { origin, parts, text: parts.map((part) => ("text" in part ? part.text : " ")).join("") };
}

function usedSql(rows: Statement[]) {
  const assignments = new Map<string, Query>();
  const queryDefs = new Map<string, Query>();
  const used = new Map<Statement, Query[]>();
  const atSink = new Map<Statement, Query>();
  const markUsed = (row: Statement, query: Query) => {
    atSink.set(row, query);
    const queries = used.get(query.origin) ?? [];
    if (!queries.includes(query)) used.set(query.origin, [...queries, query]);
  };
  for (const row of rows) {
    if (/^End (?:Sub|Function|Property)\b/i.test(row.code)) {
      assignments.clear();
      queryDefs.clear();
    }
    // CreateQueryDef(Name, SQLText): skip a literal name to reach the SQL text.
    const namedDef = /^.*\bCreateQueryDef\s*\(\s*\uE000\d+\uE001\s*,\s*(?=\uE000)/i.exec(
      row.code,
    )?.[0];
    const first = row.code.slice(namedDef?.length ?? 0).match(PLACEHOLDER)?.[0];
    const firstIndex = first === undefined ? -1 : row.code.indexOf(first, namedDef?.length ?? 0);
    const prefix = firstIndex < 0 ? "" : row.code.slice(0, firstIndex);
    const literal = first === undefined ? "" : (row.literals[Number(first.slice(1, -1))] ?? "");
    const assignment = /^(?:Let\s+)?([a-z_]\w*)\s*=\s*(.*)$/i.exec(row.code);
    const name = assignment?.[1]?.toLowerCase();
    const rhs = assignment?.[2];
    if (name && rhs !== undefined) {
      const previous = assignments.get(name);
      const appended = /^([a-z_]\w*)\s*&\s*(.*)$/i.exec(rhs);
      if (previous && appended?.[1]?.toLowerCase() === name && appended[2] !== undefined) {
        assignments.set(
          name,
          makeQuery(previous.origin, [
            ...previous.parts,
            ...splitSqlParts(appended[2], row.literals),
          ]),
        );
        continue;
      }
      assignments.delete(name);
    }
    if (SQL_START.test(literal)) {
      const query = makeQuery(row, splitSqlParts(row.code.slice(firstIndex), row.literals));
      if (SQL_SINK.test(prefix) || /\bCreateQueryDef\s*\(/i.test(prefix)) markUsed(row, query);
      else if (name && rhs?.startsWith(first ?? "")) assignments.set(name, query);
    }
    const queryDef =
      /^Set\s+([a-z_]\w*)\s*=.*\bCreateQueryDef\s*\(\s*\uE000\d+\uE001\s*,\s*([a-z_]\w*)\s*\)/i.exec(
        row.code,
      );
    if (queryDef?.[1] && queryDef[2]) {
      const query = assignments.get(queryDef[2].toLowerCase());
      if (query) {
        queryDefs.set(queryDef[1].toLowerCase(), query);
        markUsed(row, query);
      }
    }
    const variable =
      /(?:\b(?:Execute|RunSQL|OpenRecordset)\s*\(?|\.SQL\s*=)\s*([a-z_]\w*)(?=\s*(?:[,)]|$))/i
        .exec(row.code)?.[1]
        ?.toLowerCase();
    const receiver = /\b([a-z_]\w*)\.OpenRecordset\s*\(/i.exec(row.code)?.[1]?.toLowerCase();
    const bound =
      (variable === undefined ? undefined : assignments.get(variable)) ??
      (receiver === undefined ? undefined : queryDefs.get(receiver));
    if (bound) markUsed(row, bound);
  }
  return { used, atSink };
}

// Mask SQL values before checking identifiers, operators, and function calls.
// Pattern and date checks also inspect unmasked tokens.
export const SQL_VALUE = /'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*[\s\S]*?\*\//g;

function isDateExpression(expression: string, dates: ReadonlySet<string>): boolean {
  return (
    /^(?:Now|Date|Time|DateSerial|CDate|SqlFechaIso)\s*\(/i.test(expression) ||
    dates.has(expression.toLowerCase())
  );
}

function hasLongTextInterpolation(parts: SqlPart[], dates: ReadonlySet<string>): boolean {
  let quoted = false;
  let interpolated = false;
  let maxLength = 0;
  for (const part of parts) {
    if ("expression" in part) {
      if (quoted) {
        const expression = part.expression;
        const bound = /^Left\$?\s*\(.*?,\s*(\d+)\s*\)$/i.exec(expression)?.[1];
        maxLength += isDateExpression(expression, dates) ? 32 : bound ? Number(bound) : Infinity;
        interpolated = true;
      }
      continue;
    }
    for (let i = 0; i < part.text.length; i++) {
      if (part.text[i] === "'") {
        if (quoted && part.text[i + 1] === "'") {
          i++;
          maxLength++;
          continue;
        }
        if (quoted && interpolated && maxLength > 255) return true;
        quoted = !quoted;
        maxLength = 0;
        interpolated = false;
      } else if (quoted) maxLength++;
    }
  }
  return false;
}

// statements() has already masked the VBA string literals in this expression.
function callsAlikeEscapeHelper(expression: string, helper: string): boolean {
  const opening = /^([a-z_]\w*)\s*\(/i.exec(expression);
  if (!opening || opening[1]?.toLowerCase() !== helper.toLowerCase()) return false;
  let depth = 1;
  for (let i = opening[0].length; i < expression.length; i++) {
    if (expression[i] === "(") depth++;
    else if (expression[i] === ")" && --depth === 0) return i === expression.length - 1;
  }
  return false;
}

function hasUnescapedAlikeInterpolation(query: Query, context: string, escapeHelper: string) {
  const patterns = [...context.matchAll(/\bALIKE\b/gi)].map((operator) => {
    const start = operator.index + operator[0].length;
    const tail = query.text.slice(start);
    // Parentheses may group the ALIKE operand without changing its pattern.
    const leading = /^[\s(]*/.exec(tail)?.[0].length ?? 0;
    const quoted = /^(?:'(?:''|[^'])*'|"(?:""|[^"])*")/.exec(tail.slice(leading));
    // Keep interpolation inside the operand, not in later predicates or SQL parameters.
    const length = leading + (quoted ? quoted[0].length - 1 : 0);
    return { start, end: start + length };
  });
  if (patterns.length === 0) return false;

  // makeQuery uses one placeholder space per interpolated expression.
  let offset = 0;
  for (const part of query.parts) {
    if ("text" in part) {
      offset += part.text.length;
      continue;
    }
    if (
      patterns.some(({ start, end }) => offset >= start && offset < end) &&
      !callsAlikeEscapeHelper(part.expression, escapeHelper)
    ) {
      return true;
    }
    offset++;
  }
  return false;
}

function sqlRules(query: Query, dates: ReadonlySet<string>, escapeHelper: string): PostgresRule[] {
  const hits: PostgresRule[] = [];
  const { text: sql, parts } = query;
  const context = sql.replace(SQL_VALUE, (value) => " ".repeat(value.length));
  const interpolatedDate = parts.some(
    (part) =>
      "expression" in part &&
      isDateExpression(part.expression, dates) &&
      !/^SqlFechaIso\s*\(/i.test(part.expression),
  );
  if (/\bMax\s*\([^)]*\)\s*\+\s*1\b/i.test(context)) hits.push("PG001");
  for (const match of context.matchAll(/\bLIKE\b/gi)) {
    // A doubled quote is an escaped quote inside the pattern, not its end.
    if (
      /^\s*(['"])(?:\1\1|(?!\1).)*[*?#](?:\1\1|(?!\1).)*\1/.test(
        sql.slice(match.index + match[0].length),
      )
    ) {
      hits.push("PG002");
      break;
    }
  }
  if (/#(?=[^#]*\d)[\p{L}\d /:.,-]+#/u.test(context) || interpolatedDate || /#\s+#/.test(context))
    hits.push("PG003");
  if (/\b(?:Now|Date|Time)\s*\(\s*\)/i.test(context)) hits.push("PG004");
  if (/\b(?:FROM|JOIN)\s+\[?MSysObjects\b/i.test(context)) hits.push("PG007");
  if (/^\s*(?:UPDATE|INSERT)\b/i.test(sql) && hasLongTextInterpolation(parts, dates))
    hits.push("PG008");
  if (hasUnescapedAlikeInterpolation(query, context, escapeHelper)) hits.push("PG009");
  return hits;
}

export function lintPostgresVba(
  source: string,
  file: string,
  alikeEscapeHelper = "SqlAlikeContiene",
  backendSchema?: BackendSchema,
): PostgresFinding[] {
  const rows = statements(source);
  const sql = usedSql(rows);
  const findings = new Map<string, PostgresFinding>();
  const globalTypes = new Map<string, string>();
  const localTypes = new Map<string, string>();
  const booleanProperties = new Set(
    rows.flatMap(({ code }) => {
      const property = /\bProperty\s+Let\s+([a-z_]\w*)\s*\(.*\bAs\s+Boolean\s*\)$/i.exec(code);
      return property?.[1] === undefined ? [] : [property[1].toLowerCase()];
    }),
  );
  const variantProperties = new Set(
    rows.flatMap(({ code }) => {
      const property =
        /\bProperty\s+Get\s+([a-z_]\w*)\s*\([^)]*\)\s*As\s+Variant\b|\bProperty\s+Let\s+([a-z_]\w*)\s*\(.*\bAs\s+Variant\s*\)$/i.exec(
          code,
        );
      const name = property?.[1] ?? property?.[2];
      return name === undefined ? [] : [name.toLowerCase()];
    }),
  );
  const schema = skippedPostgresRules(backendSchema).length === 0 ? backendSchema : undefined;
  const recordsetTables = new Map<string, string>();
  const emptyChecked = new Set<string>();
  const maxRecordsets = new Set<string>();
  const maxValues = new Set<string>();
  const openedRecordsets = new Set<string>();
  const open = new Map<string, Statement>();
  const withStack: string[] = [];
  let procedure = "";
  const isRecordset = (name: string) =>
    openedRecordsets.has(name) || (localTypes.get(name) ?? globalTypes.get(name)) === "recordset";
  const add = (row: Statement, rule: PostgresRule) => {
    const [message, fix] = POSTGRES_RULES[rule];
    findings.set(`${row.line}:${rule}`, {
      rule,
      severity: "warning",
      file,
      line: row.line,
      column: 1,
      message,
      fix,
    });
  };

  // The guard scan runs over the whole file, so it recognizes any recordset
  // that is opened or declared anywhere in it.
  const recordsetNames = new Set(
    rows.flatMap(({ code }) =>
      [
        VBA_OPEN.exec(code)?.[1],
        ...[...code.matchAll(/\b([a-z_]\w*)\s+As\s+(?:DAO\s*\.\s*)?Recordset\b/gi)].map(
          (match) => match[1],
        ),
      ].flatMap((name) => (name === undefined ? [] : [name.toLowerCase()])),
    ),
  );
  for (const row of emptyGuardRows(rows, (name) => recordsetNames.has(name))) add(row, "PG010");

  for (const row of rows) {
    const code = row.code;
    const entry =
      /^(?:(?:Public|Private|Friend|Static)\s+)*(?:Sub|Function|Property\s+(?:Get|Let|Set))\s+([a-z_]\w*)/i.exec(
        code,
      );
    if (entry?.[1]) procedure = entry[1].toLowerCase();
    if (/^End (?:Sub|Function|Property)\b/i.test(code)) {
      procedure = "";
      localTypes.clear();
      maxRecordsets.clear();
      maxValues.clear();
      openedRecordsets.clear();
      open.clear();
      withStack.length = 0;
      recordsetTables.clear();
      emptyChecked.clear();
    }
    for (const checked of code.matchAll(/\bIsEmpty\s*\(\s*([^()]+?)\s*\)/gi))
      emptyChecked.add((checked[1] as string).toLowerCase());
    if (/^(?:Dim|Private|Public|Static)\s/i.test(code) || entry) {
      const declaration = entry ? (/\((.*)\)/.exec(code)?.[1] ?? "") : code;
      for (const declared of declaration.matchAll(
        /\b([a-z_]\w*)\s+As\s+(?:(?:DAO|ADODB)\s*\.\s*)?([a-z_]\w*)/gi,
      )) {
        if (declared[1] && declared[2]) {
          (procedure ? localTypes : globalTypes).set(
            declared[1].toLowerCase(),
            declared[2].toLowerCase(),
          );
        }
      }
    }
    for (const query of sql.used.get(row) ?? []) {
      const types = new Map([...globalTypes, ...localTypes]);
      const dates = new Set([...types].filter(([, type]) => type === "date").map(([name]) => name));
      for (const rule of sqlRules(query, dates, alikeEscapeHelper)) {
        if (rule !== "PG001" || procedure !== "altaconid") add(row, rule);
      }
    }
    const executable = code.replace(/^If\b.+?\bThen\s+/i, "");
    const assignment = /^(?:Let\s+)?(Me\.)?([a-z_]\w*)\s*=\s*(.*)$/i.exec(executable);
    if (assignment?.[2] && assignment[3]) {
      const name = assignment[2].toLowerCase();
      const expression = assignment[3];
      const type = assignment[1]
        ? globalTypes.get(name)
        : (localTypes.get(name) ?? globalTypes.get(name));
      const isBoolean =
        type === "boolean" || (Boolean(assignment[1]) && booleanProperties.has(name));
      const indexed = INDEXED_FIELD.exec(expression)?.[1]?.toLowerCase();
      if (
        isBoolean &&
        (RECORDSET_FIELD.test(expression) ||
          (indexed !== undefined &&
            (openedRecordsets.has(indexed) ||
              (localTypes.get(indexed) ?? globalTypes.get(indexed)) === "recordset")))
      )
        add(row, "PG005");
      const incremented = /\b([a-z_]\w*)\s*\+\s*1\b/i.exec(expression)?.[1]?.toLowerCase();
      const incrementedField =
        /\b([a-z_]\w*)\s*(?:!\s*\w+|(?:\.Fields)?\s*\(\s*\uE000\d+\uE001\s*\))\s*\+\s*1\b/i
          .exec(expression)?.[1]
          ?.toLowerCase();
      if (
        procedure !== "altaconid" &&
        (/\b(?:DMax\s*\([^)]*\)|Nz\s*\(\s*DMax\s*\([^)]*\)\s*(?:,[^)]*)?\))\s*\+\s*1\b/i.test(
          expression,
        ) ||
          (incremented !== undefined && maxValues.has(incremented)) ||
          (incrementedField !== undefined && maxRecordsets.has(incrementedField)))
      )
        add(row, "PG001");
      const valueSource = /^(?:Nz\s*\(\s*)?([a-z_]\w*)\s*(?:!|\.Fields\b|\()/i
        .exec(expression)?.[1]
        ?.toLowerCase();
      if (
        /^(?:Nz\s*\(\s*)?DMax\s*\(/i.test(expression) ||
        maxRecordsets.has(
          valueSource ??
            (/^(?:Nz\s*\(\s*)?(?:!|\.Fields\b)/i.test(expression) ? (withStack.at(-1) ?? "") : ""),
        )
      )
        maxValues.add(name);
      else maxValues.delete(name);
    }
    const opening = VBA_OPEN.exec(executable);
    const recordset = opening?.[1]?.toLowerCase();
    if (opening && recordset) {
      openedRecordsets.add(recordset);
      const table = /\bOpenRecordset\s*\(\s*(\d+)/i.exec(executable)?.[1];
      const tableName = table === undefined ? undefined : row.literals[Number(table)];
      if (tableName !== undefined && !SQL_START.test(tableName))
        recordsetTables.set(recordset, tableName);
      else recordsetTables.delete(recordset);
      const source = /\b([a-z_]\w*)\s*\.\s*OpenRecordset\s*\(/i
        .exec(executable)?.[1]
        ?.toLowerCase();
      const sourceType =
        source === undefined ? undefined : (localTypes.get(source) ?? globalTypes.get(source));
      const optionsIndex = /^(?:querydef|tabledef|recordset)$/.test(sourceType ?? "") ? 1 : 2;
      if (guaranteesSeeChanges(executable.slice(opening[0].length), optionsIndex))
        open.delete(recordset);
      else open.set(recordset, row);
      const query = sql.atSink.get(row)?.text;
      if (query !== undefined && /^\s*SELECT\s+MAX\s*\(/i.test(query)) maxRecordsets.add(recordset);
      else maxRecordsets.delete(recordset);
    } else {
      const reassigned = /^Set\s+([a-z_]\w*)\s*=/i.exec(executable)?.[1]?.toLowerCase();
      if (reassigned) {
        if (/\b(?:CreateQueryDef\s*\(|QueryDefs\s*[(!])/i.test(executable))
          localTypes.set(reassigned, "querydef");
        openedRecordsets.delete(reassigned);
        recordsetTables.delete(reassigned);
        open.delete(reassigned);
        maxRecordsets.delete(reassigned);
      }
    }
    const written = schema ? fieldAssignment(executable, row.literals, isRecordset) : undefined;
    if (schema && written?.field !== undefined) {
      const receiver =
        /^([a-z_]\w*)\s*(?:!|\.|\()/i.exec(executable)?.[1]?.toLowerCase() ??
        withStack.at(-1) ??
        "";
      const table = recordsetTables.get(receiver);
      const value = /^(?:(?:Me|[a-z_]\w*)\s*\.\s*)?([a-z_]\w*)$/i.exec(written.rhs.trim());
      const variable = value?.[1]?.toLowerCase();
      const qualified = /\./.test(written.rhs);
      if (
        variable !== undefined &&
        !emptyChecked.has(written.rhs.trim().toLowerCase()) &&
        !emptyChecked.has(variable) &&
        (variantProperties.has(variable) ||
          (!qualified || /^Me\s*\./i.test(written.rhs.trim())
            ? (localTypes.get(variable) ?? globalTypes.get(variable)) === "variant"
            : false)) &&
        isRequiredYesNo(schema, table, written.field)
      )
        add(row, "PG011");
    }
    const withRecordset = VBA_WITH.exec(code)?.[1]?.toLowerCase();
    if (/^With\b/i.test(code)) withStack.push(withRecordset ?? "");
    if (/^End With\b/i.test(code)) withStack.pop();
    const receiver = VBA_EDIT.exec(executable)?.[1]?.toLowerCase();
    if (receiver !== undefined) {
      const declaration = open.get(receiver || withStack.at(-1) || "");
      if (declaration) add(declaration, "PG006");
    }
    if (
      /\bOpenRecordset\s*\(\s*\uE000\d+\uE001/i.test(code) &&
      /^\[?MSysObjects\]?$/i.test(row.literals[0] ?? "")
    ) {
      add(row, "PG007");
    }
  }
  return [...findings.values()].sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

/** Rules that apply to a bare SQL text (no VBA interpolation), e.g. SQL stored in a table. */
export function lintPostgresSqlText(sql: string): PostgresRule[] {
  const origin: Statement = { code: "", literals: [], line: 1 };
  const query = makeQuery(origin, [{ text: sql }]);
  return sqlRules(query, new Set(), "").filter((rule) => rule !== "PG001" && rule !== "PG009");
}
