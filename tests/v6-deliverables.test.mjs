// V6 slice E: real deliverables — PDF/DOCX/XLSX/CSV/PPTX/ZIP
// generated with zero dependencies, verified by signature, package
// structure, CRCs, and (when available) unzip / LibreOffice /
// pdftotext as independent readers.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import {
  generateDeliverable, verifyDeliverable, zipListEntries, zipReadEntry,
  base64ToBytes,
} from "../functions/_tools/deliverables.js";
import {
  analyzeTable, evaluateFormula, validateFormula, parseCsv, toCsv,
} from "../functions/_tools/deliverables-data.js";
import { shapeArabicRun } from "../functions/_tools/deliverables-pdf.js";
import { runCreateFile, createFileTool } from "../functions/_tools/create-file.js";
import { executeTool, toolRegistry } from "../functions/_tools/index.js";

const ENV = { FILE_SIGNING_SECRET: "test-signing-secret" };
const SALES = {
  title: "Sales Report",
  subtitle: "Q1 2026",
  columns: ["Month", "Revenue", "Costs"],
  rows: [["Jan", 1200, 700], ["Feb", 1500, 800], ["Mar", 900, 650]],
  chart: { type: "bar", title: "Revenue by month" },
};
const dec = new TextDecoder();
const entryText = (bytes, name) => {
  const entry = zipListEntries(bytes).find((e) => e.name === name);
  assert.ok(entry, `missing zip entry ${name}`);
  return dec.decode(zipReadEntry(bytes, entry));
};
const hasBin = (bin) => spawnSync("which", [bin]).status === 0;

test("signatures + package structure verify for every binary format", () => {
  for (const format of ["pdf", "docx", "xlsx", "pptx", "zip"]) {
    const data = format === "zip"
      ? { files: [{ path: "main.py", content: "print(1)\n" }] }
      : SALES;
    const { bytes, verification } = generateDeliverable(format, { data, filename: `r.${format}` });
    assert.equal(verification.ok, true, format);
    if (format === "pdf") {
      assert.equal(dec.decode(bytes.subarray(0, 5)), "%PDF-");
      assert.match(dec.decode(bytes.subarray(bytes.length - 32)), /%%EOF/);
    } else {
      assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04], `${format} PK signature`);
      const entries = zipListEntries(bytes);
      assert.ok(entries.some((e) => e.name === "[Content_Types].xml") || format === "zip");
    }
    // Tampering with a stored entry breaks CRC verification.
    if (format !== "pdf") {
      const tampered = new Uint8Array(bytes);
      const entry = zipListEntries(bytes)[1] || zipListEntries(bytes)[0];
      const dataStart = entry.localOffset + 30 +
        new DataView(bytes.buffer).getUint16(entry.localOffset + 26, true);
      tampered[dataStart] ^= 0xff;
      assert.equal(verifyDeliverable(format, tampered).ok, false, `${format} tamper detected`);
    }
  }
});

test("xlsx: formulas with cached values, totals, native chart, analysis sheet", () => {
  const { bytes, meta, analysis } = generateDeliverable("xlsx", {
    data: {
      ...SALES,
      rows: [
        ["Jan", 1200, 700, { formula: "B2-C2" }],
        ["Feb", 1500, 800, { formula: "B3-C3" }],
        ["Mar", 900, 650, { formula: "B4-C4" }],
      ],
      columns: ["Month", "Revenue", "Costs", "Profit"],
    },
    filename: "sales.xlsx",
  });
  assert.deepEqual(meta.sheets, ["Data", "Analysis"]);
  assert.equal(meta.chart, true);
  assert.equal(meta.formulas, true);
  const sheet = entryText(bytes, "xl/worksheets/sheet1.xml");
  assert.match(sheet, /<f>SUM\(B2:B4\)<\/f><v>3600<\/v>/, "totals formula + cached value");
  assert.match(sheet, /<f>B2-C2<\/f><v>500<\/v>/, "cell formula + cached value");
  assert.match(sheet, /state="frozen"/);
  assert.match(sheet, /<autoFilter ref="A1:D4"\/>/);
  assert.match(sheet, /<drawing r:id="rId1"\/>/);
  const chart = entryText(bytes, "xl/charts/chart1.xml");
  assert.match(chart, /<c:barChart>/);
  assert.match(chart, /'Data'!\$B\$2:\$B\$4/, "chart references the sheet range");
  assert.match(chart, /<c:numCache>/);
  const analysisSheet = entryText(bytes, "xl/worksheets/sheet2.xml");
  assert.match(analysisSheet, /Revenue/);
  assert.match(analysisSheet, /<v>1200<\/v>/, "mean revenue in analysis sheet");
  assert.equal(analysis.columns[1].sum, 3600);
  assert.equal(analysis.columns[1].mean, 1200);
  assert.ok(analysis.correlations.some((c) => c.a === "Revenue" && c.r > 0.9));
});

