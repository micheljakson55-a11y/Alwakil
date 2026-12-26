// Isolated HTML artifact preview shell (GET /preview).
// Framed by the app with sandbox="allow-scripts" (opaque origin);
// artifact HTML arrives by postMessage and runs in a nested
// sandboxed srcdoc frame. This response carries its OWN CSP so
// inline artifact script/style can run here while the app shell
// CSP (script-src 'self') stays strict. Network, forms, workers,
// popups and top navigation stay closed; frame-ancestors 'self'
// means only Fteen itself may frame this shell.
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fteen preview</title>
<style>html,body{margin:0;height:100%;background:#fff}</style>
</head><body><script src="/preview.js?v=83"></script></body></html>`;

export function onRequest(context) {
  if (context.request.method !== "GET" && context.request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
    });
  }
  return new Response(context.request.method === "HEAD" ? null : HTML, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy":
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=()",
      "Cache-Control": "no-cache",
    },
  });
}
