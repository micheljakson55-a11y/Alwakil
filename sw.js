/* Fteen service worker — offline app shell only.
   NEVER caches /api/* (chat responses are private + live) or non-GET.
   Strategy: navigations network-first (fresh HTML, cache fallback offline);
   static shell assets stale-while-revalidate. Bump with `npm run stamp -- <N>`: it sets VERSION and every ?v= in
   the shell files (scripts/stamp-version.mjs). */
"use strict";

var VERSION = "alwakil-shell-v71";
var SHELL = [
  "/",
  "/index.html",
  "/privacy.html",
  "/terms.html",
  "/styles.css?v=71",
  "/theme-init.js?v=71",
  "/app.js?v=71",
  "/i18n.js?v=71",
  "/core-ui.js?v=71",
  "/account-sync.js?v=71",
  "/schedule-ui.js?v=71",
  "/preview.js?v=71",
  "/manifest.webmanifest?v=71",
  "/icons/icon-192.png?v=71",
  "/icons/icon-512.png?v=71",
  "/icons/icon-maskable-512.png?v=71",
  "/icons/apple-touch-icon.png?v=71",
  "/icons/favicon-32.png?v=71",
  "/icons/favicon-16.png?v=71",
  "/character.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(VERSION)
      .then(function (cache) {
        /* addAll is atomic: one failure would kill install. Add individually.
           cache:"reload" bypasses the HTTP cache, so ?v=71 icons are fetched
           fresh instead of re-caching the old green icon from disk cache. */
        return Promise.all(SHELL.map(function (url) {
          return cache.add(new Request(url, { cache: "reload" }))
            .catch(function () { /* tolerate single miss */ });
        }));
      })
      /* No skipWaiting here: updates wait for the user's tap on the
         update banner, so a deploy never force-reloads mid-typing. */
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    /* Purge every old alwakil-* cache (v22 and earlier hold the old green
       و icon); only the current VERSION cache survives activation. */
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return (key.indexOf("alwakil-") === 0 && key !== VERSION)
          ? caches.delete(key) : null;  /* only our own caches */
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

/* Page can ask a waiting worker to take over (update banner). */
self.addEventListener("message", function (event) {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;                       // never touch POST /api/chat
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // cross-origin: network only
  if (url.pathname.indexOf("/api/") === 0) return;        // API: network only, never cached

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          /* Cache each navigation under ITS OWN path: caching
             /privacy.html as /index.html poisoned the app shell. */
          var key = url.pathname === "/" ? "/index.html" : url.pathname;
          caches.open(VERSION).then(function (cache) {
            return cache.put(key, copy);
          }).catch(function () { /* quota: ignore */ });
        }
        return res;
      }).catch(function () {
        /* Legal pages serve their own cached copy offline; only app
           routes fall back to the shell. */
        return caches.match(url.pathname, { ignoreSearch: true })
          .then(function (hit) {
            if (hit) return hit;
            if (url.pathname === "/privacy.html" ||
                url.pathname === "/terms.html")
              return new Response("Offline", { status: 503,
                headers: { "Content-Type": "text/plain; charset=utf-8" } });
            return caches.match("/index.html", { ignoreSearch: true });
          })
          .then(function (hit) {
            return hit || new Response("Offline", { status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" } });
          });
      })
    );
    return;
  }

  /* Exact match, NOT ignoreSearch: ?v=71 icon/manifest URLs must miss any
     old un-versioned cache entry and fetch the new black-on-white F. */
  event.respondWith(
    caches.match(req).then(function (cached) {
      var network = fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(VERSION).then(function (cache) {
            return cache.put(req, copy);
          }).catch(function () { /* quota: ignore */ });
        }
        return res;
      }).catch(function () { return cached; });
      return cached || network;
    })
  );
});

/* Local notifications shown by the page while Fteen runs: tapping
   one focuses the app. There is no push subscription, so no "push"
   handler is registered or claimed. */
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true })
      .then(function (clients) {
        for (var i = 0; i < clients.length; i++) {
          if ("focus" in clients[i]) return clients[i].focus();
        }
        return self.clients.openWindow("/");
      })
  );
});