test("formula evaluator + validator", () => {
  const grid = [["A", "B"], [10, 20], [30, 40]];
  assert.equal(evaluateFormula("SUM(A2:B3)", grid), 100);
  assert.equal(evaluateFormula("AVERAGE(A2:A3)", grid), 20);
  assert.equal(evaluateFormula("(A2+B3)*2", grid), 100);
  assert.equal(evaluateFormula("MAX(A2:B3)-MIN(A2:B3)", grid), 30);
  assert.equal(evaluateFormula("INDIRECT(A2)", grid), null);
  assert.throws(() => validateFormula("INDIRECT(A1)"), /not supported/);
  assert.throws(() => validateFormula("[Book.xlsx]Sheet1!A1"), /unsupported/);
  assert.equal(validateFormula("=SUM(A1:A9)"), "SUM(A1:A9)");
});

test("docx: headings, bullets, table, Arabic RTL", () => {
  const { bytes } = generateDeliverable("docx", {
    content: "# تقرير المبيعات\n\nهذا نص عربي مع **تأكيد** مهم.\n\n- بند أول\n- بند ثانٍ\n\n| الشهر | الإيراد |\n|---|---|\n| يناير | 1200 |\n",
    filename: "report.docx",
  });
  const doc = entryText(bytes, "word/document.xml");
  assert.match(doc, /تقرير المبيعات/);
  assert.match(doc, /<w:bidi\/>/, "RTL paragraphs marked bidi");
  assert.match(doc, /<w:rtl\/>/);
  assert.match(doc, /<w:pStyle w:val="Heading1"\/>/);
  assert.match(doc, /<w:numId w:val="1"\/>/, "bullet numbering");
  assert.match(doc, /w:fill="1F3864"/, "table header shading");
  assert.match(doc, /<w:tblHeader/);
  assert.ok(entryText(bytes, "word/numbering.xml").includes("abstractNum"));
  assert.ok(entryText(bytes, "word/styles.xml").includes('w:styleId="Heading1"'));
});

test("pptx: title slide, table/chart/insights slides, embedded workbook", () => {
  const { bytes, meta } = generateDeliverable("pptx", { data: SALES, filename: "deck.pptx" });
  assert.equal(meta.slides, 4);
  assert.equal(meta.chart, true);
  const names = zipListEntries(bytes).map((e) => e.name);
  for (const part of ["ppt/presentation.xml", "ppt/slides/slide1.xml",
    "ppt/slides/slide4.xml", "ppt/charts/chart1.xml",
    "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx",
    "ppt/slideMasters/slideMaster1.xml", "ppt/theme/theme1.xml"]) {
    assert.ok(names.includes(part), part);
  }
  assert.match(entryText(bytes, "ppt/slides/slide1.xml"), /Sales Report/);
  assert.match(entryText(bytes, "ppt/slides/slide2.xml"), /<a:tbl>/);
  assert.match(entryText(bytes, "ppt/charts/chart1.xml"), /Sheet1!\$B\$2:\$B\$4/);
  const embedded = zipReadEntry(bytes,
    zipListEntries(bytes).find((e) => e.name.endsWith(".xlsx")));
  assert.equal(verifyDeliverable("xlsx", embedded).ok, true, "embedded chart workbook is a real xlsx");

  const md = generateDeliverable("pptx", {
    content: "# Deck Title\n\n## First\n\n- alpha\n- beta\n\n## Second\n\nSome text.\n",
    filename: "md.pptx",
  });
  assert.equal(md.meta.slides, 3);
});

