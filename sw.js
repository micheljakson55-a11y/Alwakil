/* FATEEN service worker — offline app shell only.
   NEVER caches /api/* (chat responses are private + live) or non-GET.
   Strategy: navigations network-first (fresh HTML, cache fallback offline);
   static shell assets stale-while-revalidate. Bump VERSION on shell changes. */
"use strict";

var VERSION = "alwakil-shell-v42";
var SHELL = [
  "/",
  "/index.html",
  "/styles.css",
  "/theme-init.js",
  "/app.js",
  "/i18n.js",
  "/core-ui.js",
  "/account-sync.js",
  "/schedule-ui.js",
  "/manifest.webmanifest?v=23",
  "/icons/icon-192.png?v=23",
  "/icons/icon-512.png?v=23",
  "/icons/icon-maskable-512.png?v=23",
  "/icons/apple-touch-icon.png?v=23",
  "/icons/favicon-32.png?v=23",
  "/icons/favicon-16.png?v=23",
  "/character.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(VERSION)
      .then(function (cache) {
        /* addAll is atomic: one failure would kill install. Add individually.
           cache:"reload" bypasses the HTTP cache, so ?v=23 icons are fetched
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
          caches.open(VERSION).then(function (cache) {
            return cache.put("/index.html", copy);
          }).catch(function () { /* quota: ignore */ });
        }
        return res;
      }).catch(function () {
        return caches.match("/index.html", { ignoreSearch: true })
          .then(function (hit) {
            return hit || new Response("Offline", { status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" } });
          });
      })
    );
    return;
  }

  /* Exact match, NOT ignoreSearch: ?v=23 icon/manifest URLs must miss any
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

/* Local notifications shown by the page while Fateen runs: tapping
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
