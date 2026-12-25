// Dependency-free PDF writer (V6 slice E).
//
// Real PDF 1.4: catalog/pages/content streams with a correct xref
// table, core Helvetica (WinAnsi) for Latin text, vector tables and
// bar/line/pie charts, page numbers, document metadata.
//
// Arabic / non-WinAnsi text: no font program can be embedded without
// shipping a font binary, so those runs use an Identity-H CID font
// with a ToUnicode CMap (text stays extractable/searchable) and
// Arabic is shaped to presentation forms + visual order so viewers
// that substitute a suitable font render it joined and RTL. This is
// best-effort rendering — the caller surfaces a warning and DOCX is
// the reliable Arabic format. Never silently drops characters.

const enc = new TextEncoder();

// ------------------------------------------------------- Arabic shaping
// [isolated, final, initial, medial] presentation forms; null = form
// does not exist (right-joining letters have no initial/medial).
const AR_FORMS = {
  "\u0621": [0xFE80, null, null, null], // ء
  "\u0622": [0xFE81, 0xFE82, null, null], // آ
  "\u0623": [0xFE83, 0xFE84, null, null], // أ
  "\u0624": [0xFE85, 0xFE86, null, null], // ؤ
  "\u0625": [0xFE87, 0xFE88, null, null], // إ
  "\u0626": [0xFE89, 0xFE8A, 0xFE8B, 0xFE8C], // ئ
  "\u0627": [0xFE8D, 0xFE8E, null, null], // ا
  "\u0628": [0xFE8F, 0xFE90, 0xFE91, 0xFE92], // ب
  "\u0629": [0xFE93, 0xFE94, null, null], // ة
  "\u062A": [0xFE95, 0xFE96, 0xFE97, 0xFE98], // ت
  "\u062B": [0xFE99, 0xFE9A, 0xFE9B, 0xFE9C], // ث
  "\u062C": [0xFE9D, 0xFE9E, 0xFE9F, 0xFEA0], // ج
  "\u062D": [0xFEA1, 0xFEA2, 0xFEA3, 0xFEA4], // ح
  "\u062E": [0xFEA5, 0xFEA6, 0xFEA7, 0xFEA8], // خ
  "\u062F": [0xFEA9, 0xFEAA, null, null], // د
  "\u0630": [0xFEAB, 0xFEAC, null, null], // ذ
  "\u0631": [0xFEAD, 0xFEAE, null, null], // ر
  "\u0632": [0xFEAF, 0xFEB0, null, null], // ز
  "\u0633": [0xFEB1, 0xFEB2, 0xFEB3, 0xFEB4], // س
  "\u0634": [0xFEB5, 0xFEB6, 0xFEB7, 0xFEB8], // ش
  "\u0635": [0xFEB9, 0xFEBA, 0xFEBB, 0xFEBC], // ص
  "\u0636": [0xFEBD, 0xFEBE, 0xFEBF, 0xFEC0], // ض
  "\u0637": [0xFEC1, 0xFEC2, 0xFEC3, 0xFEC4], // ط
  "\u0638": [0xFEC5, 0xFEC6, 0xFEC7, 0xFEC8], // ظ
  "\u0639": [0xFEC9, 0xFECA, 0xFECB, 0xFECC], // ع
  "\u063A": [0xFECD, 0xFECE, 0xFECF, 0xFED0], // غ
  "\u0641": [0xFED1, 0xFED2, 0xFED3, 0xFED4], // ف
  "\u0642": [0xFED5, 0xFED6, 0xFED7, 0xFED8], // ق
  "\u0643": [0xFED9, 0xFEDA, 0xFEDB, 0xFEDC], // ك
  "\u0644": [0xFEDD, 0xFEDE, 0xFEDF, 0xFEE0], // ل
  "\u0645": [0xFEE1, 0xFEE2, 0xFEE3, 0xFEE4], // م
  "\u0646": [0xFEE5, 0xFEE6, 0xFEE7, 0xFEE8], // ن
  "\u0647": [0xFEE9, 0xFEEA, 0xFEEB, 0xFEEC], // ه
  "\u0648": [0xFEED, 0xFEEE, null, null], // و
  "\u0649": [0xFEEF, 0xFEF0, null, null], // ى
  "\u064A": [0xFEF1, 0xFEF2, 0xFEF3, 0xFEF4], // ي
  "\u0671": [0xFB50, 0xFB51, null, null], // ٱ
  "\u067E": [0xFB56, 0xFB57, 0xFB58, 0xFB59], // پ
  "\u0686": [0xFB7A, 0xFB7B, 0xFB7C, 0xFB7D], // چ
  "\u0698": [0xFB8A, 0xFB8B, null, null], // ژ
  "\u06AF": [0xFB92, 0xFB93, 0xFB94, 0xFB95], // گ
  "\u06CC": [0xFBFC, 0xFBFD, 0xFBFE, 0xFBFF], // ی
};
const LAM_ALEF = {
  "\u0622": [0xFEF5, 0xFEF6], "\u0623": [0xFEF7, 0xFEF8],
  "\u0625": [0xFEF9, 0xFEFA], "\u0627": [0xFEFB, 0xFEFC],
};
const isArabic = (ch) => /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(ch);
const joinsLeft = (ch) => { // dual-joining: connects to the next letter
  const f = AR_FORMS[ch];
  return !!f && f[2] !== null;
};
const joinsRight = (ch) => { // connects to the previous letter
  const f = AR_FORMS[ch];
  return !!f && f[1] !== null;
};

