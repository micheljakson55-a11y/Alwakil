// /api/sync — account sync (Supabase Auth, email OTP) + guest claim.
//
//   GET                      -> { user, revision, state, linkedGuestId }
//   POST {action:"push", state, baseRevision}
//                            -> { revision } | 409 {revision,state}
//   POST {action:"link"}     -> claim the signed guest session's gid
//                               into the account (first sign-in), or
//                               return the already-linked gid so a new
//                               device adopts the same server data
//                               (tasks/memories/projects in KV).
//   POST {action:"export"}   -> { exportedAt, user, revision, state,
//                               linkedGuestId }
//   POST {action:"delete-account", confirm:"DELETE"}
//                            -> deletes sync row + linked KV guest
//                               data + the Supabase auth user itself
//                               (needs SUPABASE_SERVICE_ROLE_KEY;
//                               without it answers honest 503 and
//                               deletes nothing).
//
// Identity comes only from the verified Supabase JWT. State is one
// JSON document per user in public.fateen_sync (RLS: own row only);
// see supabase/schema.sql. Guest use is untouched when Supabase env
// is absent: every action answers 503 accounts_not_configured.
import { errorResponse, jsonResponse, originCheck } from "../_security/flags.js";
import { bearerToken, supabaseConfig, supabaseRest, verifySupabaseUser }
  from "../_security/supabase.js";
import { sessionFromRequest } from "../_security/session.js";
import { isValidGuestId } from "../_db.js";
import { deleteAllGoogleConnections, googleConnectionStatus }
  from "../_connectors/google.js";

const MAX_STATE_BYTES = 900_000;

