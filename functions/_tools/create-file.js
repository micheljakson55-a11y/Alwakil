// create_file — produce a downloadable file artifact for the user.
//
// Text formats (md, txt, csv, json, html, code files) are stored/
// verified by file-store.js (R2/KV binding if present, otherwise a
// signed expiring download link) and only then returned with a
// verified id + downloadUrl.
//
// Binary deliverables (pdf, docx, xlsx, pptx, zip) are generated for
// real by deliverables.js (OOXML/ZIP/PDF writers, no dependencies)
// and structurally verified (signature, package parts, CRCs) before
// being returned, then stored through file-store.js like text:
// R2/KV raw bytes or a signed expiring link whose payload carries
// contentBase64 and serves the exact bytes. When no storage/signing
// is configured or the file is too large for a signed link, the
// artifact honestly falls back to inline base64 (storage:
// "inline-base64") which the frontend decodes for download — no
// downloadUrl is claimed in that case.
//
// Structured input: pass `data` (or JSON-string content) with
// {title, subtitle, sections[], slides[], sheets[], columns, rows,
// chart, files[]} for documents/spreadsheets/presentations/code
// bundles; plain Markdown/CSV text content also works per format.
// Spreadsheet data gets formulas (totals + cell formulas with cached
// values), a native chart when requested, and an Analysis sheet with
// descriptive statistics; the analysis summary is returned too.

import { ToolError } from "./errors.js";
import { storeFile, sha256Hex } from "./file-store.js";
import {
  generateDeliverable, bytesToBase64, DeliverableError,
} from "./deliverables.js";

const OOXML = "application/vnd.openxmlformats-officedocument";
export const FILE_FORMATS = {
  md: { mimeType: "text/markdown; charset=utf-8", extensions: ["md", "markdown"] },
  txt: { mimeType: "text/plain; charset=utf-8", extensions: ["txt"] },
  csv: { mimeType: "text/csv; charset=utf-8", extensions: ["csv"] },
  json: { mimeType: "application/json; charset=utf-8", extensions: ["json"] },
  html: { mimeType: "text/html; charset=utf-8", extensions: ["html", "htm"] },
  pdf: { mimeType: "application/pdf", extensions: ["pdf"], binary: true },
  docx: { mimeType: `${OOXML}.wordprocessingml.document`, extensions: ["docx"], binary: true },
  xlsx: { mimeType: `${OOXML}.spreadsheetml.sheet`, extensions: ["xlsx"], binary: true },
  pptx: { mimeType: `${OOXML}.presentationml.presentation`, extensions: ["pptx"], binary: true },
  zip: { mimeType: "application/zip", extensions: ["zip"], binary: true },
  // Coding-workflow single files (text, signed download like md/txt).
  py: { mimeType: "text/x-python; charset=utf-8", extensions: ["py"] },
  js: { mimeType: "text/javascript; charset=utf-8", extensions: ["js", "mjs"] },
  ts: { mimeType: "text/typescript; charset=utf-8", extensions: ["ts"] },
  sh: { mimeType: "text/x-shellscript; charset=utf-8", extensions: ["sh"] },
  sql: { mimeType: "text/x-sql; charset=utf-8", extensions: ["sql"] },
  css: { mimeType: "text/css; charset=utf-8", extensions: ["css"] },
  xml: { mimeType: "application/xml; charset=utf-8", extensions: ["xml"] },
  yml: { mimeType: "text/yaml; charset=utf-8", extensions: ["yml", "yaml"] },
};
export const BINARY_FORMATS = new Set(
  Object.entries(FILE_FORMATS).filter(([, s]) => s.binary).map(([f]) => f));

const MAX_CONTENT_CHARS = 100_000;
// Frontend persists artifacts up to ~200k chars in chat history;
// larger base64 still downloads in-session.
const PERSIST_BASE64_CHARS = 200_000;

function invalid(message) {
  return new ToolError(400, "invalid_args", message);
}