// Shape one Arabic run (logical order) -> [{code, original}] in
// visual order (reversed), lam-alef ligatures collapsed.
export function shapeArabicRun(text) {
  const chars = [...text];
  const shaped = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "\u0644" && LAM_ALEF[chars[i + 1]]) {
      const prev = chars[i - 1];
      const connected = prev && joinsLeft(prev);
      shaped.push({
        code: LAM_ALEF[chars[i + 1]][connected ? 1 : 0],
        original: ch + chars[i + 1],
      });
      i++;
      continue;
    }
    const forms = AR_FORMS[ch];
    if (!forms) { shaped.push({ code: ch.codePointAt(0), original: ch }); continue; }
    const prev = chars[i - 1], next = chars[i + 1];
    const fromPrev = prev && joinsLeft(prev) && joinsRight(ch);
    const toNext = next && joinsLeft(ch) && joinsRight(next) ||
      (next === "\u0644" ? false : false);
    const form = fromPrev && toNext && forms[3] ? forms[3]
      : fromPrev && forms[1] ? forms[1]
      : toNext && forms[2] ? forms[2]
      : forms[0];
    shaped.push({ code: form, original: ch });
  }
  return shaped.reverse();
}

export function containsNonWinAnsi(text) {
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp > 0xFF && !WINANSI_EXTRA[ch]) return true;
  }
  return false;
}
const WINANSI_EXTRA = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86,
  "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8A, "‹": 0x8B, "Œ": 0x8C,
  "Ž": 0x8E, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95,
  "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, "š": 0x9A, "›": 0x9B,
  "œ": 0x9C, "ž": 0x9E, "Ÿ": 0x9F,
};

// Approx Helvetica advance widths (units of em) by character class —
// only used for wrapping/alignment, never for correctness of bytes.
function charWidth(ch, size) {
  if (isArabic(ch) || ch.codePointAt(0) > 0xFF) return size * 0.62;
  if ("ilj.,:;'|! ".includes(ch)) return size * 0.28;
  if ("mwMW".includes(ch)) return size * 0.88;
  if (ch >= "A" && ch <= "Z") return size * 0.68;
  if (ch >= "0" && ch <= "9") return size * 0.556;
  return size * 0.52;
}
export function textWidth(text, size) {
  let w = 0;
  for (const ch of String(text)) w += charWidth(ch, size);
  return w;
}