async function readRow(env, token, userId, fetchImpl) {
  const res = await supabaseRest(env, token,
    `/rest/v1/fateen_sync?user_id=eq.${encodeURIComponent(userId)}&select=revision,state,guest_id,updated_at`,
    {}, fetchImpl);
  if (!res.ok) throw new Error("sync_read_failed");
  const rows = await res.json();
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

function kvOf(env) {
  const kv = env?.FATEEN_KV;
  return kv && typeof kv.get === "function" && typeof kv.put === "function" ? kv : null;
}

export async function handleSync(context, fetchImpl = fetch) {
  const { request, env } = context;
  const originError = originCheck(request, env);
  if (originError) return originError;
  const cfg = supabaseConfig(env);
  if (!cfg.configured) {
    return errorResponse(503, "accounts_not_configured",
      "Accounts are not configured on the server yet. Guest use is unaffected.");
  }
  const token = bearerToken(request);
  const user = await verifySupabaseUser(env, token, fetchImpl);
  if (!user) return errorResponse(401, "invalid_token", "Please sign in again.");

  try {
    if (request.method === "GET") {
      const row = await readRow(env, token, user.id, fetchImpl);
      return jsonResponse({
        user, revision: row?.revision ?? 0,
        state: row?.state ?? null, linkedGuestId: row?.guest_id ?? null,
      });
    }
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Only GET and POST are supported.");
    }
    const raw = await request.text();
    if (raw.length > MAX_STATE_BYTES + 8192) {
      return errorResponse(413, "payload_too_large", "Sync state is too large.");
    }
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; }
    catch { return errorResponse(400, "invalid_request", "Request body must be valid JSON."); }

    if (body.action === "push") {
      const state = body.state;
      if (!state || typeof state !== "object" || Array.isArray(state)) {
        return errorResponse(400, "invalid_request", '"state" must be an object.');
      }
      if (JSON.stringify(state).length > MAX_STATE_BYTES) {
        return errorResponse(413, "payload_too_large", "Sync state is too large.");
      }
      const base = Number.isInteger(body.baseRevision) ? body.baseRevision : -1;
      const row = await readRow(env, token, user.id, fetchImpl);
      const current = row?.revision ?? 0;
      if (base !== current) {
        return jsonResponse({ error: { code: "revision_conflict",
          message: "A newer copy exists on the server." },
          revision: current, state: row?.state ?? null,
          linkedGuestId: row?.guest_id ?? null }, 409);
      }
      const next = current + 1;
      const res = await supabaseRest(env, token, "/rest/v1/fateen_sync", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify({ user_id: user.id, revision: next, state,
          guest_id: row?.guest_id ?? null,
          updated_at: new Date().toISOString() }),
      }, fetchImpl);
      if (!res.ok) throw new Error("sync_write_failed");
      return jsonResponse({ revision: next });
    }

    if (body.action === "link") {
      const row = await readRow(env, token, user.id, fetchImpl);
      if (row?.guest_id) {
        return jsonResponse({ linkedGuestId: row.guest_id, claimed: false });
      }
      // Claim requires the signed guest session cookie bound to gid:
      // proof this device owns the guest data being migrated.
      const session = await sessionFromRequest(request, env);
      const gid = session?.gid;
      if (!gid || !isValidGuestId(gid)) {
        return jsonResponse({ linkedGuestId: null, claimed: false,
          reason: "no_guest_session" });
      }
      const kv = kvOf(env);
      if (kv) {
        const owner = await kv.get(`account-owner:${gid}`);
        if (owner && owner !== user.id) {
          return jsonResponse({ linkedGuestId: null, claimed: false,
            reason: "guest_already_claimed" });
        }
      }
      const res = await supabaseRest(env, token, "/rest/v1/fateen_sync", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify({ user_id: user.id,
          revision: row?.revision ?? 0, state: row?.state ?? {},
          guest_id: gid, updated_at: new Date().toISOString() }),
      }, fetchImpl);
      if (!res.ok) throw new Error("link_failed");
      if (kv) {
        await kv.put(`account-owner:${gid}`, user.id);
        await kv.put(`account-guest:${user.id}`, gid);
      }
      return jsonResponse({ linkedGuestId: gid, claimed: true });
    }

    if (body.action === "export") {
      const row = await readRow(env, token, user.id, fetchImpl);
      // Connector metadata only — tokens are never exported.
      const google = await googleConnectionStatus(env, user.id, fetchImpl)
        .catch(() => ({ enabled: false, connections: [] }));
      return jsonResponse({ exportedAt: new Date().toISOString(), user,
        revision: row?.revision ?? 0, state: row?.state ?? null,
        linkedGuestId: row?.guest_id ?? null, googleConnectors: google });
    }

    if (body.action === "delete-account") {
      if (body.confirm !== "DELETE") {
        return errorResponse(400, "invalid_request", 'Send confirm:"DELETE".');
      }
      if (!cfg.serviceKey) {
        return errorResponse(503, "delete_not_configured",
          "Account deletion is not configured on the server yet. Nothing was deleted.");
      }
      const row = await readRow(env, token, user.id, fetchImpl);
      // 0) revoke + delete Google connector grants first; failure
      //    here deletes nothing else and is reported honestly.
      try {
        await deleteAllGoogleConnections(env, user.id, fetchImpl);
      } catch {
        return errorResponse(502, "connector_delete_failed",
          "Google connections could not be removed yet. Nothing else was deleted; please retry.");
      }
      // 1) sync row (as user, RLS), 2) KV link markers, 3) auth user.
      // KV guest payload deletion stays with /api/account delete,
      // which the client calls first while its session is valid.
      const del = await supabaseRest(env, token,
        `/rest/v1/fateen_sync?user_id=eq.${encodeURIComponent(user.id)}`,
        { method: "DELETE" }, fetchImpl);
      if (!del.ok) throw new Error("sync_delete_failed");
      const kv = kvOf(env);
      if (kv) {
        try {
          if (row?.guest_id) await kv.delete(`account-owner:${row.guest_id}`);
          await kv.delete(`account-guest:${user.id}`);
        } catch { /* markers are not user content */ }
      }
      const admin = await supabaseRest(env, token,
        `/auth/v1/admin/users/${encodeURIComponent(user.id)}`,
        { method: "DELETE", service: true }, fetchImpl);
      if (!admin.ok) {
        return errorResponse(502, "auth_delete_failed",
          "Synced data was deleted but the auth account could not be removed. Please retry.");
      }
      return jsonResponse({ deleted: true });
    }

    return errorResponse(400, "invalid_request", "Unknown action.");
  } catch {
    return errorResponse(502, "sync_unavailable",
      "Sync is unavailable right now. Your local data is unchanged; please retry.");
  }
}

export function onRequest(context) { return handleSync(context); }
