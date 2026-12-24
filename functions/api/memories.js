// /api/memories — guest memories in KV (env.FATEEN_KV, see ../_db.js).
//
//   GET    ?guestId=<id>[&limit=50][&q=<query>]
//          -> { memories: [...] } newest first; with q, only memories
//             relevant to the query (same ranking chat injection uses).
//   POST   { guestId, text, kind?, source?, key? }
//          -> 201 { memory } | 200 { memory, deduped: true } when an
//             equivalent memory already exists. Same `key` with new
//             text supersedes the old record (supersededId returned).
//             Credential-shaped text is rejected: 400 secret_detected.
//   PATCH  { guestId, id, text?, kind?, key? } -> { memory }
//   DELETE ?guestId=<id>&id=<memoryId> -> { deleted: true } | 404
//
// Same-origin only; guestId is an unauthenticated device id (anyone
// holding it can access these records — see _db.js header). Without
// the FATEEN_KV binding every method answers an honest 503
// storage_not_configured instead of pretending to save.
//
// Phase 1 gates (OFF by default, same flags as /api/chat — see
// ../_security/gate.js): STRICT_ORIGIN=1 refuses writes without an
// Origin, REQUIRE_SESSION=1 needs the signed guest session cookie.
// One JSON log line per request, never memory text or the guestId.

import {
  createMemory,
  dbErrorResponse,
  deleteMemory,
  errorResponse,
  jsonResponse,
  listMemories,
  readJsonBody,
  relevantMemories,
  requireGuestId,
  routePrelude,
  updateMemory,
} from "../_db.js";
import { guestBindingError, storageGate, withApiLog } from "../_security/gate.js";

export const onRequest = withApiLog("memories", handleMemories);

async function handleMemories(context, meta = {}) {
  const { request, env } = context;
  const prelude = routePrelude(request, env, {
    methods: ["GET", "POST", "PATCH", "DELETE"],
    bucket: "memories",
  });
  if (prelude) return prelude;
  const gate = await storageGate(request, env);
  meta.session = Boolean(gate.session);
  meta.worker = gate.worker;
  if (gate.error) return gate.error;

  const url = new URL(request.url);
  try {
    if (request.method === "GET") {
      const guestId = requireGuestId(url.searchParams.get("guestId"));
      const bindErr = guestBindingError(env, gate.session, guestId, { worker: gate.worker });
      if (bindErr) return bindErr;
      const q = url.searchParams.get("q");
      const limit = url.searchParams.get("limit") || undefined;
      const memories = q
        ? await relevantMemories(env, guestId, q, { limit: limit || 8 })
        : await listMemories(env, guestId, { limit });
      return jsonResponse({ memories });
    }

    if (request.method === "DELETE") {
      const guestId = requireGuestId(url.searchParams.get("guestId"));
      const bindErr = guestBindingError(env, gate.session, guestId, { worker: gate.worker });
      if (bindErr) return bindErr;
      const id = url.searchParams.get("id");
      if (!id) {
        return errorResponse(400, "invalid_request", '"id" query parameter is required.');
      }
      const deleted = await deleteMemory(env, guestId, id);
      if (!deleted) return errorResponse(404, "not_found", "Memory was not found.");
      return jsonResponse({ deleted: true, id });
    }

    const body = await readJsonBody(request);
    const guestId = requireGuestId(body.guestId ?? url.searchParams.get("guestId"));
    const bindErr = guestBindingError(env, gate.session, guestId, { worker: gate.worker });
    if (bindErr) return bindErr;

    if (request.method === "POST") {
      const { memory, deduped, supersededId } = await createMemory(env, guestId, body);
      return jsonResponse(
        { memory, ...(deduped ? { deduped: true } : {}),
          ...(supersededId ? { supersededId } : {}) },
        deduped ? 200 : 201
      );
    }

    // PATCH
    if (!body.id) {
      return errorResponse(400, "invalid_request", '"id" is required.');
    }
    const memory = await updateMemory(env, guestId, body.id, body);
    return jsonResponse({ memory });
  } catch (err) {
    return dbErrorResponse(err);
  }
}
