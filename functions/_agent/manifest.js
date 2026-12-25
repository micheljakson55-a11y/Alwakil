// Write-ahead agent manifest (Fteen pillars: invocation identity,
// prepare/execute separation, write-ahead manifest, unknown outcomes,
// final-answer seal).
//
// Scope: only a verified background ProjectContext (ownerId + taskId +
// stepId + scopeKey) with the env.FATEEN_KV binding gets a manifest.
// The foreground context carries only a bound ownerId — no stable
// task/step scope — so foreground runs never write one (no
// cross-request deduplication is claimed for them here).
//
// Layout in KV:
//   manifest:{ownerId}:{taskId}:{stepId}          -> manifest JSON
//   manifest-blob:{ownerId}:{sha256}              -> blob payload
// Any designated payload (genesis contents, modelContent, invocation
// args/responsePart/artifact, round responseParts, final seal fields)
// whose serialized size exceeds 32 KiB is stored first as a
// content-addressed blob, re-read and SHA-256 verified, and only then
// is the manifest committed. Every commit is re-read, checksum- and
// revision-verified, and its blobs are recovered+verified before the
// caller may execute anything. A failed commit therefore means zero
// invocations for that round/attempt and a retryable error.
//
// The manifest stores exact protocol data: the verbatim Gemini
// modelContent (incl. thoughtSignature), exact functionResponse
// parts, prepared tool args, artifacts, sources and the sealed final
// answer. Provider call ids are mapping data only; invocation ids are
// server-derived (see deriveInvocationId) and never sent to the model.
// The raw scopeKey is never stored — only its SHA-256 (scopeHash) for
// binding verification. Tool args/results can contain sensitive values
// the model itself supplied/received (e.g. a browser sessionId in a
// response part); the manifest is owner-scoped in KV, TTL-bound, and
// never logged or emitted in task events.
//
// KV has no compare-and-swap: revision+checksum re-read detects stale
// or torn commits best-effort, but concurrent executions of the same
// scope are prevented by the background idempotency marker, not by
// this module. Atomicity needs Durable Objects/D1 (later pillar).
//
// Write coalescing (writeMode "coalesce", the default): Cloudflare KV
// allows one write per second to the same key (and Free plans 1,000
// writes/day). The orchestrator calls commit() for every state change
// — genesis, round prepare, each invocation "running", each terminal
// result, round completion, final seal — milliseconds apart, so a
// strict one-put-per-commit store fails its 2nd put with
// manifest_unavailable. In coalesce mode commit() always advances the
// in-memory revision, but only puts to KV at durability points:
//   - an invocation whose unknown-outcome policy is not "repeat"
//     (browser_click/type/open, execute_code, writes, spends, unknown
//     tools) changes state: its "running" record must be durable
//     before its handler runs, and its terminal result so recovery
//     never reports a known outcome as unknown;
//   - a round becomes "completed" (one checkpoint per round);
//   - the final answer is sealed.
// Everything else (genesis, round prepare, repeatable invocations) is
// carried by the next durable write. Losing it in a crash is safe:
// recovery re-asks the model for an unsealed round and repeatable ops
// re-run, exactly the existing unknown-outcome policy. Durable writes
// are spaced >= minWriteIntervalMs apart (default 1000) and a rejected
// put is retried with backoff before failing retryably. writeMode
// "strict" (FATEEN_MANIFEST_WRITE_MODE=strict) restores one verified
// put per commit.

export const MANIFEST_VERSION = 1;
export const MANIFEST_BLOB_THRESHOLD_BYTES = 32 * 1024;
export const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
export const MANIFEST_TTL_SECONDS = 86_400;

const BLOB_REF_KEY = "$manifestBlob";
const encoder = new TextEncoder();

export class ManifestError extends Error {
  constructor(status, code, message, { retryable = status >= 500 } = {}) {
    super(message);
    this.name = "ManifestError";
    this.status = status;
    this.code = code;
    this.retryable = Boolean(retryable);
  }
}

const unavailable = (message) =>
  new ManifestError(503, "manifest_unavailable", message, { retryable: true });
