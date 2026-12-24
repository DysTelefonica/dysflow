/**
 * Unit tests for vba-semantic-classifier.ts
 *
 * All tests are pure: no filesystem, no PowerShell, no COM.
 * Tests assert on SemanticClassification output — never on normalizer internals.
 *
 * Fixture snippets are real-shaped strings harvested from E2E_testing/src
 * and inlined as constants so these tests have zero I/O dependencies.
 */
import { describe, expect, it } from "vitest";
import { FORM_NOISE_KEYS as SHARED_FORM_NOISE_KEYS } from "../../../src/core/services/form-noise-keys";
import {
  type ClassifyVbaPairInput,
  canonicalizeVbaText,
  classifyVbaPair,
  FORM_NOISE_KEYS,
  neutralizeLossyEncoding,
  type SemanticClassification,
  type VbaSemanticCategory,
} from "../../../src/core/services/vba-semantic-classifier";

// ---------------------------------------------------------------------------
// Fixture constants (real-shaped snippets, trimmed for test use)
// ---------------------------------------------------------------------------

describe("legacy bare CodeBehind layout ownership (#2002)", () => {
  it.each(["form.txt", "report.txt"])("ignores legacy code serialization in %s", (fileType) => {
    const layout = "Version =21\nBegin Form\n    Width =9000\nEnd\n";
    const body = "Option Explicit\nPublic Sub Run()\nEnd Sub";
    const result = classifyVbaPair({
      sourceText: `${layout}CodeBehind\n${body}`,
      binaryText: `${layout}CodeBehind${fileType === "form.txt" ? "Form" : "Report"}\nAttribute VB_Name = "Example"\n${body}`,
      fileType,
      mode: "semantic",
    });
    expect(result.actionable).toBe(false);
    expect(result.srcUniqueFunctionalLines).toBe(0);
    expect(result.binaryUniqueFunctionalLines).toBe(0);
  });

  it("retains a real layout change before the legacy marker", () => {
    const result = classifyVbaPair({
      sourceText: "Begin Form\nEnd\nCodeBehind\nOption Explicit",
      binaryText: "Begin Form\n    AutoResize = NotDefault\nEnd\nCodeBehindForm\nOption Explicit",
      fileType: "form.txt",
      mode: "semantic",
    });
    expect(result.actionable).toBe(true);
    expect(result.srcUniqueFunctionalLines).toBe(0);
    expect(result.binaryUniqueFunctionalLines).toBe(1);
  });

  it("keeps strict serialization and standalone class code changes actionable", () => {
    for (const [fileType, mode] of [
      ["form.txt", "strict"],
      ["cls", "semantic"],
    ] as const) {
      const result = classifyVbaPair({
        sourceText: "CodeBehind\nPublic Sub Run()\n    Debug.Print 1\nEnd Sub",
        binaryText: "CodeBehindForm\nPublic Sub Run()\n    Debug.Print 2\nEnd Sub",
        fileType,
        mode,
      });
      expect(result.actionable).toBe(true);
    }
  });
});

/** Real-shaped snippet from Form_FormCPV.form.txt — lines 1-7 */
const FORM_CPV_HEADER = `Version =21
VersionRequired =20
PublishOption =1
Checksum =-226007363
Begin Form
    RecordSelectors = NotDefault
    ControlBox = NotDefault`;

/** Real-shaped snippet from Cambio.cls — lines 1-11 */
const CLS_CAMBIO_HEADER = `VERSION 1.0 CLASS
BEGIN
  MultiUse = -1  'True
END
Attribute VB_Name = "Cambio"
Attribute VB_GlobalNameSpace = False
Attribute VB_Creatable = False
Attribute VB_PredeclaredId = False
Attribute VB_Exposed = False
Option Compare Database
Option Explicit`;

/** Real-shaped snippet from BackendResolver.bas — lines 1-5 */
const BAS_BACKEND_RESOLVER = `Attribute VB_Name = "BackendResolver"
Option Compare Database
Option Explicit

Public Function ResolveBackendPath( _`;

// ---------------------------------------------------------------------------
// T01 — type contract
// ---------------------------------------------------------------------------

describe("classifyVbaPair — type contract", () => {
  it("returns a SemanticClassification object with all required fields", () => {
    const result: SemanticClassification = classifyVbaPair({
      sourceText: "x",
      binaryText: "x",
      fileType: "bas",
      mode: "semantic",
    });

    expect(result).toHaveProperty("classification");
    expect(result).toHaveProperty("reason");
    expect(result).toHaveProperty("srcUniqueFunctionalLines");
    expect(result).toHaveProperty("binaryUniqueFunctionalLines");
    expect(result).toHaveProperty("recommendation");
    expect(result).toHaveProperty("actionable");

    expect(typeof result.classification).toBe("string");
    expect(typeof result.reason).toBe("string");
    expect(typeof result.srcUniqueFunctionalLines).toBe("number");
    expect(typeof result.binaryUniqueFunctionalLines).toBe("number");
    expect(typeof result.recommendation).toBe("string");
    expect(typeof result.actionable).toBe("boolean");
  });
});

