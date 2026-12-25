// /api/connectors/google — Google connector management.
//   GET                         -> status for the signed-in account
//   POST {action:"start",service}      -> {authorizationUrl}
//   POST {action:"disconnect",service} -> revoke + delete that grant
// Identity: verified Supabase JWT only. Tokens never leave server.
import { errorResponse, jsonResponse, originCheck }
  from "../../_security/flags.js";
import { bearerToken, verifySupabaseUser } from "../../_security/supabase.js";
import {
  beginGoogleConnect, disconnectGoogle, googleConfig,
  googleConnectionStatus, isGoogleService, isWorkspaceService,
  workspaceConnectorsEnabled,
} from "../../_connectors/google.js";

export async function handleGoogleConnectors(context, fetchImpl = fetch) {
  const { request, env } = context;
  const originError = originCheck(request, env);
  if (originError) return originError;
  const cfg = googleConfig(env, request.url);
  if (!cfg.configured) {
    return errorResponse(503, "connectors_not_configured",
      "Google connectors are not configured on the server yet. " +
      "Nothing is connected and no account data can be read.");
  }
  const user = await verifySupabaseUser(env, bearerToken(request), fetchImpl);
  if (!user) {
    return errorResponse(401, "account_required",
      "Sign in to your Fteen account first, then connect Google.");
  }
  try {
    if (request.method === "GET") {
      return jsonResponse(await googleConnectionStatus(env, user.id, fetchImpl));
    }
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "GET or POST only.");
    }
    const raw = await request.text();
    if (raw.length > 4096) {
      return errorResponse(413, "payload_too_large", "Request too large.");
    }
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; }
    catch { return errorResponse(400, "invalid_request", "JSON required."); }
    if (!isGoogleService(body.service)) {
      return errorResponse(400, "invalid_service",
        "service must be gmail, calendar, drive, docs, sheets, or slides.");
    }
    // Workspace editors stay dormant (503, never a fake connect)
    // until the owner enables them; disconnecting an existing grant
    // is always allowed so revocation is never blocked by the flag.
    if (body.action === "start" && isWorkspaceService(body.service) &&
        !workspaceConnectorsEnabled(env)) {
      return errorResponse(503, "service_dormant",
        "This Google service is not enabled yet. Nothing is connected.");
    }
    if (body.action === "start") {
      return jsonResponse(await beginGoogleConnect(env,
        { userId: user.id, service: body.service, requestUrl: request.url }));
    }
    if (body.action === "disconnect") {
      return jsonResponse(await disconnectGoogle(env,
        { userId: user.id, service: body.service }, fetchImpl));
    }
    return errorResponse(400, "invalid_request", "Unknown action.");
  } catch (err) {
    if (err?.code === "connectors_not_configured") {
      return errorResponse(503, err.code,
        "Google connectors are not configured on the server yet.");
    }
    if (err?.code === "service_dormant") {
      return errorResponse(503, "service_dormant",
        "This Google service is not enabled yet. Nothing is connected.");
    }
    if (err?.code === "invalid_service") {
      return errorResponse(400, "invalid_service",
        "service must be gmail, calendar, drive, docs, sheets, or slides.");
    }
    return errorResponse(502, "connector_unavailable",
      "The connector service is unavailable right now. Please retry.");
  }
}

export function onRequest(context) { return handleGoogleConnectors(context); }
