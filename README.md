# Chat Archive Reader (`WhatsApp-Chat-Backup-`)

A browser-only, privacy-first WhatsApp chat archive reader, attachment linker, and portable `.chatarchive.zip` backup product. All ZIP extraction, transcript parsing, search indexing, media validation, backup creation, and optional local saving happen entirely on your device.

> **Privacy notice:** Your chats and attachments are processed on your device. The app does not upload them. GitHub Pages serves the app and logs visitor IP addresses for security.

## Features

- **Direct WhatsApp `.txt` and `.zip` import (`web/zip.js`, `web/parser.js`, `web/worker.js`)**:
  - Accepts both `.txt` exports and WhatsApp `.zip` archives via the file picker or drag-and-drop.
  - Opens ZIP archives inside a background Web Worker with practical safety limits (250 MB archive size, 512 MB expanded size, 150 MB single-entry size, 64 MB transcript size, 5,000 entries, streaming DEFLATE cap against ZIP bombs, and rejection of encrypted/damaged archives).
  - Prompts you to choose when multiple valid transcripts exist in a ZIP.
  - Displays a rich **Import preview** with date range, participants, message count, warnings, ambiguous-date confirmation (`DMY` vs `MDY`), and attachment matching counts (**Matched**, **Missing**, and **Needs review**).
  - Automatically links unique literal filename matches, asks before applying normalized matches or replacing existing links, holds duplicate/repeated filenames for **Needs review**, and keeps manual linking for omitted media and renamed files.
  - Canceling or failing an import leaves any open chat intact.
- **Portable backup and restore (`.chatarchive.zip`)**:
  - **Download backup** creates a versioned, **unencrypted** `.chatarchive.zip` (`manifest.json`, original `transcript/chat.txt`, and linked media) in the Web Worker.
  - **Restore backup** validates the archive format and SHA-256 checksums, re-verifies leading media bytes, shows a preview before opening, and restores messages, `Me` sender settings, and linked files in any fresh browser.
  - Unencrypted archive downloads are clearly labeled so you can store the copy you control safely.
- **Try a demo (`web/demo.js`)**:
  - Self-contained fictional conversation with synthetic PNG, WAV, and PDF attachments generated locally so visitors can try reading, searching, previewing, and backup/restore before selecting any private file.
- **Origin-isolated storage & local management (`web/origin-policy.js`, `web/storage.js`)**:
  - Session-only reading is the default.
  - On shared hosting domains (such as `*.github.io`), local browser saving is automatically disabled so your data is never shared with other projects on the same origin; portable `.chatarchive.zip` backup and restore remain available.
  - On a dedicated custom HTTPS domain or local `server.py` loopback (`127.0.0.1` / `localhost`), **Save on this device** stores chats and blobs atomically in IndexedDB, with local storage footprint reporting, individual chat deletion, and a confirmed **Clear all local data** action.
  - Browser saves live only inside that browser profile and can disappear if site data is cleared; downloaded `.chatarchive.zip` backups are the copy you control.
- **Safe reader & offline reopening (`web/index.html`, `web/app.js`, `web/media.js`, `web/sw.js`)**:
  - Zero backend, zero analytics, zero telemetry, zero remote link previews, and zero third-party CDNs (`fflate` is bundled locally under `web/vendor/`).
  - External URLs in messages render as plain text with a **Copy** button and no navigable links (**Open externally** is removed).
  - Transcripts and filenames are treated as untrusted text using DOM text APIs only (no `innerHTML` or `eval`).
  - Leading-byte (magic-byte) validation keeps SVG, HTML, scripts, executables, spoofed extensions, and PDFs download-only (`application/octet-stream`).
  - Restrictive `<meta http-equiv="Content-Security-Policy">` on the hosted page plus top-level framing guard and Worker global lockdown (`worker.js`).
  - Scoped Service Worker (`web/sw.js`) caches only versioned app shell assets for offline reopening after the first successful visit; chat contents and attachments never enter the Service Worker cache.

## Quick start (local offline launcher)

Requires Python 3.10+ locally. No `pip install` or internet connection is needed at runtime.

```bash
python3 server.py
# Or specify another port:
python3 server.py --port 8080
```

Open `http://127.0.0.1:8000/` in Chrome, Edge, or Firefox. `server.py` serves an exact allowlist of static files from `web/` over loopback with strict HTTP security headers (`Content-Security-Policy`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy`, `Referrer-Policy: no-referrer`, and privacy-safe logs).

## GitHub Pages deployment

The workflow `.github/workflows/deploy-pages.yml` verifies the codebase and publishes **only the `web/` directory** using relative asset paths (`./styles.css`, `./app.js`, `./worker.js`, `./sw.js`) so the app works cleanly under repository subpaths such as `/WhatsApp-Chat-Backup-/`.

To enable live GitHub Pages publishing on GitHub:
1. Ensure the repository visibility is **Public** (**Settings → General → Danger Zone → Change repository visibility → Make public**), or use a plan that supports private Pages.
2. Under **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions**.
3. Merge the feature branch into `main` to run the deployment workflow.
4. *(Optional, to enable browser-local **Save on this device** on the hosted site)*: Configure a dedicated **Custom domain** with **Enforce HTTPS** under **Settings → Pages**. Until a dedicated domain is configured, `*.github.io` stays safely in session-only mode while `.chatarchive.zip` backup and restore work fully.

## Running tests

```bash
# 1. Local loopback server security & allowlist tests (Python stdlib)
python3 -m unittest discover -s tests -p "test_server.py" -v

# 2. Parser, ZIP limits, backup/restore, media safety, origin policy, and demo tests (Node.js)
node --test tests/test_core.mjs

# 3. Full real-browser E2E suite, GitHub Pages subpath/CSP/offline verification & benchmarks
python3 tests/test_browser_e2e.py
```

## Privacy notes

- Keep real exported chats and personal media out of Git, pull requests, deployment artifacts, and test fixtures. All files under `fixtures/` are 100% synthetic and fictional.
- GitHub Pages serves only static frontend assets from `web/` and does not inherit HTTP response headers from `server.py`. On GitHub Pages, `<meta http-equiv="Content-Security-Policy">`, top-level frame checks, and Worker global lockdown enforce strict client-side isolation.