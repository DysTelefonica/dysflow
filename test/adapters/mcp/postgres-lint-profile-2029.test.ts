import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveMcpAccessContextForInput } from "../../../src/adapters/mcp/stdio";
import { createDysflowMcpTools } from "../../../src/adapters/mcp/tools";
import { VbaSyncAdapter } from "../../../src/adapters/vba-sync/vba-sync-adapter";
import { successResult } from "../../../src/core/contracts/index";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup";

const cases = [
  ["PG001", 'id = DMax("id", "Users") + 1', 'id = AltaConID("Users")', 1],
  [
    "PG002",
    "db.Execute \"SELECT * FROM Users WHERE surname LIKE 'Ab*'\"",
    "db.Execute \"SELECT * FROM Users WHERE surname LIKE 'Ab%'\"",
    1,
  ],
  [
    "PG003",
    'db.Execute "DELETE FROM Users WHERE created = #01/02/2026#"',
    'db.Execute "DELETE FROM Users WHERE created = " & SqlFechaIso(stamp)',
    1,
  ],
  [
    "PG004",
    'db.Execute "UPDATE Users SET created = Now()"',
    'db.Execute "UPDATE Users SET created = CURRENT_TIMESTAMP"',
    1,
  ],
  [
    "PG005",
    "Dim enabled As Boolean\n    enabled = rs!IsEnabled",
    "Dim enabled As Boolean\n    enabled = Nz(rs!IsEnabled, False)",
    2,
  ],
  [
    "PG006",
    'Set rs = db.OpenRecordset("Users", dbOpenDynaset)\n    rs.Edit',
    'Set rs = db.OpenRecordset("Users", dbOpenDynaset, dbSeeChanges)\n    rs.Edit',
    1,
  ],
  [
    "PG007",
    'db.Execute "SELECT Name FROM [MSysObjects]"',
    'db.Execute "SELECT Name FROM UserCatalog"',
    1,
  ],
  [
    "PG008",
    `db.Execute "UPDATE Users SET Notes = '" & notes & "'"`,
    'query.SQL = "UPDATE Users SET Notes = [pNotes]"\n    query.Parameters("pNotes") = notes',
    1,
  ],
] as const;

const source = (body: string) =>
  `Option Compare Database\nOption Explicit\nPublic Sub Demo()\n    ${body}\nEnd Sub\n`;

type Finding = { rule: string; severity: string; file: string; line: number; fix: string };
const postgres = (findings: Finding[]) => findings.filter(({ rule }) => /^PG\d{3}$/.test(rule));

