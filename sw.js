const cacheName = "geohao-field-v8";
const shell = ["./", "./styles.css?v=4", "./app.js?v=8", "./imaging.js?v=4", "./storage.js?v=2", "./zip.js", "./archive.js?v=5", "./manifest.webmanifest", "./geohao-icon.png"];
const scope = self.registration.scope;
const shellURLs = new Set(shell.map(path => new URL(path, scope).href));

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(shell)));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(names => Promise.all(
    names.filter(name => name.startsWith("geohao-field-") && name !== cacheName).map(name => caches.delete(name))
  )).then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || !request.url.startsWith(scope)) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match(new URL("./", scope).href)));
  } else if (shellURLs.has(request.url)) {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request)));
  }
});
