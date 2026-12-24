// create_file — produce a downloadable file artifact for the user.
//
// The file is stored/verified by file-store.js (R2/KV binding if
// present, otherwise a signed expiring download link) and only then
// returned with a verified id + downloadUrl. Content also rides
// inline in the artifact event as an offline fallback.
// Formats: md, txt, csv, json, html. JSON is parse-validated and
// pretty-printed; CSV column counts are checked; HTML is returned as
// a file to download or render in a sandboxed iframe — the frontend
// must never inject it into the app origin with innerHTML.

import { ToolError } from "./errors.js";
import { storeFile } from "./file-store.js";

export const FILE_FORMATS = {
  md: { mimeType: "text/markdown; charset=utf-8", extensions: ["md", "markdown"] },
  txt: { mimeType: "text/plain; charset=utf-8", extensions: ["txt"] },
  csv: { mimeType: "text/csv; charset=utf-8", extensions: ["csv"] },
  json: { mimeType: "application/json; charset=utf-8", extensions: ["json"] },
  html: { mimeType: "text/html; charset=utf-8", extensions: ["html", "htm"] },
};

const MAX_CONTENT_CHARS = 100_000;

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

export function runCreateFile({ filename, format, content }) {
  const cleanName = sanitizeFilename(filename, format);
  let body = String(content ?? "");
  if (!body.trim()) throw invalid("content must not be empty.");
  if (body.length > MAX_CONTENT_CHARS) {
    throw invalid(`content is too long (max ${MAX_CONTENT_CHARS} characters).`);
  }

  const warnings = [];
  if (format === "json") {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw invalid("content is not valid JSON for format \"json\". Fix it and try again.");
    }
    body = `${JSON.stringify(parsed, null, 2)}\n`;
  } else if (format === "csv") {
    const counts = csvRowFieldCounts(body);
    if (counts.length === 0) throw invalid("content has no CSV rows.");
    if (counts.some((c) => c !== counts[0])) {
      warnings.push(
        `CSV rows have inconsistent column counts (${[...new Set(counts)].join("/")}); check quoting.`
      );
    }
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

export const createFileTool = {
  name: "create_file",
  description:
    "Create a real downloadable file for the user (md, txt, csv, json or html) with the exact content you provide. The backend stores/signs and verifies it, returning a file id and download URL; only claim success from that result. Use it when the user asks for a file, document, table/CSV, data/JSON or a small web page/app. Mention its name and download link in your final answer.",
  risk: "artifact",
  permission: { level: "artifact", requiresApproval: false },
  untrustedOutput: false,
  inputSchema: {
    type: "object",
    properties: {
      filename: { type: "string", minLength: 1, maxLength: 120 },
      format: { type: "string", enum: Object.keys(FILE_FORMATS) },
      content: { type: "string", minLength: 1, maxLength: MAX_CONTENT_CHARS },
    },
    required: ["filename", "format", "content"],
    additionalProperties: false,
  },
  isConfigured: (env) => env?.ALWAKIL_CREATE_FILE !== "false",
  validate: (args) => args,
  handler: async (args, ctx) => {
    const result = runCreateFile(args);
    const stored = await storeFile(ctx?.env, result.artifact, ctx?.origin);
    Object.assign(result.artifact, stored);
    result.message =
      `Created and verified ${result.artifact.filename} ` +
      `(${result.artifact.sizeBytes} bytes, sha256 ${stored.sha256.slice(0, 12)}…, ` +
      `storage: ${stored.storage}, expires ${stored.expiresAt}). ` +
      `The download button is attached; mention the file name, do not invent a link.`;
    return result;
  },
};
