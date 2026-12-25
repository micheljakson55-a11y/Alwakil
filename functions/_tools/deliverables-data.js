// Data layer for real deliverables (V6 slice E): CSV parse/generate,
// table normalization, descriptive analysis, spreadsheet formula
// evaluation (for cached XLSX values), chart-spec derivation and a
// small Markdown block parser shared by the PDF/DOCX/PPTX writers.
// No dependencies; pure functions, Workers-safe (no Node APIs).

export const DELIVERABLE_LIMITS = {
  maxDataChars: 200_000,
  maxSheets: 10,
  maxRowsPerSheet: 2_000,
  maxColumns: 50,
  maxCellsTotal: 30_000,
  maxSlides: 60,
  maxSections: 100,
  maxFiles: 50,
  maxFileChars: 50_000,
  maxFilesTotalChars: 200_000,
  maxArtifactBytes: 1_500_000,
};

export class DeliverableError extends Error {
  constructor(message) {
    super(message);
    this.code = "invalid_args";
    this.status = 400;
  }
}
const bad = (m) => { throw new DeliverableError(m); };

const isPlainObject = (v) => v && typeof v === "object" && !Array.isArray(v);

// ---------------------------------------------------------------- CSV
// RFC 4180 parser: quoted fields, "" escapes, CRLF/LF, BOM tolerated.
export function parseCsv(text) {
  const s = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], field = "", inQuotes = false, fieldStarted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && !fieldStarted) { inQuotes = true; fieldStarted = true; }
    else if (ch === ",") { row.push(field); field = ""; fieldStarted = false; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field); field = ""; fieldStarted = false;
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else { field += ch; fieldStarted = true; }
  }
  if (inQuotes) bad("CSV content has an unterminated quoted field.");
  if (fieldStarted || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Spreadsheet formula-injection guard for generated CSV: a text cell
// starting with = + - @ (or tab/CR before them) is neutralised with a
// leading apostrophe so Excel/Sheets never execute it as a formula.
export function csvSafeCell(value) {
  if (typeof value === "number" || typeof value === "boolean" || value == null) {
    return value == null ? "" : String(value);
  }
  const s = String(value);
  return /^[\t\r]*[=+\-@|%]/.test(s) ? `'${s}` : s;
}

export function toCsv(columns, rows, { bom = true } = {}) {
  const esc = (v) => {
    const s = csvSafeCell(cellDisplayValue(v));
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  if (columns?.length) lines.push(columns.map(esc).join(","));
  for (const r of rows || []) lines.push(r.map(esc).join(","));
  return `${bom ? "\uFEFF" : ""}${lines.join("\r\n")}\r\n`;
}

// ------------------------------------------------------------ cells
// A cell is string | number | boolean | null |
// { value, formula?, format?: "currency"|"percent"|"number"|"date" }.
// A string starting with "=" is a formula.
export function cellFormula(cell) {
  if (isPlainObject(cell) && typeof cell.formula === "string" && cell.formula.trim()) {
    return cell.formula.trim().replace(/^=/, "");
  }
  if (typeof cell === "string" && /^=[A-Za-z(]/.test(cell.trim())) {
    return cell.trim().slice(1);
  }
  return null;
}
export function cellRawValue(cell) {
  if (isPlainObject(cell)) return cell.value ?? null;
  return cell ?? null;
}
export function cellDisplayValue(cell) {
  const f = cellFormula(cell);
  const v = cellRawValue(cell);
  if (f && (v === null || v === undefined || v === "")) return `=${f}`;
  return v ?? "";
}
export function asNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return null;
  if (typeof v === "string") {
    const t = v.trim().replace(/,/g, "").replace(/%$/, "");
    if (!t || !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// ------------------------------------------------------- table shape
// Normalize {columns, rows} where rows are arrays or objects keyed by
// column name. Returns {columns: string[], rows: cell[][]} padded to
// a rectangle. Numeric-looking strings stay strings here; writers
// decide typing (XLSX converts them, analysis reads them).
export function normalizeTable(input, { label = "table" } = {}) {
  if (!isPlainObject(input)) bad(`${label} must be an object with columns and rows.`);
  let columns = Array.isArray(input.columns) ? input.columns.map((c) => String(c ?? "")) : null;
  const rawRows = Array.isArray(input.rows) ? input.rows : [];
  if (rawRows.length > DELIVERABLE_LIMITS.maxRowsPerSheet) {
    bad(`${label} has too many rows (max ${DELIVERABLE_LIMITS.maxRowsPerSheet}).`);
  }
  if (!columns && rawRows.length && isPlainObject(rawRows[0])) {
    columns = Object.keys(rawRows[0]);
  }
  if (!columns) {
    const width = rawRows.reduce((n, r) => Math.max(n, Array.isArray(r) ? r.length : 0), 0);
    columns = Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  }
  if (columns.length > DELIVERABLE_LIMITS.maxColumns) {
    bad(`${label} has too many columns (max ${DELIVERABLE_LIMITS.maxColumns}).`);
  }
  const rows = rawRows.map((r) => {
    const arr = Array.isArray(r)
      ? r
      : isPlainObject(r)
        ? columns.map((c) => r[c] ?? null)
        : [r];
    return columns.map((_, i) => {
      const v = arr[i] ?? null;
      if (v !== null && typeof v === "object" && !isPlainObject(v)) {
        bad(`${label} cells must be strings, numbers, booleans, null, or {value, formula}.`);
      }
      if (isPlainObject(v) && v.value !== undefined && typeof v.value === "object" && v.value !== null) {
        bad(`${label} cell value must be a string, number, boolean or null.`);
      }
      return v;
    });
  });
  return { columns, rows };
}

export function tableFromCsv(text) {
  const parsed = parseCsv(text);
  if (!parsed.length) bad("CSV content has no rows.");
  const [columns, ...rows] = parsed;
  return normalizeTable({ columns, rows }, { label: "csv" });
}

// ---------------------------------------------------------- analysis
const round = (n, d = 4) => {
  if (n === null || !Number.isFinite(n)) return null;
  const f = 10 ** d;
  return Math.round(n * f) / f;
};

// Descriptive statistics per column + pairwise Pearson correlation
// for numeric columns + plain-language insights. Deterministic.
export function analyzeTable(table) {
  const { columns, rows } = table;
  const colStats = columns.map((name, ci) => {
    // Formula-only cells carry no literal value to analyse.
    const cells = rows.map((r) => r[ci])
      .filter((c) => !(cellFormula(c) && asNumber(cellRawValue(c)) === null))
      .map((c) => cellRawValue(c));
    const nums = [];
    const texts = new Map();
    let missing = 0;
    for (const v of cells) {
      if (v === null || v === undefined || String(v).trim() === "") { missing++; continue; }
      const n = asNumber(v);
      if (n !== null) nums.push(n);
      else {
        const t = String(v).trim();
        texts.set(t, (texts.get(t) || 0) + 1);
      }
    }
    const base = {
      column: name, count: cells.length - missing, missing,
      numericCount: nums.length, textCount: [...texts.values()].reduce((a, b) => a + b, 0),
    };
    if (nums.length && nums.length >= base.count / 2) {
      const sorted = [...nums].sort((a, b) => a - b);
      const sum = nums.reduce((a, b) => a + b, 0);
      const mean = sum / nums.length;
      const median = nums.length % 2
        ? sorted[(nums.length - 1) / 2]
        : (sorted[nums.length / 2 - 1] + sorted[nums.length / 2]) / 2;
      const variance = nums.reduce((a, n) => a + (n - mean) ** 2, 0) / nums.length;
      return {
        ...base, type: "numeric", sum: round(sum), mean: round(mean),
        median: round(median), min: round(sorted[0]), max: round(sorted.at(-1)),
        stdev: round(Math.sqrt(variance)),
      };
    }
    const top = [...texts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([value, count]) => ({ value, count }));
    return { ...base, type: "text", distinct: texts.size, top };
  });

  const numericIdx = colStats.map((c, i) => (c.type === "numeric" ? i : -1)).filter((i) => i >= 0);
  const correlations = [];
  for (let a = 0; a < numericIdx.length; a++) {
    for (let b = a + 1; b < numericIdx.length; b++) {
      const pairs = [];
      for (const r of rows) {
        const x = asNumber(cellRawValue(r[numericIdx[a]]));
        const y = asNumber(cellRawValue(r[numericIdx[b]]));
        if (x !== null && y !== null) pairs.push([x, y]);
      }
      if (pairs.length < 3) continue;
      const mx = pairs.reduce((s, p) => s + p[0], 0) / pairs.length;
      const my = pairs.reduce((s, p) => s + p[1], 0) / pairs.length;
      let cov = 0, vx = 0, vy = 0;
      for (const [x, y] of pairs) { cov += (x - mx) * (y - my); vx += (x - mx) ** 2; vy += (y - my) ** 2; }
      if (vx > 0 && vy > 0) {
        correlations.push({
          a: columns[numericIdx[a]], b: columns[numericIdx[b]],
          r: round(cov / Math.sqrt(vx * vy)), pairs: pairs.length,
        });
      }
    }
  }

  const insights = [];
  insights.push(`${rows.length} rows × ${columns.length} columns analysed.`);
  for (const c of colStats) {
    if (c.type === "numeric" && c.numericCount) {
      insights.push(
        `${c.column}: sum ${fmtNum(c.sum)}, mean ${fmtNum(c.mean)}, median ${fmtNum(c.median)}, ` +
        `range ${fmtNum(c.min)}–${fmtNum(c.max)}${c.missing ? `, ${c.missing} missing` : ""}.`);
    } else if (c.type === "text" && c.top?.length) {
      insights.push(
        `${c.column}: ${c.distinct} distinct values; most frequent "${c.top[0].value}" (${c.top[0].count}×).`);
    }
  }
  for (const c of correlations.filter((x) => Math.abs(x.r) >= 0.5)) {
    insights.push(
      `${c.a} and ${c.b} are ${c.r > 0 ? "positively" : "negatively"} correlated (r=${c.r}, n=${c.pairs}).`);
  }
  return { rowCount: rows.length, columnCount: columns.length, columns: colStats, correlations, insights };
}

export function fmtNum(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return Math.abs(n) >= 1000 || Number.isInteger(n)
    ? n.toLocaleString("en-US", { maximumFractionDigits: 2 })
    : String(round(n, 4));
}

// Analysis as a sheet/table for XLSX + sections for PDF/DOCX.
export function analysisTable(analysis) {
  const columns = ["Column", "Type", "Count", "Missing", "Sum", "Mean", "Median", "Min", "Max", "Stdev / Top value"];
  const rows = analysis.columns.map((c) => [
    c.column, c.type, c.count, c.missing,
    c.type === "numeric" ? c.sum : null,
    c.type === "numeric" ? c.mean : null,
    c.type === "numeric" ? c.median : null,
    c.type === "numeric" ? c.min : null,
    c.type === "numeric" ? c.max : null,
    c.type === "numeric" ? c.stdev : (c.top?.[0] ? `${c.top[0].value} (${c.top[0].count}×)` : null),
  ]);
  return { columns, rows };
}

// ---------------------------------------------------------- formulas
export function columnLetters(index) {
  let s = "";
  let n = index + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
export function cellRef(col, row) { return `${columnLetters(col)}${row + 1}`; }

function refToIndex(ref) {
  const m = /^\$?([A-Z]+)\$?(\d+)$/.exec(ref.toUpperCase());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(m[2]) - 1 };
}

// Evaluate the formula subset we generate/accept, to embed a cached
// value next to <f> in XLSX (readers show it before recalculation;
// workbook also sets fullCalcOnLoad). Supports SUM/AVERAGE/MIN/MAX/
// COUNT/COUNTA over ranges or lists, cell refs, numbers, + - * / ( )
// and unary minus. Returns null when not evaluable — the formula is
// still written, just without a cached value. grid = full sheet rows
// INCLUDING the header row at index 0, so refs match sheet coords.
export function evaluateFormula(formula, grid, depth = 0) {
  if (depth > 8 || typeof formula !== "string") return null;
  const src = formula.trim().replace(/^=/, "");
  if (!src || src.length > 500) return null;
  let pos = 0;
  const peek = () => src[pos] || "";
  const skipWs = () => { while (src[pos] === " ") pos++; };

  const cellNumber = (ref) => {
    const idx = refToIndex(ref);
    if (!idx) return null;
    const cell = grid[idx.row]?.[idx.col];
    if (cell === undefined) return null;
    const f = cellFormula(cell);
    if (f) return evaluateFormula(f, grid, depth + 1);
    return asNumber(cellRawValue(cell));
  };
  const rangeNumbers = (a, b) => {
    const ia = refToIndex(a), ib = refToIndex(b);
    if (!ia || !ib) return null;
    const out = [];
    for (let r = Math.min(ia.row, ib.row); r <= Math.max(ia.row, ib.row); r++) {
      for (let c = Math.min(ia.col, ib.col); c <= Math.max(ia.col, ib.col); c++) {
        const n = cellNumber(cellRef(c, r));
        if (n !== null) out.push(n);
      }
    }
    return out;
  };

  function parseExpr() {
    let v = parseTerm();
    if (v === null) return null;
    for (;;) {
      skipWs();
      const op = peek();
      if (op !== "+" && op !== "-") return v;
      pos++;
      const rhs = parseTerm();
      if (rhs === null) return null;
      v = op === "+" ? v + rhs : v - rhs;
    }
  }
  function parseTerm() {
    let v = parseFactor();
    if (v === null) return null;
    for (;;) {
      skipWs();
      const op = peek();
      if (op !== "*" && op !== "/") return v;
      pos++;
      const rhs = parseFactor();
      if (rhs === null || (op === "/" && rhs === 0)) return null;
      v = op === "*" ? v * rhs : v / rhs;
    }
  }
  function parseFactor() {
    skipWs();
    const ch = peek();
    if (ch === "-") { pos++; const v = parseFactor(); return v === null ? null : -v; }
    if (ch === "+") { pos++; return parseFactor(); }
    if (ch === "(") {
      pos++;
      const v = parseExpr();
      skipWs();
      if (peek() !== ")") return null;
      pos++;
      return v;
    }
    const rest = src.slice(pos);
    let m = /^\d+(\.\d+)?/.exec(rest);
    if (m) { pos += m[0].length; return Number(m[0]); }
    m = /^([A-Za-z]+)\s*\(/.exec(rest);
    if (m) {
      const fn = m[1].toUpperCase();
      if (!["SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA", "ABS", "ROUND"].includes(fn)) return null;
      pos += m[0].length;
      const nums = [];
      const scalars = [];
      for (;;) {
        skipWs();
        const argRest = src.slice(pos);
        const range = /^\$?[A-Za-z]+\$?\d+\s*:\s*\$?[A-Za-z]+\$?\d+/.exec(argRest);
        if (range) {
          const [a, b] = range[0].split(":").map((x) => x.trim());
          const vals = rangeNumbers(a, b);
          if (vals === null) return null;
          nums.push(...vals);
          pos += range[0].length;
        } else {
          const v = parseExpr();
          if (v === null) return null;
          scalars.push(v);
          nums.push(v);
        }
        skipWs();
        if (peek() === ",") { pos++; continue; }
        if (peek() === ")") { pos++; break; }
        return null;
      }
      if (fn === "ABS") return scalars.length === 1 ? Math.abs(scalars[0]) : null;
      if (fn === "ROUND") {
        return scalars.length >= 1
          ? round(scalars[0], Math.min(10, Math.max(0, scalars[1] ?? 0)))
          : null;
      }
      if (!nums.length) return fn === "COUNT" || fn === "COUNTA" ? 0 : null;
      if (fn === "SUM") return nums.reduce((a, b) => a + b, 0);
      if (fn === "AVERAGE") return nums.reduce((a, b) => a + b, 0) / nums.length;
      if (fn === "MIN") return Math.min(...nums);
      if (fn === "MAX") return Math.max(...nums);
      return nums.length; // COUNT / COUNTA over numeric cells
    }
    m = /^\$?[A-Za-z]+\$?\d+/.exec(rest);
    if (m) { pos += m[0].length; return cellNumber(m[0]); }
    return null;
  }

  const value = parseExpr();
  skipWs();
  if (value === null || pos !== src.length || !Number.isFinite(value)) return null;
  return round(value, 10);
}

// Validate a user/model formula before writing it into a sheet:
// only the safe subset above (no external refs, no defined names
// tricks, no volatile/indirect functions).
export function validateFormula(formula) {
  const f = String(formula ?? "").trim().replace(/^=/, "");
  if (!f || f.length > 500) bad("formula must be 1-500 characters.");
  if (/[!'"\[\]{};]/.test(f)) bad(`formula "${f}" uses unsupported references.`);
  const fns = [...f.matchAll(/([A-Za-z]+)\s*\(/g)].map((m) => m[1].toUpperCase());
  const allowed = new Set(["SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA", "ABS", "ROUND", "IF"]);
  for (const fn of fns) {
    if (!allowed.has(fn)) bad(`formula function ${fn} is not supported (use SUM, AVERAGE, MIN, MAX, COUNT, COUNTA, ABS, ROUND, IF).`);
  }
  return f;
}

// ------------------------------------------------------------- chart
// Normalize a chart spec, deriving labels/series from a table when
// the spec names columns instead of carrying raw values.
// spec: {type:"bar"|"line"|"pie", title, labels:[], series:[{name,values:[]}],
//        categoryColumn, valueColumns:[]}
export function normalizeChart(spec, table = null) {
  if (!isPlainObject(spec)) return null;
  const type = ["bar", "line", "pie"].includes(spec.type) ? spec.type : "bar";
  let labels = Array.isArray(spec.labels) ? spec.labels.map((l) => String(l ?? "")) : null;
  let series = Array.isArray(spec.series)
    ? spec.series.filter(isPlainObject).map((s) => ({
        name: String(s.name ?? "Series"),
        values: (Array.isArray(s.values) ? s.values : []).map((v) => asNumber(v)),
      }))
    : null;
  if ((!labels || !series?.length) && table) {
    const catName = spec.categoryColumn ?? table.columns[0];
    const catIdx = Math.max(0, table.columns.indexOf(catName));
    const valueNames = Array.isArray(spec.valueColumns) && spec.valueColumns.length
      ? spec.valueColumns
      : table.columns.filter((c, i) => i !== catIdx &&
          table.rows.some((r) => asNumber(cellRawValue(r[i])) !== null)).slice(0, 4);
    labels = table.rows.map((r) => String(cellDisplayValue(r[catIdx]) ?? ""));
    series = valueNames.map((name) => {
      const ci = table.columns.indexOf(name);
      return {
        name: String(name),
        values: table.rows.map((r) => (ci >= 0 ? asNumber(cellRawValue(r[ci])) : null)),
      };
    }).filter((s) => s.values.some((v) => v !== null));
  }
  if (!labels?.length || !series?.length) return null;
  const n = Math.min(labels.length, ...series.map((s) => s.values.length), 100);
  if (n < 1) return null;
  return {
    type,
    title: typeof spec.title === "string" ? spec.title : "",
    labels: labels.slice(0, n),
    series: (type === "pie" ? series.slice(0, 1) : series.slice(0, 6))
      .map((s) => ({ name: s.name, values: s.values.slice(0, n) })),
  };
}

// ---------------------------------------------------------- markdown
// Small block parser: headings (#..###), bullets (-, *, •), numbered
// (1.), pipe tables, --- rules, paragraphs. Inline **bold** is kept
// in the text; writers render it.
export function parseMarkdownBlocks(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let para = [];
  const flush = () => {
    if (para.length) blocks.push({ type: "paragraph", text: para.join(" ").trim() });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { flush(); continue; }
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flush();
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { flush(); blocks.push({ type: "rule" }); continue; }
    if (/^\|.*\|$/.test(trimmed)) {
      flush();
      const tableLines = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        tableLines.push(lines[i].trim());
        i++;
      }
      i--;
      const cells = tableLines.map((l) =>
        l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      const body = cells.filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c)));
      if (body.length) {
        blocks.push({
          type: "table",
          table: normalizeTable({ columns: body[0], rows: body.slice(1) }, { label: "markdown table" }),
        });
      }
      continue;
    }
    const bullet = /^[-*•]\s+(.*)$/.exec(trimmed);
    if (bullet) {
      flush();
      const items = [bullet[1].trim()];
      while (i + 1 < lines.length && /^[-*•]\s+/.test(lines[i + 1].trim())) {
        items.push(lines[++i].trim().replace(/^[-*•]\s+/, ""));
      }
      blocks.push({ type: "bullets", items });
      continue;
    }
    const numbered = /^\d+[.)]\s+(.*)$/.exec(trimmed);
    if (numbered) {
      flush();
      const items = [numbered[1].trim()];
      while (i + 1 < lines.length && /^\d+[.)]\s+/.test(lines[i + 1].trim())) {
        items.push(lines[++i].trim().replace(/^\d+[.)]\s+/, ""));
      }
      blocks.push({ type: "numbered", items });
      continue;
    }
    para.push(trimmed);
  }
  flush();
  return blocks;
}

// Sections from structured data or markdown, unified for PDF/DOCX:
// [{heading?, blocks:[...]}] — writers just walk blocks; a leading
// title block is added by the writer from data.title.
export function sectionsToBlocks(data) {
  const blocks = [];
  if (Array.isArray(data?.sections)) {
    if (data.sections.length > DELIVERABLE_LIMITS.maxSections) {
      bad(`too many sections (max ${DELIVERABLE_LIMITS.maxSections}).`);
    }
    for (const sec of data.sections) {
      if (!isPlainObject(sec)) bad("each section must be an object.");
      if (sec.heading) blocks.push({ type: "heading", level: 1, text: String(sec.heading) });
      if (typeof sec.text === "string" && sec.text.trim()) {
        blocks.push(...parseMarkdownBlocks(sec.text));
      }
      for (const p of Array.isArray(sec.paragraphs) ? sec.paragraphs : []) {
        blocks.push({ type: "paragraph", text: String(p) });
      }
      if (Array.isArray(sec.bullets) && sec.bullets.length) {
        blocks.push({ type: "bullets", items: sec.bullets.map(String) });
      }
      if (sec.table) {
        blocks.push({ type: "table", table: normalizeTable(sec.table, { label: "section table" }) });
      }
    }
  }
  return blocks;
}
