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
    const p = icon.src.replace(/^\//, "").split("?")[0]; // strip ?v= cache-bust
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
    "/icons/*",
  ]) assert.ok(h.includes(needle), `missing ${needle}`);
  // CSP must not allow arbitrary script origins: the only external
  // script origin is Cloudflare Turnstile (loaded only when configured).
  const scriptSrc = h.match(/script-src([^;]*)/)[1];
  assert.ok(!/https:/.test(scriptSrc.replace(" https://challenges.cloudflare.com", "")), scriptSrc);
  assert.match(h, /frame-src https:\/\/challenges\.cloudflare\.com;/);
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
  assert.match(app, /seen\.has\(key\)/); // import merges into main, deduped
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
  assert.ok(!/script-src[^;]*https:(?!\/\/challenges\.cloudflare\.com[ ;])/.test(h));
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

test("layered grey, grey bubble, English sans/Arabic serif, fading typewriter", () => {
  const css = read("styles.css");
  assert.match(css, /--bg:#000000; --bg-soft:#111111; --surface:#111111/);
  assert.match(css, /--user-bubble:#242424/); /* layered grey */
  assert.match(css, /--user-bubble:#e8e8e8/);
  assert.match(css, /--glow:none/);
  assert.match(css, /\.msg-body\{[^}]*font-family:var\(--font\);[^}]*font-size:19\.5px/);
  assert.match(css, /\.msg-body:dir\(rtl\)\{font-family:var\(--font-display\);font-size:20\.5px/);
  const app = read("app.js");
  assert.match(app, /function pushDelta/);
  assert.match(app, /prefers-reduced-motion: reduce/);
  assert.match(app, /activeStreamStop/);
  assert.ok(!/stream-cursor/.test(app + css), "no flashing cursor");
  assert.equal(JSON.parse(read("manifest.webmanifest")).theme_color, "#000000");
});

test("bottom nav icon-only Goals|Chat|Ideas mirrored + pill composer dictation, no green frame", () => {
  const html = read("index.html");
  const css = read("styles.css");
  const app = read("app.js");
  // nav below composer in DOM, one current, placeholders hidden
  assert.ok(html.indexOf('id="composerWrap"') < html.indexOf('id="bottomNav"'));
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  for (const id of ["ideasView", "goalsView"]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*hidden`));
  }
  for (const v of ["chat", "ideas", "goals"]) {
    assert.ok(html.includes(`data-view-target="${v}"`), `missing nav ${v}`);
    assert.ok(html.includes(`data-view-panel="${v}"`), `missing panel ${v}`);
  }
  assert.match(css, /\.bottom-nav\{flex:none/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(app, /function setView\(view\)/);
  assert.match(app, /function syncViewChrome\(\)/);
  assert.ok((app.match(/setView\("chat"\)/g) || []).length >= 2);
  // composer dark grey fill, neutral focus, no green accent in composer rules
  assert.match(css, /--composer-bg:#1a1a1a/);
  assert.match(css, /\.composer\{[^}]*background:color-mix\(in srgb,var\(--composer-bg\)/);
  const composerCss = css.slice(css.indexOf(".composer{"), css.indexOf(".notice{"));
  assert.ok(!/var\(--accent/.test(composerCss), "green accent leaked into composer");
  // display serif for greeting/headings, body sans stacks retained
  assert.match(html, /family=Noto\+Naskh\+Arabic/);
  assert.match(html, /family=Source\+Serif\+4/);
  assert.match(css, /--font-display:"Source Serif 4","Noto Naskh Arabic"/);
  assert.match(read("sw.js"), /alwakil-shell-v49/);
  // icon-only nav: DOM Goals,Chat,Ideas inherits document direction,
  // so Arabic = Goals-right/Chat-center/Ideas-left and English mirrors
  // to Goals-left/Chat-center/Ideas-right
  const navStart = html.indexOf('id="bottomNav"');
  const navHtml = html.slice(navStart, html.indexOf("</nav>", navStart));
  assert.deepEqual([...navHtml.matchAll(/data-view-target="(\w+)"/g)].map((m) => m[1]),
    ["goals", "chat", "ideas"]);
  assert.ok(!/\.bottom-nav-inner\{[^}]*direction:/.test(css), "nav must inherit dir, not pin it");
  assert.ok(!/data-i18n="nav(Chat|Ideas|Goals)"/.test(navHtml), "nav labels must be icon-only");
  for (const k of ["navChat", "navIdeas", "navGoals"]) {
    assert.ok(navHtml.includes(`data-i18n-aria="${k}"`), `nav aria ${k}`);
  }
  const navCss = css.slice(css.indexOf(".bottom-nav{"), css.indexOf(".bottom-nav-inner"));
  assert.ok(!/border-top:1px/.test(navCss), "no divider above bottom nav");
  // Muse-first floating tab bar: quiet active pill, no glow/dot
  assert.match(css, /\.bottom-nav-inner\{[^}]*border-radius:999px/);
  assert.match(css, /\.bottom-nav-item\.is-active\{background:var\(--surface-3\)\}/);
  // composer: exactly + / mic / send (mic beside send, + opposite), no waveform
  for (const gone of ["voiceBtn", "voice-btn", "nav-dot", "is-generating"]) {
    assert.ok(!(html + css + app).includes(gone), `obsolete ${gone} still present`);
  }
  assert.ok(!navHtml.includes("is-unread"), "no unread dot on bottom nav");
  assert.ok(!/\.bottom-nav-item\.is-active::after/.test(css), "no active nav dot");
  const order = ["attachBtn", "composerInput", "micBtn", "stopBtn", "sendBtn"].map((id) => html.indexOf(`id="${id}"`));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), "composer order + input mic send");
  assert.match(css, /\.composer\{[^}]*border-radius:999px/);
  assert.match(css, /\.composer\{[^}]*padding:5px 6px/); /* slimmer vertically */
  assert.match(css, /\.attach-btn\{width:44px;height:44px/);
  assert.match(css, /\.bottom-nav-item\.is-active svg\{[^}]*drop-shadow\(0 0 3px[^}]*drop-shadow\(0 0 22px/);
  // streaming fade tail: word-boundary chunks, negative delay, opacity only
  assert.match(css, /\.stream-fade\{animation:stream-fade-in \.45s/);
  assert.match(app, /function updateFadeLedger/);
  assert.match(app, /animationDelay = \(-\(now - seg\.born\)\)/);
  assert.match(app, /SpeechRecognition \|\| window\.webkitSpeechRecognition/);
  assert.match(app, /ar-SA/); assert.match(app, /en-US/);
  assert.match(app, /dictateUnsupported/); assert.match(app, /dictateDenied/);
  assert.match(read("_headers"), /microphone=\(self\)/);
  const i18n = read("i18n.js");
  for (const k of ["dictate", "dictateStop", "dictateUnsupported", "dictateDenied", "dictateError", "dictateListening"]) {
    assert.equal((i18n.match(new RegExp(k + ":", "g")) || []).length, 2, `i18n ${k} ar+en`);
  }
  assert.match(i18n, /composerPlaceholder: "اسأل فطين"/);
  assert.match(i18n, /composerPlaceholder: "Ask Fteen"/);
});

test("all id references resolve", () => {
  const html = read("index.html");
  const app = read("app.js");
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  const refs = [
    ...html.matchAll(/aria-(?:labelledby|controls)="([^"]+)"/g),
    ...html.matchAll(/ for="([^"]+)"/g),
    ...html.matchAll(/data-open-panel="([^"]+)"/g),
  ];
  for (const m of refs) {
    for (const ref of m[1].split(/\s+/)) assert.ok(ids.has(ref), `dangling ref ${ref}`);
  }
  const elsBlock = app.match(/\[("[\s\S]*?")\]\.forEach/)[1];
  for (const m of elsBlock.matchAll(/"([A-Za-z0-9]+)"/g)) {
    assert.ok(ids.has(m[1]), `els id missing in html: ${m[1]}`);
  }
});

test("neutral monochrome, alignment, markdown tables", async () => {
  const css = read("styles.css"), app = read("app.js"), html = read("index.html");
  assert.ok(!/35c49e|25a583|09634c|53,196,158|11,122,94/.test(css), "no green accent");
  assert.match(css, /\.md blockquote\{[^}]*background:var\(--md-soft\)/);
  assert.match(css, /\.msg-user \.msg-body\{[^}]*margin-left:auto/); // Muse: user bubble physical right both languages
  assert.match(css, /\.msg-assistant \.msg-body\{[^}]*margin-inline:0/); // assistant full-width reading-start
  assert.match(css, /\.md-table-wrap\{overflow-x:auto/);
  assert.match(app, /md-table-wrap/);
  assert.ok(!html.includes('id="topNewChatBtn"'), "no new-chat button");
  assert.ok(html.indexOf('id="langToggle"') < html.indexOf('class="main"'), "lang toggle in sidebar, not topbar");
  // full mirroring: sidebar/composer inherit dir, no physical message pins
  assert.match(css, /\.sidebar\{[^}]*inset-inline-start:0/);
  assert.match(css, /html\[dir="ltr"\] \.sidebar:not\(\.open\)\{transform:translateX\(-105%\)\}/);
  assert.ok(!/\.composer\{[^}]*direction:/.test(css), "composer inherits dir");
  assert.match(css, /body\.keyboard-open \.bottom-nav\{display:none\}/);
  assert.match(css, /--safe-top:env\(safe-area-inset-top/);
  assert.match(css, /@media\(display-mode:standalone\)/);
  assert.match(app, /document\.documentElement\.dir === "rtl"/);
  assert.ok(!/visual order is pinned/.test(app), "nav arrows must be dir-aware");
});

test("scroll pin/preserve + keyboard never reopens after reply", () => {
  const app = read("app.js");
  const css = read("styles.css");
  // stick-to-bottom state with hysteresis + stale-pin cancellation
  assert.match(app, /var stickToBottom = true/);
  assert.match(app, /dist > 160\) stickToBottom = false/);
  assert.match(app, /dist < 80\) stickToBottom = true/);
  assert.match(app, /seq !== scrollIntentSeq/);
  assert.match(css, /\.chat-scroll\{[^}]*overflow-anchor:none/);
  // bottom on load, conversation open, send, view return, re-entry
  assert.match(app, /if \(activeChat\(\)\) scrollToBottom\(\);/);
  assert.match(app, /renderMessages\(\{ scroll: "bottom" \}\)/);
  assert.ok((app.match(/renderMessages\(\{ scroll: "bottom" \}\)/g) || []).length >= 2);
  assert.match(app, /addEventListener\("pageshow"/);
  assert.match(app, /document\.fonts\.ready/);
  // renderMessages preserves scrolled-up position by default
  assert.match(app, /function renderMessages\(opts\)/);
  assert.match(app, /pendingChatScroll/);
  // streaming follows only while pinned, never writes hidden scroller
  assert.match(app, /if \(stickToBottom && currentView === "chat"\)/);
  // keyboard: no refocus at stream finish, modality-aware focus rescue
  assert.ok(!/scrollToBottom\(\); els\.composerInput\.focus\(\)/.test(app),
    "finish handler must not refocus composer");
  assert.match(app, /keyboardModality \|\| finePointer\(\)/);
  assert.match(app, /ae\.blur\(\)/);
  assert.ok(!/chatWasNearBottom/.test(app), "stale near-bottom state removed");
});

test("Fteen brand + FTUE honest auth", () => {
  const html = read("index.html"), i18n = read("i18n.js"), app = read("app.js");
  assert.match(html, /فطين/); assert.match(html, /Fteen/);
  assert.doesNotMatch(html, /الوكيل/);
  assert.doesNotMatch(html + i18n + read("manifest.webmanifest") +
    read("privacy.html") + read("terms.html"), /\bFATEEN\b|Fateen|Alwakil/);
  assert.match(read("manifest.webmanifest"), /"name": "فطين — Fteen"/);
  assert.match(html, /data-ftue-screen="welcome"/);
  assert.ok(!html.includes('data-ftue-screen="discover"'));
  assert.match(html, /data-ftue-screen="auth"/);
  assert.match(html, /data-ftue-screen="personal"/);
  assert.match(i18n, /ماذا ننجز اليوم؟/);
  assert.match(i18n, /اسأل فطين/);
  assert.match(app, /onboardingDone/);
  assert.match(app, /alwakil_prefs_v1/);
});

test("minimal landing: first-time always, returning direct, preview/replay/logout/clear", () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js"), i18n = read("i18n.js");
  for (const id of ["landingDiscover","landingCompare","ftueStartBtn","landingStart","landingPrivacyBtn","landingTermsBtn","replayIntroBtn"])
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  for (const gone of ["landingFaq","landing-grid"])
    assert.ok(!html.includes(gone) && !css.includes(gone), `clutter remains ${gone}`);
  assert.ok(!html.includes("landing-hero-mark") && !css.includes("landing-hero-mark"), "no duplicate center F"); assert.ok(html.includes('<span class="ftue-brand"><img class="brand-mark" src="/icons/icon-192.png?v=23"'), "header logo"); assert.match(css, /\.ftue-brand strong\{font-size:29px/, "فطين big beside logo"); assert.ok(!html.includes('landing-eyebrow-dot'), "no duplicate فطين below header");
  assert.equal((html.match(/character\.png/g) || []).length, 1, "character only in introduction"); assert.ok(!html.includes("empty-character") && !css.includes("empty-character"), "no repeated character"); assert.ok(!html.includes("character.jpg"));
  for (const txt of ["وكيلك الذكي","أهلاً بك.","ماذا ننجز اليوم؟","فكّر، استكشف، خطّط، وأنجز. فطين هنا ليساعدك على تحويل أفكارك إلى واقع.","ابدأ مع فطين","المتابعة كضيف · لا يتطلب إنشاء حساب"])
    assert.ok(html.includes(txt) && i18n.includes(txt), `welcome copy ${txt}`);
  assert.ok(html.indexOf("landing-eyebrow") < html.indexOf("landing-hello") && html.indexOf("landing-hello") < html.indexOf("landing-question") && html.indexOf("landing-question") < html.indexOf("landing-desc") && html.indexOf("landing-desc") < html.indexOf('id="landingGuestBtn"') && html.indexOf('id="landingGuestBtn"') < html.indexOf("landing-guest-note"), "welcome hierarchy order");
  assert.match(css, /\.landing-question\{display:block;font-size:clamp\(42px/); assert.match(css, /--earth:#c9a37e/); assert.match(css, /--earth:#8a5f3c/);
  assert.match(html, /<details class="landing-login">/); assert.ok(html.indexOf('id="landingGuestBtn"') < html.indexOf("landing-login") && html.indexOf("landing-login") < html.indexOf('id="landingGoogleBtn"'), "inactive login demoted below guest CTA");
  assert.ok(!/\.landing-section\{[^}]*border-top/.test(css), "no divider lines");
  assert.match(css, /\.ftue-top\{position:sticky/);
  assert.match(css, /\.ftue\{[^}]*overflow-y:auto/);
  assert.match(i18n, /أهلاً بك\./); assert.match(i18n, /replayIntroBtn/);
  assert.match(app, /if \(welcomePreview \|\| !prefs\.onboardingDone\) showFtue\("welcome"\)/);
  assert.ok(!/!prefs\.onboardingDone && !chats\.length/.test(app), "chats must not skip landing");
  assert.match(app, /bootParams\.get\("welcome"\) === "1"/);
  assert.match(app, /replayIntroBtn[\s\S]*showFtue\("welcome"\)/);
  assert.match(app, /ftueReturnBtn\) els\.ftueReturnBtn\.hidden = !prefs\.onboardingDone/);
  assert.match(app, /logoutGuestBtn[\s\S]*prefs\.onboardingDone = false[\s\S]*showFtue\("welcome"\)/);
  assert.match(app, /\[CHATS_KEY, USAGE_KEY, PREFS_KEY, GUEST_KEY, TASKS_KEY, MEMORY_TOMBSTONES_KEY, "alwakil_server_tasks_v1"\][\s\S]*localStorage\.removeItem[\s\S]*window\.location\.reload\(\)/);
  assert.match(app, /on\("ftueStartBtn", finishFtue\)/); assert.match(app, /on\("landingGuestBtn", finishFtue\)/, "guest CTA straight to chat");
  const themeInit = read("theme-init.js");
  assert.match(themeInit, /ftue-pending/);
  assert.match(css, /html\.ftue-pending #ftue\{display:block!important\}/);
  assert.match(app, /ftueDiscoverBtn[\s\S]*scrollLandingTo\("landingDiscover"\)/);
  assert.ok(html.indexOf('id="landingGuestBtn"') < html.indexOf('id="ftueDiscoverBtn"') && html.indexOf('id="ftueDiscoverBtn"') < html.indexOf('id="landingDiscover"'), "discover below sign-in");
  assert.ok(!html.includes("landingRotator") && !app.includes("landingRotate") && !css.includes("landing-rotator"), "rotator removed");
  assert.ok(!/@keyframes character-sway\{[^}]*translateY/.test(css), "grounded sway, no floating");
  assert.match(i18n, /وكيل وسكرتير ذكي/); assert.match(i18n, /agent and smart secretary/);
});

test("black/white earthy welcome, demoted honest sign-in, simple difference", () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js"), i18n = read("i18n.js");
  assert.match(css, /--bg:#000000; --bg-soft:#111111; --surface:#111111; --surface-2:#1a1a1a;\s+--surface-3:#242424; --border:#2a2a2a/);
  assert.match(css, /--user-bubble:#242424/);
  assert.match(css, /\.landing-visual\{/); assert.match(css, /\.landing-band-a\{/); assert.match(css, /\.landing-visual\{[^}]*background:var\(--earth-soft\)/);
  assert.ok(html.indexOf('id="landingGuestBtn"') < html.indexOf('id="landingDiscover"'), "sign-in in first screen");
  assert.ok(html.indexOf('id="landingCompare"') > html.indexOf('id="landingDiscover"'));
  for (const id of ["landingGuestBtn","landingGoogleBtn","landingAuthForm","landingEmailInput","landingPassword","landingAuthStatus","ftueGoogleBtn","ftueEmailInput","ftuePassword","ftueAuthStatus"])
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  assert.equal((html.match(/type="password"/g) || []).length, 3); /* 2 auth + owner health token */
  assert.equal((html.match(/type="email"/g) || []).length, 2);
  assert.ok(!/<input id="(ftue|landing)(EmailInput|Password)"[^>]*\bname=/.test(html), "auth inputs must have no name"); assert.match(i18n,/landingQuestion: "What shall we get done today\?"/); assert.match(app,/prefers-reduced-motion/); assert.ok(!i18n.includes("بالعربية أولاً؛ اليوم")); assert.ok(!i18n.includes("is Arabic-first; today"));
  assert.match(app, /function clearAuthFields/);
  assert.match(app, /e\.preventDefault\(\); showAuthSoon/);
  assert.match(i18n, /landingCompareTitle: "الفرق"/); assert.ok(!i18n.includes("خطوة بخطوة") && !i18n.includes("هدفك القادم") && !i18n.includes("دون تعقيد"), "no cliché filler");
  assert.match(i18n, /landingCompareTitle: "The difference"/);
  assert.match(i18n, /ما هو فطين؟/);
  assert.ok(existsSync(join(ROOT, "character.png")));
  assert.ok(read("generate-icons.py").includes("'character.png'"));
  assert.match(read("sw.js"), /alwakil-shell-v49/);
  assert.match(read("sw.js"), /character\.png/);
  assert.match(css, /@keyframes character-sway/); assert.match(css, /\.landing-character\{width:104px\}/, "compact mobile character, CTA without scroll");
});

test("black-on-white F logo everywhere, capabilities deleted, smart banner", () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js"), i18n = read("i18n.js");
  for (const gone of ["landingCapsTitle","landingCap1Title","landing-cards","landing-card","ماذا يستطيع فطين أن يفعل؟"])
    assert.ok(!html.includes(gone) && !css.includes(gone) && !i18n.includes(gone), `capabilities remains ${gone}`);
  assert.ok(html.includes('id="landingDiscover" aria-labelledby="landingAgentTitle"'), "discover -> agent section");
  assert.ok(html.indexOf('id="landingDiscover"') < html.indexOf('id="landingCompare"'), "agent before comparison");
  // logo in smart banner + header + sidebar, no text F mark, white icon bg
  assert.equal((html.match(/src="\/icons\/icon-192\.png\?v=23"/g) || []).length, 3, "logo banner/header/sidebar");
  assert.ok(!html.includes('class="brand-mark" aria-hidden="true">F<'), "old text F mark gone");
  assert.match(css, /\.brand-mark\{display:block;width:42px;height:42px;border-radius:12px;object-fit:cover;background:#fff;/);
  // dropdown replaced by Muse-style smart banner at very top
  for (const gone of ["downloadBtn\"","downloadPanel","download-menu","downloadApp"])
    assert.ok(!html.includes(gone) && !app.includes(gone) && !css.includes(gone), `dropdown remains ${gone}`);
  for (const id of ["smartBanner","smartBannerClose","smartBannerSub","smartBannerBtn","smartBannerHelp"])
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  assert.ok(html.indexOf('id="smartBanner"') < html.indexOf('id="landingGuestBtn"'), "banner at top");
  assert.match(html, /class="smart-banner-btn" id="smartBannerBtn" data-i18n="downloadBtnLabel" aria-expanded="false" aria-controls="smartBannerHelp">تنزيل</);
  assert.match(app, /beforeinstallprompt/); assert.match(app, /function promptInstall/);
  assert.match(app, /smartBannerBtn[\s\S]*promptInstall\(\)/);
  assert.match(app, /installBannerDismissed/); assert.match(app, /function installDevice/);
  assert.match(app, /renderSmartBanner\(standalone\)/);
  for (const txt of ["تنزيل","Download","downloadSubAndroid","downloadSubIos","downloadSubDesktop","downloadAndroid","downloadIos","downloadDesktop"])
    assert.ok(i18n.includes(txt), `banner i18n ${txt}`);
  assert.ok(!i18n.includes("Play Store") && !html.includes("Play Store"), "no fake store claim");
  const gen = read("generate-icons.py");
  for (const f of ["icons/icon-192.png","icons/icon-512.png","icons/icon-maskable-512.png","icons/apple-touch-icon.png","icons/favicon-16.png","icons/favicon-32.png","og-image.png"])
    assert.ok(gen.includes(`'${f}'`), `embedded ${f}`);
});

test("icon cache-bust v23 icons, SW v37: every reference versioned, old caches purged", () => {
  const html = read("index.html"), sw = read("sw.js"), headers = read("_headers");
  const manifest = read("manifest.webmanifest");
  for (const src of [html, sw, manifest]) {
    assert.ok(!/icons\/[a-z0-9-]+\.png(?!\?v=23)/.test(src), "unversioned icon ref");
    assert.ok(!/og-image\.png(?!\?v=23)/.test(src), "unversioned og ref");
  }
  assert.equal((html.match(/icon-192\.png\?v=23/g) || []).length, 3, "banner/header/sidebar bust");
  for (const needle of ["favicon-32.png?v=23", "favicon-16.png?v=23", "apple-touch-icon.png?v=23", "manifest.webmanifest?v=23"])
    assert.ok(html.includes(needle), `index ${needle}`);
  const m = JSON.parse(manifest);
  for (const icon of [...m.icons, ...m.shortcuts[0].icons])
    assert.ok(icon.src.endsWith("?v=23"), `manifest icon ${icon.src}`);
  assert.match(sw, /alwakil-shell-v49/);
  assert.ok(!sw.includes("alwakil-shell-v23"), "old SW version gone");
  for (const needle of ["/icons/icon-192.png?v=23", "/icons/icon-512.png?v=23", "/icons/icon-maskable-512.png?v=23", "/icons/apple-touch-icon.png?v=23", "/icons/favicon-32.png?v=23", "/icons/favicon-16.png?v=23"])
    assert.ok(sw.includes(needle), `shell ${needle}`);
  assert.match(sw, /caches\.delete\(key\)/);
  assert.match(sw, /key !== VERSION/);
  assert.ok(!/caches\.match\(req, \{ ignoreSearch/.test(sw), "asset match must be exact");
  assert.match(sw, /cache: "reload"/);
  assert.ok(!headers.includes("604800"), "no week icon cache");
  assert.match(headers, /\/icons\/\*\n {2}Cache-Control: no-cache/);
  assert.match(headers, /\/og-image\.png\n {2}Cache-Control: no-cache/);
  assert.match(headers, /\/manifest\.webmanifest\n {2}Cache-Control: no-cache/);
});

test("one main chat only + companion name onboarding + memory + thinking + composer 80%", () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js"), i18n = read("i18n.js");
  const sidebar = html.slice(html.indexOf('<aside class="sidebar"'), html.indexOf('class="scrim"'));
  const order = ['id="brandHome"', 'data-i18n="sidebarMain"', 'data-i18n="mainChat"',
    'data-i18n="sidebarTools"', 'data-i18n="library"', 'data-i18n="connectors"',
] ;
  for (let i = 1; i < order.length; i++)
    assert.ok(sidebar.indexOf(order[i - 1]) < sidebar.indexOf(order[i]), `sidebar order ${order[i]}`);
  for (const v of ["chat", "ideas", "goals", "library", "connectors", "schedules"])
    assert.ok(sidebar.includes(`data-view-target="${v}"`), `sidebar nav ${v}`);
  for (const panel of ["settingsPanel", "profilePanel", "tasksPanel", "searchPanel"])
    assert.ok(sidebar.includes(`data-open-panel="${panel}"`), `opener ${panel}`);
  for (const id of ["sidebarAvatar", "sidebarProfileName", "usageMini", "sidebarPin"])
    assert.ok(sidebar.includes(`id="${id}"`), `kept ${id}`);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  /* no new-chat / history creation anywhere */
  for (const gone of ["newChatBtn", "topNewChatBtn", "historyList", "historySearch", "historyEmpty"])
    assert.ok(!html.includes(`id="${gone}"`), `removed ${gone}`);
  assert.ok(!/function newChat/.test(app), "no newChat()");
  /* deterministic migration into single main thread, persisted */
  assert.match(app, /MAIN_CHAT_ID = "main"/);
  assert.match(app, /migrateToMainChat/);
  assert.match(app, /a\.createdAt - b\.createdAt/);
  assert.match(app, /saveJSON\(CHATS_KEY, chats\); \/\* persist one-main-chat migration/);
  assert.match(app, /chats = \[\{ id: MAIN_CHAT_ID/);
  /* personalities deleted: only فطين brand + chosen companion name */
  for (const gone of ["personaList","personaSelect","personaRafiq","personaHakim","personaMarah","حكيم","مَرَح"])
    assert.ok(!app.includes(gone) && !html.includes(gone) && !i18n.includes(gone), `personality gone ${gone}`);
  assert.match(app, /COMPANION_NAME_OPTIONS/);
  for (const n of ["مارس","لاري","جالي"]) assert.ok(app.includes(n), `companion option ${n}`);
  assert.match(app, /introAskName/); assert.ok(i18n.includes("إيش تحب نناديك؟"));
  assert.match(app, /chatIntroNeeded/);
  assert.match(app, /prefs\.onboardingDone \|\| chats\[0\]\.messages\.length/);
  assert.ok(html.includes('id="chatIntro"') && html.includes('id="companionSelect"'));
  assert.match(app, /prefs\.companionName/);
  /* real-agent foundation honest: free search/fetch/file tools are
     enabled (kill-switch env vars), browser/code/execute/order stay
     disabled, approval gate refuses side effects */
  const tools = read("functions/_tools/search.js");
  assert.match(tools, /isConfigured: \(env\) => env\?\.ALWAKIL_WEB_SEARCH !== "false"/);
  assert.match(read("functions/_tools/fetch-page.js"), /ALWAKIL_FETCH_PAGE !== "false"/);
  assert.match(read("functions/_tools/create-file.js"), /ALWAKIL_CREATE_FILE !== "false"/);
  assert.match(read("functions/_tools/disabled.js"), /isConfigured: \(\) => false/);
  assert.match(read("functions/_tools/approval.js"), /needs_approval/);
  assert.ok(read("functions/api/chat.js").includes("agentCapabilityNote"));
  /* memory: extraction, transparent edit/delete/add, injected context */
  assert.match(app, /function extractMemories/);
  assert.match(app, /extractMemories\(text\)/);
  assert.match(app, /What you remember about the user/);
  for (const id of ["memoryList", "memoryAddInput", "memoryAddBtn"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(app, /prefs\.memories = prefs\.memories\.filter/);
  /* thinking status: character + companion name + phases */
  assert.match(app, /thinking-head/);
  assert.match(app, /statusThinking.*statusAnalyzing|statusAnalyzing.*statusThinking/s);
  assert.match(app, /statusWriting/);
  assert.match(css, /\.thinking-head img\{/);
  /* composer shrunk another 5% to 80%, centered */
  assert.match(css, /\.composer-inner\{width:80%;max-width:calc\(var\(--content-w\)\*\.80\);margin:0 auto\}/);
  assert.match(css, /\.sidebar-bottombar\{display:grid;grid-template-columns:48px minmax\(0,1fr\)/);
  for (const k of ["sidebarMain", "sidebarTools", "mainChat", "library", "connectors", "companionNameTitle",
    "introAskName", "introChooseTitle", "memoriesTitle", "statusThinking", "statusAnalyzing", "statusWriting"])
    assert.ok(i18n.includes(k + ":"), `i18n ${k}`);
  assert.match(read("sw.js"), /alwakil-shell-v49/);
});

test("agent task visibility: SSE task/artifact, card, cancel, downloads, history", async () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js");
  // contract dispatch: task + artifact interleave with text, JSON fallback too
  assert.match(app, /function dispatchAgentEvents\(data, handlers\)/);
  assert.match(app, /data\.task && handlers\.onTask/);
  assert.match(app, /data\.artifact && handlers\.onArtifact/);
  // raw backend events accumulated client-side too; backend artifact
  // filename/mimeType aliases accepted so downloads keep name/type;
  // a task-event error (fallback) must not kill the text stream
  assert.match(app, /function accumulateRawTaskEvent\(data, handlers\)/);
  assert.match(app, /data\.type === "task" && data\.event/);
  assert.match(app, /raw\.name \|\| raw\.filename/);
  assert.match(app, /parsed\.type !== "task"/);
  // server translates orchestrator events to the frontend snapshot
  const chat = read("functions/api/chat.js");
  assert.match(chat, /function createTaskEventTranslator\(\)/);
  assert.match(chat, /function toFrontendArtifact\(artifact\)/);
  assert.match(chat, /if \(state\.seenTool\) payload\.task = snapshot\(\)/);
  assert.match(app, /readStream\(res\.body\.getReader\(\), onDelta, handlers\)/);
  assert.match(app, /\{ onTask: onTaskEvent,\s*onArtifact: onArtifactEvent, onBackgroundTask: onBackgroundTask \}/);
  assert.match(app, /if \(delta\) onDelta\(delta\)/); // text chunks unchanged
  // ordinary chat stays simple: card only when a task exists
  assert.match(app, /if \(msg\.role === "assistant" && msg\.task\) \{\s+wrap\.appendChild\(buildTaskCard/);
  assert.match(app, /msg\.status === "streaming" && !msg\.content && !msg\.task/);
  // card: planning/current step/tool/steps completed-pending-error + cancel via existing stop
  for (const needle of ["buildTaskCard", "taskCurrentStepLabel", "task-progress-line", "task-progress-track",
    "task-cancel-btn", "stopGeneration", "els.stopBtn.addEventListener(\"click\", stopGeneration)",
    "isTerminalTask", "finalizeTask(\"cancelled\")", "finalizeTask(\"completed\")", "finalizeTask(\"error\""])
    assert.ok(app.includes(needle), `missing ${needle}`);
  for (const cls of [".task-card{", ".task-step.is-running", ".task-step-icon.is-completed",
    ".task-step-icon.is-error", ".task-cancel-btn{", ".task-artifact-btn{", ".task-history-item{"])
    assert.ok(css.includes(cls), `missing css ${cls}`);
  assert.match(css, /\.task-card\{[^}]*margin-inline-start:auto/); // assistant side, logical
  // artifacts download via Blob, sanitised name/mime, oversized not persisted
  assert.match(app, /URL\.createObjectURL\(new Blob\(parts/);
  assert.match(app, /a\.download = artifact\.name/);
  assert.match(app, /function sanitizeArtifactName/);
  assert.match(app, /MAX_ARTIFACT_PERSIST_CHARS/);
  assert.match(app, /contentOmitted/);
  // server strings never reach innerHTML in the card builders
  const cardSrc = app.slice(app.indexOf("function buildTaskCard"), app.indexOf("function updateStreamingTaskDom"));
  assert.ok(!/innerHTML\s*=\s*[^'"]/.test(cardSrc), "task card must use textContent for server strings");
  // history persisted + sidebar/settings/panel view & delete
  assert.match(app, /TASKS_KEY = "alwakil_tasks_v1"/);
  assert.match(app, /function upsertTaskHistory/);
  assert.match(app, /function renderTaskHistory/);
  assert.match(app, /function deleteTaskHistory/);
  assert.match(app, /MAX_TASK_HISTORY = 50/);
  for (const id of ["panelTaskList", "taskDetail", "tasksPanel"])
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  assert.ok(!html.includes('id="sidebarTaskList"'), "no clutter history in sidebar");
  assert.ok(!html.includes('id="settingsTaskList"'), "no duplicate history in settings");
  assert.match(app, /tasks: taskHistory/); // export carries history
  assert.match(read("sw.js"), /alwakil-shell-v49/);
  // i18n ar/en for every task string
  await import("../i18n.js");
  const t = globalThis.ALWAKIL_I18N;
  for (const k of ["taskTitle", "taskPlanning", "taskRunning", "taskCompleted", "taskError",
    "taskCancelled", "taskCurrentStep", "taskTool", "taskCancel", "artifactsTitle",
    "downloadArtifact", "taskHistory", "taskHistoryEmpty", "taskView", "taskDelete",
    "taskClearHistory", "confirmDeleteTask", "confirmClearTasks"])
    assert.ok(t.ar[k] && t.en[k], `i18n ${k}`);
});

test("browser usage dashboard: local history only, no worker secret", async () => {
  const html = read("index.html"), app = read("app.js"), css = read("styles.css");
  // Removed from Settings (clutter); derivation stays for task cards.
  assert.ok(!html.includes('id="browserUsageBox"'), "no usage dashboard clutter in settings");
  assert.ok(!html.includes('id="usageBox"'), "points live in subscription, not settings");
  // Derivation: browserUsage preferred, browser_* records inferred,
  // legacy step labels counted, rate limits + open/close sessions.
  for (const needle of [
    "function sanitizeBrowserUsage", "function sanitizeToolRecords",
    "function aggregateBrowserUsage", "function renderBrowserUsage",
    "task.browserUsage", "browser_open", "browser_close",
    "too_many_sessions", "action_limit", "statusCode === 429",
    "browserUsageEmpty", "hasActivity",
  ]) assert.ok(app.includes(needle), `missing ${needle}`);
  assert.match(app, /\/\^browser_\[a-z_\]\+\$\//);
  // Refresh on Settings open + whenever task history re-renders.
  assert.match(app, /id === "settingsPanel"\) \{ renderBrowserUsage\(\); loadServerMemories\(\); fetchBilling\(\); \} \/\* fresh on open \*\//);
  assert.match(app, /function renderTaskHistory\(\) \{\s*renderBrowserUsage\(\);/);
  // No secret / no worker fetch from the browser; session tokens and
  // tool args/summaries are never persisted by the sanitisers.
  assert.ok(!/BROWSER_(WORKER|RUNTIME)_(SECRET|TOKEN|KEY)/.test(app + html));
  assert.ok(!/fetch\([^)]*(browser|isolate|usage)/i.test(app), "no usage fetch");
  const sanitisers = app.slice(app.indexOf("function sanitizeBrowserUsage"),
    app.indexOf("function sanitizeArtifactName"));
  assert.ok(!/argsPreview|summary:/.test(sanitisers), "args/summary not persisted");
  assert.match(sanitisers, /never retain the tokens/);
  // RTL-safe grid (logical, auto-fit) + empty state styling.
  for (const cls of [".browser-usage-box{", ".browser-usage-grid{",
    ".browser-usage-stat dd{", ".browser-usage-empty{"])
    assert.ok(css.includes(cls), `missing ${cls}`);
  assert.match(css, /\.browser-usage-grid\{[^}]*auto-fit/);
  assert.ok(!/\.browser-usage[^}]*margin-(left|right)/.test(css), "logical props only");
  // i18n ar/en for every dashboard string (parity test covers equality).
  await import("../i18n.js");
  const tr = globalThis.ALWAKIL_I18N;
  for (const k of ["browserUsageTitle", "browserUsageDesc", "browserUsageEmpty",
    "browserUsageActiveSessions", "browserUsageTotalTime", "browserUsageSuccessful",
    "browserUsageFailed", "browserUsageRateLimit", "browserUsageWorkerNote"]) {
    assert.ok(tr.ar[k] && tr.en[k], `i18n ${k}`);
    assert.ok(k === "browserUsageTitle" || k === "browserUsageDesc" || k === "browserUsageWorkerNote" || app.includes(`"${k}"`), `${k} used or retired with settings clutter`);
  }
  assert.match(tr.en.browserUsageWorkerNote, /isolate.*not fetched.*secret/i);
  assert.match(read("sw.js"), /alwakil-shell-v49/);
});

test("V4 task center + memory sync + guestId in chat", async () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js");
  // task center lives in the existing tasksPanel: create form + server
  // list above the local history, which stays intact
  const panel = html.slice(html.indexOf('id="tasksPanel"'), html.indexOf('id="profilePanel"'));
  for (const id of ["bgTaskForm", "bgTaskInput", "bgTaskBtn", "serverTaskList",
    "serverTaskNote", "panelTaskList", "taskDetail"])
    assert.ok(panel.includes(`id="${id}"`), `tasksPanel ${id}`);
  assert.ok(panel.indexOf('id="bgTaskForm"') < panel.indexOf('id="serverTaskList"'));
  assert.ok(panel.indexOf('id="serverTaskList"') < panel.indexOf('id="panelTaskList"'),
    "server tasks above local history");
  assert.match(panel, /data-i18n="taskCenter"/);
  // server list fetch keyed by the existing guest identity + polling
  // while nonterminal even with the panel closed (V5)
  assert.match(app, /apiJsonRetry\("\/api\/tasks\?" \+ guestQuery\(\), \{\}, 3\)/);
  assert.match(app, /function guestQuery\(\) \{ return "guestId=" \+ encodeURIComponent\(guest\.id\); \}/);
  assert.match(app, /id === "tasksPanel"\) startServerTaskPolling\(\);/);
  assert.match(app, /else stopServerTaskPolling\(\);/);
  assert.match(app, /function closePanels\(keepFocus, viaPopstate\) \{\s*stopServerTaskPolling\(\);/);
  assert.match(app, /openPanelId === "tasksPanel" \|\| hasNonterminalServerTask\(\)\)\s*fetchServerTasks\(\);/);
  assert.match(app, /setInterval\(function \(\) \{[\s\S]*?\}, 5000\)/);
  // create + cancel/resume/approve actions, status-driven
  assert.match(app, /body: \{ guestId: guest\.id, prompt: prompt, lang: prefs\.lang,/);
  assert.match(app, /action: action, taskId: task\.id/);
  for (const a of ['"approve"', '"resume"', '"cancel"', '"pause"', '"clarify"'])
    assert.ok(app.includes(`actions.push(${a})`), `action ${a}`);
  // Actions mirror the backend state machine (core-ui taskActionsFor):
  // approve only from awaiting_approval — needsApproval alone would 409.
  assert.match(app, /CORE\.taskActionsFor\(task\)/);
  assert.match(app, /"paused" \|\| task\.status === "error" \|\| task\.status === "cancelled"/);
  // status/progress/result/artifacts rendered, server strings textContent
  for (const needle of ["sanitizeServerTask", "taskProgressPct", "server-task-result",
    "taskResult", "sanitizeServerArtifacts", "buildTaskCard(task, task.artifacts"])
    assert.ok(app.includes(needle), `missing ${needle}`);
  const srv = app.slice(app.indexOf("function buildServerTask"), app.indexOf("function renderServerTasks"));
  assert.ok(!/innerHTML\s*=\s*[^'"]/.test(srv), "server task strings via textContent only");
  // honest failure: last list kept + error note, no fake empty state
  assert.match(app, /serverTasksState = "error"; \/\* keep last known list \+ results \*\//);
  assert.match(app, /taskServerError/);
  // memory sync: load+merge, add/delete push, tombstone anti-resurrect,
  // honest local-only fallback, retry on reconnect
  assert.match(app, /apiJson\("\/api\/memories\?" \+ guestQuery\(\)\)/);
  assert.match(app, /function loadServerMemories\(\)/);
  assert.match(app, /deleted elsewhere/);
  assert.match(app, /body: \{ guestId: guest\.id, id: mem\.id, text: mem\.text \}/);
  assert.match(app, /method: "DELETE"/);
  assert.match(app, /MEMORY_TOMBSTONES_KEY = "alwakil_memory_tombstones_v1"/);
  assert.match(app, /syncMemoryDelete\(mem\.serverId\)/);
  assert.match(app, /setMemorySyncState\("local"\)/);
  assert.ok(html.includes('id="memorySyncNote"'), "sync note in settings");
  const online = app.slice(app.indexOf('addEventListener("online"'));
  assert.match(online.slice(0, 400), /loadServerMemories\(\)/);
  // guestId rides along in chat requests
  assert.match(app, /memory: memoryHint\(\),\s*guestId: guest\.id/);
  // styles: logical properties, existing identity tokens only
  for (const cls of [".bg-task-form{", ".server-task-list{", ".server-task-result{",
    ".server-task-actions{", ".sync-note{"])
    assert.ok(css.includes(cls), `missing css ${cls}`);
  assert.ok(!/\.server-task[^}]*margin-(left|right)/.test(css), "logical props only");
  // i18n ar/en for every new string (parity test covers equality)
  await import("../i18n.js");
  const tr = globalThis.ALWAKIL_I18N;
  for (const k of ["taskCenter", "taskCenterDesc", "taskCreatePlaceholder", "taskCreateBtn",
    "taskCreating", "serverTasksTitle", "taskServerLoading", "taskServerEmpty",
    "taskServerError", "taskCreateError", "taskActionError", "taskResult",
    "taskProgressLabel", "taskResume", "taskApprove", "taskPaused",
    "memorySyncing", "memorySynced", "memoryLocalOnly"])
    assert.ok(tr.ar[k] && tr.en[k], `i18n ${k}`);
  assert.match(tr.en.memoryLocalOnly, /this device only/i);
  assert.match(read("sw.js"), /alwakil-shell-v49/);
});

test("V5 main conversation central: background tasks inline", async () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js");
  // send payload carries the main conversation + idempotency key
  assert.match(app, /conversationId: MAIN_CHAT_ID,\s*clientRequestId: clientRequestId/);
  assert.match(app, /var MAIN_CHAT_ID = "main";/);
  // backgroundTask response (object/id/SSE) becomes an in-conversation card
  for (const needle of ["onBackgroundTask", "data.backgroundTask", "data.backgroundTaskId",
    "assistant.backgroundTaskId = task.id", "dataset.backgroundTaskId",
    "buildServerTask(Object.assign({}, msg.task", "{ inline: true }"])
    assert.ok(app.includes(needle), `missing ${needle}`);
  // inline cancel/approve/resume/pause/clarify actions on the card
  for (const a of ['"approve"', '"resume"', '"cancel"', '"pause"', '"clarify"'])
    assert.ok(app.includes(`actions.push(${a})`), `inline action ${a}`);
  assert.match(app, /btn\.dataset\.taskAction = action;/);
  // fetch merges chat/main/legacy tasks into main, keyed + in place
  assert.match(app, /function syncBackgroundTasksToConversation\(opts\)/);
  assert.match(app, /task\.conversationId === MAIN_CHAT_ID \|\| task\.source === "chat"/);
  assert.match(app, /return !task\.conversationId && !task\.source; \/\* legacy \*\//);
  assert.match(app, /m\.backgroundTaskId === task\.id/);
  assert.match(app, /content = task\.result \|\|/);
  assert.match(app, /mergeArtifact\(artifacts, a\)/);
  const fetchBody = app.slice(app.indexOf("function fetchServerTasks()"),
    app.indexOf("function upsertServerTask"));
  assert.match(fetchBody, /syncBackgroundTasksToConversation\(\);/);
  // restore on reopen: cache sync before first render, then fetch+poll
  assert.match(app, /syncBackgroundTasksToConversation\(\{ skipRender: true \}\); \/\* cache restore \*\//);
  assert.match(app, /startServerTaskPolling\(\); \/\* fetch \+ 5s poll while nonterminal, panel or not \*\//);
  assert.match(app, /function ensureServerTaskPolling\(\) \{[\s\S]*?\}, 5000\);/);
  assert.match(app, /hasNonterminalServerTask\(\)/);
  // interrupted streaming with a background task: never error/cancelled
  assert.match(app, /if \(assistant\.backgroundTaskId\) return;\s*if \(!assistant\.task\) return;/);
  assert.match(app, /Interrupted stream, live background task: not an error/);
  const load = app.slice(app.indexOf("var bgId ="), app.indexOf("var MAIN_CHAT_ID"));
  assert.match(load, /if \(bgId\) \{\s*m\.status = "done";/);
  // clarify/cancel/etc intercept while a bg task is active, ack in chat
  for (const needle of ["parseBackgroundTaskCommand", "activeBackgroundTask",
    "handleBackgroundTaskCommand", "taskAckClarify", "taskAckCancel"])
    assert.ok(app.includes(needle), `missing ${needle}`);
  assert.ok(app.includes("توضيح"), "arabic clarify prefix");
  assert.match(app, /action: "clarify", message:/);
  assert.match(app, /body\.clarification = message;/);
  // task center demoted to optional history, panel kept
  assert.ok(html.includes('id="tasksPanel"'), "panel kept");
  await import("../i18n.js");
  const tr = globalThis.ALWAKIL_I18N;
  assert.equal(tr.en.taskCenter, "Tasks");
  assert.equal(tr.ar.taskCenter, "المهام");
  assert.match(tr.en.taskCenterDesc, /main conversation/);
  for (const k of ["taskPause", "taskAckCancel", "taskAckPause", "taskAckResume",
    "taskAckApprove", "taskAckClarify"])
    assert.ok(tr.ar[k] && tr.en[k], `i18n ${k}`);
  // compact progress label on the existing card + inline alignment
  assert.ok(!app.includes("task-status-pill"), "no status pill or visible percentage");
  assert.ok(css.includes(".msg .server-task.is-inline{"), "inline card css");
  assert.match(read("sw.js"), /alwakil-shell-v49/);
});

test("IA refresh: library/connectors independent, benefit ideas, grouped settings, swipe + rail", async () => {
  const html = read("index.html"), css = read("styles.css"), app = read("app.js");
  for (const v of ["library", "connectors"]) {
    assert.ok(html.includes(`data-view-target="${v}"`), `nav ${v}`);
    assert.ok(html.includes(`id="${v}View"`), `view ${v}`);
  }
  assert.ok(!html.includes("explorePanel"), "library replaces explore panel");
  assert.ok(!app.includes("connectorsSection"), "connectors not inside ideas");
  for (const k of ["ideaGmailUseTitle","ideaCalendarUseTitle","ideaDriveUseTitle","ideaWhatsAppTitle","ideaBillsTitle","ideaTasksTitle"])
    assert.ok(app.includes(k), `benefit card ${k}`);
  for (const g of ["settingsAccount","settingsAppearance","settingsMemory","settingsData","settingsSupport","settingsApp"])
    assert.ok(html.includes(`data-i18n="${g}"`), `settings group ${g}`);
  assert.match(css, /\.settings-card\{/);
  assert.ok(html.includes('id="edgeSwipe"'), "edge swipe zone");
  assert.match(app, /edgeSwipe/); assert.match(app, /sidebar-pinned/);
  assert.match(css, /@media\(min-width:900px\)[\s\S]*\.sidebar\{position:fixed[^}]*width:76px/);
  assert.match(css, /\.sidebar:hover,\.sidebar:focus-within,body\.sidebar-pinned \.sidebar\{width:292px/);
  await import("../i18n.js");
  const t = globalThis.ALWAKIL_I18N;
  assert.equal(Object.keys(t.ar).length, Object.keys(t.en).length);
  assert.ok(!("sidebarTabs" in t.ar) && !("sidebarTabs" in t.en), "no tabs wording");
});
