/* FATEEN service worker — offline app shell only.
   NEVER caches /api/* (chat responses are private + live) or non-GET.
   Strategy: navigations network-first (fresh HTML, cache fallback offline);
   static shell assets stale-while-revalidate. Bump VERSION on shell changes. */
"use strict";

var VERSION = "alwakil-shell-v15";
var SHELL = [
  "/",
  "/index.html",
  "/styles.css",
  "/theme-init.js",
  "/app.js",
  "/i18n.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/icons/favicon-32.png",
  "/character.jpg"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(VERSION)
      .then(function (cache) {
        /* addAll is atomic: one failure would kill install. Add individually. */
        return Promise.all(SHELL.map(function (url) {
          return cache.add(url).catch(function () { /* tolerate single miss */ });
        }));
      })
      /* No skipWaiting here: updates wait for the user's tap on the
         update banner, so a deploy never force-reloads mid-typing. */
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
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

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(function (cached) {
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
