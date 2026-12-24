/* Foundation static tests: PWA, headers, i18n parity, no secrets, a11y hooks.
   Run: npm test (node --test). No network, no browser needed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

test("manifest is valid + installable", () => {
  const m = JSON.parse(read("manifest.webmanifest"));
  assert.equal(m.display, "standalone");
  assert.equal(m.lang, "ar");
  assert.equal(m.dir, "rtl");
  assert.ok(m.name && m.short_name && m.start_url && m.theme_color);
  const sizes = m.icons.map((i) => i.sizes);
  assert.ok(sizes.includes("192x192") && sizes.includes("512x512"));
  assert.ok(m.icons.some((i) => i.purpose === "maskable"));
  for (const icon of m.icons) {
    const p = icon.src.replace(/^\//, "");
    assert.ok(existsSync(join(ROOT, p)), `missing ${p}`);
    const buf = readFileSync(join(ROOT, p));
    assert.equal(buf.subarray(1, 4).toString(), "PNG");
    // PNG IHDR width/height at bytes 16..24
    const [w, h] = icon.sizes.split("x").map(Number);
    assert.equal(buf.readUInt32BE(16), w);
    assert.equal(buf.readUInt32BE(20), h);
  }
});

test("service worker never caches API or non-GET", () => {
  const sw = read("sw.js");
  assert.match(sw, /req\.method !== "GET"/);
  assert.match(sw, /\/api\//);
  assert.ok(!/cache\.put\([^)]*api/.test(sw));
  for (const asset of ["/index.html", "/app.js", "/i18n.js", "/styles.css"]) {
    assert.ok(sw.includes(asset), `shell missing ${asset}`);
  }
});

test("_headers: security + cache rules", () => {
  const h = read("_headers");
  for (const needle of [
    "X-Content-Type-Options: nosniff",
    "X-Frame-Options: DENY",
    "Referrer-Policy:",
    "Permissions-Policy:",
    "Content-Security-Policy:",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "/sw.js",
    "Service-Worker-Allowed: /",
    "/api/*",
    "Cache-Control: no-store",
    "immutable",
  ]) assert.ok(h.includes(needle), `missing ${needle}`);
  // CSP must not allow arbitrary script origins
  assert.ok(!/script-src[^;]*https:/.test(h));
});

test("index.html: SEO/social/PWA meta + no duplicate ids", () => {
  const html = read("index.html");
  for (const needle of [
    'rel="manifest"', "theme-color", "og:title", "og:image",
    "twitter:card", "apple-touch-icon", 'rel="canonical"',
    "application/ld+json", "<noscript>",
  ]) assert.ok(html.includes(needle), `missing ${needle}`);
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, new Set(ids).size, "duplicate ids");
  // every data-i18n key exists in both locales
  return import("../i18n.js").then(() => {
    const t = globalThis.ALWAKIL_I18N;
    const keys = [...html.matchAll(/data-i18n(?:-aria|-placeholder|-title)?="([^"]+)"/g)]
      .map((m) => m[1]);
    for (const k of new Set(keys)) {
      assert.ok(t.ar[k], `ar missing ${k}`);
      assert.ok(t.en[k], `en missing ${k}`);
    }
  });
});

test("i18n parity ar/en", async () => {
  await import("../i18n.js");
  const t = globalThis.ALWAKIL_I18N;
  assert.deepEqual(Object.keys(t.ar).sort(), Object.keys(t.en).sort());
  for (const lang of ["ar", "en"]) {
    for (const [k, v] of Object.entries(t[lang])) {
      assert.ok(typeof v === "string" && v.trim(), `${lang}.${k} empty`);
    }
  }
});

test("frontend contains no API keys / provider secrets", () => {
  for (const f of ["index.html", "app.js", "i18n.js", "sw.js", "manifest.webmanifest"]) {
    const src = read(f);
    assert.ok(!/GEMINI_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY/.test(src), f);
    assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(src), `${f} looks like a Google key`);
    assert.ok(!/sk-[0-9A-Za-z]{20,}/.test(src), `${f} looks like a secret key`);
  }
});

test("app.js foundation hooks present", () => {
  const app = read("app.js");
  for (const needle of [
    "alwakil_guest_v1", "beforeinstallprompt", "serviceWorker",
    "alwakil-export", "sanitiseImportedChats", "confirmClearAll",
    '"offline"', "unhandledrejection", "SKIP_WAITING",
  ]) assert.ok(app.includes(needle), `missing ${needle}`);
  // import must merge, not overwrite: collision regenerates id
  assert.match(app, /existingIds\.has\(c\.id\)/);
});

test("robots + sitemap + og image", () => {
  assert.match(read("robots.txt"), /Disallow: \/api\//);
  assert.match(read("sitemap.xml"), /alwakil\.pages\.dev/);
  const og = readFileSync(join(ROOT, "og-image.png"));
  assert.equal(og.readUInt32BE(16), 1200);
  assert.equal(og.readUInt32BE(20), 630);
  assert.ok(statSync(join(ROOT, "og-image.png")).size < 300_000);
});

test("accessibility hooks", () => {
  const html = read("index.html");
  const css = read("styles.css");
  assert.match(html, /skip-link/);
  assert.match(html, /aria-live/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /\[hidden\]\{display:none!important\}/);
  assert.match(css, /forced-colors/);
});

test("redesign: stop is icon-only, fonts + CSP aligned", () => {
  const html = read("index.html");
  const css = read("styles.css");
  const h = read("_headers");
  // Stop generating: small square glyph, no visible text label
  const stop = html.match(/<button[^>]*id="stopBtn"[\s\S]*?<\/button>/)[0];
  assert.match(stop, /stop-glyph/);
  assert.match(stop, /data-i18n-aria="stop"/);
  assert.ok(!/data-i18n="stop"/.test(stop), "stop must not render text");
  assert.match(css, /\.stop-glyph\{[^}]*width:13px/);
  // Google Fonts loaded + allowed by CSP, scripts still self-only
  assert.match(html, /fonts\.googleapis\.com\/css2\?family=IBM\+Plex\+Sans\+Arabic/);
  assert.match(html, /family=Inter/);
  assert.match(h, /style-src[^;]*https:\/\/fonts\.googleapis\.com/);
  assert.match(h, /font-src 'self' https:\/\/fonts\.gstatic\.com/);
  assert.ok(!/script-src[^;]*https:/.test(h));
  // Modern message/composer hooks
  for (const cls of [".suggestion-icon", ".typing-dots", ".composer:focus-within"]) {
    assert.ok(css.includes(cls), `missing ${cls}`);
  }
  // Assistant messages are plain text: no avatar, name label, or streaming cursor
  for (const gone of [".msg-avatar", ".msg-head", ".msg-role", ".stream-cursor", ".typing-label"]) {
    assert.ok(!css.includes(gone), `obsolete ${gone} still in css`);
  }
});

test("fixed app shell: page never scrolls, only messages do", () => {
  const css = read("styles.css");
  const app = read("app.js");
  const html = read("index.html");
  assert.match(css, /html,body\{[^}]*overflow:hidden/);
  assert.match(css, /\.app\{position:fixed;[^}]*height:var\(--app-h\)/);
  assert.match(css, /\.main\{[^}]*min-height:0/);
  assert.match(css, /\.chat-scroll\{[^}]*min-height:0;[^}]*overflow-y:auto/);
  assert.match(css, /\.composer-wrap\{flex:none/);
  assert.match(css, /\.empty-state\{[^}]*margin:auto/);
  assert.ok(!/padding:9vh|11vh|6vh/.test(css), "vh empty-state padding caused extra scroll");
  // keyboard-safe viewport tracking + Android resize behaviour
  assert.match(app, /visualViewport/);
  assert.match(app, /--app-h/);
  assert.match(html, /interactive-widget=resizes-content/);
  // responsive tiers: desktop, tablet/iPad, phone, small phone, short landscape
  for (const q of ["min-width:1280px", "min-width:900px", "min-width:640px) and (max-width:899px",
                   "max-width:639px", "max-width:400px", "max-height:520px"]) {
    assert.ok(css.includes(q), `missing breakpoint ${q}`);
  }
  // lighter, simpler text
  assert.match(css, /\.msg-body\{[^}]*font-weight:400/);
  assert.match(css, /--content-w:720px/);
});

test("pure black dark theme, grey user bubble, bigger text, typewriter", () => {
  const css = read("styles.css");
  assert.match(css, /--bg:#000000; --bg-soft:#000000; --surface:#000000/);
  assert.match(css, /--user-bubble:#2a2a2a/);
  assert.match(css, /--glow:none/);
  assert.match(css, /\.msg-body\{[^}]*font-size:17\.5px/);
  assert.match(css, /\.msg-body\{font-size:17px\}/); /* small phones */
  const app = read("app.js");
  assert.match(app, /function pushDelta/);
  assert.match(app, /prefers-reduced-motion: reduce/);
  assert.match(app, /activeStreamStop/);
  assert.ok(!/stream-cursor/.test(app + css), "no flashing cursor");
  assert.equal(JSON.parse(read("manifest.webmanifest")).theme_color, "#000000");
});
