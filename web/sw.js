/**
 * Scoped offline Service Worker for Chat Archive Reader.
 * Caches ONLY the explicit allowlist of versioned static app assets under
 * this app's registration scope. Chat contents, search queries, and attachments
 * never touch the Service Worker cache.
 */

const CACHE_NAME = "car-shell-v2";

const APP_SHELL_FILES = [
  "",
  "index.html",
  "styles.css",
  "favicon.svg",
  "app.js",
  "config.js",
  "origin-policy.js",
  "parser.js",
  "matcher.js",
  "media.js",
  "storage.js",
  "zip.js",
  "demo.js",
  "worker.js",
  "vendor/fflate.js",
];

const ALLOWED_REL_PATHS = new Set(APP_SHELL_FILES);

function getScopeBase() {
  const raw = self.registration?.scope || new URL("./", self.location.href).href;
  return raw.endsWith("/") ? raw : `${raw}/`;
}

self.addEventListener("install", (event) => {
  const scopeBase = getScopeBase();
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const urls = APP_SHELL_FILES.map((rel) => new URL(rel, scopeBase).href);
      await Promise.all(
        urls.map(async (url) => {
          const resp = await fetch(url, { cache: "reload", credentials: "same-origin" });
          if (!resp.ok || resp.type !== "basic") {
            throw new Error(`Failed to precache app asset: ${url}`);
          }
          await cache.put(url, resp);
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
          return Promise.resolve(false);
        })
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.search !== "") {
    return;
  }

  const scopeBase = getScopeBase();
  if (!url.href.startsWith(scopeBase)) {
    return;
  }

  const relPath = url.href.slice(scopeBase.length);
  if (!ALLOWED_REL_PATHS.has(relPath)) {
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const canonicalUrl = relPath === "" ? new URL("index.html", scopeBase).href : url.href;
      const cached = (await cache.match(url.href)) || (await cache.match(canonicalUrl));
      if (cached) {
        return cached;
      }

      const networkResp = await fetch(req);
      if (networkResp && networkResp.ok && networkResp.type === "basic") {
        await cache.put(url.href, networkResp.clone());
      }
      return networkResp;
    })()
  );
});
