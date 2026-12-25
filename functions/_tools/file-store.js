// Verified file storage + signed download tokens for create_file.
// Text (utf-8) and binary (base64) artifacts are both supported:
// the signed payload carries an explicit encoding, binary bytes
// ride as contentBase64 in signed mode and as raw bytes in R2/KV,
// and the download endpoint always serves the exact verified
// bytes (never base64 text). Legacy text tokens (no encoding
// field, content string) keep verifying.
//
// Storage modes, in order:
//   1. R2 binding env.FATEEN_FILES (put + read-back verify)
//   2. KV binding env.FATEEN_FILES_KV (put + read-back verify)
//   3. Signed stateless token: the (gzip-compressed) file rides in
//      the download URL itself, HMAC-signed and expiry-bound. This
//      is real, verifiable delivery without a storage binding — the
//      endpoint only serves bytes whose signature, expiry and
//      SHA-256 all check out — but it is NOT durable object storage:
//      links expire (7 days) and very large files are refused.
//      Bind R2 (FATEEN_FILES) for durable storage; no code change.
//
// Signing key: env.FILE_SIGNING_SECRET if set. Only when it is NOT set
// (legacy deployments) is a key derived from GEMINI_API_KEY with domain
// separation (HMAC over a fixed label). Once FILE_SIGNING_SECRET is set
// the Gemini-derived key is neither used to sign nor accepted when
// verifying, so rotating the Gemini key and the signing secret are
// independent, and links signed with the old derived key stop working
// (they expire after 7 days anyway).

import { ToolError } from "./errors.js";

