/**
 * Origin isolation policy for local persistence ("Save on this device").
 * Pure ES module compatible with browsers and Node.js tests.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SHARED_HOST_SUFFIXES = [".github.io", ".gitlab.io", ".pages.dev", ".netlify.app", ".vercel.app"];

function normalizeHostname(hostname) {
  return String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
}

function isLoopbackHost(hostname) {
  const host = normalizeHostname(hostname);
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
}

function isSharedHostingDomain(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  for (const suffix of SHARED_HOST_SUFFIXES) {
    const bare = suffix.slice(1);
    if (host === bare || host.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

/**
 * Determine whether browser-local persistence (IndexedDB) should be enabled
 * on the current origin, or whether the deployment should stay strictly
 * session-only (with portable .chatarchive.zip backup/restore still enabled).
 *
 * @param {{ protocol?: string, hostname?: string, origin?: string }} [locationLike]
 * @param {{ dedicatedOrigins?: readonly string[] }} [config]
 */
export function classifyOriginPersistence(locationLike, config = {}) {
  const loc = locationLike || (typeof globalThis.location !== "undefined" ? globalThis.location : null);
  if (!loc) {
    return {
      persistentAllowed: false,
      mode: "session-only",
      reason: "unknown_origin",
      label: "Session-only mode",
      detail: "Browser origin could not be verified; use Download backup (.chatarchive.zip) to keep a copy.",
    };
  }

  const protocol = String(loc.protocol || "").toLowerCase();
  const hostname = normalizeHostname(loc.hostname);
  const origin = String(loc.origin || (protocol && hostname ? `${protocol}//${hostname}` : "")).toLowerCase();
  const dedicatedSet = new Set(
    Array.isArray(config?.dedicatedOrigins)
      ? config.dedicatedOrigins.map((o) => String(o || "").trim().toLowerCase().replace(/\/+$/, ""))
      : []
  );

  if (isLoopbackHost(hostname) && (protocol === "http:" || protocol === "https:")) {
    return {
      persistentAllowed: true,
      mode: "persistent",
      reason: "loopback",
      label: "Local loopback server",
      detail: "Optional browser saving is enabled on this local loopback origin.",
    };
  }

  if (protocol !== "https:") {
    return {
      persistentAllowed: false,
      mode: "session-only",
      reason: "insecure_http",
      label: "HTTPS required for browser saves",
      detail: "Local saving is disabled on non-HTTPS origins. Use Download backup (.chatarchive.zip) or run server.py locally.",
    };
  }

  if (origin && dedicatedSet.has(origin)) {
    return {
      persistentAllowed: true,
      mode: "persistent",
      reason: "configured_dedicated_origin",
      label: "Dedicated origin",
      detail: "Optional browser saving is enabled for this dedicated origin.",
    };
  }

  if (isSharedHostingDomain(hostname)) {
    return {
      persistentAllowed: false,
      mode: "session-only",
      reason: "shared_pages_origin",
      label: "Session-only on shared GitHub Pages host",
      detail:
        "This hostname can be shared with other projects on the same origin. Local browser saving is disabled until a dedicated custom domain is configured; use Download backup (.chatarchive.zip) and Restore backup instead.",
    };
  }

  return {
    persistentAllowed: true,
    mode: "persistent",
    reason: "dedicated_https_origin",
    label: "Dedicated HTTPS origin",
    detail: "Optional browser saving is enabled on this dedicated HTTPS origin.",
  };
}