test("pdf: xref offsets, multi-page, chart vectors, Arabic ToUnicode + warning", () => {
  const long = Array.from({ length: 80 }, (_, i) =>
    `Paragraph ${i + 1}. Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do eiusmod.`).join("\n\n");
  const { bytes, meta } = generateDeliverable("pdf", {
    content: `# Long Doc\n\n${long}\n`, filename: "long.pdf",
  });
  assert.ok(meta.pages >= 3, `expected multi-page, got ${meta.pages}`);
  const text = Buffer.from(bytes).toString("latin1"); // byte offsets
  const xrefAt = Number(/startxref\n(\d+)/.exec(text)[1]);
  assert.equal(text.slice(xrefAt, xrefAt + 4), "xref");
  for (const m of text.matchAll(/^(\d{10}) 00000 n $/gm)) {
    const offset = Number(m[1]);
    assert.match(text.slice(offset, offset + 12), /^\d+ 0 obj/, `xref offset ${offset}`);
  }
  assert.match(text, /Page 1 of \d+/);

  const chartPdf = generateDeliverable("pdf", { data: SALES, filename: "chart.pdf" });
  assert.match(dec.decode(chartPdf.bytes), / re f/, "bar chart rectangles drawn");

  const ar = generateDeliverable("pdf", {
    content: "# تقرير المبيعات\n\nهذا نص عربي للاختبار.\n", filename: "ar.pdf",
  });
  assert.equal(ar.warnings.length, 1);
  assert.match(ar.warnings[0], /DOCX is the reliable format/);
  assert.match(dec.decode(ar.bytes), /beginbfchar/, "ToUnicode CMap present");
  // Lam-alef ligature + joining forms in the shaper.
  const shaped = shapeArabicRun("السلام");
  assert.ok(shaped.some((g) => g.original === "لا"), "lam-alef collapsed");
  assert.equal(shaped[0].original, "م", "visual order reversed");
});