// Basename only, no traversal, no leading dot, conservative charset
// (Unicode letters/numbers allowed so Arabic filenames work).
export function sanitizeFilename(rawName, format) {
  const spec = FILE_FORMATS[format];
  if (!spec) throw invalid(`format must be one of: ${Object.keys(FILE_FORMATS).join(", ")}`);
  let name = String(rawName ?? "").trim();
  if (!name) throw invalid("filename is required.");
  if (/[/\\\0]/.test(name) || name.includes("..")) {
    throw invalid("filename must be a plain file name without any path.");
  }
  name = name.replace(/\s+/g, " ");
  const dot = name.lastIndexOf(".");
  let stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (ext && !spec.extensions.includes(ext)) {
    throw invalid(
      `filename extension ".${ext}" does not match format "${format}" (use .${spec.extensions[0]}).`
    );
  }
  stem = stem.replace(/^\.+/, "").trim();
  if (!stem) throw invalid("filename needs a name before the extension.");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(stem)) {
    throw invalid("filename may only contain letters, numbers, spaces, dots, dashes and underscores.");
  }
  return `${stem.slice(0, 100)}.${spec.extensions[0]}`;
}

// Count CSV fields per row, respecting quoted commas/newlines.
export function csvRowFieldCounts(content) {
  const counts = [];
  let fields = 1;
  let inQuotes = false;
  let rowHasContent = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      rowHasContent = true;
    } else if (ch === ",") {
      fields++;
      rowHasContent = true;
    } else if (ch === "\n") {
      if (rowHasContent || fields > 1) counts.push(fields);
      fields = 1;
      rowHasContent = false;
    } else if (ch !== "\r") {
      rowHasContent = true;
    }
  }
  if (rowHasContent || fields > 1) counts.push(fields);
  return counts;
}