const corrupt = (message) =>
  new ManifestError(503, "manifest_corrupt", message, { retryable: true });

export function byteLength(text) {
  return encoder.encode(String(text)).length;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(text)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Exact canonical JSON: object keys sorted recursively, array order
// preserved, strings byte-exact (no trimming). Non-JSON values
// (undefined, functions, symbols, bigint, non-finite numbers, cycles)
// are rejected rather than silently dropped/coerced, so an args hash
// can never alias two different argument sets.
export function canonicalJson(value) {
  const seen = new Set();
  const encode = (v) => {
    if (v === null) return "null";
    if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(v);
    }
    if (Array.isArray(v)) {
      if (seen.has(v)) throw new TypeError("canonicalJson: circular value");
      seen.add(v);
      try {
        return `[${v.map(encode).join(",")}]`;
      } finally {
        seen.delete(v);
      }
    }
    if (v && typeof v === "object") {
      if (seen.has(v)) throw new TypeError("canonicalJson: circular value");
      seen.add(v);
      try {
        const parts = Object.keys(v).sort().map((key) => {
          if (v[key] === undefined) {
            throw new TypeError(`canonicalJson: undefined value at "${key}"`);
          }
          return `${JSON.stringify(key)}:${encode(v[key])}`;
        });
        return `{${parts.join(",")}}`;
      } finally {
        seen.delete(v);
      }
    }
    throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
  };
  return encode(value);
}

export async function argsHashOf(args) {
  return sha256Hex(canonicalJson(args ?? {}));
}

// Server-derived deterministic invocation identity:
//   sha256(scope | round | ordinal | name | sha256(canonical args))
// round is the 1-based tool round, ordinal the 0-based position of the
// call within that round. The provider's call id plays no part.
export async function deriveInvocationId({ scope, round, ordinal, name, args, argsHash } = {}) {
  const hash = argsHash || (await argsHashOf(args));
  return sha256Hex(`${scope}|${round}|${ordinal}|${name}|${hash}`);
}

// Unknown-outcome policy: an invocation found in `running`/`unknown`
// state on recovery may or may not have produced its side effect.
// Ops that are safe/idempotent to repeat run again; everything else
// is never auto-repeated and gets an honest recoverable_unknown
// response for the model. browser_click/browser_type are always in
// the never-repeat set, as are browser_open (a repeat could leak a
// second session), code execution (non-idempotent sandbox work), and
// any spend/write/external/execute tool without a known-safe name.
const REPEATABLE_UNKNOWN = new Set([
  "web_search", "fetch_page",
  "browser_inspect", "browser_scroll", "browser_screenshot", "browser_close",
  "create_project", "write_code", "read_execution_output",
  "inspect_errors", "export_project", "create_file",
]);
const NEVER_REPEAT_UNKNOWN = new Set([
  "browser_click", "browser_type", "browser_open",
  "execute_code", "run_tests", "place_order", "execute_task",
]);

export function unknownOutcomePolicy(name, tool) {
  if (NEVER_REPEAT_UNKNOWN.has(name)) return "recoverable_unknown";
  if (REPEATABLE_UNKNOWN.has(name)) return "repeat";
  const risk = tool?.risk || tool?.permission?.level;
  if (risk === "read" || risk === "artifact") return "repeat";
  return "recoverable_unknown";
}

export function manifestKey({ ownerId, taskId, stepId }) {
  return `manifest:${ownerId}:${taskId}:${stepId}`;
}
export function manifestBlobKey(ownerId, sha) {
  return `manifest-blob:${ownerId}:${sha}`;
}

function isBlobRef(value) {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value) &&
    typeof value[BLOB_REF_KEY] === "string" &&
    /^[0-9a-f]{64}$/.test(value[BLOB_REF_KEY]) &&
    (value.encoding === "json" || value.encoding === "text")
  );
}

