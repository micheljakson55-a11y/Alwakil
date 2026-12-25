// Real deliverable generators (V6 slice E): DOCX / XLSX / PPTX as
// genuine OOXML packages (ZIP of XML parts), CSV, coding ZIP bundles,
// and PDF via deliverables-pdf.js. Zero dependencies — ZIP is written
// directly (STORE method, CRC-32, UTF-8 names), XML is generated with
// escaping, charts are native DrawingML chart parts with cached data.
//
// Every generator returns real bytes; verifyDeliverable() checks the
// signature + package structure before the caller may claim success.

import {
  DELIVERABLE_LIMITS, DeliverableError, parseCsv, toCsv, normalizeTable,
  tableFromCsv, analyzeTable, analysisTable, cellFormula, cellRawValue,
  cellDisplayValue, asNumber, evaluateFormula, validateFormula,
  normalizeChart, parseMarkdownBlocks, sectionsToBlocks, columnLetters,
  cellRef, fmtNum,
} from "./deliverables-data.js";
import { generatePdf, containsNonWinAnsi } from "./deliverables-pdf.js";

export { DeliverableError };
const enc = new TextEncoder();
const bad = (m) => { throw new DeliverableError(m); };
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

// ------------------------------------------------------------ ZIP
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// files: [[name, string|Uint8Array], ...]. STORE (no compression):
// valid everywhere, deterministic (fixed DOS date), and OOXML readers
// accept it. Sizes here are capped well below ZIP64 thresholds.
export function zipStore(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameB = enc.encode(name);
    const data = typeof content === "string" ? enc.encode(content) : content;
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filename flag
    local.setUint16(10, 0, true); // time
    local.setUint16(12, 0x21, true); // date 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameB.length, true);
    chunks.push(new Uint8Array(local.buffer), nameB, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(12, 0x21, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameB.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameB);
    offset += 30 + nameB.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0;
  for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}

// Parse the central directory (STORE entries only — our own output).
export function zipListEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const entries = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) return null;
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, crc, size, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function zipReadEntry(bytes, entry) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const p = entry.localOffset;
  if (view.getUint32(p, true) !== 0x04034b50) return null;
  const nameLen = view.getUint16(p + 26, true);
  const extraLen = view.getUint16(p + 28, true);
  const start = p + 30 + nameLen + extraLen;
  return bytes.subarray(start, start + entry.size);
}