function artifactId() {
  return (
    globalThis.crypto?.randomUUID?.() ||
    `file-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  );
}

const DELIVERABLE_FORMATS = new Set(["pdf", "docx", "xlsx", "pptx", "zip", "csv"]);

export function runCreateFile({ filename, format, content, data }) {
  const cleanName = sanitizeFilename(filename, format);
  const hasData = data && typeof data === "object" && !Array.isArray(data) &&
    Object.keys(data).length > 0;
  let body = typeof content === "string" ? content : "";
  if (body.length > MAX_CONTENT_CHARS) {
    throw invalid(`content is too long (max ${MAX_CONTENT_CHARS} characters).`);
  }

  if (DELIVERABLE_FORMATS.has(format)) {
    let result;
    try {
      result = generateDeliverable(format, { content: body, data, filename: cleanName });
    } catch (e) {
      if (e instanceof DeliverableError) throw invalid(e.message);
      throw e;
    }
    const warnings = [...result.warnings];
    const binary = BINARY_FORMATS.has(format);
    const artifact = {
      id: artifactId(),
      kind: "file",
      filename: cleanName,
      format,
      mimeType: FILE_FORMATS[format].mimeType,
      encoding: binary ? "base64" : "utf-8",
      content: binary ? bytesToBase64(result.bytes) : new TextDecoder().decode(result.bytes),
      sizeBytes: result.bytes.length,
      deliverable: { ...result.meta, verified: result.verification.ok },
    };
    if (binary && artifact.content.length > PERSIST_BASE64_CHARS) {
      warnings.push(
        "This file is large; it downloads now but may not stay attached in chat history.");
    }
    return {
      artifact,
      message: `Created ${cleanName} (${artifact.sizeBytes} bytes). It is attached for the user to download.`,
      ...(result.analysis ? { analysis: result.analysis } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  if (hasData) {
    throw invalid(
      `data is only supported for pdf, docx, xlsx, pptx, zip and csv; for "${format}" pass content text.`);
  }
  if (!body.trim()) throw invalid("content must not be empty.");
  const warnings = [];
  if (format === "json") {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw invalid("content is not valid JSON for format \"json\". Fix it and try again.");
    }
    body = `${JSON.stringify(parsed, null, 2)}\n`;
  } else if (format === "html" && !/<[a-z][\s\S]*>/i.test(body)) {
    warnings.push("HTML content contains no tags; it will render as plain text.");
  }
  if (!body.endsWith("\n")) body += "\n";

  const artifact = {
    id: artifactId(),
    kind: "file",
    filename: cleanName,
    format,
    mimeType: FILE_FORMATS[format].mimeType,
    encoding: "utf-8",
    content: body,
    sizeBytes: new TextEncoder().encode(body).length,
  };
  return {
    artifact,
    message: `Created ${cleanName} (${artifact.sizeBytes} bytes). It is attached for the user to download.`,
    ...(warnings.length ? { warnings } : {}),
  };
}

// Structured-data schema (subset understood by validate.js + Gemini).
// Cell/row items are intentionally untyped: cells may be string,
// number, boolean, null or {value, formula, format}; the generator
// validates them deeply with caps before writing anything.
const tableSchema = {
  type: "object",
  properties: {
    columns: { type: "array", items: { type: "string" }, maxItems: 50 },
    rows: { type: "array", maxItems: 2000 },
  },
  additionalProperties: false,
};
const chartSchema = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["bar", "line", "pie"] },
    title: { type: "string", maxLength: 200 },
    labels: { type: "array", items: { type: "string" }, maxItems: 100 },
    series: {
      type: "array", maxItems: 6,
      items: {
        type: "object",
        properties: {
          name: { type: "string", maxLength: 100 },
          values: { type: "array", maxItems: 100 },
        },
        additionalProperties: false,
      },
    },
    categoryColumn: { type: "string", maxLength: 100 },
    valueColumns: { type: "array", items: { type: "string" }, maxItems: 6 },
  },
  additionalProperties: false,
};
const dataSchema = {
  type: "object",
  properties: {
    title: { type: "string", maxLength: 300 },
    subtitle: { type: "string", maxLength: 300 },
    author: { type: "string", maxLength: 100 },
    sheetName: { type: "string", maxLength: 31 },
    readme: { type: "string", maxLength: 20000 },
    totals: { type: "boolean" },
    analysis: { type: "boolean" },
    columns: { type: "array", items: { type: "string" }, maxItems: 50 },
    rows: { type: "array", maxItems: 2000 },
    chart: chartSchema,
    sections: {
      type: "array", maxItems: 100,
      items: {
        type: "object",
        properties: {
          heading: { type: "string", maxLength: 300 },
          text: { type: "string", maxLength: 50000 },
          paragraphs: { type: "array", items: { type: "string" }, maxItems: 100 },
          bullets: { type: "array", items: { type: "string" }, maxItems: 200 },
          table: tableSchema,
        },
        additionalProperties: false,
      },
    },
    slides: {
      type: "array", maxItems: 60,
      items: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 300 },
          subtitle: { type: "string", maxLength: 300 },
          text: { type: "string", maxLength: 10000 },
          bullets: { type: "array", items: { type: "string" }, maxItems: 50 },
          titleSlide: { type: "boolean" },
          table: tableSchema,
          chart: chartSchema,
        },
        additionalProperties: false,
      },
    },
    sheets: {
      type: "array", maxItems: 10,
      items: {
        type: "object",
        properties: {
          name: { type: "string", maxLength: 31 },
          columns: { type: "array", items: { type: "string" }, maxItems: 50 },
          rows: { type: "array", maxItems: 2000 },
          totals: { type: "boolean" },
          notes: { type: "array", items: { type: "string" }, maxItems: 50 },
          chart: chartSchema,
        },
        additionalProperties: false,
      },
    },
    files: {
      type: "array", maxItems: 50,
      items: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, maxLength: 160 },
          content: { type: "string", maxLength: 50000 },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

export const createFileTool = {
  name: "create_file",
  description:
    "Create a real downloadable file for the user and verify it before returning. " +
    "Formats: md, txt, csv, json, html, code files (py, js, ts, sh, sql, css, xml, yml), " +
    "and real binary deliverables pdf, docx, xlsx, pptx, zip (code bundle). " +
    "For documents pass Markdown in content or data {title, subtitle, sections:[{heading, text, bullets, table:{columns, rows}}]}. " +
    "For spreadsheets pass CSV in content or data {columns, rows, chart:{type:bar|line|pie, title}, totals:true} — " +
    "cells may be numbers/strings/booleans or {value, formula:\"SUM(B2:B9)\", format:percent|number|date}; " +
    "an Analysis sheet with statistics is added and the analysis is returned to you. " +
    "For presentations pass Markdown (# per slide) or data {title, slides:[{title, bullets, table, chart}]}. " +
    "For a zip code bundle pass data {files:[{path, content}], readme}. " +
    "Only claim success from the verified result; mention the file name, do not invent a link. " +
    "For Arabic documents prefer docx (PDF Arabic rendering depends on the viewer's font).",
  risk: "artifact",
  permission: { level: "artifact", requiresApproval: false },
  untrustedOutput: false,
  inputSchema: {
    type: "object",
    properties: {
      filename: { type: "string", minLength: 1, maxLength: 120 },
      format: { type: "string", enum: Object.keys(FILE_FORMATS) },
      content: { type: "string", maxLength: MAX_CONTENT_CHARS },
      data: dataSchema,
    },
    required: ["filename", "format"],
    additionalProperties: false,
  },
  isConfigured: (env) => env?.ALWAKIL_CREATE_FILE !== "false",
  validate: (args) => {
    const hasContent = typeof args.content === "string" && args.content.trim().length > 0;
    const hasData = args.data && typeof args.data === "object" &&
      Object.keys(args.data).length > 0;
    if (!hasContent && !hasData) {
      throw invalid("create_file needs content text or structured data.");
    }
    return args;
  },
  handler: async (args, ctx) => {
    const result = runCreateFile(args);
    const { artifact } = result;
    if (BINARY_FORMATS.has(artifact.format)) {
      // Real bytes already generated + structurally verified in
      // generateDeliverable. Store them through file-store (signed
      // link / R2 / KV) so the download serves exact bytes; fall
      // back to honest inline base64 when storage is unconfigured
      // or the file exceeds the signed-link cap.
      const bytes = Uint8Array.from(atob(artifact.content), (c) => c.charCodeAt(0));
      artifact.sha256 = await sha256Hex(bytes);
      artifact.verified = true;
      try {
        const stored = await storeFile(ctx?.env, artifact, ctx?.origin);
        Object.assign(artifact, stored);
      } catch (err) {
        // Any storage failure (unconfigured, too large for a signed
        // link, R2/KV outage) falls back to inline delivery; only
        // genuinely invalid generated content is a hard failure.
        if (err?.code === "invalid_file_content") throw err;
        artifact.storage = "inline-base64";
        delete artifact.downloadUrl;
        delete artifact.downloadPath;
      }
      result.message =
        `Created and verified ${artifact.filename} (${artifact.sizeBytes} bytes, ` +
        `sha256 ${artifact.sha256.slice(0, 12)}…, storage: ${artifact.storage}` +
        `${artifact.expiresAt ? `, expires ${artifact.expiresAt}` : ""}). ` +
        `The download button is attached; mention the file name, do not invent a link.` +
        (result.analysis
          ? ` Analysis: ${result.analysis.insights.join(" ")}`
          : "");
      return result;
    }
    const stored = await storeFile(ctx?.env, artifact, ctx?.origin);
    Object.assign(artifact, stored);
    result.message =
      `Created and verified ${artifact.filename} ` +
      `(${artifact.sizeBytes} bytes, sha256 ${stored.sha256.slice(0, 12)}…, ` +
      `storage: ${stored.storage}, expires ${stored.expiresAt}). ` +
      `The download button is attached; mention the file name, do not invent a link.` +
      (result.analysis ? ` Analysis: ${result.analysis.insights.join(" ")}` : "");
    return result;
  },
};
