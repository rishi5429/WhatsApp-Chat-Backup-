/**
 * Deployment & origin configuration for Chat Archive Reader.
 *
 * By default, shared project-pages hostnames (such as *.github.io) run in
 * session-only mode so other projects on the same origin cannot share site
 * storage. Attach a dedicated custom domain on HTTPS to automatically unlock
 * optional "Save on this device", or list an explicitly dedicated origin below.
 */
export const APP_CONFIG = Object.freeze({
  appName: "Chat Archive Reader",
  cacheVersion: "car-shell-v2",
  // Add an explicit origin string (for example "https://example.com") only if
  // that origin hosts exclusively this application and no other projects.
  dedicatedOrigins: Object.freeze([]),
});
