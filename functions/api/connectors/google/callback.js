// GET /api/connectors/google/callback — Google OAuth redirect target.
// Exchanges the code server-side, then redirects to Ideas with only a
// status flag. No code/token ever appears in the redirect or logs.
import { completeGoogleConnect, isGoogleService }
  from "../../../_connectors/google.js";

function redirect(request, service, status) {
  const url = new URL("/", request.url);
  url.searchParams.set("connector", isGoogleService(service) ? service : "google");
  url.searchParams.set("connectorStatus", status);
  url.hash = "ideas";
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
  });
}

export async function handleGoogleCallback(context, fetchImpl = fetch) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }
  const params = new URL(request.url).searchParams;
  if (params.get("error")) return redirect(request, "", "cancelled");
  try {
    const done = await completeGoogleConnect(env, {
      code: params.get("code") || "",
      state: params.get("state") || "",
      requestUrl: request.url,
    }, fetchImpl);
    return redirect(request, done.service, "connected");
  } catch (err) {
    return redirect(request, err?.service || "",
      err?.code === "scope_not_granted" ? "scope_not_granted" : "error");
  }
}

export function onRequest(context) { return handleGoogleCallback(context); }
