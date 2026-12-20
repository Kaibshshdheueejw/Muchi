const CACHE = "muchi-shell-v198";
const SHELL = ["/", "/index.html", "/terms.html", "/privacy.html", "/legal.css", "/legal-nav.js", "/error-guard.js", "/styles.css?v=198", "/muchi-core.js?v=1", "/rising-catalog.js?v=1", "/app.js?v=198", "/assets/mood-doodles-v1.webp", "/meta.js", "/lottie.min.js", "/apple-watch-lottie-data.js", "/apple-watch-like.json", "/logo.png?v=54", "/favicon.svg?v=54", "/favicon.ico?v=54", "/apple-touch-icon.png?v=54", "/icon-192.png?v=54", "/icon-512.png?v=54", "/icon-maskable-192.png?v=54", "/icon-maskable-512.png?v=54", "/cover-default.jpg", "/manifest.json"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match("/")))
  );
});