export function bytesToBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
export function base64ToBytes(text) {
  const bin = atob(String(text).replace(/\s/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ------------------------------------------------------------ XML
export const xmlEsc = (v) => String(v ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  // Strip XML-1.0-illegal control chars (keep tab/newline/CR).
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
const XML_DECL = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const rels = (items) => `${XML_DECL}<Relationships xmlns="${REL_NS}">` +
  items.map(([id, type, target, mode]) =>
    `<Relationship Id="${id}" Type="${type}" Target="${xmlEsc(target)}"${mode ? ` TargetMode="${mode}"` : ""}/>`).join("") +
  `</Relationships>`;
const contentTypes = (defaults, overrides) => `${XML_DECL}` +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  defaults.map(([ext, type]) => `<Default Extension="${ext}" ContentType="${type}"/>`).join("") +
  overrides.map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`).join("") +
  `</Types>`;
const coreProps = ({ title = "", author = "Fateen" } = {}) => {
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  return `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ` +
    `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:title>${xmlEsc(title)}</dc:title><dc:creator>${xmlEsc(author)}</dc:creator>` +
    `<cp:lastModifiedBy>${xmlEsc(author)}</cp:lastModifiedBy>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;
};
const appProps = (application) => `${XML_DECL}` +
  `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">` +
  `<Application>${application}</Application><Company>Fateen</Company></Properties>`;

const isArabicText = (text) => {
  const s = String(text ?? "");
  const ar = (s.match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  return ar > 0 && ar >= latin;
};

// ------------------------------------------------- DrawingML chart
const CHART_COLORS = ["2563EB", "EA580C", "16A34A", "9333EA", "78716C", "DB2777", "0891B2"];
function chartXml(chart, refFor) {
  // refFor(seriesIndex) -> {catRef, valRef} spreadsheet refs or null
  // (cache-only, used inside PPTX alongside an embedded workbook).
  const esc = xmlEsc;
  const strCache = (vals) =>
    `<c:strCache><c:ptCount val="${vals.length}"/>` +
    vals.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join("") + `</c:strCache>`;
  const numCache = (vals) =>
    `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${vals.length}"/>` +
    vals.map((v, i) => v === null ? "" : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("") +
    `</c:numCache>`;
  const sers = chart.series.map((s, si) => {
    const refs = refFor ? refFor(si) : null;
    const fill = chart.type === "pie" ? "" :
      `<c:spPr><a:solidFill><a:srgbClr val="${CHART_COLORS[si % CHART_COLORS.length]}"/></a:solidFill>` +
      (chart.type === "line"
        ? `<a:ln w="28000"><a:solidFill><a:srgbClr val="${CHART_COLORS[si % CHART_COLORS.length]}"/></a:solidFill></a:ln>`
        : "") + `</c:spPr>`;
    const dPts = chart.type === "pie"
      ? s.values.map((_, i) =>
          `<c:dPt><c:idx val="${i}"/><c:spPr><a:solidFill><a:srgbClr val="${CHART_COLORS[i % CHART_COLORS.length]}"/></a:solidFill></c:spPr></c:dPt>`).join("")
      : "";
    return `<c:ser><c:idx val="${si}"/><c:order val="${si}"/>` +
      `<c:tx><c:v>${esc(s.name)}</c:v></c:tx>${fill}${dPts}` +
      (chart.type === "line"
        ? `<c:marker><c:symbol val="circle"/><c:size val="6"/></c:marker><c:smooth val="0"/>` : "") +
      `<c:cat>${refs?.catRef ? `<c:strRef><c:f>${esc(refs.catRef)}</c:f>${strCache(chart.labels)}</c:strRef>` : strCache(chart.labels).replaceAll("strCache", "strLit")}</c:cat>` +
      `<c:val>${refs?.valRef ? `<c:numRef><c:f>${esc(refs.valRef)}</c:f>${numCache(s.values)}</c:numRef>` : numCache(s.values).replaceAll("numCache", "numLit")}</c:val>` +
      `</c:ser>`;
  }).join("");
  const plot = chart.type === "bar"
    ? `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${sers}` +
      `<c:gapWidth val="120"/><c:axId val="111"/><c:axId val="222"/></c:barChart>`
    : chart.type === "line"
      ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${sers}` +
        `<c:axId val="111"/><c:axId val="222"/></c:lineChart>`
      : `<c:pieChart><c:varyColors val="1"/>${sers}<c:firstSliceAng val="0"/></c:pieChart>`;
  const axes = chart.type === "pie" ? "" :
    `<c:catAx><c:axId val="111"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
    `<c:delete val="0"/><c:axPos val="b"/><c:crossAx val="222"/><c:auto val="1"/></c:catAx>` +
    `<c:valAx><c:axId val="222"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
    `<c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="111"/><c:crosses val="autoZero"/></c:valAx>`;
  const title = chart.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1400" b="1"/></a:pPr>` +
      `<a:r><a:rPr lang="en-US"/><a:t>${esc(chart.title)}</a:t></a:r></a:p></c:rich></c:tx>` +
      `<c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : `<c:autoTitleDeleted val="1"/>`;
  const legend = chart.series.length > 1 || chart.type === "pie"
    ? `<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>` : "";
  return `${XML_DECL}<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ` +
    `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<c:chart>${title}<c:plotArea><c:layout/>${plot}${axes}</c:plotArea>${legend}` +
    `<c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
}

// ------------------------------------------------------------ DOCX
function docxRun(text, { bold = false, size = null, color = null } = {}) {
  const rtl = isArabicText(text);
  const rPr = `<w:rPr>${bold ? "<w:b/>" : ""}${size ? `<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/>` : ""}` +
    `${color ? `<w:color w:val="${color}"/>` : ""}${rtl ? "<w:rtl/>" : ""}` +
    `<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/></w:rPr>`;
  // **bold** inline segments
  return String(text).split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((seg) => {
    const isBold = seg.startsWith("**") && seg.endsWith("**");
    const clean = isBold ? seg.slice(2, -2) : seg;
    const segRPr = isBold && !bold ? rPr.replace("<w:rPr>", "<w:rPr><w:b/>") : rPr;
    return `<w:r>${segRPr}<w:t xml:space="preserve">${xmlEsc(clean)}</w:t></w:r>`;
  }).join("");
}
function docxPara(text, { style = null, size = 11, bold = false, color = null, numId = null, align = null } = {}) {
  const rtl = isArabicText(text);
  const pPr = `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}` +
    (numId ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>` : "") +
    `${rtl ? "<w:bidi/>" : ""}<w:jc w:val="${align || (rtl ? "right" : "left")}"/>` +
    `<w:spacing w:after="120" w:line="320" w:lineRule="auto"/></w:pPr>`;
  return `<w:p>${pPr}${docxRun(text, { bold, size, color })}</w:p>`;
}
function docxTable(table) {
  const cols = table.columns.length;
  const grid = `<w:tblGrid>${table.columns.map(() =>
    `<w:gridCol w:w="${Math.floor(9360 / Math.max(1, cols))}"/>`).join("")}</w:tblGrid>`;
  const cell = (value, header) =>
    `<w:tc><w:tcPr><w:tcW w:w="${Math.floor(9360 / Math.max(1, cols))}" w:type="dxa"/>` +
    (header ? `<w:shd w:val="clear" w:fill="1F3864"/>` : "") +
    `<w:vAlign w:val="center"/></w:tcPr>` +
    docxPara(String(value ?? ""), { size: 10, bold: header, color: header ? "FFFFFF" : null }) +
    `</w:tc>`;
  const rows = [
    `<w:tr><w:trPr><w:tblHeader w:val="true"/></w:trPr>${table.columns.map((c) => cell(c, true)).join("")}</w:tr>`,
    ...table.rows.map((r, ri) =>
      `<w:tr>${r.map((c) => {
        const v = cellDisplayValue(c);
        return cell(v, false).replace("<w:tcPr>",
          `<w:tcPr>${ri % 2 ? `<w:shd w:val="clear" w:fill="F2F6FB"/>` : ""}`);
      }).join("")}</w:tr>`),
  ].join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>` +
    ["top", "left", "bottom", "right", "insideH", "insideV"]
      .map((b) => `<w:${b} w:val="single" w:sz="4" w:color="B8C2CC"/>`).join("") +
    `</w:tblBorders><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `${grid}${rows}</w:tbl><w:p/>`;
}

export function generateDocx({ title = "", subtitle = "", author = "Fateen", blocks = [] } = {}) {
  const body = [];
  if (title) body.push(docxPara(title, { style: "Title", size: 26, bold: true, color: "111827" }));
  if (subtitle) body.push(docxPara(subtitle, { size: 12, color: "5B6472" }));
  for (const block of blocks) {
    if (block.type === "heading") {
      body.push(docxPara(block.text, {
        style: `Heading${Math.min(3, block.level)}`,
        size: block.level === 1 ? 16 : block.level === 2 ? 13.5 : 12, bold: true, color: "111827",
      }));
    } else if (block.type === "paragraph") {
      body.push(docxPara(block.text, { size: 11 }));
    } else if (block.type === "bullets") {
      for (const item of block.items) body.push(docxPara(item, { size: 11, numId: 1 }));
    } else if (block.type === "numbered") {
      for (const item of block.items) body.push(docxPara(item, { size: 11, numId: 2 }));
    } else if (block.type === "table") {
      body.push(docxTable(block.table));
    } else if (block.type === "chart") {
      // DOCX chart parts need a full chart+embedded workbook; the
      // honest basic rendering is the chart's data as a table.
      const chart = block.chart;
      if (chart.title) body.push(docxPara(chart.title, { size: 12, bold: true }));
      body.push(docxTable({
        columns: ["Category", ...chart.series.map((s) => s.name)],
        rows: chart.labels.map((label, i) =>
          [label, ...chart.series.map((s) => s.values[i] ?? "—")]),
      }));
    } else if (block.type === "rule") {
      body.push(`<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:color="D5DBE1"/></w:pBdr></w:pPr></w:p>`);
    }
  }
  const document = `${XML_DECL}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${body.join("")}` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>` +
    `<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="720" w:footer="720"/></w:sectPr>` +
    `</w:body></w:document>`;
  const styles = `${XML_DECL}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>` +
    `<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault></w:docDefaults>` +
    [["Normal", "Normal", 22, false], ["Title", "Title", 52, true],
     ["Heading1", "heading 1", 32, true], ["Heading2", "heading 2", 27, true],
     ["Heading3", "heading 3", 24, true]]
      .map(([id, name, sz, b]) =>
        `<w:style w:type="paragraph" w:styleId="${id}"${id === "Normal" ? ' w:default="1"' : ""}>` +
        `<w:name w:val="${name}"/>${id !== "Normal" ? `<w:basedOn w:val="Normal"/>` : ""}` +
        `<w:pPr><w:spacing w:before="${id.startsWith("Heading") ? 240 : 0}" w:after="120"/><w:keepNext/></w:pPr>` +
        `<w:rPr>${b ? "<w:b/>" : ""}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr></w:style>`).join("") +
    `</w:styles>`;
  const numbering = `${XML_DECL}<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/>` +
    `<w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="540" w:hanging="270"/></w:pPr></w:lvl></w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>` +
    `<w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="540" w:hanging="270"/></w:pPr></w:lvl></w:abstractNum>` +
    `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
    `<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`;
  const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml";
  return zipStore([
    ["[Content_Types].xml", contentTypes(
      [["rels", "application/vnd.openxmlformats-package.relationships+xml"],
       ["xml", "application/xml"]],
      [["/word/document.xml", `${docxType}.document.main+xml`],
       ["/word/styles.xml", `${docxType}.styles+xml`],
       ["/word/numbering.xml", `${docxType}.numbering+xml`],
       ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
       ["/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"]])],
    ["_rels/.rels", rels([
      ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument", "word/document.xml"],
      ["rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"],
      ["rId3", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties", "docProps/app.xml"],
    ])],
    ["word/document.xml", document],
    ["word/styles.xml", styles],
    ["word/numbering.xml", numbering],
    ["word/_rels/document.xml.rels", rels([
      ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles", "styles.xml"],
      ["rId2", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering", "numbering.xml"],
    ])],
    ["docProps/core.xml", coreProps({ title, author })],
    ["docProps/app.xml", appProps("Microsoft Office Word")],
  ]);
}

// ------------------------------------------------------------ XLSX
const XLSX_STYLES = `${XML_DECL}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<numFmts count="3">` +
  `<numFmt numFmtId="164" formatCode="#,##0.00"/>` +
  `<numFmt numFmtId="165" formatCode="0.00%"/>` +
  `<numFmt numFmtId="166" formatCode="yyyy-mm-dd"/></numFmts>` +
  `<fonts count="4">` +
  `<font><sz val="11"/><name val="Calibri"/></font>` +
  `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
  `<font><b/><sz val="11"/><name val="Calibri"/></font>` +
  `<font><i/><sz val="11"/><color rgb="FF5B6472"/><name val="Calibri"/></font></fonts>` +
  `<fills count="4"><fill><patternFill patternType="none"/></fill>` +
  `<fill><patternFill patternType="gray125"/></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="FF1F3864"/><bgColor rgb="FF1F3864"/></patternFill></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="FFF2F6FB"/><bgColor rgb="FFF2F6FB"/></patternFill></fill></fills>` +
  `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>` +
  `<border><left style="thin"><color rgb="FFB8C2CC"/></left><right style="thin"><color rgb="FFB8C2CC"/></right>` +
  `<top style="thin"><color rgb="FFB8C2CC"/></top><bottom style="thin"><color rgb="FFB8C2CC"/></bottom><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  // xf indexes: 0 default, 1 header, 2 bold, 3 number, 4 percent,
  // 5 date, 6 alt-row, 7 alt-number, 8 italic note, 9 currency(=number fmt)
  `<cellXfs count="10">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>` +
  `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
  `<xf numFmtId="0" fontId="2" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>` +
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>` +
  `<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>` +
  `<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>` +
  `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1"/>` +
  `<xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1"/>` +
  `<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
  `<xf numFmtId="164" fontId="2" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/></cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function excelSerial(dateStr) {
  const t = Date.parse(dateStr);
  if (!Number.isFinite(t)) return null;
  return Math.floor(t / 86400000) + 25569; // 1899-12-30 epoch
}
const looksNumericString = (s) =>
  typeof s === "string" && /^-?(0|[1-9]\d*)(\.\d+)?$/.test(s.trim());

function xlsxCell(cell, col, row, grid, altRow) {
  const ref = cellRef(col, row);
  const formula = cellFormula(cell);
  const raw = cellRawValue(cell);
  const format = isObj(cell) ? cell.format : null;
  if (formula) {
    const f = validateFormula(formula);
    const cached = evaluateFormula(f, grid);
    const style = format === "percent" ? 4 : 3;
    return `<c r="${ref}" s="${style}"><f>${xmlEsc(f)}</f>` +
      (cached !== null ? `<v>${cached}</v>` : "") + `</c>`;
  }
  if (raw === null || raw === undefined || raw === "") {
    return `<c r="${ref}" s="${altRow ? 6 : 0}"/>`;
  }
  if (typeof raw === "boolean") {
    return `<c r="${ref}" s="${altRow ? 6 : 0}" t="b"><v>${raw ? 1 : 0}</v></c>`;
  }
  const num = typeof raw === "number" ? raw
    : looksNumericString(raw) ? Number(raw) : null;
  if (num !== null && Number.isFinite(num)) {
    const style = format === "percent" ? 4 : altRow ? 7 : 3;
    return `<c r="${ref}" s="${style}"><v>${num}</v></c>`;
  }
  if (format === "date" && typeof raw === "string") {
    const serial = excelSerial(raw);
    if (serial !== null) return `<c r="${ref}" s="5"><v>${serial}</v></c>`;
  }
  return `<c r="${ref}" s="${altRow ? 6 : 0}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(raw)}</t></is></c>`;
}

// sheets: [{name, table:{columns,rows}, totals?, chart?, notes?[]}]
export function generateXlsx({ title = "", author = "Fateen", sheets = [] } = {}) {
  if (!sheets.length) bad("xlsx needs at least one sheet of data.");
  if (sheets.length > DELIVERABLE_LIMITS.maxSheets) {
    bad(`too many sheets (max ${DELIVERABLE_LIMITS.maxSheets}).`);
  }
  const usedNames = new Set();
  const prepared = sheets.map((sheet, si) => {
    let name = String(sheet.name || `Sheet${si + 1}`)
      .replace(/[\[\]:*?/\\]/g, " ").trim().slice(0, 31) || `Sheet${si + 1}`;
    let unique = name, n = 2;
    while (usedNames.has(unique.toLowerCase())) unique = `${name.slice(0, 28)} ${n++}`;
    usedNames.add(unique.toLowerCase());
    const table = sheet.table;
    const grid = [table.columns, ...table.rows];
    let totalsRow = null;
    if (sheet.totals && table.rows.length) {
      totalsRow = table.columns.map((colName, ci) => {
        const hasNumbers = table.rows.some((r) => asNumber(cellRawValue(r[ci])) !== null);
        if (ci === 0 && !hasNumbers) return "Total";
        if (!hasNumbers) return null;
        const letter = columnLetters(ci);
        return { formula: `SUM(${letter}2:${letter}${table.rows.length + 1})`, format: "number" };
      });
      grid.push(totalsRow);
    }
    return { ...sheet, name: unique, table, grid, totalsRow };
  });

  const parts = [];
  const overrides = [
    ["/xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"],
    ["/xl/styles.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"],
    ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
    ["/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"],
  ];
  const workbookRels = [];
  const sheetXmls = [];

  prepared.forEach((sheet, si) => {
    const sheetId = si + 1;
    overrides.push([`/xl/worksheets/sheet${sheetId}.xml`,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"]);
    workbookRels.push([`rId${sheetId}`,
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
      `worksheets/sheet${sheetId}.xml`]);

    const { columns, rows } = sheet.table;
    const lastRef = cellRef(Math.max(0, columns.length - 1), rows.length);
    const widths = columns.map((c, ci) => {
      const longest = Math.max(String(c).length,
        ...rows.slice(0, 100).map((r) => String(cellDisplayValue(r[ci]) ?? "").length));
      return Math.min(42, Math.max(10, longest + 2));
    });
    const headerRow = `<row r="1" ht="30" customHeight="1">` +
      columns.map((c, ci) =>
        `<c r="${cellRef(ci, 0)}" s="1" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(c)}</t></is></c>`).join("") +
      `</row>`;
    const dataRows = rows.map((r, ri) =>
      `<row r="${ri + 2}">` +
      r.map((cell, ci) => xlsxCell(cell, ci, ri + 1, sheet.grid, ri % 2 === 1)).join("") +
      `</row>`);
    let totalsXml = "";
    if (sheet.totalsRow) {
      const tr = rows.length + 2;
      totalsXml = `<row r="${tr}">` + sheet.totalsRow.map((cell, ci) => {
        if (cell === null) return `<c r="${cellRef(ci, tr - 1)}" s="2"/>`;
        if (typeof cell === "string") {
          return `<c r="${cellRef(ci, tr - 1)}" s="2" t="inlineStr"><is><t>${xmlEsc(cell)}</t></is></c>`;
        }
        const cached = evaluateFormula(cell.formula, sheet.grid);
        return `<c r="${cellRef(ci, tr - 1)}" s="9"><f>${xmlEsc(cell.formula)}</f>` +
          (cached !== null ? `<v>${cached}</v>` : "") + `</c>`;
      }).join("") + `</row>`;
    }
    const notes = (sheet.notes || []).map((note, i) => {
      const r = rows.length + (sheet.totalsRow ? 3 : 2) + i + 1;
      return `<row r="${r}"><c r="A${r}" s="8" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(note)}</t></is></c></row>`;
    }).join("");

    let drawingXml = "", sheetRels = null;
    if (sheet.chart) {
      const chartId = si + 1;
      overrides.push([`/xl/charts/chart${chartId}.xml`,
        "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"]);
      overrides.push([`/xl/drawings/drawing${chartId}.xml`,
        "application/vnd.openxmlformats-officedocument.drawing+xml"]);
      const chart = sheet.chart;
      // References: categories in column A (or the chart's label
      // column when series were derived from this sheet), values in
      // the series' own columns when they match column names.
      const refFor = (seriesIdx) => {
        const colIdx = columns.indexOf(chart.series[seriesIdx].name);
        const valCol = colIdx >= 0 ? columnLetters(colIdx) : columnLetters(seriesIdx + 1);
        const last = rows.length + 1;
        const q = `'${sheet.name.replace(/'/g, "''")}'`;
        return {
          catRef: `${q}!$A$2:$A$${last}`,
          valRef: `${q}!$${valCol}$2:$${valCol}$${last}`,
        };
      };
      parts.push([`xl/charts/chart${chartId}.xml`, chartXml(chart, refFor)]);
      const anchorRow = rows.length + (sheet.totalsRow ? 3 : 2) + (sheet.notes?.length || 0) + 1;
      parts.push([`xl/drawings/drawing${chartId}.xml`,
        `${XML_DECL}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ` +
        `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff>` +
        `<xdr:row>${anchorRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
        `<xdr:to><xdr:col>11</xdr:col><xdr:colOff>0</xdr:colOff>` +
        `<xdr:row>${anchorRow + 20}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
        `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart ${chartId}"/>` +
        `<xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
        `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
        `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId1"/>` +
        `</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`]);
      parts.push([`xl/drawings/_rels/drawing${chartId}.xml.rels`, rels([
        ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart",
         `../charts/chart${chartId}.xml`],
      ])]);
      sheetRels = rels([
        ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing",
         `../drawings/drawing${chartId}.xml`],
      ]);
      drawingXml = `<drawing r:id="rId1"/>`;
    }

    sheetXmls.push([`xl/worksheets/sheet${sheetId}.xml`,
      `${XML_DECL}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<dimension ref="A1:${lastRef}"/>` +
      `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
      `<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>` +
      `<sheetFormatPr defaultRowHeight="15"/>` +
      `<cols>${widths.map((w, ci) => `<col min="${ci + 1}" max="${ci + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` +
      `<sheetData>${headerRow}${dataRows.join("")}${totalsXml}${notes}</sheetData>` +
      (rows.length ? `<autoFilter ref="A1:${lastRef}"/>` : "") +
      `${drawingXml}</worksheet>`]);
    if (sheetRels) {
      parts.push([`xl/worksheets/_rels/sheet${sheetId}.xml.rels`, sheetRels]);
    }
  });

  const stylesRelId = `rId${prepared.length + 1}`;
  workbookRels.push([stylesRelId,
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles", "styles.xml"]);
  const workbook = `${XML_DECL}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<workbookPr/><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="18000" windowHeight="9000"/></bookViews>` +
    `<sheets>${prepared.map((s, i) =>
      `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>` +
    `<calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>`;

  return zipStore([
    ["[Content_Types].xml", contentTypes(
      [["rels", "application/vnd.openxmlformats-package.relationships+xml"],
       ["xml", "application/xml"]], overrides)],
    ["_rels/.rels", rels([
      ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument", "xl/workbook.xml"],
      ["rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"],
      ["rId3", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties", "docProps/app.xml"],
    ])],
    ["xl/workbook.xml", workbook],
    ["xl/_rels/workbook.xml.rels", rels(workbookRels)],
    ["xl/styles.xml", XLSX_STYLES],
    ...sheetXmls,
    ...parts,
    ["docProps/core.xml", coreProps({ title, author })],
    ["docProps/app.xml", appProps("Microsoft Excel")],
  ]);
}

// ------------------------------------------------------------ PPTX
const PPTX_THEME = `${XML_DECL}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Fateen">` +
  `<a:themeElements>` +
  `<a:clrScheme name="Fateen"><a:dk1><a:sysClr val="windowText" lastClr="111827"/></a:dk1>` +
  `<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="1F3864"/></a:dk2><a:lt2><a:srgbClr val="F2F6FB"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="EA580C"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="16A34A"/></a:accent3><a:accent4><a:srgbClr val="9333EA"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="0891B2"/></a:accent5><a:accent6><a:srgbClr val="DB2777"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="9333EA"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="Fateen"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface="Calibri"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface="Calibri"/></a:minorFont></a:fontScheme>` +
  `<a:fmtScheme name="Fateen"><a:fillStyleLst>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="50000"/><a:satMod val="300000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="30000"/><a:satMod val="200000"/></a:schemeClr></a:gs></a:gsLst>` +
  `<a:lin ang="16200000" scaled="1"/></a:gradFill>` +
  `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:shade val="51000"/><a:satMod val="130000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="94000"/><a:satMod val="135000"/></a:schemeClr></a:gs></a:gsLst>` +
  `<a:lin ang="16200000" scaled="0"/></a:gradFill></a:fillStyleLst>` +
  `<a:lnStyleLst>` +
  [9525, 9525, 9525].map((w) =>
    `<a:ln w="${w}" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"><a:shade val="95000"/><a:satMod val="105000"/></a:schemeClr></a:solidFill>` +
    `<a:prstDash val="solid"/></a:ln>`).join("") +
  `</a:lnStyleLst><a:effectStyleLst>` +
  `<a:effectStyle><a:effectLst/></a:effectStyle>` +
  `<a:effectStyle><a:effectLst/></a:effectStyle>` +
  `<a:effectStyle><a:effectLst><a:outerShdw blurRad="57150" dist="19050" dir="5400000" algn="ctr" rotWithShape="0">` +
  `<a:srgbClr val="000000"><a:alpha val="63000"/></a:srgbClr></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"><a:tint val="95000"/><a:satMod val="170000"/></a:schemeClr></a:solidFill>` +
  `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="93000"/><a:satMod val="150000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="50000"><a:schemeClr val="phClr"><a:tint val="98000"/><a:satMod val="130000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="63000"/><a:satMod val="120000"/></a:schemeClr></a:gs></a:gsLst>` +
  `<a:lin ang="16200000" scaled="0"/></a:gradFill></a:bgFillStyleLst></a:fmtScheme>` +
  `</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;

const SLIDE_W = 12192000, SLIDE_H = 6858000; // 13.33 x 7.5 in EMU
const emu = (inches) => Math.round(inches * 914400);

function pptxTextShape(id, name, x, y, w, h, paragraphs, { align = "l" } = {}) {
  const paras = paragraphs.map((p) => {
    const rtl = isArabicText(p.text);
    const runs = String(p.text).split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((seg) => {
      const bold = p.bold || (seg.startsWith("**") && seg.endsWith("**"));
      const clean = seg.startsWith("**") ? seg.slice(2, -2) : seg;
      return `<a:r><a:rPr lang="${rtl ? "ar-SA" : "en-US"}" sz="${(p.size || 18) * 100}"${bold ? ' b="1"' : ""} dirty="0">` +
        `<a:solidFill><a:srgbClr val="${p.color || "111827"}"/></a:solidFill>` +
        `<a:latin typeface="Calibri"/><a:cs typeface="Calibri"/></a:rPr><a:t>${xmlEsc(clean)}</a:t></a:r>`;
    }).join("");
    return `<a:p><a:pPr algn="${rtl ? "r" : align}"${rtl ? ' rtl="1"' : ""}>` +
      (p.bullet ? `<a:buChar char="•"/>` : `<a:buNone/>`) +
      `<a:spcBef><a:spcPts val="${p.spaceBefore ?? 600}"/></a:spcBef></a:pPr>${runs}</a:p>`;
  }).join("");
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xmlEsc(name)}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paras}</p:txBody></p:sp>`;
}
function pptxRect(id, x, y, w, h, fill) {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Accent ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
    `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>`;
}
function pptxTableShape(id, table, x, y, w, h) {
  const cols = table.columns.length;
  const colW = Math.floor(emu(w) / Math.max(1, cols));
  const cellXml = (value, header, alt) => {
    const rtl = isArabicText(value);
    return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="${rtl ? "r" : "l"}"${rtl ? ' rtl="1"' : ""}/>` +
      `<a:r><a:rPr lang="${rtl ? "ar-SA" : "en-US"}" sz="1200"${header ? ' b="1"' : ""}>` +
      `<a:solidFill><a:srgbClr val="${header ? "FFFFFF" : "111827"}"/></a:solidFill></a:rPr>` +
      `<a:t>${xmlEsc(value)}</a:t></a:r></a:p></a:txBody>` +
      `<a:tcPr marL="91440" marR="91440" marT="45720" marB="45720">` +
      `<a:solidFill><a:srgbClr val="${header ? "1F3864" : alt ? "F2F6FB" : "FFFFFF"}"/></a:solidFill></a:tcPr></a:tc>`;
  };
  const rowH = Math.floor(emu(h) / (table.rows.length + 1));
  const rows = [
    `<a:tr h="${rowH}">${table.columns.map((c) => cellXml(c, true, false)).join("")}</a:tr>`,
    ...table.rows.map((r, ri) =>
      `<a:tr h="${rowH}">${r.map((c) => cellXml(String(cellDisplayValue(c) ?? ""), false, ri % 2 === 1)).join("")}</a:tr>`),
  ].join("");
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/>` +
    `<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="1" bandRow="1"/>` +
    `<a:tblGrid>${table.columns.map(() => `<a:gridCol w="${colW}"/>`).join("")}</a:tblGrid>` +
    `${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

// slides: [{title, subtitle?, bullets?[], text?, table?, chart?}]
export function generatePptx({ title = "", author = "Fateen", slides = [] } = {}) {
  if (!slides.length) bad("pptx needs at least one slide.");
  if (slides.length > DELIVERABLE_LIMITS.maxSlides) {
    bad(`too many slides (max ${DELIVERABLE_LIMITS.maxSlides}).`);
  }
  const parts = [];
  const overrides = [
    ["/ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"],
    ["/ppt/slideMasters/slideMaster1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"],
    ["/ppt/slideLayouts/slideLayout1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"],
    ["/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
    ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
    ["/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"],
  ];
  const presRels = [
    ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster", "slideMasters/slideMaster1.xml"],
    ["rId2", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", "theme/theme1.xml"],
  ];
  let chartCount = 0;

  slides.forEach((slide, si) => {
    const slideId = si + 1;
    overrides.push([`/ppt/slides/slide${slideId}.xml`,
      "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"]);
    presRels.push([`rId${si + 3}`,
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide",
      `slides/slide${slideId}.xml`]);
    const shapes = [];
    let shapeId = 2;
    const isTitleSlide = si === 0 && slide.titleSlide;
    shapes.push(pptxRect(shapeId++, 0, 0, 13.333, isTitleSlide ? 7.5 : 0.08, isTitleSlide ? "111827" : "2563EB"));
    if (isTitleSlide) {
      shapes.push(pptxTextShape(shapeId++, "Title", 0.9, 2.4, 11.5, 1.6,
        [{ text: slide.title || title, size: 40, bold: true, color: "FFFFFF" }]));
      if (slide.subtitle) {
        shapes.push(pptxTextShape(shapeId++, "Subtitle", 0.9, 4.1, 11.5, 1,
          [{ text: slide.subtitle, size: 20, color: "C7D2FE" }]));
      }
    } else {
      if (slide.title) {
        shapes.push(pptxTextShape(shapeId++, "Title", 0.7, 0.35, 11.9, 0.9,
          [{ text: slide.title, size: 30, bold: true }]));
      }
      let cursorY = 1.45;
      const bullets = [
        ...(slide.text ? [{ text: slide.text, size: 18 }] : []),
        ...(slide.bullets || []).map((b) => ({ text: String(b), size: 18, bullet: true })),
      ];
      if (bullets.length) {
        const height = slide.table || slide.chart ? 2.2 : 5.2;
        shapes.push(pptxTextShape(shapeId++, "Body", 0.85, cursorY, 11.6, height, bullets));
        cursorY += height + 0.2;
      }
      if (slide.table) {
        shapes.push(pptxTableShape(shapeId++, slide.table, 0.7, cursorY, 11.93, 7.0 - cursorY));
      }
      if (slide.chart) {
        chartCount++;
        const chart = slide.chart;
        overrides.push([`/ppt/charts/chart${chartCount}.xml`,
          "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"]);
        // Embedded workbook so PowerPoint can edit the chart data.
        const embedded = generateXlsx({
          title: chart.title || "Chart data",
          sheets: [{
            name: "Sheet1",
            table: {
              columns: ["Category", ...chart.series.map((s) => s.name)],
              rows: chart.labels.map((label, i) =>
                [label, ...chart.series.map((s) => s.values[i])]),
            },
          }],
        });
        parts.push([`ppt/embeddings/Microsoft_Excel_Worksheet${chartCount}.xlsx`, embedded]);
        overrides.push([`/ppt/embeddings/Microsoft_Excel_Worksheet${chartCount}.xlsx`,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]);
        const refFor = (seriesIdx) => {
          const last = chart.labels.length + 1;
          return {
            catRef: `Sheet1!$A$2:$A$${last}`,
            valRef: `Sheet1!$${columnLetters(seriesIdx + 1)}$2:$${columnLetters(seriesIdx + 1)}$${last}`,
          };
        };
        parts.push([`ppt/charts/chart${chartCount}.xml`, chartXml(chart, refFor)]);
        parts.push([`ppt/charts/_rels/chart${chartCount}.xml.rels`, rels([
          ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/package",
           `../embeddings/Microsoft_Excel_Worksheet${chartCount}.xlsx`],
        ])]);
        shapes.push(
          `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${shapeId++}" name="Chart ${chartCount}"/>` +
          `<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
          `<p:xfrm><a:off x="${emu(0.7)}" y="${emu(cursorY)}"/><a:ext cx="${emu(11.93)}" cy="${emu(7.0 - cursorY)}"/></p:xfrm>` +
          `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
          `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ` +
          `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/>` +
          `</a:graphicData></a:graphic></p:graphicFrame>`);
        parts.push([`ppt/slides/_rels/slide${slideId}.xml.rels`, rels([
          ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart",
           `../charts/chart${chartCount}.xml`],
          ["rId2", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout",
           "../slideLayouts/slideLayout1.xml"],
        ])]);
      }
      shapes.push(pptxTextShape(shapeId++, "SlideNumber", 12.3, 7.02, 0.6, 0.35,
        [{ text: String(slideId), size: 11, color: "8A94A6" }], { align: "r" }));
    }
    if (!slide.chart) {
      parts.push([`ppt/slides/_rels/slide${slideId}.xml.rels`, rels([
        ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout",
         "../slideLayouts/slideLayout1.xml"],
      ])]);
    }
    parts.push([`ppt/slides/slide${slideId}.xml`,
      `${XML_DECL}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `${shapes.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`]);
  });

  const master = `${XML_DECL}<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
    `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `</p:spTree></p:cSld>` +
    `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
    `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
    `<p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="4000" b="1"><a:solidFill><a:srgbClr val="111827"/></a:solidFill>` +
    `<a:latin typeface="Calibri"/></a:defRPr></a:lvl1pPr></p:titleStyle>` +
    `<p:bodyStyle><a:lvl1pPr algn="l"><a:defRPr sz="1800"><a:solidFill><a:srgbClr val="111827"/></a:solidFill>` +
    `<a:latin typeface="Calibri"/></a:defRPr></a:lvl1pPr></p:bodyStyle>` +
    `<p:otherStyle><a:lvl1pPr algn="l"><a:defRPr sz="1200"><a:latin typeface="Calibri"/></a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;
  const layout = `${XML_DECL}<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">` +
    `<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
  const presentation = `${XML_DECL}<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join("")}</p:sldIdLst>` +
    `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/><p:notesSz cx="6858000" cy="9144000"/>` +
    `<p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800"><a:latin typeface="Calibri"/></a:defRPr></a:lvl1pPr></p:defaultTextStyle>` +
    `</p:presentation>`;

  return zipStore([
    ["[Content_Types].xml", contentTypes(
      [["rels", "application/vnd.openxmlformats-package.relationships+xml"],
       ["xml", "application/xml"]], overrides)],
    ["_rels/.rels", rels([
      ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument", "ppt/presentation.xml"],
      ["rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"],
      ["rId3", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties", "docProps/app.xml"],
    ])],
    ["ppt/presentation.xml", presentation],
    ["ppt/_rels/presentation.xml.rels", rels(presRels)],
    ["ppt/slideMasters/slideMaster1.xml", master],
    ["ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([
      ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout", "../slideLayouts/slideLayout1.xml"],
      ["rId2", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", "../theme/theme1.xml"],
    ])],
    ["ppt/slideLayouts/slideLayout1.xml", layout],
    ["ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels([
      ["rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster", "../slideMasters/slideMaster1.xml"],
    ])],
    ["ppt/theme/theme1.xml", PPTX_THEME],
    ...parts,
    ["docProps/core.xml", coreProps({ title, author })],
    ["docProps/app.xml", appProps("Microsoft PowerPoint")],
  ]);
}

// ------------------------------------------------- coding ZIP bundle
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;
export function generateCodeBundle({ title = "", files = [], readme = "" } = {}) {
  if (!Array.isArray(files) || !files.length) {
    bad("zip format needs data.files: [{path, content}, ...].");
  }
  if (files.length > DELIVERABLE_LIMITS.maxFiles) {
    bad(`too many files (max ${DELIVERABLE_LIMITS.maxFiles}).`);
  }
  const seen = new Set();
  let total = 0;
  const entries = files.map((f) => {
    if (!isObj(f) || typeof f.content !== "string") {
      bad("each file must be {path, content} with string content.");
    }
    const path = String(f.path ?? "").trim().replace(/\\/g, "/");
    if (!path || path.length > 160 || path.startsWith("/") || !SAFE_PATH.test(path) ||
        path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
      bad(`file path "${path}" must be a safe relative path.`);
    }
    if (seen.has(path)) bad(`duplicate file path "${path}".`);
    seen.add(path);
    if (f.content.length > DELIVERABLE_LIMITS.maxFileChars) {
      bad(`file "${path}" is too large (max ${DELIVERABLE_LIMITS.maxFileChars} characters).`);
    }
    total += f.content.length;
    return [path, f.content.endsWith("\n") || !f.content ? f.content : `${f.content}\n`];
  });
  if (total > DELIVERABLE_LIMITS.maxFilesTotalChars) {
    bad(`bundle is too large (max ${DELIVERABLE_LIMITS.maxFilesTotalChars} characters total).`);
  }
  const manifest = {
    generatedBy: "Fateen",
    title: title || null,
    files: entries.map(([path, content]) => ({
      path,
      sizeBytes: enc.encode(content).length,
      crc32: crc32(enc.encode(content)).toString(16).padStart(8, "0"),
    })),
  };
  const out = [...entries];
  if (!seen.has("MANIFEST.json")) {
    out.push(["MANIFEST.json", `${JSON.stringify(manifest, null, 2)}\n`]);
  }
  if (readme && !seen.has("README.md")) {
    out.unshift(["README.md", readme.endsWith("\n") ? readme : `${readme}\n`]);
  }
  return { bytes: zipStore(out), manifest };
}

// ---------------------------------------------------- input handling
const DATA_KEYS = ["title", "subtitle", "sections", "slides", "sheets",
  "columns", "rows", "chart", "files", "totals", "analysis", "readme", "author"];

// Accept structured `data`, a JSON-string content carrying the same
// shape, or plain text/CSV/Markdown content. Returns {data, text}.
export function normalizeDeliverableInput(format, content, data) {
  const text = typeof content === "string" ? content : "";
  if (isObj(data) && Object.keys(data).length) {
    let serialized;
    try { serialized = JSON.stringify(data); } catch { bad("data must be JSON-serializable."); }
    if (serialized.length > DELIVERABLE_LIMITS.maxDataChars) {
      bad(`data is too large (max ${DELIVERABLE_LIMITS.maxDataChars} characters).`);
    }
    return { data, text };
  }
  if (data !== undefined && data !== null && !isObj(data)) {
    bad("data must be an object.");
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isObj(parsed) && DATA_KEYS.some((k) => k in parsed)) {
        return { data: parsed, text: "" };
      }
    } catch { /* not JSON: fall through to text handling */ }
  }
  if (!trimmed) {
    bad(`content or structured data is required for format "${format}".`);
  }
  return { data: {}, text };
}

function primaryTable(data, text) {
  if (Array.isArray(data.sheets) && data.sheets.length) {
    const first = data.sheets[0];
    return normalizeTable(first, { label: "sheets[0]" });
  }
  if (data.columns || data.rows) return normalizeTable(data, { label: "data" });
  if (text) return tableFromCsv(text);
  return null;
}

function documentBlocks(data, text, warnings) {
  let blocks = sectionsToBlocks(data);
  let analysis = null;
  if (!blocks.length && text) blocks = parseMarkdownBlocks(text);
  if (!blocks.length && (data.columns || data.rows || data.sheets)) {
    const table = primaryTable(data, "");
    if (table) {
      blocks.push({ type: "table", table });
      const chart = data.chart ? normalizeChart(
        data.chart === true ? { type: "bar" } : data.chart, table) : null;
      if (chart) blocks.push({ type: "chart", chart });
      if (data.analysis !== false && table.rows.length) {
        analysis = analyzeTable(table);
        blocks.push({ type: "heading", level: 1, text: "Analysis" });
        blocks.push({ type: "bullets", items: analysis.insights });
      }
    }
  } else if (data.chart && (data.columns || data.rows)) {
    const table = primaryTable(data, "");
    const chart = normalizeChart(data.chart === true ? { type: "bar" } : data.chart, table);
    if (chart) blocks.push({ type: "chart", chart });
  }
  if (!blocks.length) {
    bad("no document content: provide content text or data.sections / data.columns+rows.");
  }
  return { blocks, analysis };
}

function slidesFrom(data, text, title) {
  let analysis = null;
  if (Array.isArray(data.slides) && data.slides.length) {
    if (data.slides.length > DELIVERABLE_LIMITS.maxSlides) {
      bad(`too many slides (max ${DELIVERABLE_LIMITS.maxSlides}).`);
    }
    const slides = data.slides.map((s, i) => {
      if (!isObj(s)) bad("each slide must be an object.");
      return {
        title: String(s.title ?? `Slide ${i + 1}`),
        subtitle: s.subtitle ? String(s.subtitle) : "",
        titleSlide: s.titleSlide === true || (i === 0 && s.titleSlide !== false && !s.bullets && !s.table && !s.chart && !s.text),
        text: s.text ? String(s.text) : "",
        bullets: Array.isArray(s.bullets) ? s.bullets.map(String) : [],
        table: s.table ? normalizeTable(s.table, { label: `slides[${i}].table` }) : null,
        chart: s.chart
          ? normalizeChart(s.chart === true ? { type: "bar" } : s.chart,
              s.table ? normalizeTable(s.table, { label: "slide table" }) : primaryTable(data, ""))
          : null,
      };
    });
    return { slides, analysis };
  }
  if (data.columns || data.rows || data.sheets) {
    const table = primaryTable(data, "");
    const slides = [{ title: title || "Presentation", subtitle: data.subtitle || "", titleSlide: true, bullets: [] }];
    slides.push({ title: "Data", table, bullets: [] });
    const chart = normalizeChart(
      isObj(data.chart) ? data.chart : { type: "bar", title: title || "Chart" }, table);
    if (chart && data.chart !== false) slides.push({ title: chart.title || "Chart", chart, bullets: [] });
    if (data.analysis !== false && table.rows.length) {
      analysis = analyzeTable(table);
      slides.push({ title: "Insights", bullets: analysis.insights });
    }
    return { slides, analysis };
  }
  if (text) {
    // Markdown: # starts a slide, ## also starts one when content
    // follows; bullets/paragraphs become slide bullets.
    const blocks = parseMarkdownBlocks(text);
    const slides = [];
    let current = null;
    for (const block of blocks) {
      if (block.type === "heading" && block.level <= 2) {
        current = { title: block.text, bullets: [], titleSlide: slides.length === 0 && block.level === 1 };
        slides.push(current);
      } else {
        if (!current) {
          current = { title: title || "Presentation", bullets: [], titleSlide: true };
          slides.push(current);
        }
        if (block.type === "bullets" || block.type === "numbered") current.bullets.push(...block.items);
        else if (block.type === "paragraph") current.bullets.push(block.text);
        else if (block.type === "table") current.table = block.table;
        else if (block.type === "heading") current.bullets.push(block.text);
      }
    }
    if (slides.length > DELIVERABLE_LIMITS.maxSlides) {
      bad(`too many slides (max ${DELIVERABLE_LIMITS.maxSlides}).`);
    }
    return { slides, analysis };
  }
  bad("no presentation content: provide content text or data.slides / data.columns+rows.");
}

function sheetsFrom(data, text) {
  let sheets;
  if (Array.isArray(data.sheets) && data.sheets.length) {
    sheets = data.sheets.map((s, i) => {
      if (!isObj(s)) bad("each sheet must be an object.");
      return {
        name: s.name || `Sheet${i + 1}`,
        table: normalizeTable(s, { label: `sheets[${i}]` }),
        totals: s.totals ?? data.totals ?? false,
        chartSpec: s.chart ?? null,
        notes: Array.isArray(s.notes) ? s.notes.map(String) : [],
      };
    });
  } else {
    const table = primaryTable(data, text);
    if (!table) bad("no spreadsheet data: provide CSV content or data.columns+rows / data.sheets.");
    sheets = [{
      name: data.sheetName || "Data",
      table,
      totals: data.totals ?? true,
      chartSpec: data.chart ?? null,
      notes: [],
    }];
  }
  let cells = 0;
  for (const s of sheets) cells += s.table.columns.length * (s.table.rows.length + 1);
  if (cells > DELIVERABLE_LIMITS.maxCellsTotal) {
    bad(`spreadsheet is too large (max ${DELIVERABLE_LIMITS.maxCellsTotal} cells).`);
  }
  for (const s of sheets) {
    if (s.chartSpec) {
      s.chart = normalizeChart(s.chartSpec === true ? { type: "bar" } : s.chartSpec, s.table);
      if (!s.chart) s.chart = null;
    }
  }
  let analysis = null;
  const first = sheets[0];
  if (data.analysis !== false && first.table.rows.length) {
    analysis = analyzeTable(first.table);
    sheets.push({
      name: "Analysis",
      table: analysisTable(analysis),
      totals: false,
      notes: analysis.insights,
    });
  }
  return { sheets, analysis };
}

// ------------------------------------------------------- dispatcher
// Returns {bytes, warnings, analysis, meta}. CSV returns text bytes.
export function generateDeliverable(format, { content = "", data = null, filename = "" } = {}) {
  const { data: d, text } = normalizeDeliverableInput(format, content, data);
  const warnings = [];
  const title = String(d.title || filename.replace(/\.[^.]+$/, "") || "");
  const author = String(d.author || "Fateen");
  let bytes, analysis = null, meta = {};

  if (format === "pdf" || format === "docx") {
    const { blocks, analysis: a } = documentBlocks(d, text, warnings);
    analysis = a;
    if (format === "pdf") {
      const result = generatePdf({ title, subtitle: d.subtitle || "", author, blocks });
      bytes = result.bytes;
      meta = { pages: result.pages };
      if (result.usedCidFont) {
        warnings.push(
          "PDF contains Arabic/non-Latin text rendered with an unembedded CID font " +
          "(text is extractable; some viewers may substitute the font). DOCX is the " +
          "reliable format for Arabic documents.");
      }
    } else {
      bytes = generateDocx({ title, subtitle: d.subtitle || "", author, blocks });
      meta = { blocks: blocks.length };
    }
  } else if (format === "xlsx") {
    const { sheets, analysis: a } = sheetsFrom(d, text);
    analysis = a;
    bytes = generateXlsx({ title, author, sheets });
    meta = {
      sheets: sheets.map((s) => s.name),
      rows: sheets[0].table.rows.length,
      columns: sheets[0].table.columns.length,
      chart: sheets.some((s) => s.chart),
      formulas: sheets.some((s) => s.totals && s.table.rows.length) ||
        sheets.some((s) => s.table.rows.some((r) => r.some((c) => cellFormula(c)))),
    };
  } else if (format === "pptx") {
    const { slides, analysis: a } = slidesFrom(d, text, title);
    analysis = a;
    bytes = generatePptx({ title, author, slides });
    meta = { slides: slides.length, chart: slides.some((s) => s.chart) };
  } else if (format === "csv") {
    if (d.columns || d.rows || d.sheets) {
      const table = primaryTable(d, "");
      analysis = table.rows.length ? analyzeTable(table) : null;
      bytes = enc.encode(toCsv(table.columns, table.rows));
      meta = { rows: table.rows.length, columns: table.columns.length, generated: true };
    } else {
      // Raw CSV authored as content: keep it exact (trailing newline
      // only), but still analyse it for the result summary.
      const table = tableFromCsv(text);
      analysis = table.rows.length ? analyzeTable(table) : null;
      bytes = enc.encode(text.endsWith("\n") ? text : `${text}\n`);
      meta = { rows: table.rows.length, columns: table.columns.length, generated: false };
      const counts = parseCsv(text).map((r) => r.length);
      if (counts.some((c) => c !== counts[0])) {
        warnings.push(
          `CSV rows have inconsistent column counts (${[...new Set(counts)].join("/")}); check quoting.`);
      }
    }
  } else if (format === "zip") {
    const files = d.files || (text ? [{ path: "README.md", content: text }] : null);
    const bundle = generateCodeBundle({ title, files, readme: d.readme || "" });
    bytes = bundle.bytes;
    meta = { files: bundle.manifest.files.map((f) => f.path), manifest: bundle.manifest };
  } else {
    bad(`format "${format}" is not a deliverable format.`);
  }

  if (bytes.length > DELIVERABLE_LIMITS.maxArtifactBytes) {
    bad(`generated ${format} is too large (${bytes.length} bytes, max ${DELIVERABLE_LIMITS.maxArtifactBytes}). Reduce the content.`);
  }
  const verification = verifyDeliverable(format, bytes);
  if (format === "zip" && verification.entries) meta.files = verification.entries;
  if (!verification.ok) {
    // A generator bug must never become a claimed deliverable.
    throw new DeliverableError(
      `generated ${format} failed structural verification (${verification.reason}); it was not created.`);
  }
  return { bytes, warnings, analysis, meta, verification };
}

// ------------------------------------------------------- verification
const REQUIRED_PARTS = {
  docx: ["[Content_Types].xml", "word/document.xml", "word/styles.xml"],
  xlsx: ["[Content_Types].xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml"],
  pptx: ["[Content_Types].xml", "ppt/presentation.xml", "ppt/slides/slide1.xml"],
  zip: ["MANIFEST.json"],
};
export function verifyDeliverable(format, bytes) {
  if (!bytes?.length) return { ok: false, reason: "empty" };
  if (format === "pdf") {
    const head = new TextDecoder().decode(bytes.subarray(0, 8));
    const tail = new TextDecoder().decode(bytes.subarray(Math.max(0, bytes.length - 64)));
    if (!head.startsWith("%PDF-")) return { ok: false, reason: "missing %PDF signature" };
    if (!tail.includes("%%EOF")) return { ok: false, reason: "missing %%EOF" };
    return { ok: true, signature: "%PDF" };
  }
  if (format === "csv") {
    try {
      const rows = parseCsv(new TextDecoder().decode(bytes));
      return rows.length ? { ok: true, rows: rows.length } : { ok: false, reason: "no rows" };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }
  // OOXML / ZIP: PK signature + central directory + required parts +
  // CRC of every entry (STORE, so data is directly checkable).
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4B && bytes[2] === 0x03 && bytes[3] === 0x04)) {
    return { ok: false, reason: "missing PK zip signature" };
  }
  const entries = zipListEntries(bytes);
  if (!entries?.length) return { ok: false, reason: "no central directory entries" };
  const names = new Set(entries.map((e) => e.name));
  for (const part of REQUIRED_PARTS[format] || []) {
    if (!names.has(part)) return { ok: false, reason: `missing part ${part}` };
  }
  for (const entry of entries) {
    const data = zipReadEntry(bytes, entry);
    if (!data || data.length !== entry.size) {
      return { ok: false, reason: `entry ${entry.name} truncated` };
    }
    if (crc32(data) !== entry.crc) {
      return { ok: false, reason: `entry ${entry.name} CRC mismatch` };
    }
  }
  return { ok: true, signature: "PK", entries: entries.map((e) => e.name) };
}

export { analyzeTable, fmtNum, containsNonWinAnsi };