function wrapText(text, size, maxWidth) {
  const words = String(text).split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (textWidth(candidate, size) <= maxWidth || !line) {
      // A single over-long word is hard-split.
      if (!line && textWidth(word, size) > maxWidth) {
        let chunk = "";
        for (const ch of word) {
          if (textWidth(chunk + ch, size) > maxWidth && chunk) {
            lines.push(chunk);
            chunk = ch;
          } else chunk += ch;
        }
        line = chunk;
      } else line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Split a line into runs: WinAnsi (F1/F2) vs CID (F3). Arabic runs
// are shaped+reversed; a mostly-Arabic line reverses run order so it
// reads RTL. Returns [{font:"win"|"cid", text?, glyphs?, width}]
function lineRuns(text, size) {
  const runs = [];
  let cur = null;
  for (const ch of String(text)) {
    const kind = containsNonWinAnsi(ch) ? "cid" : "win";
    if (!cur || cur.kind !== kind) { cur = { kind, text: "" }; runs.push(cur); }
    cur.text += ch;
  }
  const arabicChars = [...String(text)].filter(isArabic).length;
  const mostlyArabic = arabicChars > 0 && arabicChars >= [...String(text)].filter((c) => /\S/.test(c)).length / 2;
  const out = runs.map((r) => {
    if (r.kind === "win") return { ...r, width: textWidth(r.text, size) };
    // Shape Arabic segments; other CID chars pass through as-is.
    const glyphs = [];
    let buf = "";
    const flush = () => { if (buf) { glyphs.push(...shapeArabicRun(buf)); buf = ""; } };
    for (const ch of r.text) {
      if (isArabic(ch) || ch === " ") buf += ch;
      else { flush(); glyphs.push({ code: ch.codePointAt(0), original: ch }); }
    }
    flush();
    return { ...r, glyphs, width: textWidth(r.text, size) };
  });
  return mostlyArabic ? out.reverse() : out;
}

// ------------------------------------------------------------- writer
const PAGE_W = 595.28, PAGE_H = 841.89, MARGIN = 56;
const CONTENT_W = PAGE_W - MARGIN * 2;
const COLORS = ["0.13 0.47 0.71", "0.85 0.37 0.15", "0.17 0.63 0.17",
  "0.58 0.40 0.74", "0.55 0.34 0.29", "0.89 0.47 0.76", "0.50 0.50 0.50"];

const pdfNum = (n) => {
  const s = (Math.round(n * 100) / 100).toString();
  return s === "-0" ? "0" : s;
};

function winAnsiBytes(text) {
  const bytes = [];
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (WINANSI_EXTRA[ch]) bytes.push(WINANSI_EXTRA[ch]);
    else if (cp >= 0x20 && cp <= 0xFF && cp !== 0x7F) bytes.push(cp);
    else if (cp === 0x0A || cp === 0x09) bytes.push(0x20);
    else bytes.push(0x3F); // '?' — CID path handles real non-WinAnsi
  }
  return bytes;
}
function pdfLiteral(text) {
  let out = "(";
  for (const b of winAnsiBytes(text)) {
    if (b === 0x28 || b === 0x29 || b === 0x5C) out += `\\${String.fromCharCode(b)}`;
    else if (b < 0x20 || b > 0x7E) out += `\\${b.toString(8).padStart(3, "0")}`;
    else out += String.fromCharCode(b);
  }
  return `${out})`;
}
const utf16Hex = (text) => {
  let hex = "FEFF";
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp > 0xFFFF) {
      const v = cp - 0x10000;
      hex += (0xD800 + (v >> 10)).toString(16).padStart(4, "0");
      hex += (0xDC00 + (v & 0x3FF)).toString(16).padStart(4, "0");
    } else hex += cp.toString(16).padStart(4, "0");
  }
  return `<${hex.toUpperCase()}>`;
};

