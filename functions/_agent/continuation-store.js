// KV checkpoint store for resumable runs (Hark #28 wiring; foreground
// «كمّل» and background worker continuation steps share this store).
//
// One owner-scoped KV record per partial task:
//   ckpt:<ownerId>:<taskId> -> { meta, contents, ledger }
//   (TTL 1 h foreground, 24 h background queue pickup)
// `contents` is the exact model contents array (tool results included)
// at the point the run stopped; `ledger` is the completed-call
// signatures the resumed run restores into its duplicate guard. The
// client only ever holds an opaque HMAC-signed token naming the task
// and its expiry — never the contents, never the owner id.
//
// Safety rules:
//   - owner identity is server-verified by the caller (signed session
//     gid); it is part of the KV key, so another owner's token simply
//     addresses a different (empty) key and is refused without
//     touching the real checkpoint;
//   - contents are SHA-256 verified against the meta record at
//     resume; a tampered/swapped record is refused and deleted;
//   - single-use: the key is deleted before a successful resume is
//     handed back, so a double-tap «كمّل» cannot resume twice from
//     the same token (KV eventual consistency can still race two
//     truly simultaneous consumes — the DO store in #34 closes that);
//   - FATEEN_CONTINUATION=0 (or false/off/no) disables issue and
//     consume; partial runs then behave exactly as before #28;
//   - nothing here throws into the chat path: save returns null and
//     consume returns { error } on any failure, so a checkpoint
//     problem never fails the run that produced the partial answer.

import {
  buildCheckpointMeta,
  validateCheckpointMeta,
} from "./continuation.js";
import { canonicalJson, sha256Hex } from "./manifest.js";
import { sessionSecret } from "../_security/session.js";
import { flagOff } from "../_security/flags.js";

export const CHECKPOINT_MAX_BYTES = 512 * 1024;
const LEDGER_MAX_ENTRIES = 80;
const LEDGER_RESPONSE_MAX_CHARS = 8_000;
const TOKEN_DOMAIN = "fteen-continuation-token-v1";
const TOKEN_KIND = "fteen-continuation";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function continuationEnabled(env) {
  return !flagOff(env, "FATEEN_CONTINUATION");
}

function checkpointKey(ownerId, taskId) {
  return `ckpt:${encodeURIComponent(String(ownerId))}:${encodeURIComponent(String(taskId))}`;
}

