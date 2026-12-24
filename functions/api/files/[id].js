// GET /api/files/<id>?t=<signed-token> — verified file download.
//
// The token is HMAC-signed, expiry-bound and carries the file's
// SHA-256; bytes are only served after signature, expiry, id and
// integrity checks pass (see _tools/file-store.js). HTML files are
// served as attachments with a sandboxed CSP so generated pages can
// never run in the app origin.

import { resolveFileDownload } from "../../_tools/file-store.js";

function errorJson(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function onRequestGet({ request, env, params }) {
  const url = new URL(request.url);
  const id = decodeURIComponent(String(params?.id || url.pathname.split("/").filter(Boolean).pop() || ""));
  const token = url.searchParams.get("t") || "";
  if (!id || !token) return errorJson(400, "invalid_file_link", "This download link is invalid.");
  try {
    const { payload, bytes } = await resolveFileDownload(env, id, token);
    const filename = String(payload.filename || "fateen-file.txt").replace(/["\\\r\n]/g, "-");
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": payload.mimeType || "application/octet-stream",
        "content-length": String(bytes.length),
        "content-disposition":
          `attachment; filename="${filename.replace(/[^\x20-\x7e]/g, "_")}"; ` +
          `filename*=UTF-8''${encodeURIComponent(filename)}`,
        "cache-control": "private, no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        "x-fateen-file-id": payload.id,
        "x-fateen-file-sha256": payload.sha256,
      },
    });
  } catch (err) {
    const status = Number(err?.status) || 500;
    return errorJson(
      status >= 400 && status < 600 ? status : 500,
      err?.code || "file_download_failed",
      err?.message || "The file could not be downloaded."
    );
  }
}