export const FILE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_TOKEN_CHARS = 32_768;
// Hard cap for any stored artifact; signed-link mode is far
// tighter in practice (MAX_TOKEN_CHARS) and refuses honestly.
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DOMAIN = "fateen-file-download-v1";

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(text) {
  text = String(text).trim().replace(/\s+/g, "+");
  if (!/^[A-Za-z0-9_\-+/]+={0,2}$/.test(text)) throw new Error("bad base64url");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
export function base64ToBytes(text) {
  const clean = String(text ?? "").replace(/\s/g, "");
  if (!clean || clean.length % 4 !== 0 || !BASE64_RE.test(clean)) {
    throw new ToolError(400, "invalid_file_content",
      "The file content is not valid base64. The file was not created.");
  }
  let bin;
  try { bin = atob(clean); } catch {
    throw new ToolError(400, "invalid_file_content",
      "The file content is not valid base64. The file was not created.");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Exact artifact bytes + encoding. Binary artifacts arrive as
// encoding:"base64" with base64 content; everything else is utf-8
// text. A declared sizeBytes that disagrees with the real bytes
// is refused — the signed sha256/size must describe reality.
export function artifactBytes(artifact) {
  const encoding = artifact?.encoding === "base64" ? "base64" : "utf-8";
  if (typeof artifact?.content !== "string" || !artifact.content) {
    throw new ToolError(400, "invalid_file_content",
      "The file has no content. The file was not created.");
  }
  const bytes = encoding === "base64"
    ? base64ToBytes(artifact.content)
    : enc.encode(artifact.content);
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) {
    throw new ToolError(413, "file_too_large",
      `This file is too large to store (max ${MAX_FILE_BYTES} bytes). The file was not created.`);
  }
  if (Number.isFinite(Number(artifact.sizeBytes)) &&
      Number(artifact.sizeBytes) !== bytes.length) {
    throw new ToolError(400, "invalid_file_content",
      "The file size does not match its content. The file was not created.");
  }
  return { bytes, encoding };
}

function secretVariants(env) {
  // FILE_SIGNING_SECRET, when configured, is the ONLY accepted key;
  // the GEMINI_API_KEY-derived key is the legacy fallback used only
  // when no dedicated secret exists. Trimmed / unquoted dashboard-paste
  // variants of the chosen secret are still accepted for robustness.
  const dedicated = env?.FILE_SIGNING_SECRET != null && String(env.FILE_SIGNING_SECRET).trim() !== "";
  const out = [];
  for (const raw of dedicated ? [env.FILE_SIGNING_SECRET] : [env?.GEMINI_API_KEY]) {
    if (raw == null || String(raw) === "") continue;
    const value = String(raw);
    const trimmed = value.trim().replace(/^["']|["']$/g, "").trim();
    for (const v of [trimmed, value]) if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

async function signingKey(env, secretOverride) {
  const secret = secretOverride || secretVariants(env)[0];
  if (!secret) {
    throw new ToolError(
      503,
      "file_storage_not_configured",
      "File downloads are not configured on the server (missing FILE_SIGNING_SECRET). The file was not created."
    );
  }
  const base = await crypto.subtle.importKey(
    "raw", enc.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const derived = new Uint8Array(await crypto.subtle.sign("HMAC", base, enc.encode(DOMAIN)));
  return crypto.subtle.importKey(
    "raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
}

async function gzip(bytes) {
  if (typeof CompressionStream === "undefined") return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// payload: {v,id,filename,format,mimeType,storage,encoding,sha256,
//           sizeBytes,iat,exp, content?|contentBase64? (signed only)}
export async function encodeFileToken(env, payload) {
  const json = enc.encode(JSON.stringify(payload));
  const packed = await gzip(json);
  const body = new Uint8Array(1 + (packed || json).length);
  body[0] = packed ? 1 : 0;
  body.set(packed || json, 1);
  const key = await signingKey(env);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return `${b64url(body)}.${b64url(sig)}`;
}

export async function decodeFileToken(env, token) {
  const fail = (code, message) => { throw new ToolError(403, code, message); };
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS + 128) {
    fail("invalid_file_link", "This download link is invalid.");
  }
  const dot = token.indexOf(".");
  if (dot < 1) fail("invalid_file_link", "This download link is invalid.");
  let body, sig;
  try {
    body = unb64url(token.slice(0, dot));
    sig = unb64url(token.slice(dot + 1));
  } catch {
    fail("invalid_file_link", "This download link is invalid.");
  }
  let ok = false;
  for (const secret of secretVariants(env)) {
    const key = await signingKey(env, secret);
    if (await crypto.subtle.verify("HMAC", key, sig, body)) { ok = true; break; }
  }
  if (!ok) fail("invalid_file_signature", "This download link is invalid.");
  let payload;
  try {
    const json = body[0] === 1 ? await gunzip(body.subarray(1)) : body.subarray(1);
    if (json.length > 512_000) fail("invalid_file_link", "This download link is invalid.");
    payload = JSON.parse(dec.decode(json));
  } catch (err) {
    if (err instanceof ToolError) throw err;
    fail("invalid_file_payload", "This download link is invalid.");
  }
  if (!payload || payload.v !== 1 || typeof payload.id !== "string"
      || !["signed", "r2", "kv"].includes(payload.storage)
      || typeof payload.sha256 !== "string" || typeof payload.filename !== "string") {
    fail("invalid_file_payload", "This download link is invalid.");
  }
  if (typeof payload.exp !== "number" || Date.now() > payload.exp) {
    throw new ToolError(410, "file_link_expired", "This download link has expired. Ask Fteen to create the file again.");
  }
  return payload;
}

export function r2Binding(env) {
  const b = env?.FATEEN_FILES || env?.ARTIFACTS_R2;
  return b?.put && b?.get ? b : null;
}
export function kvBinding(env) {
  const b = env?.FATEEN_FILES_KV || env?.TASKS_KV;
  return b?.put && b?.get ? b : null;
}
function storageMode(env) {
  if (r2Binding(env)) return "r2";
  if (kvBinding(env)) return "kv";
  return "signed";
}

// Persist (or sign) the file and verify before returning. Throws a
// ToolError on any failure — callers must never claim success then.
export async function storeFile(env, artifact, origin) {
  const { bytes, encoding } = artifactBytes(artifact);
  const sha256 = await sha256Hex(bytes);
  const now = Date.now();
  const mode = storageMode(env);
  const payload = {
    v: 1,
    id: artifact.id,
    filename: artifact.filename,
    format: artifact.format,
    mimeType: artifact.mimeType,
    storage: mode,
    encoding,
    sha256,
    sizeBytes: bytes.length,
    iat: now,
    exp: now + FILE_LINK_TTL_MS,
  };

  if (mode === "r2") {
    await r2Binding(env).put(artifact.id, bytes, {
      httpMetadata: { contentType: artifact.mimeType },
      customMetadata: { filename: artifact.filename, sha256 },
    });
    const back = await r2Binding(env).get(artifact.id);
    if (!back) throw new ToolError(502, "file_storage_failed", "The file could not be verified in storage. It was not created.");
    const backBytes = new Uint8Array(await back.arrayBuffer());
    if ((await sha256Hex(backBytes)) !== sha256) {
      throw new ToolError(502, "file_storage_failed", "The stored file failed verification. It was not created.");
    }
  } else if (mode === "kv") {
    const kv = kvBinding(env);
    // Text stays a KV string (existing stored files keep working);
    // binary is stored as raw bytes, never base64 text.
    await kv.put(artifact.id,
      encoding === "base64" ? bytes.buffer : artifact.content, {
        expirationTtl: Math.floor(FILE_LINK_TTL_MS / 1000),
        metadata: { filename: artifact.filename, sha256, encoding },
      });
    const back = encoding === "base64"
      ? await kv.get(artifact.id, { type: "arrayBuffer" })
      : await kv.get(artifact.id);
    const backBytes = back instanceof ArrayBuffer
      ? new Uint8Array(back)
      : back instanceof Uint8Array ? back
      : typeof back === "string" ? enc.encode(back) : null;
    if (!backBytes || (await sha256Hex(backBytes)) !== sha256) {
      throw new ToolError(502, "file_storage_failed", "The file could not be verified in storage. It was not created.");
    }
  } else if (encoding === "base64") {
    payload.contentBase64 = bytesToBase64(bytes);
  } else {
    payload.content = artifact.content;
  }

  const token = await encodeFileToken(env, payload);
  if (token.length > MAX_TOKEN_CHARS) {
    throw new ToolError(
      413,
      "file_too_large_for_link",
      "This file is too large for a signed download link without object storage. Create a smaller file, or bind R2 (FATEEN_FILES) for large files. The file was not created."
    );
  }
  // Verify the exact link we are about to hand out.
  const verified = await decodeFileToken(env, token);
  if (verified.id !== artifact.id || verified.sha256 !== sha256) {
    throw new ToolError(502, "file_storage_failed", "The download link failed verification. The file was not created.");
  }
  if (mode === "signed" && encoding === "base64" &&
      verified.contentBase64 !== payload.contentBase64) {
    throw new ToolError(502, "file_storage_failed", "The download link failed verification. The file was not created.");
  }
  if (mode === "signed" && encoding !== "base64" &&
      verified.content !== artifact.content) {
    throw new ToolError(502, "file_storage_failed", "The download link failed verification. The file was not created.");
  }

  const path = `/api/files/${encodeURIComponent(artifact.id)}?t=${token}`;
  return {
    downloadUrl: origin ? `${String(origin).replace(/\/$/, "")}${path}` : path,
    downloadPath: path,
    storage: mode,
    encoding,
    sha256,
    expiresAt: new Date(payload.exp).toISOString(),
    verified: true,
  };
}

// Resolve a download request to verified bytes. Used by
// functions/api/files/[id].js.
export async function resolveFileDownload(env, id, token) {
  const payload = await decodeFileToken(env, token);
  if (payload.id !== id) {
    throw new ToolError(403, "file_id_mismatch", "This download link is invalid.");
  }
  let bytes;
  if (payload.storage === "r2") {
    const obj = await r2Binding(env)?.get(id);
    if (!obj) throw new ToolError(404, "file_not_found", "This file is no longer available.");
    bytes = new Uint8Array(await obj.arrayBuffer());
  } else if (payload.storage === "kv") {
    const kv = kvBinding(env);
    const raw = payload.encoding === "base64"
      ? await kv?.get(id, { type: "arrayBuffer" })
      : await kv?.get(id);
    if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
    else if (raw instanceof Uint8Array) bytes = raw;
    else if (typeof raw === "string") {
      bytes = payload.encoding === "base64"
        ? base64ToBytes(raw) : enc.encode(raw);
    } else {
      throw new ToolError(404, "file_not_found", "This file is no longer available.");
    }
  } else if (payload.encoding === "base64" ||
      typeof payload.contentBase64 === "string") {
    if (typeof payload.contentBase64 !== "string") {
      throw new ToolError(403, "invalid_file_link", "This download link is invalid.");
    }
    try { bytes = base64ToBytes(payload.contentBase64); }
    catch { throw new ToolError(403, "invalid_file_link", "This download link is invalid."); }
  } else {
    if (typeof payload.content !== "string") {
      throw new ToolError(403, "invalid_file_link", "This download link is invalid.");
    }
    bytes = enc.encode(payload.content);
  }
  if (bytes.length !== payload.sizeBytes || (await sha256Hex(bytes)) !== payload.sha256) {
    throw new ToolError(502, "file_integrity_failed", "This file failed its integrity check.");
  }
  return { payload, bytes };
}