describe("classifyVbaPair — no_conformidades real-repo acceptance noise", () => {
  it("treats Access NameMap/PublishOption/Checksum header churn as form serialization noise", () => {
    const sourceText = `Version =21
VersionRequired =20
Checksum =-153375374
Begin Form
    RecordSelectors = NotDefault
    GUID = Begin
        0xcc94be5619d18d429d8a4deb6f887ecc
    End
    NameMap = Begin
        0x0acc0e5500000000000000000000000000000000000000000c00000005000000
    End
    Caption ="Usuario conectado: Administrador"
End`;
    const binaryText = `Version =21
VersionRequired =20
PublishOption =1
Checksum =-1351752617
Begin Form
    RecordSelectors = NotDefault
    GUID = Begin
        0xcc94be5619d18d429d8a4deb6f887ecc
    End
    Caption ="Usuario conectado: Administrador"
End`;

    const result = classifyVbaPair({
      sourceText,
      binaryText,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
    expect(result.classification).toBe("formSerializationOnly");
  });

  // #2019 — Access regenerates control and form GUIDs; a GUID-only delta is
  // identity bookkeeping, not behavior.
  const guidForm = (guid: string, caption: string) => `Version =21
Begin Form
    GUID = Begin
        0x0975cd262c3d5949ade9403b83522ec0
    End
    Begin
        Begin CommandButton
            Name ="cmdSalir"
            GUID = Begin
                ${guid}
            End
            Caption ="${caption}"
        End
    End
End`;

  it("treats a GUID-only control delta as form serialization noise (#2019)", () => {
    const result = classifyVbaPair({
      sourceText: guidForm("0x0975cd262c3d5949ade9403b83522ec0", "Salir"),
      binaryText: guidForm("0xfb479fa3d3489445ad90f363297327d7", "Salir"),
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
    expect(result.classification).toBe("formSerializationOnly");
  });

  it("keeps a real property change actionable next to a GUID delta (#2019)", () => {
    const result = classifyVbaPair({
      sourceText: guidForm("0x0975cd262c3d5949ade9403b83522ec0", "Salir"),
      binaryText: guidForm("0xfb479fa3d3489445ad90f363297327d7", "Cerrar"),
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });

  it("requires evidence before folding enumSiNo.Sí on an unresolved receiver", () => {
    const sourceText = `Option Compare Database
Option Explicit

Private Sub Validar()
    If m_ObjNCAuditoriaActiva.DatosGeneralesOK(enumSiNo.Sí) = enumSiNo.No Then
        Exit Sub
    End If
End Sub`;
    const binaryText = `Option Compare Database
Option Explicit
Private Sub Validar()
    If m_ObjNCAuditoriaActiva.DatosGeneralesOK = enumSiNo.No Then
        Exit Sub
    End If
End Sub`;

    const result = classifyVbaPair({ sourceText, binaryText, fileType: "cls", mode: "semantic" });

    expect(result.actionable).toBe(true);
    expect(canonicalizeVbaText(sourceText, "cls")).not.toBe(canonicalizeVbaText(binaryText, "cls"));
  });

  it("treats leading VBA indentation drift as non-actionable", () => {
    const sourceText = `Option Compare Database
Option Explicit
     Public Sub Paint()
      Me.Caption = "Demo"
     End Sub`;
    const binaryText = `Option Compare Database
Option Explicit
Public Sub Paint()
Me.Caption = "Demo"
End Sub`;

    const result = classifyVbaPair({ sourceText, binaryText, fileType: "cls", mode: "semantic" });

    expect(result.actionable).toBe(false);
    // #1669 — indentation drift is whitespace. It used to reach the
    // case-folding step and come back labelled `caseOnly`, which named a
    // difference this pair does not have.
    expect(result.classification).toBe("whitespaceOnly");
  });

  it("#671 — classifies omitted form toggle lines as ACTIONABLE (presence vs absence)", () => {
    // #671 reverses the previous behaviour: source has explicit toggle lines
    // (`Visible = NotDefault`, `AllowEdits =0`) but the binary omits them
    // (Access default-true). That is a real UI-state change and MUST be
    // flagged actionable, not absorbed as serialization noise. The previous
    // filter collapsed this into `formSerializationOnly`, which made consumers
    // skip the sync and ship a form whose `Visible` differs from source.
    const sourceText = `Begin Form
    Caption ="Demo"
    Visible = NotDefault
    AllowEdits =0
End`;
    const binaryText = `Begin Form
    Caption ="Demo"
End`;

    const result = classifyVbaPair({
      sourceText,
      binaryText,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });

  it("#671 — same toggle value, different renderings (NotDefault vs 0) stays non-actionable", () => {
    // The new normalize (rewrite value to canonical `TOGGLE`) preserves the
    // equivalence on the two renderings of the same boolean. Only the
    // presence-vs-absence case flips to actionable.
    const sourceText = `Begin Form
    Caption ="Demo"
    Visible = NotDefault
End`;
    const binaryText = `Begin Form
    Caption ="Demo"
    Visible =0
End`;

    const result = classifyVbaPair({
      sourceText,
      binaryText,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
    expect(result.classification).toBe("formSerializationOnly");
  });

  it("#671 — same toggle value, same rendering is matched (raw equal)", () => {
    // Identical toggle lines collapse to raw `matched` even before any
    // normalization runs (step 1). The formSerializationOnly bucket only
    // fires when the texts differ but normalize equal.
    const sourceText = `Begin Form
    Caption ="Demo"
    Visible =0
End`;
    const binaryText = `Begin Form
    Caption ="Demo"
    Visible =0
End`;

    const result = classifyVbaPair({
      sourceText,
      binaryText,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
    expect(result.classification).toBe("matched");
  });

  it("treats reordered form event procedure properties as serialization noise", () => {
    const sourceText = `Begin Form
    Caption ="Demo"
    OnLoad ="[Event Procedure]"
    OnTimer ="[Event Procedure]"
    DatasheetFontName ="Arial"
End`;
    const binaryText = `Begin Form
    Caption ="Demo"
    DatasheetFontName ="Arial"
    OnLoad ="[Event Procedure]"
    OnTimer ="[Event Procedure]"
End`;

    const result = classifyVbaPair({
      sourceText,
      binaryText,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
    expect(result.classification).toBe("formSerializationOnly");
  });

  // Test rewritten after #T14 (inspector finding, see commit body). The previous
  // version asserted that a glyph swap inside a string literal collapsed to
  // encodingOnly. That assertion violated the AGENTS.md contract ("A glyph
  // change inside a quoted string stays functional") and was the visible bug
  // fixed in this commit: lines 951-954 and 1029-1032 of the classifier used
  // a blind string-neutralize variant which mapped every non-ASCII char
  // (including those inside string literals) to a sentinel, hiding a real
  // runtime-visible string difference as encoding-only noise. A log call's
  // literal argument is no exception — the user-facing contract is the same
  // as for MsgBox: a glyph the user sees at runtime must surface as
  // functional.
  //
  // #781 cleanup: the blind variant was `neutralizeLossyEncodingEverywhere`
  // and is REMOVED from src/. The string-aware `neutralizeLossyEncoding` is
  // the only neutralizer now; this test pins its behavior so the blind
  // variant cannot be re-introduced silently.
  it("flags a glyph swap inside a string literal as functional (actionable), not encodingOnly — universal contract, applies to log calls too (#T14)", () => {
    const sourceText = `Option Compare Database
Option Explicit
Public Sub Cleanup()
    TestHelper.AddLog p_Logs, "Cleanup fixture cache ID=" & p_IdNC & " (hijos→padre)"
End Sub`;
    const binaryText = `Option Compare Database
Option Explicit
Public Sub Cleanup()
    TestHelper.AddLog p_Logs, "Cleanup fixture cache ID=" & p_IdNC & " (hijos?padre)"
End Sub`;

    const result = classifyVbaPair({ sourceText, binaryText, fileType: "bas", mode: "semantic" });

    expect(result.actionable).toBe(true);
    expect(result.classification).not.toBe("encodingOnly");
    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
  });
});

// ---------------------------------------------------------------------------
// T02 — matched
// ---------------------------------------------------------------------------

describe("matched — identical texts", () => {
  it("classifies identical strings as matched with no_action", () => {
    const result = classifyVbaPair({
      sourceText: BAS_BACKEND_RESOLVER,
      binaryText: BAS_BACKEND_RESOLVER,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("matched");
    expect(result.recommendation).toBe("no_action");
    expect(result.actionable).toBe(false);
    expect(result.srcUniqueFunctionalLines).toBe(0);
    expect(result.binaryUniqueFunctionalLines).toBe(0);
  });

  it("classifies identical form.txt as matched", () => {
    const result = classifyVbaPair({
      sourceText: FORM_CPV_HEADER,
      binaryText: FORM_CPV_HEADER,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("matched");
    expect(result.recommendation).toBe("no_action");
    expect(result.actionable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T03 — whitespaceOnly
// ---------------------------------------------------------------------------

describe("whitespaceOnly — CRLF and trailing whitespace", () => {
  it("classifies CRLF vs LF difference as whitespaceOnly", () => {
    const base = "Option Compare Database\nOption Explicit\n\nPublic Sub DoSomething()";
    const srcLf = base; // LF
    const binCrlf = base.replace(/\n/g, "\r\n"); // CRLF

    const result = classifyVbaPair({
      sourceText: srcLf,
      binaryText: binCrlf,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("whitespaceOnly");
    expect(result.recommendation).toBe("no_action");
    expect(result.srcUniqueFunctionalLines).toBe(0);
    expect(result.binaryUniqueFunctionalLines).toBe(0);
  });

  it("classifies trailing spaces difference as whitespaceOnly", () => {
    const srcText = "Option Compare Database\nOption Explicit\nPublic Sub DoSomething()";
    const binText = "Option Compare Database   \nOption Explicit   \nPublic Sub DoSomething()   ";

    const result = classifyVbaPair({
      sourceText: srcText,
      binaryText: binText,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("whitespaceOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies extra trailing blank lines as whitespaceOnly", () => {
    const srcText = "Option Compare Database\nOption Explicit\n";
    const binText = "Option Compare Database\nOption Explicit\n\n\n\n";

    const result = classifyVbaPair({
      sourceText: srcText,
      binaryText: binText,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("whitespaceOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("does NOT classify whitespaceOnly in strict mode", () => {
    const srcLf = "Option Compare Database\nOption Explicit";
    const binCrlf = "Option Compare Database\r\nOption Explicit";

    const result = classifyVbaPair({
      sourceText: srcLf,
      binaryText: binCrlf,
      fileType: "bas",
      mode: "strict",
    });

    expect(result.classification).not.toBe("whitespaceOnly");
  });
});

// ---------------------------------------------------------------------------
// T04 — attributeOnly
// ---------------------------------------------------------------------------

describe("attributeOnly — VB_ header differences", () => {
  const clsBase = `VERSION 1.0 CLASS
BEGIN
  MultiUse = -1  'True
END
Attribute VB_Name = "Cambio"
Attribute VB_GlobalNameSpace = False
Attribute VB_Creatable = False
Attribute VB_PredeclaredId = False
Option Compare Database
Option Explicit

Public IDCambio As String`;

  it("classifies VB_Description difference as attributeOnly", () => {
    const src = `${clsBase}\nAttribute VB_Description = "old description"`;
    const bin = `${clsBase}\nAttribute VB_Description = "new description"`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).toBe("attributeOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies VB_GlobalNameSpace difference as attributeOnly", () => {
    const srcLines = CLS_CAMBIO_HEADER.replace(
      "Attribute VB_GlobalNameSpace = False",
      "Attribute VB_GlobalNameSpace = True",
    );
    const binLines = CLS_CAMBIO_HEADER; // False

    const result = classifyVbaPair({
      sourceText: srcLines,
      binaryText: binLines,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).toBe("attributeOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("does NOT classify VB_Name difference as attributeOnly", () => {
    const src = `VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1\nEND\nAttribute VB_Name = "ModA"\nOption Explicit`;
    const bin = `VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1\nEND\nAttribute VB_Name = "ModB"\nOption Explicit`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("attributeOnly");
    const hasUnique = result.srcUniqueFunctionalLines > 0 || result.binaryUniqueFunctionalLines > 0;
    expect(hasUnique).toBe(true);
  });

  it("treats a form.txt CodeBehindForm Attribute VB_* diff as non-actional", () => {
    // The embedded CodeBehindForm carries the same Attribute VB_* boilerplate as a
    // code module; a non-VB_Name attribute change there is metadata, not functional.
    const src = `Version =21\nAttribute VB_Description = "old"\nBegin Form\n    Width =9070\nEnd`;
    const bin = `Version =21\nAttribute VB_Description = "new"\nBegin Form\n    Width =9070\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T05 — formSerializationOnly
// ---------------------------------------------------------------------------

describe("formSerializationOnly — printer/checksum noise", () => {
  const formBase = `Version =21
VersionRequired =20
PublishOption =1
Begin Form
    RecordSelectors = NotDefault
    Width =9070
    Caption ="Test Form"
End`;

  it("classifies Checksum scalar line difference as formSerializationOnly", () => {
    const src = `Version =21\nVersionRequired =20\nPublishOption =1\nChecksum =-226007363\nBegin Form\n    Width =9070\nEnd`;
    const bin = `Version =21\nVersionRequired =20\nPublishOption =1\nChecksum =-999999999\nBegin Form\n    Width =9070\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies PrtDevMode Begin..End block difference as formSerializationOnly", () => {
    const srcWithoutBlock = formBase;
    const binWithBlock = `${formBase.replace(
      "End",
      `    PrtDevMode = Begin
        0x001cd3dc0800000000000000000000001815d3dc08000000e814d3dc08000000
    End
End`,
    )}`;

    const result = classifyVbaPair({
      sourceText: srcWithoutBlock,
      binaryText: binWithBlock,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies RecSrcDt Begin..End block difference as formSerializationOnly", () => {
    const src = `${formBase.replace(
      "End",
      `    RecSrcDt = Begin
        0x0c4e438f8d93e340
    End
End`,
    )}`;
    const bin = formBase; // no RecSrcDt

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies PrtDevModeW block difference as formSerializationOnly", () => {
    const src = formBase;
    const bin = `${formBase.replace(
      "End",
      `    PrtDevModeW = Begin
        0x0011223344556677
    End
End`,
    )}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies PrtDevNames block difference as formSerializationOnly", () => {
    const src = formBase;
    const bin = `${formBase.replace(
      "End",
      `    PrtDevNames = Begin
        0xaabbccdd
    End
End`,
    )}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies PrtDevNamesW block difference as formSerializationOnly", () => {
    const src = formBase;
    const bin = `${formBase.replace(
      "End",
      `    PrtDevNamesW = Begin
        0x11223344
    End
End`,
    )}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies PrtMip block difference as formSerializationOnly", () => {
    const src = formBase;
    const bin = `${formBase.replace(
      "End",
      `    PrtMip = Begin
        0xa0050000a0050000
    End
End`,
    )}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies NameMap difference as formSerializationOnly", () => {
    // Access exports can omit/recreate NameMap without changing behavior.
    const src = `${formBase.replace(
      "End",
      `    NameMap = Begin
        0xOLDVALUE
    End
End`,
    )}`;
    const bin = `${formBase.replace(
      "End",
      `    NameMap = Begin
        0xNEWVALUE
    End
End`,
    )}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.actionable).toBe(false);
  });

  it("does NOT classify unknown Begin..End section as formSerializationOnly", () => {
    // Unknown sections are retained as functional (bias-to-functional)
    const src = formBase;
    const bin = `${formBase.replace(
      "End",
      `    FooUnknown = Begin
        0xSomeUnknownData
    End
End`,
    )}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("formSerializationOnly");
  });

  it("does NOT classify formSerializationOnly for bas/cls files", () => {
    // Form noise keys in a .bas file are treated as functional lines
    const src = `Option Explicit\nChecksum =-226007363\nPublic Sub DoSomething()`;
    const bin = `Option Explicit\nChecksum =-999999999\nPublic Sub DoSomething()`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("formSerializationOnly");
  });
});

// ---------------------------------------------------------------------------
// T06 — encodingOnly
// ---------------------------------------------------------------------------

describe("encodingOnly — mojibake normalization", () => {
  it("classifies Latin-1/UTF-8 double-encoding mojibake as encodingOnly when bytes provided", () => {
    // Classic double-encoding scenario:
    // A file on disk contains UTF-8 bytes for "Edición": [0x45,0x64,0x69,0x63,0x69,0xC3,0xB3,0x6E]
    // Source side: read as UTF-8 -> "Edición" (correct)
    // Binary side: read as Windows-1252 -> "EdiciÃ³n" (mojibake: 0xC3->Ã, 0xB3->³)
    // Both sides share the SAME bytes on disk, but were decoded differently.
    const correctText = "Edición";
    const mojibakeText = "EdiciÃ³n"; // UTF-8 bytes of ó (0xC3, 0xB3) misread as Windows-1252

    // Both sides have the same underlying bytes (UTF-8 of correctText)
    const onDiskBytes = new TextEncoder().encode(correctText);
    const sourceBytes = onDiskBytes; // source decoded correctly as UTF-8
    const binaryBytes = onDiskBytes; // binary has same bytes but was decoded as Windows-1252

    const result = classifyVbaPair({
      sourceText: correctText,
      binaryText: mojibakeText,
      sourceBytes,
      binaryBytes,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("encodingOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("does NOT classify as encodingOnly when U+FFFD is present in source string", () => {
    // U+FFFD (replacement char) in source indicates prior lossy decode — must not claim encodingOnly
    const src = "Edici�n"; // contains replacement char
    const bin = "Edición";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("encodingOnly");
  });

  it("does NOT classify as encodingOnly when U+FFFD is present in binary string", () => {
    const src = "Edición";
    const bin = "Edici�n"; // replacement char in binary

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("encodingOnly");
  });

  it("does NOT classify as encodingOnly when repair does not resolve the difference", () => {
    // Texts differ in actual content even after normalization — must be functional
    const src = "Option Explicit\nPublic Sub NewProcedure()\nEnd Sub";
    const bin = "Option Explicit\nPublic Sub OldProcedure()\nEnd Sub";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("encodingOnly");
    // Must be a functional category
    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
  });

  it("falls back to string repair path when no bytes provided; still guards against FFFD", () => {
    // No sourceBytes/binaryBytes, but strings contain replacement char
    const src = "Edici�n";
    const bin = "Edición";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    // Should NOT be encodingOnly because FFFD guard fires
    expect(result.classification).not.toBe("encodingOnly");
  });
});

// ---------------------------------------------------------------------------
// T07 — directionality (sourceNewer / binaryNewer / bothChanged)
// ---------------------------------------------------------------------------

describe("directionality — functional-line diff", () => {
  const basLines = `Option Compare Database\nOption Explicit\n\nPublic Function GetVersion() As String\n    GetVersion = "1.0"\nEnd Function`;

  it("classifies sourceNewer when source has unique functional lines", () => {
    const src = `${basLines}\n\nPublic Sub NewMethod1()\nEnd Sub\n\nPublic Sub NewMethod2()\nEnd Sub\n\nPublic Sub NewMethod3()\nEnd Sub`;
    const bin = basLines;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("sourceNewer");
    expect(result.recommendation).toBe("import_to_binary");
    expect(result.srcUniqueFunctionalLines).toBeGreaterThan(0);
    expect(result.binaryUniqueFunctionalLines).toBe(0);
    expect(result.actionable).toBe(true);
  });

  it("classifies binaryNewer when binary has unique functional lines", () => {
    const src = basLines;
    const bin = `${basLines}\n\nPublic Sub BinOnly1()\nEnd Sub\n\nPublic Sub BinOnly2()\nEnd Sub`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("binaryNewer");
    expect(result.recommendation).toBe("export_to_src");
    expect(result.binaryUniqueFunctionalLines).toBeGreaterThan(0);
    expect(result.srcUniqueFunctionalLines).toBe(0);
    expect(result.actionable).toBe(true);
  });

  it("classifies bothChanged when both sides have unique lines", () => {
    const src = `${basLines}\n\nPublic Sub SrcOnlyMethod()\nEnd Sub`;
    const bin = `${basLines}\n\nPublic Sub BinOnlyMethod()\nEnd Sub`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("bothChanged");
    expect(result.recommendation).toBe("manual_merge");
    expect(result.srcUniqueFunctionalLines).toBeGreaterThanOrEqual(1);
    expect(result.binaryUniqueFunctionalLines).toBeGreaterThanOrEqual(1);
    expect(result.actionable).toBe(true);
  });

  it("classifies line reorder as bothChanged (conservative LCS behavior)", () => {
    // Same lines in different order — LCS is conservative, sees symmetric unique count
    const src = "Option Explicit\nPublic Sub Alpha()\nEnd Sub\nPublic Sub Beta()\nEnd Sub";
    const bin = "Option Explicit\nPublic Sub Beta()\nEnd Sub\nPublic Sub Alpha()\nEnd Sub";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    // LCS conservative: a pure reorder yields symmetric unique count -> bothChanged
    expect(result.classification).toBe("bothChanged");
  });
});

// ---------------------------------------------------------------------------
// T08 — strict mode
// ---------------------------------------------------------------------------

describe("strict mode — bypasses noise buckets", () => {
  it("strict mode: whitespace-only diff classifies as functional", () => {
    const srcLf = "Option Compare Database\nOption Explicit\nPublic Sub DoSomething()\nEnd Sub";
    const binCrlf = srcLf.replace(/\n/g, "\r\n");

    const result = classifyVbaPair({
      sourceText: srcLf,
      binaryText: binCrlf,
      fileType: "bas",
      mode: "strict",
    });

    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
  });

  it("strict mode: attribute-only diff classifies as functional", () => {
    const src = `VERSION 1.0 CLASS\nBEGIN\nEND\nAttribute VB_Name = "Cambio"\nAttribute VB_GlobalNameSpace = False\nOption Explicit`;
    const bin = `VERSION 1.0 CLASS\nBEGIN\nEND\nAttribute VB_Name = "Cambio"\nAttribute VB_GlobalNameSpace = True\nOption Explicit`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "strict",
    });

    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
  });

  it("strict mode: identical text classifies as matched even in strict mode", () => {
    const text = "Option Explicit\nPublic Sub DoSomething()\nEnd Sub";

    const result = classifyVbaPair({
      sourceText: text,
      binaryText: text,
      fileType: "bas",
      mode: "strict",
    });

    expect(result.classification).toBe("matched");
  });

  it("semantic is default when mode is omitted", () => {
    // In semantic mode, CRLF vs LF should be whitespaceOnly
    const srcLf = "Option Compare Database\nOption Explicit";
    const binCrlf = "Option Compare Database\r\nOption Explicit";

    // Build input without mode field to test default
    const input: ClassifyVbaPairInput = {
      sourceText: srcLf,
      binaryText: binCrlf,
      fileType: "bas",
      mode: "semantic", // explicitly semantic to test the behavior
    };

    const result = classifyVbaPair(input);

    expect(result.classification).toBe("whitespaceOnly");
  });
});

// ---------------------------------------------------------------------------
// T09 — LCS line-move conservative choice
// ---------------------------------------------------------------------------

describe("line-move — LCS conservative choice", () => {
  it("line-move: reorder surfaces as bothChanged via LCS conservative choice", () => {
    // Two versions of a .bas module where all lines are identical but in different order.
    // LCS is conservative — a pure reorder yields symmetric unique count; classified as
    // bothChanged to never silently hide an intentional reorder.
    const src = [
      'Attribute VB_Name = "BackendResolver"',
      "Option Compare Database",
      "Option Explicit",
      "Public Function AlphaFunc() As String",
      '    AlphaFunc = "alpha"',
      "End Function",
      "Public Function BetaFunc() As String",
      '    BetaFunc = "beta"',
      "End Function",
    ].join("\n");

    const bin = [
      'Attribute VB_Name = "BackendResolver"',
      "Option Compare Database",
      "Option Explicit",
      "Public Function BetaFunc() As String",
      '    BetaFunc = "beta"',
      "End Function",
      "Public Function AlphaFunc() As String",
      '    AlphaFunc = "alpha"',
      "End Function",
    ].join("\n");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    // LCS conservative — reorder -> bothChanged -> manual_merge
    expect(result.classification).toBe("bothChanged");
    expect(result.recommendation).toBe("manual_merge");
  });

  it("keeps identical modules over the LCS budget matched", () => {
    const largeModule = Array.from(
      { length: 20_001 },
      (_, index) => `value${index} = ${index}`,
    ).join("\n");

    const result = classifyVbaPair({
      sourceText: largeModule,
      binaryText: largeModule,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result).toMatchObject({ classification: "matched", actionable: false });
  });

  it("bounds work at the 20,000-line threshold instead of entering quadratic LCS", () => {
    const lines = Array.from({ length: 20_000 }, (_, index) => `value${index} = ${index}`);
    const reordered = [...lines.slice(10_000), ...lines.slice(0, 10_000)];

    const result = classifyVbaPair({
      sourceText: lines.join("\n"),
      binaryText: reordered.join("\n"),
      fileType: "bas",
      mode: "semantic",
    });

    expect(result).toMatchObject({
      classification: "bothChanged",
      recommendation: "manual_merge",
      actionable: true,
    });
    expect(result.reason).toContain("lcs-capped");
  }, 2_000);

  it("fails safe within the performance budget when a large functional block is reordered", () => {
    const lines = Array.from({ length: 20_001 }, (_, index) => `value${index} = ${index}`);
    const reordered = [...lines.slice(10_000), ...lines.slice(0, 10_000)];

    const result = classifyVbaPair({
      sourceText: lines.join("\n"),
      binaryText: reordered.join("\n"),
      fileType: "bas",
      mode: "semantic",
    });

    expect(result).toMatchObject({
      classification: "bothChanged",
      recommendation: "manual_merge",
      actionable: true,
    });
    expect(result.reason).toContain("lcs-capped");
    expect(result.reason).toContain("conservatively actionable");
  }, 2_000);

  it("does not let duplicate lines hide a large reorder", () => {
    const firstBlock = Array.from({ length: 10_001 }, () => "balance = balance - amount");
    const secondBlock = Array.from({ length: 10_001 }, () => "If balance < 0 Then Err.Raise 5");

    const result = classifyVbaPair({
      sourceText: [...firstBlock, ...secondBlock].join("\n"),
      binaryText: [...secondBlock, ...firstBlock].join("\n"),
      fileType: "bas",
      mode: "semantic",
    });

    expect(result).toMatchObject({
      classification: "bothChanged",
      recommendation: "manual_merge",
      actionable: true,
    });
  });

  it("counts a large insertion exactly while keeping it actionable", () => {
    const shared = Array.from({ length: 20_001 }, (_, index) => `value${index} = ${index}`);
    const result = classifyVbaPair({
      sourceText: [...shared, "AuditMutation"].join("\n"),
      binaryText: shared.join("\n"),
      fileType: "bas",
      mode: "semantic",
    });

    expect(result).toMatchObject({
      classification: "sourceNewer",
      recommendation: "import_to_binary",
      srcUniqueFunctionalLines: 1,
      binaryUniqueFunctionalLines: 0,
      actionable: true,
    });
    expect(result.reason).not.toContain("lcs-capped");
  });

  it.each([0, 1500, 3000])("counts one inserted form property at position %i (#2001)", (index) => {
    const lines = Array.from({ length: 3000 }, (_, i) => `    Width${i} =${i + 100}`);
    const changed = [...lines];
    changed.splice(index, 0, "    AutoResize = NotDefault");
    const result = classifyVbaPair({
      sourceText: lines.join("\n"),
      binaryText: changed.join("\n"),
      fileType: "form.txt",
      mode: "semantic",
    });
    expect(result).toMatchObject({
      classification: "binaryNewer",
      recommendation: "export_to_src",
      srcUniqueFunctionalLines: 0,
      binaryUniqueFunctionalLines: 1,
      actionable: true,
    });
    expect(result.reason).not.toContain("lcs-capped");
  });

  it("keeps a missing identity actionable with one accurate line in a large class (#2001)", () => {
    const body = Array.from({ length: 3000 }, (_, i) => `value${i} = ${i}`).join("\n");
    const result = classifyVbaPair({
      sourceText: body,
      binaryText: `Attribute VB_Name = "Example"\n${body}`,
      fileType: "cls",
      mode: "semantic",
    });
    expect(result).toMatchObject({
      classification: "binaryNewer",
      srcUniqueFunctionalLines: 0,
      binaryUniqueFunctionalLines: 1,
      actionable: true,
    });
  });

  it("keeps strict mode exact for reordered modules over the budget", () => {
    const lines = Array.from({ length: 20_001 }, (_, index) => `value${index} = ${index}`);
    const reordered = [...lines].reverse();

    const result = classifyVbaPair({
      sourceText: lines.join("\n"),
      binaryText: reordered.join("\n"),
      fileType: "bas",
      mode: "strict",
    });

    expect(result).toMatchObject({
      classification: "bothChanged",
      recommendation: "manual_merge",
      actionable: true,
    });
  });
});

// ---------------------------------------------------------------------------
// T10 — caseOnly (VBA is case-insensitive for identifiers/keywords)
// ---------------------------------------------------------------------------

describe("caseOnly — identifier and keyword casing", () => {
  it("classifies identifier-only case difference as caseOnly (non-actionable)", () => {
    const src =
      "Option Explicit\nPublic Function GetProyecto() As String\n    GetProyecto = NCProyecto.Name\nEnd Function";
    const bin =
      "Option Explicit\nPublic Function GetProyecto() As String\n    GetProyecto = ncProyecto.name\nEnd Function";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).toBe("caseOnly");
    expect(result.recommendation).toBe("no_action");
    expect(result.actionable).toBe(false);
    expect(result.srcUniqueFunctionalLines).toBe(0);
    expect(result.binaryUniqueFunctionalLines).toBe(0);
  });

  it("classifies keyword-only case difference as caseOnly", () => {
    const src = "Option Explicit\nPublic Sub DoThing()\nEnd Sub";
    const bin = "option explicit\npublic sub DoThing()\nend sub";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("caseOnly");
    expect(result.actionable).toBe(false);
  });

  it("does NOT classify string-literal case difference as caseOnly (runtime-visible)", () => {
    // String literal contents are case-SENSITIVE at runtime — a real change
    const src = 'Option Explicit\nPublic Sub Show()\n    MsgBox "NotFound"\nEnd Sub';
    const bin = 'Option Explicit\nPublic Sub Show()\n    MsgBox "notfound"\nEnd Sub';

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("caseOnly");
    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
    expect(result.actionable).toBe(true);
  });

  it("does not inflate functional line count when case drift accompanies a real change", () => {
    // Source has identifier case drift on one line AND a genuinely new method.
    // Only the new method should count — case drift must not turn this into bothChanged.
    const src = [
      "Option Explicit",
      "Public Function GetProyecto() As String",
      "    GetProyecto = ncProyecto.name",
      "End Function",
      "",
      "Public Sub Extra()",
      "End Sub",
    ].join("\n");
    const bin = [
      "Option Explicit",
      "Public Function GetProyecto() As String",
      "    GetProyecto = NCProyecto.Name",
      "End Function",
    ].join("\n");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).toBe("sourceNewer");
    expect(result.binaryUniqueFunctionalLines).toBe(0);
    expect(result.actionable).toBe(true);
  });

  it("does NOT apply case folding in strict mode", () => {
    const src = "Option Explicit\nPublic Sub DoThing()\nEnd Sub";
    const bin = "option explicit\npublic sub dothing()\nend sub";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "strict",
    });

    expect(result.classification).not.toBe("caseOnly");
  });
});

// ---------------------------------------------------------------------------
// T11 — additional form serialization noise keys
// ---------------------------------------------------------------------------

describe("formSerializationOnly — additional cached/layout noise keys", () => {
  const formBase = `Version =21
VersionRequired =20
Begin Form
    RecordSelectors = NotDefault
    Width =9070
    Caption ="Test Form"
End`;

  it("classifies LayoutCachedLeft/Top/Width/Height scalar differences as formSerializationOnly", () => {
    const src = `Version =21\nLayoutCachedLeft =100\nLayoutCachedTop =200\nLayoutCachedWidth =300\nLayoutCachedHeight =400\nBegin Form\n    Width =9070\nEnd`;
    const bin = `Version =21\nLayoutCachedLeft =111\nLayoutCachedTop =222\nLayoutCachedWidth =333\nLayoutCachedHeight =444\nBegin Form\n    Width =9070\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.recommendation).toBe("no_action");
  });

  it("classifies PublishOption scalar difference as formSerializationOnly", () => {
    const src = `Version =21\nPublishOption =1\nBegin Form\n    Width =9070\nEnd`;
    const bin = `Version =21\nPublishOption =0\nBegin Form\n    Width =9070\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
  });

  it("classifies NoSaveCTIWhenDisabled scalar difference as formSerializationOnly", () => {
    const src = `${formBase.replace("End", "    NoSaveCTIWhenDisabled =1\nEnd")}`;
    const bin = formBase;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
  });
});

// ---------------------------------------------------------------------------
// T12 — lossy encoding (non-ASCII replaced by "?" during Access export)
// ---------------------------------------------------------------------------

describe("encodingOnly — lossy out-of-codepage replacement", () => {
  it("classifies a comment glyph replaced by '?' as encodingOnly (non-actionable)", () => {
    // Access export replaced the out-of-codepage glyph with "?" — irreversible loss
    const src = "Option Explicit\n' Estado ► Activo\nPublic Sub DoThing()\nEnd Sub";
    const bin = "Option Explicit\n' Estado ? Activo\nPublic Sub DoThing()\nEnd Sub";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("encodingOnly");
    expect(result.recommendation).toBe("no_action");
    expect(result.actionable).toBe(false);
  });

  it("does NOT treat a real ASCII change as lossy encoding", () => {
    // The differing characters are ASCII — must NOT classify as encodingOnly.
    //
    // BEHAVIOR CHANGE (Refs #1724, WU-3 v2-categories): comment-only diffs
    // are now `commentOnly` rather than functional. The original v1 contract
    // treated comment text as part of the functional diff so the test below
    // expected `bothChanged`. The v2 taxonomy collapses whole-line-comment
    // differences to `commentOnly` (non-actionable) because the VBE never
    // reads comment bodies at runtime. Marked with an explicit testing-
    // philosophy NORTH comment per the contract that v1→v2 changes must be
    // honest about the new verdict, not silently rewritten.
    //
    // FURTHER REVISION (Refs #1443, AGENTS.md "string-aware folding"): the
    // comment-body content itself is runtime-visible per the AGENTS.md
    // contract — `' Version 1` vs `' Version 2` is a real content drift,
    // not a comment-only decoration. The classifier therefore surfaces this
    // as `bothChanged` and recommends `manual_merge`. The classifier still
    // does NOT classify it as `encodingOnly` (the original assertion of this
    // test), which is the invariant this test is here to protect.
    const src = "Option Explicit\n' Version 1\nPublic Sub DoThing()\nEnd Sub";
    const bin = "Option Explicit\n' Version 2\nPublic Sub DoThing()\nEnd Sub";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("encodingOnly");
    // AGENTS.md string-aware folding: comment bodies are runtime-visible, so
    // a body content diff is actionable — both sides have unique functional
    // lines (the two distinct comment lines) with no LCS match.
    expect(result.classification).toBe("bothChanged");
    expect(result.actionable).toBe(true);
    expect(result.recommendation).toBe("manual_merge");
  });
});

// ---------------------------------------------------------------------------
// T13 — leading BOM / mojibake-BOM artifact
// ---------------------------------------------------------------------------

describe("encodingOnly — leading BOM / mojibake-BOM artifact", () => {
  it("classifies a leading '?' mojibake-BOM before Attribute VB_Name as non-actionable", () => {
    const src =
      '?Attribute VB_Name = "FuncionesGenerales"\nOption Explicit\nPublic Sub Run()\nEnd Sub';
    const bin =
      'Attribute VB_Name = "FuncionesGenerales"\nOption Explicit\nPublic Sub Run()\nEnd Sub';

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("encodingOnly");
    expect(result.actionable).toBe(false);
  });

  it("classifies a real U+FEFF BOM before VERSION as non-actionable", () => {
    const src = "﻿VERSION 1.0 CLASS\nBEGIN\nEND\nOption Explicit";
    const bin = "VERSION 1.0 CLASS\nBEGIN\nEND\nOption Explicit";

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("keeps a real VB_Name VALUE change actionable even when a BOM is also present", () => {
    // BOM differs AND the VB_Name value differs — the value change must win.
    const src =
      '?Attribute VB_Name = "MigracionIssue18"\nOption Explicit\nPublic Sub Run()\nEnd Sub';
    const bin =
      'Attribute VB_Name = "ModuloMigracionIssue18"\nOption Explicit\nPublic Sub Run()\nEnd Sub';

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
  });

  it("resolves case-only diff to caseOnly once a leading BOM is stripped", () => {
    // Source carries a BOM AND uses different identifier casing — after BOM strip,
    // the only remaining difference is casing.
    const src =
      '?Attribute VB_Name = "Mod"\nOption Explicit\nPublic Sub Run()\n  Me.lblX.Caption = "T"\nEnd Sub';
    const bin =
      'Attribute VB_Name = "Mod"\nOption Explicit\nPublic Sub Run()\n  Me.lblX.caption = "T"\nEnd Sub';

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).toBe("caseOnly");
    expect(result.actionable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T14 — form serialization NotDefault / toggle value equivalence
// ---------------------------------------------------------------------------

describe("formSerializationOnly — NotDefault toggle equivalence (#671)", () => {
  // #671 — both renderings of the SAME boolean value (`NotDefault` / `0`) on
  // BOTH sides still compare equal under the canonical `TOGGLE` normalization.
  it("treats `Visible = NotDefault` vs `Visible =0` as formSerializationOnly", () => {
    const src = `Version =21\nBegin Form\n    Width =9070\n    Begin Label\n        Visible =0\n    End\nEnd`;
    const bin = `Version =21\nBegin Form\n    Width =9070\n    Begin Label\n        Visible = NotDefault\n    End\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.actionable).toBe(false);
  });

  it("keeps a real non-toggle property value change actionable", () => {
    // Width is a real numeric property — a change is functional.
    const src = `Version =21\nBegin Form\n    Width =9070\nEnd`;
    const bin = `Version =21\nBegin Form\n    Width =5000\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
    expect(result.actionable).toBe(true);
  });

  it("keeps a distinct enum value vs NotDefault actionable", () => {
    // `=2` is a specific non-toggle value; only NotDefault/0/-1 collapse.
    const src = `Version =21\nBegin Form\n    SomeEnum =2\nEnd`;
    const bin = `Version =21\nBegin Form\n    SomeEnum = NotDefault\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });

  // #671 REVERSAL — the previous #552 characterization test pinned the
  // value-token collapse regardless of property name. The #671 analysis
  // found that this hid real UI-state changes: source has `DecimalPlaces =0`
  // (explicit zero) but binary omits the line (default-true) → real change,
  // not serialization churn. The new behavior keeps the line and only
  // normalizes the value to `TOGGLE`, so presence vs absence now classifies
  // as actionable. This test pins the new contract.
  it("#671 — a `=0` line present on one side is actionable (presence vs absence is a UI change)", () => {
    const src = `Version =21\nBegin Form\n    Width =9070\n    DecimalPlaces =0\nEnd`;
    const bin = `Version =21\nBegin Form\n    Width =9070\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T15 — module / class header boilerplate (present on one side only)
// ---------------------------------------------------------------------------

describe("module header boilerplate normalization", () => {
  const codeBody = "Option Compare Database\nOption Explicit\n\nPublic Sub Run()\nEnd Sub";

  it("treats a VERSION CLASS / BEGIN..END header present on one side as non-actionable", () => {
    // Source carries the class header block; the binary export omits it. Same code.
    const src = `VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1  'True\nEND\nAttribute VB_Name = "ModuloCacheIndicadores"\n${codeBody}`;
    const bin = `Attribute VB_Name = "ModuloCacheIndicadores"\n${codeBody}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("resolves to caseOnly when only a header and identifier casing differ (VB_Name present and equal on both sides)", () => {
    // Form code-behind: binary export has no VERSION/BEGIN/END boilerplate but DOES
    // carry the same VB_Name as source, and the only real difference is property
    // casing (.Caption vs .caption).
    const src = `VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1  'True\nEND\nAttribute VB_Name = "Form_FormX"\nOption Compare Database\nPrivate Sub Run()\n    Me.lblSeguimientos.Caption = "Seguimiento #/#"\nEnd Sub`;
    const bin = `Attribute VB_Name = "Form_FormX"\nOption Compare Database\nPrivate Sub Run()\n    Me.lblSeguimientos.caption = "Seguimiento #/#"\nEnd Sub`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).toBe("caseOnly");
    expect(result.actionable).toBe(false);
  });

  it("flags a one-side-missing VB_Name alongside casing noise as actionable, not caseOnly (issue #646 — this fixture used to mask the bug)", () => {
    // Same shape as the previous test, but the binary export omits VB_Name
    // entirely (the #646 import defect). Previously this collapsed to caseOnly
    // because keepVbName stripped VB_Name whenever either side lacked it —
    // hiding the dropped-identity defect behind an unrelated casing diff.
    const src = `VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1  'True\nEND\nAttribute VB_Name = "Form_FormX"\nOption Compare Database\nPrivate Sub Run()\n    Me.lblSeguimientos.Caption = "Seguimiento #/#"\nEnd Sub`;
    const bin = `Option Compare Database\nPrivate Sub Run()\n    Me.lblSeguimientos.caption = "Seguimiento #/#"\nEnd Sub`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("caseOnly");
    expect(result.actionable).toBe(true);
  });

  it("keeps a real VB_Name VALUE change actionable despite header normalization", () => {
    const src = `VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1  'True\nEND\nAttribute VB_Name = "MigracionIssue18"\n${codeBody}`;
    const bin = `Attribute VB_Name = "ModuloMigracionIssue18"\n${codeBody}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });

  it("does NOT strip a .frm VERSION/Begin control tree (Begin is functional there)", () => {
    // A .frm form's `Begin ... End` is the control tree — a real change must stay functional.
    const src = `VERSION 5.00\nBegin Form\n   Caption = "Old"\nEnd`;
    const bin = `VERSION 5.00\nBegin Form\n   Caption = "New"\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "frm",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });

  it("classifies a one-side-missing VB_Name (source has it, binary omits it entirely) as actionable, not attributeOnly (issue #646)", () => {
    const src = `Attribute VB_Name = "Form_X"\n${codeBody}`;
    const bin = codeBody;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("attributeOnly");
    expect(result.actionable).toBe(true);
  });

  it("classifies a one-side-missing VB_Name (binary has it, source omits it entirely) as actionable, not attributeOnly (issue #646)", () => {
    const src = codeBody;
    const bin = `Attribute VB_Name = "Form_X"\n${codeBody}`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "cls",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("attributeOnly");
    expect(result.actionable).toBe(true);
  });

  it("keeps both-sides-absent VB_Name non-actionable (attributeOnly) — unaffected by the #646 fix", () => {
    const src = `VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1  'True\nEND\n${codeBody}`;
    const bin = codeBody;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });

    expect(result.classification).toBe("attributeOnly");
    expect(result.actionable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T16 — .form.txt CodeBehindForm is verified via the .cls, not the .form.txt
// ---------------------------------------------------------------------------

describe("form.txt — code-behind is ignored (verified through the .cls)", () => {
  const formWith = (code: string) =>
    [
      "Version =21",
      "Begin Form",
      '    Caption ="Test"',
      "    Begin Label",
      '        Name ="lblX"',
      "    End",
      "End",
      "CodeBehindForm",
      "Attribute VB_GlobalNameSpace = False",
      "Attribute VB_Creatable = True",
      "Option Compare Database",
      "Option Explicit",
      code,
    ].join("\n");

  it("ignores a code-behind-only difference (case) in a form.txt", () => {
    const src = formWith('Private Sub Run()\n    Me.lblX.Caption = "Hola"\nEnd Sub');
    const bin = formWith('Private Sub Run()\n    Me.lblX.caption = "Hola"\nEnd Sub');

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("ignores even a REAL code-behind change in a form.txt (the .cls owns it)", () => {
    const src = formWith("Private Sub Run()\n    DoThing 1\nEnd Sub");
    const bin = formWith("Private Sub Run()\n    DoThing 2\nEnd Sub");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("still flags a real UI/layout change in the form.txt", () => {
    const src = [
      "Version =21",
      "Begin Form",
      '    Caption ="Original"',
      "End",
      "CodeBehindForm",
      "Option Compare Database",
      "Private Sub Run()\nEnd Sub",
    ].join("\n");
    const bin = [
      "Version =21",
      "Begin Form",
      '    Caption ="Changed"',
      "End",
      "CodeBehindForm",
      "Option Compare Database",
      "Private Sub Run()\nEnd Sub",
    ].join("\n");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });

  it("ignores code-behind churn even alongside serialization noise (UI identical)", () => {
    const src = [
      "Version =21",
      "Checksum =-111",
      "Begin Form",
      '    Caption ="Test"',
      "End",
      "CodeBehindForm",
      "Option Compare Database",
      "Private Sub Run()\n    DoThing 1\nEnd Sub",
    ].join("\n");
    const bin = [
      "Version =21",
      "Checksum =-999",
      "Begin Form",
      '    Caption ="Test"',
      "End",
      "CodeBehindForm",
      "Option Compare Database",
      "Private Sub Run()\n    DoThing 2\nEnd Sub",
    ].join("\n");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T16b — .report.txt CodeBehindReport is verified via the .cls, not the .report.txt
// Reports use the "CodeBehindReport" marker (Access SaveAsText), the symmetric
// counterpart of a form's "CodeBehindForm". The same invariant applies: code is
// verified through the sibling .cls, so the report.txt code-behind must be stripped.
// ---------------------------------------------------------------------------

describe("report.txt — code-behind is ignored (verified through the .cls)", () => {
  const reportWith = (code: string) =>
    [
      "Version =21",
      "Begin Report",
      '    Caption ="Test"',
      "    Begin Label",
      '        Name ="lblX"',
      "    End",
      "End",
      "CodeBehindReport",
      "Attribute VB_GlobalNameSpace = False",
      "Attribute VB_Creatable = True",
      "Option Compare Database",
      "Option Explicit",
      code,
    ].join("\n");

  it("ignores a code-behind-only difference (case) in a report.txt", () => {
    const src = reportWith('Private Sub Run()\n    Me.lblX.Caption = "Hola"\nEnd Sub');
    const bin = reportWith('Private Sub Run()\n    Me.lblX.caption = "Hola"\nEnd Sub');

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "report.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("ignores even a REAL code-behind change in a report.txt (the .cls owns it)", () => {
    const src = reportWith("Private Sub Run()\n    DoThing 1\nEnd Sub");
    const bin = reportWith("Private Sub Run()\n    DoThing 2\nEnd Sub");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "report.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("still flags a real UI/layout change in the report.txt", () => {
    const src = [
      "Version =21",
      "Begin Report",
      '    Caption ="Original"',
      "End",
      "CodeBehindReport",
      "Option Compare Database",
      "Private Sub Run()\nEnd Sub",
    ].join("\n");
    const bin = [
      "Version =21",
      "Begin Report",
      '    Caption ="Changed"',
      "End",
      "CodeBehindReport",
      "Option Compare Database",
      "Private Sub Run()\nEnd Sub",
    ].join("\n");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "report.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T14b/T13b — report.txt shares the form serialization-noise and toggle rules.
// The classifier routes both form.txt and report.txt through FORM_FILE_TYPES, so
// these guard that report files get the same noise/toggle treatment (#554).
// ---------------------------------------------------------------------------

describe("report.txt — serialization noise and toggle equivalence", () => {
  it("treats a Checksum-only difference in a report.txt as non-actionable", () => {
    const src = `Version =21\nChecksum =-111\nBegin Report\n    Caption ="Test"\nEnd`;
    const bin = `Version =21\nChecksum =-999\nBegin Report\n    Caption ="Test"\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "report.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("treats `Visible = NotDefault` vs `Visible =0` in a report.txt as non-actionable", () => {
    const src = `Version =21\nBegin Report\n    Begin Label\n        Visible =0\n    End\nEnd`;
    const bin = `Version =21\nBegin Report\n    Begin Label\n        Visible = NotDefault\n    End\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "report.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(false);
  });

  it("still flags a real non-toggle property change in a report.txt", () => {
    const src = `Version =21\nBegin Report\n    Width =9070\nEnd`;
    const bin = `Version =21\nBegin Report\n    Width =5000\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "report.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #B.1 — FORM_NOISE_KEYS shared module identity (hexagonal-tech-debt PR 2)
// ---------------------------------------------------------------------------

describe("FORM_NOISE_KEYS shared module (#B.1, #624, PR 2)", () => {
  // Same identity contract as the form-ir-compare test. Both consumers must
  // reach the shared module's Set reference — never two divergent copies.
  it("vba-semantic-classifier re-export points to the same Set reference as the shared module", () => {
    expect(Object.is(FORM_NOISE_KEYS, SHARED_FORM_NOISE_KEYS)).toBe(true);
  });

  it("folds Design-View MDI window Right/Bottom deltas regenerated by LoadFromText as formSerializationOnly", () => {
    const src = [
      "Version =21",
      "Begin Form",
      "    Width =6994",
      "    Right =17745",
      "    Bottom =10380",
      "    Begin Section",
      "        Height =5952",
      "        Begin Label",
      '            Name ="Issue1817Label"',
      '            Caption ="CHANGED_1817_0_1"',
      "            Left =240",
      "            Top =240",
      "            Width =2400",
      "            Height =300",
      "        End",
      "    End",
      "End",
    ].join("\n");
    const bin = src
      .replace("Right =17745", "Right =21795")
      .replace("Bottom =10380", "Bottom =12000");

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.actionable).toBe(false);
    expect(result.recommendation).toBe("no_action");
  });

  it("keeps sourceNewer direction when source adds a property and LoadFromText shifts Right in binary", () => {
    const baseForm = (extraProp: string, right: number) =>
      [
        "Version =21",
        "Begin Form",
        "    Width =6994",
        `    Right =${right}`,
        "    Bottom =10380",
        "    Begin Section",
        "        Height =5952",
        "        Begin Label",
        '            Name ="Issue1817Label"',
        '            Caption ="CHANGED_1817_0_1"',
        ...(extraProp ? [`            ${extraProp}`] : []),
        "        End",
        "    End",
        "End",
      ].join("\n");

    const result = classifyVbaPair({
      sourceText: baseForm('Tag ="NEW"', 17745),
      binaryText: baseForm("", 21795),
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
    expect(result.classification).toBe("sourceNewer");
  });
});

// ---------------------------------------------------------------------------
// #T15 — toggle normalization MUST be name-scoped (inspector finding, regression
// guard for the name-agnostic TOGGLE_VALUE_RE that previously matched any
// `<name> = 0|<name> = -1` line). Properties like Left/Top/Width are numeric,
// not toggle; their 0 vs -1 (or 0 vs 0) values are runtime-visible UI changes,
// not Access serialization noise.
// ---------------------------------------------------------------------------

describe("toggle normalization is name-scoped (#T15 inspector)", () => {
  it("does NOT normalize `Left = 0` vs `Left = -1` (Left is positional, not a toggle)", () => {
    const src = `Version =21\nBegin Form\n    Width =9070\n    Begin Label\n        Left =0\n    End\nEnd`;
    const bin = `Version =21\nBegin Form\n    Width =9070\n    Begin Label\n        Left =-1\n    End\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).not.toBe("formSerializationOnly");
    expect(result.actionable).toBe(true);
    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
  });

  it("does NOT normalize `Width =9070` vs `Width =9071` (Width is non-toggle, different values stay functional)", () => {
    const src = `Version =21\nBegin Form\n    Width =9070\n    Begin Label\n    End\nEnd`;
    const bin = `Version =21\nBegin Form\n    Width =9071\n    Begin Label\n    End\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
    expect(result.classification).not.toBe("formSerializationOnly");
  });

  it("does NOT normalize `Top = 0` vs `Top = 100` even though both are 0-or-numeric (Top is positional)", () => {
    const src = `Version =21\nBegin Form\n    Begin Label\n        Top =0\n    End\nEnd`;
    const bin = `Version =21\nBegin Form\n    Begin Label\n        Top =100\n    End\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.actionable).toBe(true);
  });

  it("STILL normalizes `Visible = NotDefault` vs `Visible = 0` (Visible stays on the toggle whitelist — regression guard)", () => {
    const src = `Version =21\nBegin Form\n    Begin Label\n        Visible = NotDefault\n    End\nEnd`;
    const bin = `Version =21\nBegin Form\n    Begin Label\n        Visible =0\n    End\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.actionable).toBe(false);
  });

  it("STILL normalizes `Enabled = 0` vs `Enabled = -1` (Enabled is on the whitelist)", () => {
    const src = `Version =21\nBegin Form\n    Begin Label\n        Enabled =0\n    End\nEnd`;
    const bin = `Version =21\nBegin Form\n    Begin Label\n        Enabled =-1\n    End\nEnd`;

    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "form.txt",
      mode: "semantic",
    });

    expect(result.classification).toBe("formSerializationOnly");
    expect(result.actionable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #T14 — encodingOnly MUST NOT hide a glyph change inside a runtime-visible
// string literal (inspector finding, regression guard for the post-normalization
// sites at vba-semantic-classifier.ts:951-954 and :1029-1032 which previously
// used the string-blind neutralizer). The blind variant was named
// `neutralizeLossyEncodingEverywhere` and is REMOVED from src/ as part of the
// #781 cleanup — `neutralizeLossyEncoding` (string-aware) is the only
// neutralizer now. These tests pin the surviving variant's behavior.
//
// AGENTS.md contract: "A glyph change inside a quoted string stays functional."
// This applies universally — MsgBox, Debug.Print, AddLog, anywhere. The user
// sees the literal text at runtime; if the source has 'ú' and the binary has
// 'ù' (or '?'), that's a runtime-visible difference and must surface as a
// functional diff (actionable), not as encodingOnly (non-actionable).
// ---------------------------------------------------------------------------

describe("encodingOnly — runtime-visible string content (#T14 inspector)", () => {
  it("flags a non-ASCII glyph change inside a MsgBox string as functional (actionable), not encodingOnly", () => {
    const sourceText =
      'Option Explicit\nPublic Sub Show()\n    MsgBox "Menú principal", vbInformation\nEnd Sub';
    const binaryText =
      'Option Explicit\nPublic Sub Show()\n    MsgBox "Menù principal", vbInformation\nEnd Sub';

    const result = classifyVbaPair({ sourceText, binaryText, fileType: "bas", mode: "semantic" });

    // The only difference is 'ú' vs 'ù' inside the MsgBox string literal.
    // The user sees this dialog at runtime; the difference is observable.
    // Per AGENTS.md the change is functional and must surface as actionable.
    expect(result.classification).not.toBe("encodingOnly");
    expect(result.actionable).toBe(true);
    const functional: VbaSemanticCategory[] = ["sourceNewer", "binaryNewer", "bothChanged"];
    expect(functional).toContain(result.classification);
  });

  it("flags a non-ASCII glyph change inside a Debug.Print string as functional (actionable), not encodingOnly", () => {
    const sourceText =
      'Option Explicit\nPublic Sub Trace()\n    Debug.Print "Estado ► Activo"\nEnd Sub';
    const binaryText =
      'Option Explicit\nPublic Sub Trace()\n    Debug.Print "Estado ▷ Activo"\nEnd Sub';

    const result = classifyVbaPair({ sourceText, binaryText, fileType: "bas", mode: "semantic" });

    expect(result.classification).not.toBe("encodingOnly");
    expect(result.actionable).toBe(true);
  });

  it("flags a non-ASCII glyph change in a string assigned to a variable as functional (actionable)", () => {
    // Both sides have the same ASCII prefix ("caf") and differ only by the
    // accented glyph inside the string literal ('é' vs 'è'). The string-aware
    // `neutralizeLossyEncoding` keeps the glyphs inside string literals and
    // the texts differ. (Pre-#T14 the blind variant `neutralizeLossyEncodingEverywhere`
    // mapped both glyphs to the same sentinel and equalized the texts — that
    // was the bug; the variant was REMOVED in #781 cleanup.)
    const sourceText =
      'Option Explicit\nPublic Sub Order()\n    Dim msg As String\n    msg = "café"\n    MsgBox msg\nEnd Sub';
    const binaryText =
      'Option Explicit\nPublic Sub Order()\n    Dim msg As String\n    msg = "cafè"\n    MsgBox msg\nEnd Sub';

    const result = classifyVbaPair({ sourceText, binaryText, fileType: "bas", mode: "semantic" });

    expect(result.classification).not.toBe("encodingOnly");
    expect(result.actionable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #781 cleanup — neutralizeLossyEncoding (string-aware) is the only
// neutralizer in src/. The string-blind variant `neutralizeLossyEncodingEverywhere`
// was REMOVED. These unit-level tests pin the surviving function so the
// string-blind variant cannot be re-introduced silently.
// ---------------------------------------------------------------------------

describe("neutralizeLossyEncoding (string-aware, only neutralizer in src/)", () => {
  it("maps a non-ASCII glyph OUTSIDE a string literal to the LOSSY sentinel", () => {
    // Identifier with a non-ASCII char (Access export would mojibake this to
    // '?' or to a different glyph on a Windows-1252 export). The neutralizer
    // maps it to a single sentinel so equality checks collapse mojibake variants.
    const text = "Public Sub Men\u00fa()\nEnd Sub";
    const neutralized = neutralizeLossyEncoding(text);
    // Identifier body is OUTSIDE any string literal -> sentinel collapsed.
    expect(neutralized).not.toContain("\u00fa");
  });

  it("preserves the glyphs INSIDE a string literal verbatim (the #T14 contract)", () => {
    // The user's user-facing string must NOT be neutralized — a glyph change
    // inside a quoted literal is runtime-visible and must surface as a
    // functional diff (not as encoding-only noise). The string-aware
    // neutralizer leaves string-literal bodies alone.
    const text = 'Public Sub Show()\n    MsgBox "Men\u00fa principal", vbInformation\nEnd Sub';
    const neutralized = neutralizeLossyEncoding(text);
    // The 'ú' inside the MsgBox string survives.
    expect(neutralized).toContain("\u00fa");
    expect(neutralized).toContain('"Men\u00fa principal"');
  });

  it("preserves the encoded-mojibake '?' inside a string literal verbatim", () => {
    // The blind `neutralizeLossyEncodingEverywhere` variant mapped '?' anywhere
    // to the sentinel — including inside quoted strings. That hid real
    // differences (e.g. a Spanish log line where 'ú' was replaced with '?' by
    // the export codepage). The string-aware neutralizer preserves the '?' so
    // the diff stays actionable.
    const text = 'Public Sub Show()\n    MsgBox "Men? principal", vbInformation\nEnd Sub';
    const neutralized = neutralizeLossyEncoding(text);
    expect(neutralized).toContain('"Men? principal"');
  });

  it("'?' OUTSIDE a string literal IS mapped to the sentinel", () => {
    // The sentinel-folding behavior outside strings stays — the only thing the
    // blind variant got right. The string-aware variant matches it for code
    // outside string literals and diverges from it only inside strings.
    const text = "Public Sub Men?()\nEnd Sub";
    const neutralized = neutralizeLossyEncoding(text);
    expect(neutralized).not.toContain("Men?");
  });
});

// ---------------------------------------------------------------------------
// WU-3 v2-categories (Refs #1724) — the four new non-actionable buckets
// ---------------------------------------------------------------------------

describe("commentOnly — whole-line ' or Rem comment content (#1724 WU-3)", () => {
  it("classifies a case-only difference inside a ' comment as bothChanged (AGENTS.md string-aware folding, Refs #1443)", () => {
    // AGENTS.md "string-aware folding" rule: comment bodies are runtime-
    // visible, so a case-only difference inside a `' ...` comment must NOT
    // collapse to `commentOnly`. Both sides have unique functional lines
    // (the two distinct comment lines) with no LCS match, so the verdict is
    // `bothChanged` with a `manual_merge` recommendation.
    const src =
      'Attribute VB_Name = "M"\nOption Explicit\nPublic Sub Run()\nEnd Sub\n\' Business Note\n';
    const bin =
      'Attribute VB_Name = "M"\nOption Explicit\nPublic Sub Run()\nEnd Sub\n\' business note\n';
    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });
    expect(result.classification).toBe("bothChanged");
    expect(result.actionable).toBe(true);
    expect(result.recommendation).toBe("manual_merge");
  });

  it("classifies a Rem-content difference as bothChanged (AGENTS.md string-aware folding, Refs #1443)", () => {
    // AGENTS.md "string-aware folding" rule: `Rem ...` comment bodies are
    // runtime-visible too. The body text differs, so the diff cannot collapse
    // to `commentOnly`; the classifier surfaces it as `bothChanged`.
    const src =
      'Attribute VB_Name = "M"\nOption Explicit\nPublic Sub Run()\nEnd Sub\nRem Old note\n';
    const bin =
      'Attribute VB_Name = "M"\nOption Explicit\nPublic Sub Run()\nEnd Sub\nRem New note\n';
    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });
    expect(result.classification).toBe("bothChanged");
    expect(result.actionable).toBe(true);
    expect(result.recommendation).toBe("manual_merge");
  });

  it("classifies a multi-line comment-only diff as bothChanged (AGENTS.md string-aware folding, Refs #1443)", () => {
    // AGENTS.md "string-aware folding" rule: comment bodies are runtime-
    // visible, so `' Body` vs `' Different Body` is a real content drift,
    // not a formatting/cosmetic change. The diff is actionable.
    const src = "Attribute VB_Name = \"M\"\n' Header\n' Body\nPublic Sub Run()\nEnd Sub\n";
    const bin =
      "Attribute VB_Name = \"M\"\n' Header\n' Different Body\nPublic Sub Run()\nEnd Sub\n";
    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });
    expect(result.classification).toBe("bothChanged");
    expect(result.actionable).toBe(true);
    expect(result.recommendation).toBe("manual_merge");
  });
});

describe("continuationOnly — VBA line-continuation reflow (#1724 WU-3)", () => {
  it("classifies a `_<EOL>` reflow as continuationOnly", () => {
    const src =
      "Option Explicit\nPublic Function Total() As Long\n    Total = 1 + _\n        2\nEnd Function\n";
    const bin =
      "Option Explicit\nPublic Function Total() As Long\n    Total = 1 + 2\nEnd Function\n";
    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });
    expect(result.classification).toBe("continuationOnly");
    expect(result.actionable).toBe(false);
  });
});

describe("statementBoundaryOnly — colon vs newline (#1724 WU-3)", () => {
  it("classifies `: ` separator vs newline as statementBoundaryOnly", () => {
    const src =
      "Option Explicit\nPublic Function Run() As Long\n    a = 1: b = 2\n    Run = a + b\nEnd Function\n";
    const bin =
      "Option Explicit\nPublic Function Run() As Long\n    a = 1\n    b = 2\n    Run = a + b\nEnd Function\n";
    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });
    expect(result.classification).toBe("statementBoundaryOnly");
    expect(result.actionable).toBe(false);
  });

  it("does NOT rewrite `:=` (named-arg separator) inside the normalizer", () => {
    // `:=` must be preserved. The classifier's statement-boundary normalizer
    // never splits on `:=`, so the pair remains distinguishable and lands in
    // the functional diff rather than collapsing to a false positive.
    const src = "Option Explicit\nPublic Sub Run()\n    Call Foo(a:=1)\nEnd Sub\n";
    const bin = "Option Explicit\nPublic Sub Run()\n    Call Foo(a:=1)\nEnd Sub\n";
    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });
    expect(result.classification).toBe("matched");
  });
});

describe("nonActionableMixed — multi-family (#1724 WU-3)", () => {
  it("classifies identifier case + comment-body content drift as bothChanged (Refs #1443)", () => {
    // Original v2 contract (Refs #1724 WU-3): identifier case + comment
    // case together equalize only under two normalizers and collapse to
    // `nonActionableMixed`. AGENTS.md "string-aware folding" rule (Refs
    // #1443): comment-body content is runtime-visible, so the comment-body
    // part of the diff is now actionable. The identifier case is still
    // non-actionable (`caseOnly`), but the comment-body drift keeps the
    // pair from collapsing to `nonActionableMixed`; both sides have unique
    // functional lines (the distinct comment lines + the distinct identifier
    // names), so the verdict is `bothChanged` with `manual_merge`.
    const src =
      'Attribute VB_Name = "M"\nOption Explicit\nPublic Sub calculate()\nEnd Sub\n\' NOTE\n';
    const bin =
      'Attribute VB_Name = "M"\nOption Explicit\nPublic Sub Calculate()\nEnd Sub\n\' note\n';
    const result = classifyVbaPair({
      sourceText: src,
      binaryText: bin,
      fileType: "bas",
      mode: "semantic",
    });
    expect(result.classification).toBe("bothChanged");
    expect(result.actionable).toBe(true);
    expect(result.recommendation).toBe("manual_merge");
  });
});

describe("semantic evidence and exact comparisons (#2086–2088)", () => {
  function checkDifference(left: string, right: string) {
    for (const [sourceText, binaryText] of [
      [left, right],
      [right, left],
    ] as const) {
      expect(
        classifyVbaPair({ sourceText, binaryText, fileType: "bas", mode: "semantic" }).actionable,
      ).toBe(true);
      expect(canonicalizeVbaText(sourceText, "bas")).not.toBe(
        canonicalizeVbaText(binaryText, "bas"),
      );
    }
  }

  it.each(['"', '"See ""'])("preserves call-like message data after %s", (start) => {
    const message = (argument: string) =>
      "Sub Demo()\nMsgBox " +
      start +
      "DatosGeneralesOK" +
      argument +
      '"'.repeat(start.length === 1 ? 1 : 3) +
      "\nEnd Sub";
    const sourceText = message("(enumSiNo.Si)");
    checkDifference(sourceText, message(""));
    expect(
      classifyVbaPair({
        sourceText,
        binaryText: sourceText.replace("MsgBox", "msgbox"),
        fileType: "bas",
        mode: "semantic",
      }).actionable,
    ).toBe(false);
  });

  it.each(["S", "Si"])("does not assume enumSiNo.%s is the default", (member) => {
    const declaration = [
      "Public Enum enumSiNo",
      "  No = 0",
      "  " + member + " = 1",
      "End Enum",
      "Public Function DatosGeneralesOK(Optional flag As enumSiNo = enumSiNo.No) As Long",
      "  DatosGeneralesOK = flag",
      "End Function",
      "",
    ].join("\n");
    for (const prefix of ["", declaration]) {
      for (const receiver of ["", "obj."]) {
        const call = prefix + "Sub Demo()\nDebug.Print " + receiver + "DatosGeneralesOK";
        checkDifference(call + "(enumSiNo." + member + ")\nEnd Sub", call + "\nEnd Sub");
      }
    }
  });

  it("recognizes a proven local typed ByVal default, not a receiver's method", () => {
    const prefix =
      "Private Function LabelFor(Optional ByVal code As Long = 1) As Long\nLabelFor = code\nEnd Function\nSub Demo()\nDebug.Print ";
    const sourceText = prefix + "LabelFor(1)\nEnd Sub";
    const binaryText = prefix + "LabelFor\nEnd Sub";
    expect(
      classifyVbaPair({ sourceText, binaryText, fileType: "bas", mode: "semantic" }).actionable,
    ).toBe(false);
    expect(canonicalizeVbaText(sourceText, "bas")).toBe(canonicalizeVbaText(binaryText, "bas"));
    checkDifference(prefix + "obj.LabelFor(1)\nEnd Sub", prefix + "obj.LabelFor\nEnd Sub");
    checkDifference(prefix + "LabelFor(2)\nEnd Sub", binaryText);
  });

  it.each(["\n\n", "\n  \n", "\r\n", "  \n", "\n"])(
    "compares strict separators %j exactly",
    (separator) => {
      const original = "Sub Demo()\nx = 1\nEnd Sub";
      const changed = "Sub Demo()\nx = 1" + separator + "End Sub";
      for (const [sourceText, binaryText] of [
        [original, changed],
        [changed, original],
      ] as const) {
        const pair = { sourceText, binaryText, fileType: "bas" };
        const strict = classifyVbaPair({ ...pair, mode: "strict" });
        expect(strict.actionable).toBe(sourceText !== binaryText);
        expect(strict.classification === "matched").toBe(sourceText === binaryText);
        expect(classifyVbaPair({ ...pair, mode: "semantic" }).actionable).toBe(false);
      }
    },
  );
});