// Designated payload slots that externalize to blobs when > threshold.
// Everything else stays inline in the manifest document.
function payloadSlots(manifest) {
  const slots = [];
  const add = (holder, key) => {
    if (holder && typeof holder === "object" && holder[key] !== undefined && holder[key] !== null) {
      slots.push([holder, key]);
    }
  };
  add(manifest.genesis, "initialContents");
  for (const round of manifest.rounds || []) {
    add(round, "modelContent");
    add(round, "responseParts");
    for (const inv of round.invocations || []) {
      add(inv, "args");
      add(inv, "responsePart");
      add(inv, "artifact");
    }
  }
  if (manifest.final) {
    add(manifest.final, "text");
    add(manifest.final, "artifacts");
    add(manifest.final, "sources");
    add(manifest.final, "verification");
  }
  return slots;
}

async function encodeManifest(manifest, { ownerId, blobThresholdBytes }) {
  const encoded = JSON.parse(JSON.stringify(manifest));
  const blobs = new Map(); // sha -> payload string
  for (const [holder, key] of payloadSlots(encoded)) {
    const value = holder[key];
    const isText = typeof value === "string";
    const payload = isText ? value : JSON.stringify(value);
    // A data value that merely looks like a blob ref must itself be
    // externalized, or decode would alias it to a stored blob.
    // (commit() always receives a decoded manifest, never refs.)
    if (!isBlobRef(value) && byteLength(payload) <= blobThresholdBytes) continue;
    const sha = await sha256Hex(payload);
    blobs.set(sha, payload);
    holder[key] = {
      [BLOB_REF_KEY]: sha,
      encoding: isText ? "text" : "json",
      bytes: byteLength(payload),
    };
  }
  return { encoded, blobs, ownerId };
}

async function decodeManifest(encoded, fetchBlob) {
  const manifest = JSON.parse(JSON.stringify(encoded));
  for (const [holder, key] of payloadSlots(manifest)) {
    const ref = holder[key];
    if (!isBlobRef(ref)) continue;
    const payload = await fetchBlob(ref[BLOB_REF_KEY]);
    if (payload === null || payload === undefined) {
      throw corrupt("A manifest blob is missing; refusing to execute from an incomplete manifest. Retry.");
    }
    const text = typeof payload === "string" ? payload : String(payload);
    if ((await sha256Hex(text)) !== ref[BLOB_REF_KEY] || byteLength(text) !== ref.bytes) {
      throw corrupt("A manifest blob failed SHA-256 verification; refusing to execute. Retry.");
    }
    if (ref.encoding === "text") {
      holder[key] = text;
    } else {
      try {
        holder[key] = JSON.parse(text);
      } catch {
        throw corrupt("A manifest blob is not valid JSON; refusing to execute. Retry.");
      }
    }
  }
  return manifest;
}

async function checksumOf(encoded) {
  const { checksum, ...rest } = encoded;
  return sha256Hex(canonicalJson(rest));
}