describe("project PostgreSQL lint profile (#2029)", () => {
  let root: string;
  let destinationRoot: string;
  let classPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dysflow-pg-lint-"));
    destinationRoot = join(root, "src");
    const forms = join(destinationRoot, "forms");
    await mkdir(forms, { recursive: true });
    await mkdir(join(root, ".dysflow"));
    await writeFile(join(forms, "Form_Profile.form.txt"), "Version =21\nBegin Form\nEnd\n");
    classPath = join(forms, "Form_Profile.cls");
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function configure(lint?: { profile?: string; alikeEscapeHelper?: string }) {
    await writeFile(
      join(root, ".dysflow", "project.json"),
      JSON.stringify({
        id: "pg-profile",
        accessPath: "front.accdb",
        destinationRoot: "src",
        capabilities: { lint },
      }),
    );
  }

  async function reportModule(code?: string, extra: Record<string, unknown> = {}) {
    const tool = createDysflowMcpTools({
      services: {
        vbaService: { execute: async () => successResult({}) },
        queryService: { execute: async () => successResult({ rows: [] }) },
        diagnosticsService: { run: async () => successResult({ checks: [] }) },
      },
      accessContextResolver: (input) =>
        resolveMcpAccessContextForInput(input, undefined, { cwd: root, env: {} }),
    }).find(({ name }) => name === "lint_module");
    if (!tool) throw new Error("Missing lint_module");
    const result = await tool.handler({
      module: "Demo",
      ...(code === undefined ? {} : { source: code }),
      ...extra,
      cwd: root,
    });
    expect(result.isError).toBe(false);
    return result.content[0]?.text ?? "{}";
  }

  async function reportForm(code: string, overrides: Record<string, unknown> = {}) {
    return (await reportFormFull(code, overrides)) as { diagnostics: Finding[] };
  }

  async function reportFormFull(code: string, overrides: Record<string, unknown> = {}) {
    await writeFile(classPath, code);
    const adapter = new VbaSyncAdapter({
      preflightCleanup: noopPreflightCleanup(),
      executor: async () => {
        throw new Error("Lint must not spawn Access");
      },
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      cwd: root,
      env: {},
    });
    const result = await adapter.execute("lint_form_code", {
      cwd: root,
      moduleNames: ["Form_Profile"],
      ...overrides,
    });
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.data as { diagnostics: Finding[]; skippedRules?: unknown[] };
  }

  it.each(cases)(
    "%s identifies the incompatible form and accepts the corrected form",
    async (rule, bad, good, line) => {
      await configure({ profile: "postgres" });
      for (const [body, expected] of [
        [bad, rule],
        [good, undefined],
      ] as const) {
        const code = source(body);
        const module = postgres(JSON.parse(await reportModule(code)).flatDiagnostics);
        const form = postgres((await reportForm(code)).diagnostics);
        if (expected === undefined) {
          expect(module).toEqual([]);
          expect(form).toEqual([]);
        } else {
          for (const [findings, file] of [
            [module, "Demo"],
            [form, classPath],
          ] as const) {
            expect(findings).toEqual([
              expect.objectContaining({
                rule: expected,
                file,
                line: line + 3,
                severity: "warning",
                fix: expect.stringMatching(/\S/),
              }),
            ]);
          }
        }
      }
    },
  );

  it("reports unescaped ALIKE interpolation but accepts a helper call or fixed literal (#2034)", async () => {
    await configure({ profile: "postgres" });
    const code = source(`db.Execute "SELECT * FROM Users WHERE surname ALIKE '%" & txtBuscar & "%'"
    db.Execute "SELECT * FROM Users WHERE surname ALIKE '" & SqlAlikeContiene(txtBuscar) & "'"
    db.Execute "SELECT * FROM Users WHERE surname ALIKE '%abc%'"
    db.Execute "SELECT * FROM Users WHERE surname ALIKE '" & SqlAlikeContiene(txtBuscar) + Other(txtBuscar) & "'"
    db.Execute "SELECT * FROM Users WHERE surname ALIKE " & pattern
    db.Execute "SELECT * FROM Users WHERE surname ALIKE " & SqlAlikeContiene(txtBuscar)`);
    for (const [findings, file] of [
      [postgres(JSON.parse(await reportModule(code)).flatDiagnostics), "Demo"],
      [postgres((await reportForm(code)).diagnostics), classPath],
    ] as const) {
      expect(findings).toEqual(
        [4, 7, 8].map((line) =>
          expect.objectContaining({
            rule: "PG009",
            severity: "warning",
            file,
            line,
            fix: expect.stringContaining("access-sql-like-portable"),
          }),
        ),
      );
    }
    await configure();
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([]);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual([]);
  });

  it("detects unsafe interpolation in a parenthesized ALIKE operand", async () => {
    await configure({ profile: "postgres" });
    const code = source(
      `db.Execute "SELECT * FROM Users WHERE surname ALIKE ('%" & txtBuscar & "%')"`,
    );
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([
      expect.objectContaining({ rule: "PG009", line: 4 }),
    ]);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual([
      expect.objectContaining({ rule: "PG009", line: 4 }),
    ]);
  });

  it("allows nested escape calls with parentheses inside VBA string arguments", async () => {
    await configure({ profile: "postgres" });
    const code = source(
      `db.Execute "SELECT * FROM Users WHERE surname ALIKE '" & SqlAlikeContiene(Replace(txtBuscar, ")", "")) & "'"`,
    );
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([]);
    expect(postgres((await reportForm(code, { strict: true })).diagnostics)).toEqual([]);
  });

  it("limits ALIKE interpolation checks to the pattern", async () => {
    await configure({ profile: "postgres" });
    const code = source(
      `db.Execute "SELECT * FROM Users WHERE surname ALIKE '%abc%' AND id=" & id`,
    );
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([]);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual([]);
  });

  it("uses the configured ALIKE escape helper instead of the default (#2034)", async () => {
    await configure({ profile: "postgres", alikeEscapeHelper: "EscapeSearch" });
    const code =
      source(`db.Execute "SELECT * FROM Users WHERE surname ALIKE '" & escapesearch(Trim(txtBuscar)) & "'"
    db.Execute "SELECT * FROM Users WHERE surname ALIKE '" & SqlAlikeContiene(txtBuscar) & "'"`);
    const match = [expect.objectContaining({ rule: "PG009", line: 5 })];
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual(match);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual(match);
    expect(postgres((await reportForm(code, { destinationRoot })).diagnostics)).toEqual(match);
    expect(postgres((await reportForm(code, { sourceRoot: destinationRoot })).diagnostics)).toEqual(
      match,
    );
  });

  it("PG010 warns when IsNull guards a recordset fill without IsEmpty or Nz (#2035)", async () => {
    await configure({ profile: "postgres" });
    const code = source(`Dim rs As DAO.Recordset
    If IsNull(v) Then rs.Fields(n).Value = Null Else rs.Fields(n).Value = v
    If IsNull(v) Or IsEmpty(v) Then rs.Fields(n).Value = Null Else rs.Fields(n).Value = v
    If IsNull(v) Then rs!Total = Null Else rs!Total = Nz(v, 0)
    If IsNull(v) Then
        rs!Total = Null
    Else
        rs!Total = v
    End If
    If IsNull(w) Then x = Null Else x = w`);
    const match = [5, 8].map((line) =>
      expect.objectContaining({
        rule: "PG010",
        severity: "warning",
        line,
        fix: expect.stringContaining("access-alta-con-id"),
      }),
    );
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual(match);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual(match);
    await configure();
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([]);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual([]);
  });

  const schema = {
    Contratos: [
      { name: "esSuministradorAD", type: "Boolean", nullable: false },
      { name: "opcional", type: "Boolean", nullable: true },
      { name: "Nombre", type: "Text", nullable: false },
    ],
  };
  const variantModule = (assignment: string) =>
    `Option Compare Database\nOption Explicit\nPrivate m_esSuministradorAD As Variant\nPrivate m_opcional As Variant\nPublic Sub Demo()\n    Dim rs As DAO.Recordset\n    Set rs = CurrentDb.OpenRecordset("Contratos", dbOpenDynaset, dbSeeChanges)\n    ${assignment}\nEnd Sub\n`;

  it("PG011 warns on a Variant written to a required Yes/No field and accepts Nz (#2035)", async () => {
    await configure({ profile: "postgres" });
    const bad = variantModule("rs!esSuministradorAD = m_esSuministradorAD");
    const good = variantModule("rs!esSuministradorAD = Nz(m_esSuministradorAD, 0)");
    const optional = variantModule("rs!opcional = m_opcional");
    const text = variantModule('rs.Fields("esSuministradorAD").Value = True');
    const viaFields = variantModule('rs.Fields("esSuministradorAD").Value = m_esSuministradorAD');
    const checked = variantModule(
      "If IsEmpty(m_esSuministradorAD) Then m_esSuministradorAD = 0\n    rs!esSuministradorAD = m_esSuministradorAD",
    );
    const input = { backendSchema: schema };
    for (const [code, lines] of [
      [bad, [8]],
      [viaFields, [8]],
      [good, []],
      [optional, []],
      [text, []],
      [checked, []],
    ] as const) {
      const expected = lines.map((line) =>
        expect.objectContaining({
          rule: "PG011",
          severity: "warning",
          line,
          fix: expect.stringContaining("access-alta-con-id"),
        }),
      );
      const moduleReport = await reportModule(code, input);
      expect(postgres(JSON.parse(moduleReport).flatDiagnostics)).toEqual(expected);
      expect(postgres((await reportForm(code, input)).diagnostics)).toEqual(expected);
      expect(JSON.parse(moduleReport).skippedRules).toEqual([]);
    }
  });

  it("PG011 is reported as skipped, never passed, without a backend schema (#2035)", async () => {
    await configure({ profile: "postgres" });
    const code = variantModule("rs!esSuministradorAD = m_esSuministradorAD");
    const module = JSON.parse(await reportModule(code));
    expect(postgres(module.flatDiagnostics)).toEqual([]);
    expect(module.skippedRules).toEqual([
      expect.objectContaining({ rule: "PG011", reason: expect.stringContaining("schema") }),
    ]);
    expect(((await reportFormFull(code)).skippedRules as unknown[]).length).toBe(1);
  });

  it("runs neither PG010 nor PG011 when the postgres profile is off (#2035)", async () => {
    await configure();
    const code = variantModule(
      "rs!esSuministradorAD = m_esSuministradorAD\n    If IsNull(v) Then rs!x = Null Else rs!x = v",
    );
    const input = { backendSchema: schema };
    const module = JSON.parse(await reportModule(code, input));
    expect(postgres(module.flatDiagnostics)).toEqual([]);
    expect(module.skippedRules).toBeUndefined();
    expect(postgres((await reportForm(code, input)).diagnostics)).toEqual([]);
    expect((await reportFormFull(code, input)).skippedRules).toBeUndefined();
  });

  it("ignores SQL-like prose, comments and VBA date functions outside SQL", async () => {
    await configure({ profile: "postgres" });
    const code = source(
      `' db.Execute "SELECT Now() FROM MSysObjects"\n    Debug.Print "SELECT Now() FROM MSysObjects"\n    stamp = Now()`,
    );
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([]);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual([]);
  });

  it("uses the project profile with either explicit form source-root override", async () => {
    await configure({ profile: "postgres" });
    const code = source(cases[3][1]);
    for (const rootKey of ["destinationRoot", "sourceRoot"]) {
      expect(
        postgres((await reportForm(code, { [rootKey]: destinationRoot })).diagnostics),
      ).toEqual([expect.objectContaining({ rule: "PG004", file: classPath, line: 4 })]);
    }
  });

  it("requires a recordset receiver for parenthesized PG005 field access", async () => {
    await configure({ profile: "postgres" });
    const code = source(`Dim enabled As Boolean
    Dim rs As DAO.Recordset
    enabled = CBool("True")
    enabled = IsFeatureEnabled("Invoices")
    enabled = rs("Enabled")`);
    const module = postgres(JSON.parse(await reportModule(code)).flatDiagnostics);
    const form = postgres((await reportForm(code, { strict: true })).diagnostics);
    expect(module).toEqual([
      expect.objectContaining({ rule: "PG005", line: 8, severity: "warning" }),
    ]);
    expect(form).toEqual([expect.objectContaining({ rule: "PG005", line: 8, severity: "error" })]);
  });

  it("requires dbSeeChanges to be guaranteed in OpenRecordset Options", async () => {
    await configure({ profile: "postgres" });
    const code =
      source(`Set rs = db.OpenRecordset("Users", dbOpenDynaset, IIf(useFlags, dbSeeChanges, 0))
    rs.Edit
    Set rs = db.OpenRecordset("Users", dbOpenDynaset, dbSeeChanges Or dbReadOnly)
    rs.Edit
    Set rs = db.OpenRecordset("Users", dbOpenDynaset, (dbSeeChanges) Or dbReadOnly)
    rs.Edit
    Set rs = db.OpenRecordset("Users", dbOpenDynaset, Options:=((dbReadOnly Or dbSeeChanges) Or 0))
    rs.Edit`);
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([
      expect.objectContaining({ rule: "PG006", line: 4 }),
    ]);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual([
      expect.objectContaining({ rule: "PG006", line: 4 }),
    ]);
  });

  it("covers QueryDef Options, CreateQueryDef inline SQL, Nz(DMax)+1 and escaped LIKE", async () => {
    await configure({ profile: "postgres" });
    const code = source(`Set qdf = db.CreateQueryDef("", "SELECT Now() AS Stamp FROM Users")
    Set rs = qdf.OpenRecordset(dbOpenDynaset, dbSeeChanges)
    rs.Edit
    Set rs = qdf.OpenRecordset(dbOpenDynaset)
    rs.Edit
    nextId = Nz(DMax("ID", "Users"), 0) + 1
    db.Execute "DELETE FROM Users WHERE Surname LIKE 'O''Brien*'"`);
    const expected = [
      { rule: "PG001", line: 9 },
      { rule: "PG002", line: 10 },
      { rule: "PG004", line: 4 },
      { rule: "PG006", line: 7 },
    ];
    const brief = (findings: Finding[]) =>
      postgres(findings)
        .map(({ rule, line }) => ({ rule, line }))
        .sort((a, b) => a.rule.localeCompare(b.rule));
    expect(brief(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual(expected);
    expect(brief((await reportForm(code)).diagnostics)).toEqual(expected);
  });

  it("reports the managed filename and line for a continued SQL assignment", async () => {
    await configure({ profile: "postgres" });
    const modules = join(destinationRoot, "modules");
    const file = join(modules, "Demo.bas");
    await mkdir(modules);
    await writeFile(
      file,
      source(
        `sql = "SELECT * FROM Users" & _\n        " WHERE surname LIKE 'Ab?'"\n    CurrentDb.Execute sql`,
      ),
    );
    const report = JSON.parse(await reportModule());
    expect(postgres(report.flatDiagnostics)).toEqual([
      expect.objectContaining({
        rule: "PG002",
        severity: "warning",
        file,
        line: 4,
        fix: expect.any(String),
      }),
    ]);
  });

  it.each([
    [
      "PG001",
      `Set rs = db.OpenRecordset("SELECT MAX(id) AS MaxValue FROM T")
If Not rs.EOF Then maxId = Nz(rs!MaxValue, 0)
nextId = maxId + 1`,
    ],
    [
      "PG001",
      `sql = "SELECT Max(id) AS MaxValue FROM T"
Set qdf = db.CreateQueryDef("", sql)
Set rs = qdf.OpenRecordset(dbOpenSnapshot)
With rs
  maxId = .Fields("MaxValue")
End With
nextId = maxId + 1`,
    ],
    [
      "PG002",
      `sql = "SELECT * FROM T"
sql = sql & " WHERE Name LIKE 'A*'"
CurrentDb.Execute sql`,
    ],
    [
      "PG003",
      `sql = "UPDATE Data SET DateField=#" & Format(stamp, "mm/dd/yyyy") & "# " & _
      "WHERE id=1"
getdb().Execute sql`,
    ],
    [
      "PG005",
      `Public Property Let Enabled(ByVal value As Boolean)
End Property
Sub Load()
Me.Enabled = rs!Enabled
End Sub`,
    ],
    ["PG008", `db.Execute "UPDATE T SET Notes = '" & Left$(notes, 999) & "'"`],
    ["PG008", `db.Execute "UPDATE T SET A = '" & Left$(shortText, 10) & "', B = '" & notes & "'"`],
  ])("detects %s in multi-step or conditional source", async (rule, code) => {
    await configure({ profile: "postgres" });
    expect(
      postgres(JSON.parse(await reportModule(code)).flatDiagnostics).map((finding) => finding.rule),
    ).toContain(rule);
    expect(postgres((await reportForm(code)).diagnostics).map((finding) => finding.rule)).toContain(
      rule,
    );
  });

  it("respects a local non-Boolean shadow and bounded text interpolation", async () => {
    await configure({ profile: "postgres" });
    const code = `Public b As Boolean
Sub Demo()
Dim b As String
b = rs!X
db.Execute "UPDATE T SET A = '" & Left$(b, 10) & "'"
End Sub`;
    expect(postgres(JSON.parse(await reportModule(code)).flatDiagnostics)).toEqual([]);
    expect(postgres((await reportForm(code)).diagnostics)).toEqual([]);
  });

  it("leaves default lint output unchanged with no profile selected", async () => {
    const code = source(cases[3][1]);
    await configure();
    const module = await reportModule(code);
    const form = await reportForm(code);
    await configure({});
    expect(await reportModule(code)).toBe(module);
    expect(await reportForm(code)).toEqual(form);
    expect(postgres(JSON.parse(module).flatDiagnostics)).toEqual([]);
    expect(postgres(form.diagnostics)).toEqual([]);
  });
});