test("csv: generated quoting/BOM/injection guard; raw preserved; analysis", () => {
  const { bytes, meta, analysis } = generateDeliverable("csv", {
    data: {
      columns: ["Name", "Amount", "Note"],
      rows: [["a,b", 10, "=cmd|calc"], ['say "hi"', 20, "@SUM(A1)"], ["plain", 30, "ok"]],
    },
    filename: "data.csv",
  });
  const text = dec.decode(bytes);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM for Excel");
  assert.match(text, /\r\n/);
  assert.match(text, /"a,b"/);
  assert.match(text, /'=cmd\|calc/, "formula injection neutralised");
  assert.match(text, /'@SUM/);
  assert.equal(meta.generated, true);
  assert.equal(analysis.columns[1].sum, 60);
  assert.deepEqual(parseCsv(toCsv(["x"], [["a\nb"]], { bom: false })), [["x"], ["a\nb"]]);

  const raw = generateDeliverable("csv", {
    content: "a,b\n1\n", filename: "raw.csv",
  });
  assert.equal(dec.decode(raw.bytes), "a,b\n1\n", "raw CSV kept exact");
  assert.match(raw.warnings[0], /inconsistent/);
});

test("analysis: descriptive stats + correlation are exact", () => {
  const a = analyzeTable({
    columns: ["x", "y", "cat"],
    rows: [[1, 2, "a"], [2, 4, "b"], [3, 6, "a"], [4, 8, null]],
  });
  const x = a.columns[0];
  assert.deepEqual(
    { sum: x.sum, mean: x.mean, median: x.median, min: x.min, max: x.max },
    { sum: 10, mean: 2.5, median: 2.5, min: 1, max: 4 });
  assert.equal(a.correlations[0].r, 1);
  assert.equal(a.columns[2].top[0].value, "a");
  assert.equal(a.columns[2].missing, 1);
});

test("create_file integration: binary base64 artifact, honest storage, sha256", async () => {
  const result = await executeTool(toolRegistry, {
    name: "create_file",
    args: { filename: "sales.xlsx", format: "xlsx", data: SALES },
    env: ENV, origin: "https://alwakil.pages.dev",
  });
  const a = result.artifact;
  assert.equal(a.encoding, "base64");
  // Binary now stores through file-store: signed link serving the
  // exact bytes (ENV carries a signing secret), inline base64 kept.
  assert.equal(a.storage, "signed");
  assert.equal(a.verified, true);
  assert.match(a.downloadUrl, /\/api\/files\//);
  const bytes = base64ToBytes(a.content);
  assert.equal(bytes.length, a.sizeBytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), a.sha256);
  assert.equal(verifyDeliverable("xlsx", bytes).ok, true);
  assert.match(result.message, /Created and verified sales\.xlsx/);
  assert.match(result.message, /Analysis:/);
  assert.equal(result.analysis.columns[1].sum, 3600);

  // JSON-string content is accepted as structured input too.
  const viaJson = runCreateFile({
    filename: "deck.pptx", format: "pptx", content: JSON.stringify(SALES),
  });
  assert.equal(viaJson.artifact.deliverable.slides, 4);

  // CSV text -> xlsx; Markdown -> pdf; code bundle -> zip.
  const fromCsv = runCreateFile({
    filename: "t.xlsx", format: "xlsx", content: "A,B\nx,1\ny,2\n",
  });
  assert.deepEqual(fromCsv.artifact.deliverable.sheets, ["Data", "Analysis"]);
  const bundle = await executeTool(toolRegistry, {
    name: "create_file",
    args: {
      filename: "app.zip", format: "zip",
      data: {
        title: "app", readme: "# App\n\nRun: python main.py",
        files: [
          { path: "main.py", content: "from src.util import f\nprint(f())\n" },
          { path: "src/util.py", content: "def f():\n    return 42\n" },
        ],
      },
    },
    env: ENV, origin: "https://alwakil.pages.dev",
  });
  const zipBytes = base64ToBytes(bundle.artifact.content);
  const names = zipListEntries(zipBytes).map((e) => e.name);
  assert.deepEqual(names, ["README.md", "main.py", "src/util.py", "MANIFEST.json"]);
  const manifest = JSON.parse(entryText(zipBytes, "MANIFEST.json"));
  assert.equal(manifest.files.length, 2);
  assert.match(manifest.files[0].crc32, /^[0-9a-f]{8}$/);

  // Single code file: text path with signed download.
  const code = await executeTool(toolRegistry, {
    name: "create_file",
    args: { filename: "main.py", format: "py", content: "print('hi')\n" },
    env: ENV, origin: "https://alwakil.pages.dev",
  });
  assert.equal(code.artifact.storage, "signed");
  assert.ok(code.artifact.downloadUrl.includes("/api/files/"));
});

test("invalid deliverable requests fail honestly", async () => {
  assert.throws(
    () => runCreateFile({ filename: "x.md", format: "md", data: { title: "t" } }),
    /data is only supported/);
  assert.throws(
    () => runCreateFile({
      filename: "x.zip", format: "zip",
      data: { files: [{ path: "../evil.py", content: "x" }] },
    }),
    /safe relative path/);
  assert.throws(
    () => runCreateFile({ filename: "x.xlsx", format: "xlsx", content: "  " }),
    /required/);
  assert.throws(
    () => runCreateFile({
      filename: "x.xlsx", format: "xlsx",
      data: { columns: ["A"], rows: [[{ formula: "INDIRECT(A1)" }]] },
    }),
    /not supported/);
  await assert.rejects(
    executeTool(toolRegistry, {
      name: "create_file",
      args: { filename: "x.pdf", format: "pdf" },
      env: ENV, origin: "https://alwakil.pages.dev",
    }),
    (e) => e.code === "invalid_args");
  // Schema still rejects unknown data keys (model args are untrusted).
  await assert.rejects(
    executeTool(toolRegistry, {
      name: "create_file",
      args: { filename: "x.xlsx", format: "xlsx", data: { columns: ["A"], rows: [[1]], evil: 1 } },
      env: ENV, origin: "https://alwakil.pages.dev",
    }),
    (e) => e.code === "invalid_args");
  assert.ok(createFileTool.inputSchema.properties.data);
});

test("independent readers: unzip -t, LibreOffice conversion, pdftotext", (t) => {
  if (!hasBin("unzip") && !hasBin("libreoffice") && !hasBin("pdftotext")) {
    t.skip("no external readers available");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "fateen-deliverables-"));
  const files = {};
  for (const format of ["docx", "xlsx", "pptx", "pdf"]) {
    const { bytes } = generateDeliverable(format, { data: SALES, filename: `sales.${format}` });
    files[format] = join(dir, `sales.${format}`);
    writeFileSync(files[format], bytes);
  }
  if (hasBin("unzip")) {
    for (const format of ["docx", "xlsx", "pptx"]) {
      const out = execFileSync("unzip", ["-t", files[format]], { encoding: "utf8" });
      assert.match(out, /No errors detected/, format);
    }
  }
  if (hasBin("pdftotext")) {
    const text = execFileSync("pdftotext", [files.pdf, "-"], { encoding: "utf8" });
    assert.match(text, /Sales Report/);
    assert.match(text, /Revenue/);
    assert.match(text, /Analysis/);
  }
  if (hasBin("libreoffice")) {
    const outDir = join(dir, "out");
    execFileSync("libreoffice", [
      "--headless", "--norestore", "--convert-to", "pdf",
      "--outdir", outDir, files.docx, files.xlsx, files.pptx,
    ], { encoding: "utf8", timeout: 120_000 });
    // Same basename: last conversion wins; convert docx alone too so
    // at least two distinct outputs are proven readable + non-trivial.
    const converted = join(outDir, "sales.pdf");
    assert.ok(existsSync(converted) && statSync(converted).size > 5000,
      "LibreOffice converted the OOXML deliverables to PDF");
    const docxDir = join(dir, "docx-out");
    execFileSync("libreoffice", [
      "--headless", "--norestore", "--convert-to", "pdf",
      "--outdir", docxDir, files.docx,
    ], { encoding: "utf8", timeout: 120_000 });
    assert.ok(statSync(join(docxDir, "sales.pdf")).size > 3000);
  }
});