// Structural + identity validation of a decoded manifest. Anything
// unexpected is corruption: the caller must not execute from it.
async function validateManifest(manifest, identity) {
  const bad = (why) => { throw corrupt(`Stored manifest is invalid (${why}); refusing to execute. Retry.`); };
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) bad("not an object");
  if (manifest.version !== MANIFEST_VERSION) bad("version");
  if (manifest.ownerId !== identity.ownerId ||
      manifest.taskId !== identity.taskId ||
      manifest.stepId !== identity.stepId) bad("identity mismatch");
  if (manifest.scopeHash !== identity.scopeHash) bad("scope mismatch");
  if (!Number.isInteger(manifest.revision) || manifest.revision < 1) bad("revision");
  if (!manifest.genesis || !Array.isArray(manifest.genesis.initialContents)) bad("genesis");
  if (!Array.isArray(manifest.rounds)) bad("rounds");
  if (manifest.final !== null && (typeof manifest.final !== "object" || Array.isArray(manifest.final))) {
    bad("final");
  }
  for (let r = 0; r < manifest.rounds.length; r++) {
    const round = manifest.rounds[r];
    if (!round || round.round !== r + 1 || !Array.isArray(round.invocations) ||
        !round.modelContent || !Array.isArray(round.modelContent.parts)) {
      bad(`round ${r + 1}`);
    }
    for (let i = 0; i < round.invocations.length; i++) {
      const inv = round.invocations[i];
      if (!inv || inv.ordinal !== i || typeof inv.name !== "string" ||
          typeof inv.invocationId !== "string" || typeof inv.argsHash !== "string" ||
          !inv.args || typeof inv.args !== "object" || Array.isArray(inv.args) ||
          !["prepared", "running", "completed", "failed", "skipped", "unknown"].includes(inv.state)) {
        bad(`round ${r + 1} invocation ${i}`);
      }
      // Re-derive identity from the stored exact args: a tampered or
      // torn record cannot alias a different invocation.
      if ((await argsHashOf(inv.args)) !== inv.argsHash) bad(`round ${r + 1} invocation ${i} argsHash`);
      const expected = await deriveInvocationId({
        scope: identity.scopeKey, round: round.round, ordinal: i,
        name: inv.name, argsHash: inv.argsHash,
      });
      if (expected !== inv.invocationId) bad(`round ${r + 1} invocation ${i} id`);
      if (["completed", "failed", "skipped", "unknown"].includes(inv.state) && !inv.responsePart) {
        bad(`round ${r + 1} invocation ${i} terminal without responsePart`);
      }
    }
    if (r < manifest.rounds.length - 1 && round.status !== "completed") {
      bad(`round ${r + 1} incomplete before a later round`);
    }
    if (round.status === "completed") {
      if (!Array.isArray(round.responseParts) ||
          round.responseParts.length !== round.invocations.length) {
        bad(`round ${r + 1} responseParts`);
      }
      if (round.invocations.some((inv) =>
        !["completed", "failed", "skipped", "unknown"].includes(inv.state))) {
        bad(`round ${r + 1} completed with nonterminal invocation`);
      }
    }
  }
  if (manifest.final && typeof manifest.final.text !== "string") bad("final text");
  return manifest;
}

export const MANIFEST_MIN_WRITE_INTERVAL_MS = 1000;
export const MANIFEST_PUT_RETRIES = 2;

export function normalizeWriteMode(mode) {
  return String(mode || "").trim().toLowerCase() === "strict" ? "strict" : "coalesce";
}

const TERMINAL_STATES = new Set(["completed", "failed", "skipped", "unknown"]);

// Does moving from `prev` (last committed in-memory revision) to
// `next` cross a durability point? See the header comment.
export function needsDurableWrite(prev, next, policyOf = (name) => unknownOutcomePolicy(name)) {
  if (!prev) return false;
  if (next.final && !prev.final) return true;
  const rounds = next.rounds || [];
  for (let r = 0; r < rounds.length; r++) {
    const round = rounds[r];
    const before = prev.rounds?.[r];
    if (round?.status === "completed" && before?.status !== "completed") return true;
    for (let i = 0; i < (round?.invocations || []).length; i++) {
      const inv = round.invocations[i];
      const was = before?.invocations?.[i]?.state;
      if (inv.state === was) continue;
      if (inv.state !== "running" && !TERMINAL_STATES.has(inv.state)) continue;
      let policy;
      try { policy = policyOf(inv.name); } catch { policy = "recoverable_unknown"; }
      if (policy !== "repeat") return true;
    }
  }
  return false;
}