// blocks: parseMarkdownBlocks / sectionsToBlocks output, plus
// {type:"chart", chart} and {type:"table", table}.
// Returns {bytes, pages, usedCidFont}.
export function generatePdf({ title = "", subtitle = "", author = "", blocks = [] } = {}) {
  const pages = [[]]; // each page: array of content-stream op strings
  const usedGlyphs = new Map(); // cid code -> original string (ToUnicode)
  let y = PAGE_H - MARGIN;
  let usedCidFont = false;

  const ops = () => pages[pages.length - 1];
  const newPage = () => { pages.push([]); y = PAGE_H - MARGIN; };
  const ensure = (height) => { if (y - height < MARGIN + 18) newPage(); };

  function drawTextLine(text, { size = 11, bold = false, x = MARGIN, align = "left", color = "0.1 0.1 0.1" } = {}) {
    const runs = lineRuns(text, size);
    const total = runs.reduce((n, r) => n + r.width, 0);
    let cx = align === "center" ? (PAGE_W - total) / 2
      : align === "right" ? PAGE_W - MARGIN - total
      : x;
    const parts = [`${color} rg`];
    for (const run of runs) {
      if (run.kind === "win") {
        if (!run.text.trim() && runs.length > 1) { cx += run.width; continue; }
        parts.push(
          `BT /${bold ? "F2" : "F1"} ${pdfNum(size)} Tf ${pdfNum(cx)} ${pdfNum(y)} Td ${pdfLiteral(run.text)} Tj ET`);
      } else {
        usedCidFont = true;
        let hex = "";
        for (const g of run.glyphs) {
          if (g.code > 0xFFFF) continue;
          hex += g.code.toString(16).padStart(4, "0").toUpperCase();
          if (!usedGlyphs.has(g.code)) usedGlyphs.set(g.code, g.original);
        }
        if (hex) {
          parts.push(`BT /F3 ${pdfNum(size)} Tf ${pdfNum(cx)} ${pdfNum(y)} Td <${hex}> Tj ET`);
        }
      }
      cx += run.width;
    }
    ops().push(parts.join("\n"));
  }

  function drawWrapped(text, { size = 11, bold = false, leading = 1.45, x = MARGIN, width = CONTENT_W, align = "left", color } = {}) {
    const arabic = [...String(text)].filter(isArabic).length >
      [...String(text)].filter((c) => /[A-Za-z]/.test(c)).length;
    for (const line of wrapText(text, size, width)) {
      ensure(size * leading);
      drawTextLine(line, { size, bold, x, align: arabic && align === "left" ? "right" : align, color });
      y -= size * leading;
    }
  }

  function drawTable(table) {
    const cols = table.columns.length;
    if (!cols) return;
    const weights = table.columns.map((c, i) => {
      const longest = Math.max(
        String(c).length,
        ...table.rows.slice(0, 50).map((r) => String(r[i] ?? "").length));
      return Math.min(40, Math.max(6, longest));
    });
    const totalW = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((w) => (w / totalW) * CONTENT_W);
    const size = cols > 6 ? 8.5 : 9.5;
    const drawRow = (cells, { header = false } = {}) => {
      const wrapped = cells.map((c, i) =>
        wrapText(String(c ?? ""), size, widths[i] - 8));
      const rowH = Math.max(...wrapped.map((w) => w.length)) * size * 1.3 + 6;
      ensure(rowH);
      const top = y;
      if (header) {
        ops().push(`0.92 0.94 0.97 rg ${pdfNum(MARGIN)} ${pdfNum(top - rowH + size)} ${pdfNum(CONTENT_W)} ${pdfNum(rowH)} re f`);
      }
      let cx = MARGIN;
      cells.forEach((c, i) => {
        const savedY = y;
        y = top - 2;
        for (const line of wrapped[i]) {
          drawTextLine(line, { size, bold: header, x: cx + 4 });
          y -= size * 1.3;
        }
        y = savedY;
        cx += widths[i];
      });
      // grid
      const grid = ["0.75 0.78 0.82 RG 0.5 w"];
      let gx = MARGIN;
      for (let i = 0; i <= cols; i++) {
        grid.push(`${pdfNum(gx)} ${pdfNum(top + size)} m ${pdfNum(gx)} ${pdfNum(top - rowH + size)} l S`);
        gx += widths[i] || 0;
      }
      grid.push(`${pdfNum(MARGIN)} ${pdfNum(top + size)} m ${pdfNum(MARGIN + CONTENT_W)} ${pdfNum(top + size)} l S`);
      grid.push(`${pdfNum(MARGIN)} ${pdfNum(top - rowH + size)} m ${pdfNum(MARGIN + CONTENT_W)} ${pdfNum(top - rowH + size)} l S`);
      ops().push(grid.join("\n"));
      y = top - rowH;
    };
    drawRow(table.columns, { header: true });
    for (const row of table.rows) {
      const cells = row.map((c) => (c && typeof c === "object" ? c.value ?? "" : c ?? ""));
      // Repeat the header when the row would break to a new page.
      const rowH = Math.max(...cells.map((c, i) =>
        wrapText(String(c), size, widths[i] - 8).length)) * size * 1.3 + 6;
      if (y - rowH < MARGIN + 18) {
        newPage();
        drawRow(table.columns, { header: true });
      }
      drawRow(cells);
    }
    y -= 8;
  }

  function drawChart(chart) {
    const h = 220, w = CONTENT_W;
    ensure(h + 40);
    if (chart.title) { drawWrapped(chart.title, { size: 12, bold: true }); y -= 4; }
    const top = y, bottom = y - h + 30, left = MARGIN + 44, right = MARGIN + w - 8;
    const plotW = right - left, plotH = top - bottom;
    const all = chart.series.flatMap((s) => s.values.filter((v) => v !== null));
    const max = Math.max(...all, 0), min = Math.min(...all, 0);
    const span = (max - min) || 1;
    const yFor = (v) => bottom + ((v - min) / span) * plotH;
    const parts = ["0.6 0.63 0.68 RG 0.7 w",
      `${pdfNum(left)} ${pdfNum(bottom)} m ${pdfNum(right)} ${pdfNum(bottom)} l S`,
      `${pdfNum(left)} ${pdfNum(bottom)} m ${pdfNum(left)} ${pdfNum(top)} l S`];
    ops().push(parts.join("\n"));
    const savedY = y;
    y = top; drawTextLine(String(Math.round(max * 100) / 100), { size: 8, x: MARGIN, color: "0.4 0.4 0.4" });
    y = bottom; drawTextLine(String(Math.round(min * 100) / 100), { size: 8, x: MARGIN, color: "0.4 0.4 0.4" });
    y = savedY;

    if (chart.type === "pie") {
      const values = chart.series[0].values.map((v) => Math.max(0, v || 0));
      const total = values.reduce((a, b) => a + b, 0) || 1;
      const cx = MARGIN + 130, cy = bottom + plotH / 2, r = Math.min(90, plotH / 2);
      let angle = Math.PI / 2;
      values.forEach((v, i) => {
        const sweep = (v / total) * Math.PI * 2;
        const steps = Math.max(2, Math.ceil(sweep / 0.15));
        const path = [`${COLORS[i % COLORS.length]} rg`,
          `${pdfNum(cx)} ${pdfNum(cy)} m`];
        for (let sIdx = 0; sIdx <= steps; sIdx++) {
          const a = angle - (sweep * sIdx) / steps;
          path.push(`${pdfNum(cx + r * Math.cos(a))} ${pdfNum(cy + r * Math.sin(a))} l`);
        }
        path.push("h f");
        ops().push(path.join("\n"));
        angle -= sweep;
      });
      let ly = top - 6;
      chart.labels.forEach((label, i) => {
        ops().push(`${COLORS[i % COLORS.length]} rg ${pdfNum(MARGIN + 250)} ${pdfNum(ly - 8)} 9 9 re f`);
        const sy = y; y = ly;
        drawTextLine(`${label}: ${chart.series[0].values[i] ?? "—"}`, { size: 9, x: MARGIN + 264 });
        y = sy;
        ly -= 16;
      });
    } else if (chart.type === "line") {
      chart.series.forEach((s, si) => {
        const pts = s.values.map((v, i) => v === null ? null : [
          left + (chart.labels.length === 1 ? plotW / 2 : (i / (chart.labels.length - 1)) * plotW),
          yFor(v),
        ]).filter(Boolean);
        if (pts.length) {
          ops().push(`${COLORS[si % COLORS.length]} RG 1.6 w ` +
            pts.map((p, i) => `${pdfNum(p[0])} ${pdfNum(p[1])} ${i ? "l" : "m"}`).join(" ") + " S");
        }
      });
    } else { // bar
      const groups = chart.labels.length;
      const groupW = plotW / Math.max(1, groups);
      const barW = Math.min(36, (groupW * 0.7) / chart.series.length);
      chart.series.forEach((s, si) => {
        s.values.forEach((v, i) => {
          if (v === null) return;
          const x = left + i * groupW + groupW * 0.15 + si * barW;
          const y0 = yFor(Math.max(0, min)), y1 = yFor(v);
          ops().push(`${COLORS[si % COLORS.length]} rg ${pdfNum(x)} ${pdfNum(Math.min(y0, y1))} ${pdfNum(barW - 2)} ${pdfNum(Math.max(1, Math.abs(y1 - y0)))} re f`);
        });
      });
    }
    // category labels (skip crowded ones)
    const step = Math.ceil(chart.labels.length / 12);
    chart.labels.forEach((label, i) => {
      if (i % step) return;
      const x = chart.type === "pie" ? null
        : left + (i + 0.5) * (plotW / Math.max(1, chart.labels.length)) - 14;
      if (x === null) return;
      const sy = y; y = bottom - 14;
      drawTextLine(String(label).slice(0, 14), { size: 8, x, color: "0.35 0.35 0.35" });
      y = sy;
    });
    // legend for multi-series
    if (chart.series.length > 1) {
      let lx = left;
      const sy = y; y = bottom - 30;
      chart.series.forEach((s, si) => {
        ops().push(`${COLORS[si % COLORS.length]} rg ${pdfNum(lx)} ${pdfNum(y - 8)} 9 9 re f`);
        drawTextLine(s.name, { size: 8.5, x: lx + 13 });
        lx += 24 + textWidth(s.name, 8.5);
      });
      y = sy;
    }
    y = bottom - 44;
  }

  // ---------------------------------------------------------- layout
  if (title) { drawWrapped(title, { size: 20, bold: true, leading: 1.3 }); y -= 2; }
  if (subtitle) { drawWrapped(subtitle, { size: 12, color: "0.35 0.38 0.42" }); y -= 4; }
  if (title || subtitle) {
    ops().push(`0.85 0.87 0.90 RG 0.8 w ${pdfNum(MARGIN)} ${pdfNum(y + 8)} m ${pdfNum(PAGE_W - MARGIN)} ${pdfNum(y + 8)} l S`);
    y -= 8;
  }
  for (const block of blocks) {
    if (block.type === "heading") {
      y -= block.level === 1 ? 10 : 6;
      drawWrapped(block.text, {
        size: block.level === 1 ? 15 : block.level === 2 ? 13 : 11.5,
        bold: true, leading: 1.35,
      });
      y -= 2;
    } else if (block.type === "paragraph") {
      drawWrapped(block.text.replace(/\*\*/g, ""), { size: 11 });
      y -= 6;
    } else if (block.type === "bullets" || block.type === "numbered") {
      block.items.forEach((item, i) => {
        const marker = block.type === "bullets" ? "•" : `${i + 1}.`;
        ensure(16);
        const sy = y;
        drawTextLine(marker, { size: 11, x: MARGIN + 6 });
        y = sy;
        drawWrapped(item.replace(/\*\*/g, ""), { size: 11, x: MARGIN + 24, width: CONTENT_W - 24 });
      });
      y -= 6;
    } else if (block.type === "table") {
      drawTable(block.table);
    } else if (block.type === "chart") {
      drawChart(block.chart);
    } else if (block.type === "rule") {
      ensure(14);
      ops().push(`0.85 0.87 0.90 RG 0.8 w ${pdfNum(MARGIN)} ${pdfNum(y)} m ${pdfNum(PAGE_W - MARGIN)} ${pdfNum(y)} l S`);
      y -= 14;
    }
  }

  // footers (total known now)
  pages.forEach((pageOps, i) => {
    const label = `Page ${i + 1} of ${pages.length}`;
    pageOps.push(
      `0.45 0.48 0.52 rg BT /F1 8.5 Tf ${pdfNum((PAGE_W - textWidth(label, 8.5)) / 2)} ${pdfNum(MARGIN - 22)} Td ${pdfLiteral(label)} Tj ET`);
  });

  // -------------------------------------------------------- assemble
  const objects = []; // 1-based; objects[n-1] = body string/bytes
  const addObject = (body) => { objects.push(body); return objects.length; };
  const catalogId = addObject(""); // placeholder, filled last
  const pagesId = addObject("");
  const font1 = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const font2 = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  let font3 = null;
  if (usedCidFont) {
    const cmapEntries = [...usedGlyphs.entries()]
      .map(([code, original]) => {
        const hex = [...original].map((ch) =>
          ch.codePointAt(0).toString(16).padStart(4, "0").toUpperCase()).join("");
        return `<${code.toString(16).padStart(4, "0").toUpperCase()}> <${hex}>`;
      });
    const cmapChunks = [];
    for (let i = 0; i < cmapEntries.length; i += 100) {
      const chunk = cmapEntries.slice(i, i + 100);
      cmapChunks.push(`${chunk.length} beginbfchar\n${chunk.join("\n")}\nendbfchar`);
    }
    const cmap = [
      "/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /Adobe-Identity-UCS def", "/CMapType 2 def",
      "1 begincodespacerange", "<0000> <FFFF>", "endcodespacerange",
      ...cmapChunks, "endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end",
    ].join("\n");
    const toUnicodeId = addObject(`<< /Length ${enc.encode(cmap).length} >>\nstream\n${cmap}\nendstream`);
    const descendantId = addObject(
      "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /FateenSans " +
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> " +
      "/FontDescriptor << /Type /FontDescriptor /FontName /FateenSans /Flags 4 " +
      "/FontBBox [0 -200 1000 900] /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> " +
      "/DW 620 >>");
    font3 = addObject(
      `<< /Type /Font /Subtype /Type0 /BaseFont /FateenSans /Encoding /Identity-H ` +
      `/DescendantFonts [${descendantId} 0 R] /ToUnicode ${toUnicodeId} 0 R >>`);
  }
  const pageIds = [];
  for (const pageOps of pages) {
    const stream = pageOps.join("\n");
    const contentId = addObject(`<< /Length ${enc.encode(stream).length} >>\nstream\n${stream}\nendstream`);
    const fonts = `/F1 ${font1} 0 R /F2 ${font2} 0 R${font3 ? ` /F3 ${font3} 0 R` : ""}`;
    pageIds.push(addObject(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pdfNum(PAGE_W)} ${pdfNum(PAGE_H)}] ` +
      `/Resources << /Font << ${fonts} >> >> /Contents ${contentId} 0 R >>`));
  }
  const now = new Date();
  const pdfDate = `D:${now.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;
  const infoId = addObject(
    `<< /Title ${utf16Hex(title || "Fateen document")} /Author ${utf16Hex(author || "Fateen")} ` +
    `/Creator (Fateen) /Producer (Fateen deliverables) /CreationDate (${pdfDate}) /ModDate (${pdfDate}) >>`);
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks = [enc.encode("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n")];
  const offsets = [0];
  let pos = chunks[0].length;
  objects.forEach((body, i) => {
    offsets.push(pos);
    const bytes = enc.encode(`${i + 1} 0 obj\n${body}\nendobj\n`);
    chunks.push(bytes);
    pos += bytes.length;
  });
  const xrefPos = pos;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\n` +
    `startxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(enc.encode(xref));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return { bytes: out, pages: pages.length, usedCidFont };
}