function b64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error("bad base64url");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function tokenKey(secret) {
  return crypto.subtle.importKey(
    "raw", enc.encode(`${TOKEN_DOMAIN}:${secret}`),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function signToken(secret, payload) {
  const body = enc.encode(JSON.stringify(payload));
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", await tokenKey(secret), body));
  return `${b64url(body)}.${b64url(sig)}`;
}

// Verified payload or null (bad shape/signature/expiry). The payload
// names only the task; ownership is proven by the KV key it unlocks.
async function verifyToken(secret, token, nowMs) {
  if (!secret || typeof token !== "string" || token.length > 1024) return null;
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  try {
    const body = unb64url(token.slice(0, dot));
    const sig = unb64url(token.slice(dot + 1));
    const ok = await crypto.subtle.verify(
      "HMAC", await tokenKey(secret), sig, body);
    if (!ok) return null;
    const payload = JSON.parse(dec.decode(body));
    if (!payload || payload.v !== 1 || payload.kind !== TOKEN_KIND ||
        typeof payload.taskId !== "string" || !payload.taskId ||
        typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

// Ledger entries are { signature, ok, response? }. Responses let a
// repeated read-only call reuse its earlier result after resume;
// oversized responses are dropped (the signature alone still blocks
// a repeated write). Anything malformed is dropped, never stored.
function sanitizeLedger(ledger, { keepResponses = true } = {}) {
  if (!Array.isArray(ledger)) return [];
  const out = [];
  for (const entry of ledger.slice(-LEDGER_MAX_ENTRIES)) {
    if (!entry || typeof entry.signature !== "string" ||
        !entry.signature || entry.signature.length > 4_000) continue;
    const clean = { signature: entry.signature, ok: entry.ok === true };
    if (keepResponses && entry.response &&
        typeof entry.response === "object" && !Array.isArray(entry.response)) {
      try {
        const text = JSON.stringify(entry.response);
        if (text.length <= LEDGER_RESPONSE_MAX_CHARS) {
          clean.response = JSON.parse(text);
        }
      } catch { /* unserializable response: signature-only entry */ }
    }
    out.push(clean);
  }
  return out;
}

// Save one checkpoint for a partial run. Returns
// { token, taskId, expiresAtMs } or null when continuation is off,
// unconfigured (no KV/secret/owner), ineligible (meta rules), or
// oversized — the partial answer still returns, just without a token.
export async function saveCheckpoint({
  env, ownerId, taskId, stopReason, used, contents, ledger, nowMs, ttlMs,
} = {}) {
  try {
    if (!continuationEnabled(env)) return null;
    const kv = env?.FATEEN_KV;
    const secret = sessionSecret(env);
    if (!kv || !secret || !ownerId || !taskId) return null;
    if (!Array.isArray(contents) || contents.length === 0) return null;
    // Normalize through JSON first so the hashed bytes are exactly
    // the stored bytes (undefined/function values cannot alias).
    const cleanContents = JSON.parse(JSON.stringify(contents));
    const contentsSha256 = await sha256Hex(canonicalJson(cleanContents));
    const key = checkpointKey(ownerId, taskId);
    const meta = buildCheckpointMeta({
      taskId, ownerId, stopReason, used,
      contentsRef: key, contentsSha256,
      nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
      ttlMs,
    });
    if (!meta) return null;
    let record = { meta, contents: cleanContents, ledger: sanitizeLedger(ledger) };
    let serialized = JSON.stringify(record);
    if (enc.encode(serialized).length > CHECKPOINT_MAX_BYTES) {
      // Shed ledger responses before giving up: signatures alone
      // still prevent repeated writes on resume.
      record = { ...record, ledger: sanitizeLedger(ledger, { keepResponses: false }) };
      serialized = JSON.stringify(record);
      if (enc.encode(serialized).length > CHECKPOINT_MAX_BYTES) return null;
    }
    await kv.put(key, serialized, {
      expirationTtl: Math.max(60,
        Math.ceil((meta.expiresAtMs - Date.now()) / 1000)),
    });
    const token = await signToken(secret, {
      v: 1, kind: TOKEN_KIND, taskId: String(taskId),
      exp: Math.floor(meta.expiresAtMs / 1000),
    });
    return { token, taskId: String(taskId), expiresAtMs: meta.expiresAtMs };
  } catch {
    return null;
  }
}

// Consume a checkpoint token for a verified owner. Returns
// { contents, used, ledger, taskId } on success (key already
// deleted: single-use) or { error: reason } — the caller answers
// honestly (409 continuation_expired) instead of silently restarting.
export async function consumeCheckpoint({ env, ownerId, token, nowMs } = {}) {
  try {
    if (!continuationEnabled(env)) return { error: "disabled" };
    const kv = env?.FATEEN_KV;
    const secret = sessionSecret(env);
    if (!kv || !secret || !ownerId) return { error: "unavailable" };
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const payload = await verifyToken(secret, token, now);
    if (!payload) return { error: "invalid_token" };
    const key = checkpointKey(ownerId, payload.taskId);
    let raw;
    try {
      raw = await kv.get(key);
    } catch {
      return { error: "unavailable" };
    }
    if (!raw) return { error: "missing" };
    let record = null;
    try { record = JSON.parse(raw); } catch { record = null; }
    const refuse = async (reason) => {
      // A record that fails validation is deleted so it cannot be
      // probed repeatedly; deletion failure still refuses.
      try { await kv.delete(key); } catch { /* refuse either way */ }
      return { error: reason };
    };
    if (!record || typeof record !== "object" ||
        !Array.isArray(record.contents)) {
      return refuse("corrupt");
    }
    const verdict = validateCheckpointMeta(record.meta, { ownerId, nowMs: now });
    if (!verdict.ok) return refuse(verdict.reason);
    if (record.meta.taskId !== payload.taskId ||
        record.meta.contentsRef !== key) {
      return refuse("corrupt");
    }
    let hash = null;
    try {
      hash = await sha256Hex(canonicalJson(record.contents));
    } catch {
      return refuse("corrupt");
    }
    if (hash !== record.meta.contentsSha256) return refuse("hash_mismatch");
    // Single-use: delete before handing the checkpoint back. If the
    // delete fails we refuse rather than risk a double resume.
    try {
      await kv.delete(key);
    } catch {
      return { error: "unavailable" };
    }
    return {
      contents: record.contents,
      used: record.meta.used,
      ledger: sanitizeLedger(record.ledger),
      taskId: payload.taskId,
    };
  } catch {
    return { error: "unavailable" };
  }
}