export function createManifestStore({
  kv, ownerId, taskId, stepId, scopeKey,
  maxBytes = MANIFEST_MAX_BYTES,
  blobThresholdBytes = MANIFEST_BLOB_THRESHOLD_BYTES,
  ttlSeconds = MANIFEST_TTL_SECONDS,
  writeMode = "coalesce",
  minWriteIntervalMs = MANIFEST_MIN_WRITE_INTERVAL_MS,
  putRetries = MANIFEST_PUT_RETRIES,
  policyOf,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!kv?.get || !kv?.put) return null;
  const identity = { ownerId, taskId, stepId, scopeKey, scopeHash: null };
  const key = manifestKey(identity);
  const ttl = { expirationTtl: ttlSeconds };
  const mode = normalizeWriteMode(writeMode);
  // Strict mode is the original behaviour exactly: one put per commit,
  // no spacing, no retry.
  const interval = mode === "strict" ? 0 : Math.max(0, Number(minWriteIntervalMs) || 0);
  const retries = mode === "strict"
    ? 0 : Math.max(0, Math.min(5, Math.floor(Number(putRetries) || 0)));
  const policy = typeof policyOf === "function"
    ? policyOf : (name) => unknownOutcomePolicy(name);
  // Coalesce state: the last revision handed back to the caller (in
  // memory) and whether it has reached KV.
  let lastCommitted = null;
  let dirty = false;
  let lastPutAt = -Infinity;
  const stats = { commits: 0, puts: 0, deferred: 0, retries: 0 };

  // One manifest put, spaced from the previous one and retried with
  // backoff when KV rejects it (same-key rate limit, transient error).
  async function spacedPut(value) {
    for (let attempt = 0; ; attempt++) {
      const wait = lastPutAt + interval - now();
      if (wait > 0) await sleep(wait);
      try {
        lastPutAt = now();
        stats.puts++;
        await kv.put(key, value, ttl);
        return;
      } catch (err) {
        if (attempt >= retries) throw err;
        stats.retries++;
        await sleep(interval * (attempt + 1) + Math.floor(Math.random() * 250));
      }
    }
  }

  async function ensureScopeHash() {
    if (!identity.scopeHash) identity.scopeHash = await sha256Hex(scopeKey);
    return identity.scopeHash;
  }

  async function fetchBlob(sha) {
    let raw;
    try {
      raw = await kv.get(manifestBlobKey(ownerId, sha));
    } catch {
      throw unavailable("Manifest blob storage is unavailable. Retry; nothing was executed.");
    }
    return raw ?? null;
  }

  // Parse + checksum-verify + blob-recover + validate one stored
  // manifest document. Returns the decoded manifest.
  async function decodeStored(raw) {
    let encoded;
    try {
      encoded = typeof raw === "object" ? raw : JSON.parse(raw);
    } catch {
      throw corrupt("Stored manifest is not valid JSON; refusing to execute. Retry.");
    }
    if (!encoded || typeof encoded !== "object" || Array.isArray(encoded) ||
        typeof encoded.checksum !== "string") {
      throw corrupt("Stored manifest has no checksum; refusing to execute. Retry.");
    }
    if ((await checksumOf(encoded)) !== encoded.checksum) {
      throw corrupt("Stored manifest failed checksum verification; refusing to execute. Retry.");
    }
    await ensureScopeHash();
    const decoded = await decodeManifest(encoded, fetchBlob);
    return validateManifest(decoded, identity);
  }

  // The verified put of one revision (strict path; also every
  // coalesced durable write).
  async function writeDurable(manifest) {
    const next = JSON.parse(JSON.stringify(manifest));
    delete next.checksum;
    const { encoded, blobs } = await encodeManifest(next, { ownerId, blobThresholdBytes });
    encoded.checksum = await checksumOf(encoded);
    const manifestBytes = byteLength(JSON.stringify(encoded));
    const blobBytes = [...blobs.values()].reduce((n, p) => n + byteLength(p), 0);
    if (manifestBytes + blobBytes > maxBytes) {
      throw new ManifestError(
        413, "manifest_too_large",
        `The agent manifest for this step exceeds the ${maxBytes}-byte cap; refusing before execution rather than truncating exact tool data.`,
        { retryable: false }
      );
    }
    // Blobs first, content-addressed, verified by re-read.
    for (const [sha, payload] of blobs) {
      const blobKey = manifestBlobKey(ownerId, sha);
      let existing = null;
      try {
        existing = await kv.get(blobKey);
      } catch {
        throw unavailable("Manifest blob storage is unavailable. Retry; nothing was executed.");
      }
      if (existing === null || existing === undefined ||
          (await sha256Hex(String(existing))) !== sha) {
        try {
          await kv.put(blobKey, payload, ttl);
        } catch {
          throw unavailable("Manifest blob write failed. Retry; nothing was executed.");
        }
        let reread;
        try {
          reread = await kv.get(blobKey);
        } catch {
          throw unavailable("Manifest blob verification read failed. Retry; nothing was executed.");
        }
        if (reread === null || reread === undefined ||
            (await sha256Hex(String(reread))) !== sha) {
          throw unavailable("Manifest blob failed SHA-256 verification after write. Retry; nothing was executed.");
        }
      }
    }
    try {
      await spacedPut(JSON.stringify(encoded));
    } catch {
      throw unavailable("Manifest write failed. Retry; nothing was executed for this round.");
    }
    let raw;
    try {
      raw = await kv.get(key);
    } catch {
      throw unavailable("Manifest verification read failed. Retry; nothing was executed for this round.");
    }
    if (raw === null || raw === undefined) {
      throw unavailable("Manifest was not readable after write. Retry; nothing was executed for this round.");
    }
    const decoded = await decodeStored(raw);
    if (decoded.revision !== next.revision || decoded.checksum !== encoded.checksum) {
      // Stale/torn read (KV eventual consistency or a concurrent
      // writer): do not execute against an unverified revision.
      throw unavailable("Manifest re-read did not match the committed revision. Retry; nothing was executed for this round.");
    }
    return decoded;
  }

  return {
    key,
    identity,
    maxBytes,
    blobThresholdBytes,
    writeMode: mode,
    stats,
    get dirty() { return dirty; },

    async newManifest(genesis) {
      await ensureScopeHash();
      const now = new Date().toISOString();
      return {
        version: MANIFEST_VERSION,
        ownerId, taskId, stepId,
        scopeHash: identity.scopeHash,
        revision: 0,
        createdAt: now,
        updatedAt: now,
        genesis,
        rounds: [],
        final: null,
      };
    },

    // Load the stored manifest, or null when none exists. KV errors
    // and corruption are retryable refusals: the caller executes
    // nothing (a stale/absent read must never restart side effects
    // blindly — the background idempotency marker is the outer guard,
    // this is the inner one).
    async load() {
      let raw;
      try {
        raw = await kv.get(key);
      } catch {
        throw unavailable("Manifest storage is unavailable. Retry; nothing was executed.");
      }
      if (raw === null || raw === undefined) return null;
      const decoded = await decodeStored(raw);
      lastCommitted = JSON.parse(JSON.stringify(decoded));
      delete lastCommitted.checksum;
      dirty = false;
      return decoded;
    },

    // Commit one manifest revision write-ahead style:
    //   size cap (refuse, never truncate) -> blobs first, each
    //   re-read + SHA-verified -> manifest put -> re-read, checksum +
    //   revision verified, blobs recovered.
    // Returns the decoded manifest exactly as re-read. Any failure
    // throws ManifestError and the caller must execute nothing for
    // this round/attempt.
    async commit(manifest) {
      await ensureScopeHash();
      stats.commits++;
      const next = JSON.parse(JSON.stringify(manifest));
      next.revision = (Number.isInteger(manifest.revision) ? manifest.revision : 0) + 1;
      next.updatedAt = new Date().toISOString();
      delete next.checksum;
      if (mode === "coalesce" && !needsDurableWrite(lastCommitted, next, policy)) {
        // Same refusal as a durable write: never let an over-cap
        // revision through just because it is held in memory.
        if (byteLength(JSON.stringify(next)) > maxBytes) {
          throw new ManifestError(
            413, "manifest_too_large",
            `The agent manifest for this step exceeds the ${maxBytes}-byte cap; refusing before execution rather than truncating exact tool data.`,
            { retryable: false }
          );
        }
        // Not a durability point: advance in memory only. The caller
        // gets a detached copy, exactly what the next durable write
        // will carry.
        lastCommitted = next;
        dirty = true;
        stats.deferred++;
        return JSON.parse(JSON.stringify(next));
      }
      const decoded = await writeDurable(next);
      lastCommitted = JSON.parse(JSON.stringify(decoded));
      delete lastCommitted.checksum;
      dirty = false;
      return decoded;
    },

    // Persist a deferred revision now (end of run, before handing the
    // step back). No-op when nothing is pending.
    async flush() {
      if (!dirty || !lastCommitted) return null;
      const decoded = await writeDurable(lastCommitted);
      dirty = false;
      return decoded;
    },
  };
}
