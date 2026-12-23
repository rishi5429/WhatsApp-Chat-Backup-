"""End-to-end real-browser Playwright verification suite for Chat Archive Reader.

Verifies:
1. Local loopback server.py mode: demo chat, URL plain-text + Copy (no Open externally),
   WhatsApp Android & iPhone ZIP import, duplicate candidate review, cancel/fail recovery,
   manual omitted linking, portable .chatarchive.zip export & restore in a fresh browser profile,
   persistence across browser restart, Clear all local data, active/spoofed media safety,
   ambiguous dates, 360px layout, and 25k + media-heavy ZIP performance benchmarks.
2. GitHub Pages subpath simulation (https://rishi5429.github.io:<port>/WhatsApp-Chat-Backup-/):
   relative asset URLs, real <meta> CSP enforcement without server.py HTTP headers,
   worker lockdown, shared-origin session-only mode, context-wide outgoing request/leak audit
   across page & workers, and offline Service Worker reopening after stopping the server.
"""

from __future__ import annotations

import base64
import http.server
import io
import json
import os
import posixpath
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Tuple

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
FIXTURES = ROOT / "fixtures"
ATT = FIXTURES / "attachments"
EDGE = FIXTURES / "edge"
EXPECTED = json.loads((FIXTURES / "expected.json").read_text(encoding="utf-8"))

SECRET_TEST_MARKERS = (
    "Maya Patel",
    "Dev Kulkarni",
    "Priya Nair",
    "Sahyadri",
    "itinerary.pdf",
    "trek-checklist",
    "early-needle-25k",
    "media-heavy-needle",
    "rain covers",
    "IMG-20261218-WA0001",
    "00000001-itinerary",
)


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_server(url: str, timeout: float = 10.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError(f"Server did not start at {url} within {timeout}s")


def is_allowed_origin_url(url: str, allowed_host: str, allowed_port: int) -> bool:
    if url.startswith(("blob:", "data:", "about:")):
        return True
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    if allowed_host in ("127.0.0.1", "localhost", "::1"):
        return host in ("127.0.0.1", "localhost", "::1") and (parsed.port in (None, allowed_port))
    return host == allowed_host.lower() and parsed.port == allowed_port


def attach_context_guards(
    ctx,
    allowed_host: str,
    allowed_port: int,
    recorded_requests: List[Dict[str, str]],
    external_attempts: List[str],
    console_errors: List[str],
    page_errors: List[str],
    dialogs: List[str],
) -> None:
    def route_handler(route):
        req = route.request
        url = req.url
        post_data = ""
        try:
            post_data = req.post_data or ""
        except Exception:
            post_data = ""
        recorded_requests.append({"url": url, "method": req.method, "resource_type": req.resource_type, "post_data": post_data})
        if is_allowed_origin_url(url, allowed_host, allowed_port):
            route.continue_()
        else:
            external_attempts.append(url)
            route.abort("blockedbyclient")

    ctx.route("**/*", route_handler)

    def on_page(page):
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on("dialog", lambda dlg: (dialogs.append(dlg.message), dlg.dismiss()))

    for existing_page in ctx.pages:
        on_page(existing_page)
    ctx.on("page", on_page)


def assert_no_leaked_data_in_requests(requests_log: List[Dict[str, str]], allowed_base_prefix: str) -> None:
    for item in requests_log:
        url = item["url"]
        if url.startswith(("blob:", "data:", "about:")):
            continue
        assert url.startswith(allowed_base_prefix), f"Unexpected outgoing request URL: {url}"
        parsed = urllib.parse.urlparse(url)
        assert not parsed.query, f"Unexpected query string in outgoing request: {url}"
        combined = f"{url} {item.get('post_data', '')}"
        for marker in SECRET_TEST_MARKERS:
            assert marker not in combined, f"Sensitive chat marker {marker!r} leaked in request: {url}"


def build_synthetic_android_zip(dest: Path) -> None:
    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(FIXTURES / "demo-android.txt", "WhatsApp Chat with Sahyadri.txt")
        zf.write(ATT / "IMG-20261218-WA0001.jpg", "IMG-20261218-WA0001.jpg")
        zf.write(ATT / "voice-note.wav", "voice-note.wav")
        zf.write(ATT / "itinerary.pdf", "itinerary.pdf")
        zf.write(ATT / "00000099-trail-poster.png", "00000099-trail-poster.png")
        zf.write(ATT / "duplicates" / "folder-a" / "dup-photo.png", "duplicates/folder-a/dup-photo.png")
        zf.write(ATT / "duplicates" / "folder-b" / "dup-photo.png", "duplicates/folder-b/dup-photo.png")
        zf.write(ATT / "unmatched-extra.txt", "unmatched-extra.txt")
        zf.writestr("__MACOSX/._WhatsApp Chat with Sahyadri.txt", b"macOS appledouble metadata")


def build_synthetic_iphone_zip(dest: Path) -> None:
    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(FIXTURES / "demo-iphone.txt", "_chat.txt")
        zf.write(ATT / "00000001-itinerary.pdf", "00000001-itinerary.pdf")


def build_multi_transcript_zip(dest: Path) -> None:
    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(FIXTURES / "demo-iphone.txt", "_chat.txt")
        zf.write(FIXTURES / "demo-android.txt", "WhatsApp Chat with Sahyadri.txt")
        zf.write(ATT / "00000001-itinerary.pdf", "00000001-itinerary.pdf")


def build_encrypted_zip(dest: Path) -> None:
    tmp_raw = dest.with_suffix(".raw.zip")
    with zipfile.ZipFile(tmp_raw, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(FIXTURES / "demo-android-direct.txt", "_chat.txt")
    data = bytearray(tmp_raw.read_bytes())
    tmp_raw.unlink()
    cd_idx = data.find(b"\x50\x4b\x01\x02")
    assert cd_idx >= 0
    data[cd_idx + 8] |= 1
    dest.write_bytes(bytes(data))


def build_media_heavy_zip(dest: Path, media_count: int = 50, bytes_per_media: int = 400_000) -> int:
    """Create a ~20 MB synthetic media-heavy ZIP with 500 messages and 50 distinct valid PNGs."""
    base_png = (ATT / "diagram-route.png").read_bytes()
    # Pad PNG cleanly with a valid trailing PNG comment/data after IEND? No, keep valid PNG by appending an ancillary chunk before IEND!
    # Or pad with valid PNG tEXt chunk before IEND so every image passes naturalWidth > 0!
    iend_pos = base_png.rfind(b"IEND") - 4
    prefix = base_png[:iend_pos]
    iend_chunk = base_png[iend_pos:]

    import zlib

    def make_padded_png(idx: int) -> bytes:
        pad_len = max(1024, bytes_per_media - len(prefix) - len(iend_chunk) - 12)
        payload = f"SYNTH_{idx:03d}\x00".encode("ascii") + (bytes([(idx * 17 + k) % 251 for k in range(256)]) * (pad_len // 256 + 1))[:pad_len]
        ctype = b"tEXt"
        crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
        chunk = len(payload).to_bytes(4, "big") + ctype + payload + crc.to_bytes(4, "big")
        return prefix + chunk + iend_chunk

    lines = []
    senders = ["Maya Patel", "Dev Kulkarni", "Aarav Joshi", "Priya Nair"]
    for i in range(500):
        day = 13 + (i // 40) % 15
        hr = (i // 60) % 24
        mn = i % 60
        sender = senders[i % 4]
        if i % 10 == 0 and (i // 10) < media_count:
            m_idx = i // 10
            lines.append(f"{day:02d}/12/26, {hr:02d}:{mn:02d} - {sender}: heavy-photo-{m_idx:03d}.png (file attached)\nSynthetic media item #{m_idx}")
        elif i == 12:
            lines.append(f"{day:02d}/12/26, {hr:02d}:{mn:02d} - {sender}: Searching for media-heavy-needle inside large zip")
        else:
            lines.append(f"{day:02d}/12/26, {hr:02d}:{mn:02d} - {sender}: Media heavy synthetic line #{i + 1}")

    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("_chat.txt", ("\n".join(lines) + "\n").encode("utf-8"))
        for m_idx in range(media_count):
            zf.writestr(f"media/heavy-photo-{m_idx:03d}.png", make_padded_png(m_idx))
    return dest.stat().st_size


def import_transcript(page, file_path: Path, expect_ambiguous: bool = False, choose_order: str | None = None) -> None:
    page.locator("#import-file-input").set_input_files(str(file_path))
    page.locator("#modal-dialog").wait_for(state="visible", timeout=10000)
    assert "Import preview" in page.locator("#modal-title").inner_text()
    open_btn = page.locator("#modal-footer button", has_text="Open chat")
    if expect_ambiguous:
        assert open_btn.is_disabled(), "Open chat should be disabled until date order is chosen"
        assert choose_order in ("DMY", "MDY")
        page.locator(f'input[name="import-date-order"][value="{choose_order}"]').check()
        page.wait_for_timeout(150)
        assert not open_btn.is_disabled(), "Open chat should enable after picking date order"
    open_btn.click()
    page.locator("#modal-root").wait_for(state="hidden", timeout=10000)


def generate_self_signed_cert(cert_dir: Path) -> Tuple[Path, Path, str]:
    key_path = cert_dir / "key.pem"
    cert_path = cert_dir / "cert.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-keyout",
            str(key_path),
            "-out",
            str(cert_path),
            "-days",
            "2",
            "-nodes",
            "-subj",
            "/CN=rishi5429.github.io",
            "-addext",
            "subjectAltName=DNS:rishi5429.github.io,DNS:localhost,IP:127.0.0.1",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    pub_der = subprocess.check_output(
        ["openssl", "x509", "-in", str(cert_path), "-pubkey", "-noout"]
    )
    der_bytes = subprocess.check_output(
        ["openssl", "pkey", "-pubin", "-outform", "der"],
        input=pub_der,
    )
    import hashlib

    spki_b64 = base64.b64encode(hashlib.sha256(der_bytes).digest()).decode("ascii")
    return cert_path, key_path, spki_b64


def start_pages_subpath_https_server(web_dir: Path, subpath: str, cert_path: Path, key_path: Path):
    """Serve ONLY web/ under /WhatsApp-Chat-Backup-/ over HTTPS with NO custom security headers (like GitHub Pages)."""
    mime_map = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".svg": "image/svg+xml",
    }

    class PagesSimHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlsplit(self.path)
            req_path = parsed.path
            if req_path == subpath.rstrip("/"):
                self.send_response(301)
                self.send_header("Location", subpath)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if not req_path.startswith(subpath):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            rel = req_path[len(subpath) :]
            if rel in ("", "/"):
                rel = "index.html"
            rel_norm = posixpath.normpath(rel)
            if rel_norm.startswith("..") or rel_norm.startswith("/"):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            target = (web_dir / rel_norm).resolve()
            if not str(target).startswith(str(web_dir.resolve())) or not target.is_file():
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            data = target.read_bytes()
            ctype = mime_map.get(target.suffix.lower(), "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)

    port = find_free_port()
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), PagesSimHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, port, thread


def main() -> int:
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}/"
    work_tmp = Path(tempfile.mkdtemp(prefix="car_e2e_"))
    server_log_path = work_tmp / f"car_server_{port}.log"
    profile_dir = work_tmp / "chrome_profile"
    profile_fresh = work_tmp / "chrome_profile_fresh"
    profile_pages = work_tmp / "chrome_profile_pages"
    download_dir = work_tmp / "downloads"
    cert_dir = work_tmp / "certs"
    for d in (profile_dir, profile_fresh, profile_pages, download_dir, cert_dir):
        d.mkdir(parents=True, exist_ok=True)

    large_file = work_tmp / f"car_large_25k_{port}.txt"
    android_zip = work_tmp / "whatsapp-android.zip"
    iphone_zip = work_tmp / "whatsapp-iphone.zip"
    multi_zip = work_tmp / "whatsapp-multi.zip"
    encrypted_zip = work_tmp / "encrypted.zip"
    corrupt_zip = work_tmp / "corrupt.zip"
    media_heavy_zip = work_tmp / "media-heavy.zip"

    # Generate temporary synthetic archives (never committed to repo)
    senders = ["Maya Patel", "Dev Kulkarni", "Aarav Joshi", "Priya Nair"]
    large_lines = []
    for i in range(25000):
        day = 13 + (i // 1000) % 15
        hr = (i // 60) % 24
        mn = i % 60
        extra = " early-needle-25k" if i == 17 else ""
        large_lines.append(f"{day:02d}/12/26, {hr:02d}:{mn:02d} - {senders[i % 4]}: Perf message #{i + 1}{extra}")
    large_file.write_bytes(("\n".join(large_lines) + "\n").encode("utf-8"))

    build_synthetic_android_zip(android_zip)
    build_synthetic_iphone_zip(iphone_zip)
    build_multi_transcript_zip(multi_zip)
    build_encrypted_zip(encrypted_zip)
    corrupt_zip.write_bytes(b"PK\x03\x04corrupted_not_a_real_zip")
    heavy_zip_bytes = build_media_heavy_zip(media_heavy_zip, media_count=50, bytes_per_media=400_000)

    server_log = open(server_log_path, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "server.py"), "--host", "127.0.0.1", "--port", str(port)],
        stdout=server_log,
        stderr=server_log,
        cwd=str(ROOT),
    )

    results: Dict[str, Any] = {}
    external_attempts: List[str] = []
    console_errors: List[str] = []
    page_errors: List[str] = []
    dialogs: List[str] = []
    loopback_requests: List[Dict[str, str]] = []
    pages_requests: List[Dict[str, str]] = []

    pages_httpd = None

    try:
        wait_for_server(base_url)

        with sync_playwright() as p:
            launch_args = ["--disable-background-networking", "--disable-sync", "--no-default-browser-check"]

            # ------------------------------------------------------------------
            # SESSION 1: Local loopback server.py full workflow + ZIP + Backup
            # ------------------------------------------------------------------
            ctx = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_dir),
                executable_path="/usr/bin/google-chrome",
                headless=True,
                accept_downloads=True,
                downloads_path=str(download_dir),
                viewport={"width": 1280, "height": 840},
                args=launch_args,
            )
            try:
                attach_context_guards(ctx, "127.0.0.1", port, loopback_requests, external_attempts, console_errors, page_errors, dialogs)
                page = ctx.pages[0] if ctx.pages else ctx.new_page()

                page.goto(base_url, wait_until="domcontentloaded")
                page.locator("#btn-welcome-import").wait_for(state="visible")
                assert page.locator("#saved-count").inner_text() == "0"
                assert (
                    "Your chats and attachments are processed on your device. The app does not upload them. GitHub Pages serves the app and logs visitor IP addresses for security."
                    in page.locator("#privacy-notice").inner_text()
                )
                results["startup_and_privacy_notice"] = "pass"

                # 1. Try a demo button
                page.locator("#btn-try-demo").click()
                page.locator(".msg-bubble").first.wait_for(state="visible", timeout=8000)
                assert "Sahyadri Trek (Demo)" in page.locator("#chat-title").inner_text()
                # External URL rendered as text with Copy button, zero navigable links, no Open externally
                assert page.locator("#timeline a").count() == 0, "Timeline must not render navigable <a> links"
                assert "Open externally" not in page.content()
                url_group = page.locator(".msg-url-group", has_text="https://example.org/trek-checklist")
                assert url_group.count() == 1
                url_group.locator("button", has_text="Copy").click()
                assert "Copied" in url_group.inner_text() or "Copied URL" in page.locator("#status-text").inner_text()

                # Demo media preview & PDF download
                page.locator('.att-card', has_text="trail-map.png").locator("button", has_text="Open image").click()
                page.wait_for_function("() => { const i = document.querySelector('#modal-body img.preview-img'); return i && i.complete && i.naturalWidth > 0; }")
                page.keyboard.press("Escape")
                page.locator("#modal-root").wait_for(state="hidden")
                results["try_a_demo_and_url_copy_only"] = "pass"

                # 2. Import Android ZIP via file picker -> CANCEL first to verify Demo chat stays open!
                page.locator("#import-file-input").set_input_files(str(android_zip))
                page.locator("#modal-dialog").wait_for(state="visible", timeout=10000)
                assert "ZIP import preview" in page.locator("#modal-title").inner_text()
                preview_text = page.locator("#modal-body").inner_text()
                assert "Matched (unique)" in preview_text
                assert "Needs review" in preview_text
                assert "Missing / omitted" in preview_text
                assert "Maya Patel" in preview_text
                # Normalized match must be unchecked by default ("ask before applying")
                norm_cb = page.locator('#modal-body label:has-text("00000099-trail-poster.png") input[type="checkbox"]')
                assert norm_cb.count() == 1 and not norm_cb.is_checked(), "Normalized match should ask before applying"
                page.locator("#modal-footer button", has_text="Cancel").click()
                page.locator("#modal-root").wait_for(state="hidden")
                assert "Sahyadri Trek (Demo)" in page.locator("#chat-title").inner_text(), "Canceled ZIP import mutated active chat!"
                results["zip_cancel_preserves_current_chat"] = "pass"

                # 3. Import Android ZIP via drag-and-drop -> check normalized match, leave dup-photo pending, open!
                # Simulate file drop via DataTransfer in Playwright
                zip_b64 = base64.b64encode(android_zip.read_bytes()).decode("ascii")
                page.evaluate(
                    """(b64) => {
                        const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
                        const file = new File([raw], 'whatsapp-android.zip', { type: 'application/zip' });
                        const dt = new DataTransfer();
                        dt.items.add(file);
                        document.getElementById('drop-zone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
                    }""",
                    zip_b64,
                )
                page.locator("#modal-dialog").wait_for(state="visible", timeout=10000)
                assert "ZIP import preview" in page.locator("#modal-title").inner_text()
                page.locator('#modal-body label:has-text("00000099-trail-poster.png") input[type="checkbox"]').check()
                page.locator("#modal-footer button", has_text="Open chat").click()
                page.locator("#modal-root").wait_for(state="hidden", timeout=10000)

                exp_and = EXPECTED["demo-android.txt"]
                assert page.locator(".msg-bubble, .system-row").count() == exp_and["messageCount"]
                assert page.locator('.att-card', has_text="IMG-20261218-WA0001.jpg").locator(".pill-linked").count() == 1
                assert page.locator('.att-card', has_text="00000099-trail-poster.png").locator(".pill-linked").count() == 1
                assert page.locator('.att-card', has_text="dup-photo.png").locator(".pill-review").count() == 1
                assert page.locator('.att-card', has_text="clip-trail.webm").locator(".pill-awaiting").count() == 1
                assert page.locator('.att-card', has_text="Media omitted").locator(".pill-omitted").count() == 1
                assert page.locator('#timeline img[src="x"]').count() == 0
                assert page.locator("#timeline script").count() == 0
                results["android_zip_drag_drop_and_matching"] = "pass"

                # Resolve duplicate via Review candidates (pick folder-a), add missing video, manually link omitted media
                dup_card = page.locator('.att-card', has_text="dup-photo.png")
                dup_card.locator("button", has_text="Review candidates").click()
                page.locator("#modal-dialog").wait_for(state="visible")
                page.locator('input[name="single-review-cand"]').first.check()
                page.locator("#modal-footer button", has_text="Link selected").click()
                page.locator("#modal-root").wait_for(state="hidden")
                assert dup_card.locator(".pill-linked").count() == 1

                # Add remaining videos via batch picker (verify existing links preserved!)
                with page.expect_file_chooser() as fc_info:
                    page.locator("#btn-add-files").click()
                fc_info.value.set_files([str(ATT / "clip-trail.webm"), str(ATT / "clip-trail.mp4")])
                page.locator("#modal-dialog").wait_for(state="visible")
                assert "Preserved linked" in page.locator("#modal-body").inner_text()
                page.locator("#modal-footer button", has_text="Apply review").click()
                page.locator("#modal-root").wait_for(state="hidden")

                # Link omitted media manually
                omitted_card = page.locator('.att-card', has_text="Media omitted")
                with page.expect_file_chooser() as fc_info:
                    omitted_card.locator("button", has_text="Link a file").click()
                fc_info.value.set_files(str(ATT / "manual-media.png"))
                page.locator("#modal-dialog").wait_for(state="visible")
                page.locator("#modal-footer button", has_text="Confirm link").click()
                page.locator("#modal-root").wait_for(state="hidden")
                assert page.locator(".att-card .pill-linked").count() == 8

                # Set Me + search + preview image/audio/webm/pdf
                page.locator("#me-select").select_option("Maya Patel")
                assert page.locator(".msg-row.is-me").count() == exp_and["senders"]["Maya Patel"]
                page.locator("#btn-toggle-search").click()
                page.locator("#search-input").fill("itinerary.pdf")
                page.locator("#search-results button").first.wait_for(state="visible", timeout=5000)
                page.locator("#search-results button").first.click()
                assert page.locator(".msg-bubble.is-highlighted").count() == 1
                page.locator("#btn-clear-search").click()
                page.locator("#btn-toggle-search").click()

                page.locator('.att-card', has_text="IMG-20261218-WA0001.jpg").locator("button", has_text="Open image").click()
                page.wait_for_function("() => { const i = document.querySelector('#modal-body img.preview-img'); return i && i.complete && i.naturalWidth > 0; }")
                page.keyboard.press("Escape")
                page.locator("#modal-root").wait_for(state="hidden")

                with page.expect_download() as dl_info:
                    page.locator('.att-card', has_text="itinerary.pdf").locator("button", has_text="Download").click()
                dl = dl_info.value
                dl_path = download_dir / dl.suggested_filename
                dl.save_as(str(dl_path))
                assert dl_path.read_bytes() == (ATT / "itinerary.pdf").read_bytes()

                # 4. Download portable .chatarchive.zip backup!
                page.locator("#btn-download-backup").click()
                page.locator("#modal-dialog").wait_for(state="visible")
                assert "Unencrypted" in page.locator("#modal-body").inner_text()
                with page.expect_download() as bk_dl_info:
                    page.locator("#modal-footer button", has_text="Download unencrypted").click()
                bk_dl = bk_dl_info.value
                backup_zip_path = download_dir / bk_dl.suggested_filename
                bk_dl.save_as(str(backup_zip_path))
                assert backup_zip_path.name.endswith(".chatarchive.zip")
                page.locator("#modal-root").wait_for(state="hidden", timeout=10000)
                results["backup_download"] = backup_zip_path.name

                # Also Save on this device for later persistence/clear-all checks
                page.locator("#btn-save-chat").click()
                page.wait_for_function("() => document.getElementById('btn-save-chat').textContent.trim() === 'Saved'", timeout=8000)
                assert page.locator("#saved-count").inner_text() == "1"

                # 5. Multi-transcript ZIP chooser -> select iPhone transcript -> verify failed ZIP keeps iPhone chat open
                page.locator("#import-file-input").set_input_files(str(multi_zip))
                page.locator("#modal-dialog").wait_for(state="visible", timeout=10000)
                assert "Multiple transcripts found in ZIP" in page.locator("#modal-title").inner_text()
                page.locator('input[name="zip-transcript-choice"]').first.check()
                page.locator("#modal-footer button", has_text="Preview selected transcript").click()
                page.locator('#modal-title:has-text("ZIP import preview")').wait_for(state="visible", timeout=8000)
                page.locator("#modal-footer button", has_text="Open chat").click()
                page.locator("#modal-root").wait_for(state="hidden", timeout=10000)
                assert page.locator('.att-card', has_text="00000001-itinerary.pdf").locator(".pill-linked").count() == 1
                iphone_title = page.locator("#chat-title").inner_text()
                results["multi_transcript_iphone_zip"] = "pass"

                # Corrupt and encrypted ZIP error handling preserves active iPhone chat
                page.locator("#import-file-input").set_input_files(str(corrupt_zip))
                page.locator("#status-banner.is-error").wait_for(state="visible", timeout=5000)
                assert page.locator("#chat-title").inner_text() == iphone_title

                page.locator("#btn-dismiss-status").click()
                page.locator("#import-file-input").set_input_files(str(encrypted_zip))
                page.locator("#status-banner.is-error").wait_for(state="visible", timeout=5000)
                assert "encrypted" in page.locator("#status-text").inner_text().lower()
                assert page.locator("#chat-title").inner_text() == iphone_title
                results["damaged_and_encrypted_zip_recovery"] = "pass"

                # Active/spoofed media block check + Relink confirmation + ambiguous dates + 360px check
                import_transcript(page, FIXTURES / "demo-android-direct.txt")
                direct_card = page.locator('.att-card', has_text="diagram-route.png")
                with page.expect_file_chooser() as fc_info:
                    direct_card.locator("button", has_text="Choose file").click()
                fc_info.value.set_files(str(EDGE / "active-xss.svg"))
                page.locator("#modal-dialog").wait_for(state="visible")
                page.locator("#modal-footer button", has_text="Confirm link").click()
                page.locator("#modal-root").wait_for(state="hidden")
                assert page.locator('.att-card', has_text="active-xss.svg").locator("button", has_text="Open image").count() == 0

                # Relink confirmation: Cancel keeps existing active-xss.svg link intact
                with page.expect_file_chooser() as fc_info:
                    page.locator('.att-card', has_text="active-xss.svg").locator("button", has_text="Relink").click()
                fc_info.value.set_files(str(EDGE / "spoofed-image.png"))
                page.locator("#modal-dialog").wait_for(state="visible")
                assert "Replace linked file" in page.locator("#modal-title").inner_text()
                page.locator("#modal-footer button", has_text="Cancel").click()
                page.locator("#modal-root").wait_for(state="hidden")
                assert page.locator('.att-card', has_text="active-xss.svg").count() == 1

                # Relink confirm replaces with spoofed-image.png and keeps preview disabled
                with page.expect_file_chooser() as fc_info:
                    page.locator('.att-card', has_text="active-xss.svg").locator("button", has_text="Relink").click()
                fc_info.value.set_files(str(EDGE / "spoofed-image.png"))
                page.locator("#modal-dialog").wait_for(state="visible")
                page.locator("#modal-footer button", has_text="Replace link").click()
                page.locator("#modal-root").wait_for(state="hidden")
                assert page.locator('.att-card', has_text="spoofed-image.png").locator("button", has_text="Open image").count() == 0
                results["active_svg_and_spoofed_png_blocked"] = "pass"

                import_transcript(page, FIXTURES / "demo-ambiguous.txt", expect_ambiguous=True, choose_order="MDY")
                assert page.evaluate("() => Array.from(document.querySelectorAll('.date-divider')).map(d => d.textContent.trim())") == EXPECTED["demo-ambiguous.txt"]["mdyDates"]

                # Bad .txt recovery (dismiss banner between checks to avoid stale text race)
                page.locator("#import-file-input").set_input_files(str(EDGE / "empty.txt"))
                page.locator("#status-banner.is-error").wait_for(state="visible", timeout=5000)
                page.locator("#btn-dismiss-status").click()
                page.locator("#import-file-input").set_input_files(str(EDGE / "invalid-utf8.txt"))
                page.locator("#status-banner.is-error").wait_for(state="visible", timeout=5000)
                assert "UTF-8" in page.locator("#status-text").inner_text()

                # Narrow 360px layout check
                page.set_viewport_size({"width": 360, "height": 740})
                page.wait_for_timeout(150)
                assert not page.evaluate("() => document.documentElement.scrollWidth > window.innerWidth")
                page.set_viewport_size({"width": 1280, "height": 840})

                # 6. Benchmarks: 25,000-message .txt + media-heavy ZIP (with main-thread responsiveness check)
                page.evaluate(
                    """() => {
                        window.__rafStop = false;
                        window.__maxRafGap = 0;
                        let last = performance.now();
                        function tick(now) {
                            const gap = now - last;
                            if (gap > window.__maxRafGap) window.__maxRafGap = gap;
                            last = now;
                            if (!window.__rafStop) requestAnimationFrame(tick);
                        }
                        requestAnimationFrame(tick);
                    }"""
                )
                t0 = time.time()
                import_transcript(page, large_file)
                elapsed_25k_ms = (time.time() - t0) * 1000
                assert page.locator(".msg-bubble, .system-row").count() <= 200, "Timeline must window visible messages"
                page.locator("#btn-toggle-search").click()
                t_search = time.time()
                page.locator("#search-input").fill("early-needle-25k")
                page.locator("#search-results button").first.wait_for(state="visible", timeout=5000)
                search_25k_ms = (time.time() - t_search) * 1000
                page.locator("#search-results button").first.click()
                assert "early-needle-25k" in page.locator(".msg-bubble.is-highlighted").inner_text()
                page.locator("#btn-toggle-search").click()

                # Media-heavy ZIP benchmark (~20 MB, 50 PNGs)
                t_zip_start = time.time()
                page.locator("#import-file-input").set_input_files(str(media_heavy_zip))
                page.locator('#modal-title:has-text("ZIP import preview")').wait_for(state="visible", timeout=15000)
                heavy_preview_ms = (time.time() - t_zip_start) * 1000

                t_zip_open = time.time()
                page.locator("#modal-footer button", has_text="Open chat").click()
                page.locator("#modal-root").wait_for(state="hidden", timeout=20000)
                heavy_open_ms = (time.time() - t_zip_open) * 1000
                assert page.locator(".msg-bubble, .system-row").count() <= 200
                # On-demand media: zero blob images mounted in timeline DOM until preview opened
                assert page.locator('#timeline img[src^="blob:"]').count() == 0
                max_raf_gap_ms = page.evaluate("() => { window.__rafStop = true; return window.__maxRafGap; }")

                results["benchmarks"] = {
                    "txt_25k_import_and_open_ms": round(elapsed_25k_ms, 1),
                    "txt_25k_search_ms": round(search_25k_ms, 1),
                    "media_heavy_zip_bytes": heavy_zip_bytes,
                    "media_heavy_zip_preview_ms": round(heavy_preview_ms, 1),
                    "media_heavy_zip_open_ms": round(heavy_open_ms, 1),
                    "max_main_thread_raf_gap_ms": round(max_raf_gap_ms, 1),
                }
            finally:
                ctx.close()

            # ------------------------------------------------------------------
            # SESSION 2: Restore .chatarchive.zip in a FRESH browser profile!
            # ------------------------------------------------------------------
            fresh_ctx = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_fresh),
                executable_path="/usr/bin/google-chrome",
                headless=True,
                accept_downloads=True,
                downloads_path=str(download_dir),
                viewport={"width": 1280, "height": 840},
                args=launch_args,
            )
            try:
                attach_context_guards(fresh_ctx, "127.0.0.1", port, loopback_requests, external_attempts, console_errors, page_errors, dialogs)
                fpage = fresh_ctx.pages[0] if fresh_ctx.pages else fresh_ctx.new_page()
                fpage.goto(base_url, wait_until="domcontentloaded")
                fpage.locator("#btn-restore-backup").wait_for(state="visible")
                assert fpage.locator("#saved-count").inner_text() == "0"

                fpage.locator("#restore-file-input").set_input_files(str(backup_zip_path))
                fpage.locator("#modal-dialog").wait_for(state="visible", timeout=10000)
                assert "Restore backup preview" in fpage.locator("#modal-title").inner_text()
                modal_txt = fpage.locator("#modal-body").inner_text()
                assert "Maya Patel" in modal_txt
                assert "8 linked" in modal_txt
                fpage.locator("#modal-footer button", has_text="Restore chat").click()
                fpage.locator("#modal-root").wait_for(state="hidden", timeout=10000)

                assert fpage.locator(".msg-bubble, .system-row").count() == EXPECTED["demo-android.txt"]["messageCount"]
                assert fpage.locator("#me-select").input_value() == "Maya Patel"
                assert fpage.locator(".msg-row.is-me").count() == EXPECTED["demo-android.txt"]["senders"]["Maya Patel"]
                assert fpage.locator(".att-card .pill-linked").count() == 8

                # Preview restored image & download restored PDF byte-identical
                fpage.locator('.att-card', has_text="IMG-20261218-WA0001.jpg").locator("button", has_text="Open image").click()
                fpage.wait_for_function("() => { const i = document.querySelector('#modal-body img.preview-img'); return i && i.complete && i.naturalWidth > 0; }")
                fpage.keyboard.press("Escape")
                fpage.locator("#modal-root").wait_for(state="hidden")

                with fpage.expect_download() as rdl_info:
                    fpage.locator('.att-card', has_text="itinerary.pdf").locator("button", has_text="Download").click()
                rdl = rdl_info.value
                rdl_path = download_dir / f"restored_{rdl.suggested_filename}"
                rdl.save_as(str(rdl_path))
                assert rdl_path.read_bytes() == (ATT / "itinerary.pdf").read_bytes()
                results["fresh_profile_backup_restore"] = "pass"
            finally:
                fresh_ctx.close()

            # ------------------------------------------------------------------
            # SESSION 3: Reopen original profile -> test Persistence, Quota, Clear All Local Data
            # ------------------------------------------------------------------
            ctx2 = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_dir),
                executable_path="/usr/bin/google-chrome",
                headless=True,
                accept_downloads=True,
                downloads_path=str(download_dir),
                viewport={"width": 1280, "height": 840},
                args=launch_args,
            )
            try:
                attach_context_guards(ctx2, "127.0.0.1", port, loopback_requests, external_attempts, console_errors, page_errors, dialogs)
                page2 = ctx2.pages[0] if ctx2.pages else ctx2.new_page()
                page2.goto(base_url, wait_until="domcontentloaded")
                page2.locator("#saved-chats-list .saved-item").first.wait_for(state="visible", timeout=5000)
                assert page2.locator("#saved-count").inner_text() == "1"
                assert "Local data:" in page2.locator("#storage-estimate").inner_text()

                # Reopen saved chat & verify Quota error recovery + Clear all local data
                page2.locator("#saved-chats-list button", has_text="Open").first.click()
                page2.locator(".msg-bubble").first.wait_for(state="visible", timeout=10000)
                assert page2.locator("#me-select").input_value() == "Maya Patel"
                assert page2.locator(".att-card .pill-linked").count() == 8

                page2.evaluate(
                    """() => {
                        window.__origPut = IDBObjectStore.prototype.put;
                        IDBObjectStore.prototype.put = function() {
                            throw new DOMException('Simulated quota exceeded', 'QuotaExceededError');
                        };
                    }"""
                )
                page2.locator("#me-select").select_option("Dev Kulkarni")
                page2.locator("#btn-save-chat").click()
                page2.locator("#status-banner.is-error").wait_for(state="visible", timeout=5000)
                page2.evaluate("() => { IDBObjectStore.prototype.put = window.__origPut; delete window.__origPut; }")

                # Confirmed Clear all local data wipes all 3 IndexedDB stores
                page2.locator("#btn-clear-all-data").click()
                page2.locator("#modal-dialog").wait_for(state="visible")
                assert "Clear all local data?" in page2.locator("#modal-title").inner_text()
                page2.locator("#modal-footer button", has_text="Clear all local data").click()
                page2.locator("#modal-root").wait_for(state="hidden")
                assert page2.locator("#saved-count").inner_text() == "0"

                store_counts = page2.evaluate(
                    """() => new Promise((res, rej) => {
                        const r = indexedDB.open('chat-archive-reader-db', 1);
                        r.onsuccess = () => {
                            const db = r.result;
                            const tx = db.transaction(['chats', 'transcripts', 'files'], 'readonly');
                            const out = {};
                            for (const s of ['chats', 'transcripts', 'files']) {
                                const c = tx.objectStore(s).count();
                                c.onsuccess = () => { out[s] = c.result; };
                            }
                            tx.oncomplete = () => { db.close(); res(out); };
                            tx.onerror = () => { db.close(); rej(tx.error); };
                        };
                        r.onerror = () => rej(r.error);
                    })"""
                )
                assert store_counts == {"chats": 0, "transcripts": 0, "files": 0}
                results["persistence_and_clear_all_local_data"] = "pass"
            finally:
                ctx2.close()

            # ------------------------------------------------------------------
            # SESSION 4: GitHub Pages Subpath + Real <meta> CSP + Shared Origin + Offline Reopening
            # ------------------------------------------------------------------
            cert_path, key_path, spki_b64 = generate_self_signed_cert(cert_dir)
            pages_subpath = "/WhatsApp-Chat-Backup-/"
            pages_httpd, pages_port, _ = start_pages_subpath_https_server(WEB_DIR, pages_subpath, cert_path, key_path)
            pages_url = f"https://rishi5429.github.io:{pages_port}{pages_subpath}"

            pages_args = [
                *launch_args,
                f"--host-resolver-rules=MAP rishi5429.github.io 127.0.0.1",
                f"--ignore-certificate-errors-spki-list={spki_b64}",
            ]
            ctx_pages = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_pages),
                executable_path="/usr/bin/google-chrome",
                headless=True,
                accept_downloads=True,
                downloads_path=str(download_dir),
                viewport={"width": 1280, "height": 840},
                args=pages_args,
            )
            try:
                attach_context_guards(
                    ctx_pages,
                    "rishi5429.github.io",
                    pages_port,
                    pages_requests,
                    external_attempts,
                    console_errors,
                    page_errors,
                    dialogs,
                )
                ppage = ctx_pages.pages[0] if ctx_pages.pages else ctx_pages.new_page()
                ppage.goto(pages_url, wait_until="networkidle")
                ppage.locator("#btn-welcome-import").wait_for(state="visible", timeout=10000)

                # Verify shared GitHub Pages host forces session-only mode
                assert "Session-only mode" in ppage.locator("#origin-policy-note").inner_text()

                # Verify <meta> CSP blocks inline scripts, inline handlers, and external fetches on hosted page (without server.py headers!)
                csp_check = ppage.evaluate(
                    """async () => {
                        const violations = [];
                        const handler = (e) => violations.push({ directive: e.effectiveDirective, blocked: e.blockedURI });
                        document.addEventListener('securitypolicyviolation', handler);
                        const s = document.createElement('script');
                        s.textContent = 'window.__cspInlineRan = true;';
                        document.head.appendChild(s);
                        const probeBtn = document.createElement('button');
                        probeBtn.id = 'csp-probe-btn';
                        probeBtn.setAttribute('onclick', 'window.__cspAttrRan = true;');
                        probeBtn.textContent = 'probe';
                        document.body.appendChild(probeBtn);
                        let fetchBlocked = false;
                        try { await fetch('https://evil.example/leak'); } catch { fetchBlocked = true; }
                        await new Promise(r => setTimeout(r, 80));
                        return {
                            inlineRan: Boolean(window.__cspInlineRan),
                            fetchBlocked,
                            violations,
                        };
                    }"""
                )
                ppage.locator("#csp-probe-btn").click()
                attr_ran = ppage.evaluate(
                    """() => {
                        const btn = document.getElementById('csp-probe-btn');
                        if (btn) btn.remove();
                        return Boolean(window.__cspAttrRan);
                    }"""
                )
                assert not csp_check["inlineRan"], "Hosted <meta> CSP must block inline <script>"
                assert not attr_ran, "Hosted <meta> CSP must block inline onclick handlers"
                assert csp_check["fetchBlocked"], "Hosted <meta> CSP must block external fetch()"
                directives = {v["directive"] for v in csp_check["violations"]}
                assert any(d.startswith("script-src") for d in directives), f"Expected script-src violation, got {csp_check['violations']}"
                assert any(d.startswith("connect-src") for d in directives), f"Expected connect-src violation, got {csp_check['violations']}"

                # Wait for scoped Service Worker to finish installing and caching ONLY app shell assets
                sw_info = ppage.evaluate(
                    """async () => {
                        const reg = await navigator.serviceWorker.ready;
                        const names = await caches.keys();
                        const cache = await caches.open(names[0]);
                        const keys = await cache.keys();
                        return {
                            scope: reg.scope,
                            cacheNames: names,
                            cachedUrls: keys.map(k => k.url),
                        };
                    }"""
                )
                assert sw_info["scope"].endswith(pages_subpath), f"Unexpected SW scope: {sw_info['scope']}"
                assert all(pages_subpath in u for u in sw_info["cachedUrls"])
                assert len(sw_info["cachedUrls"]) >= 14

                # Stop the HTTPS server completely & reload offline!
                pages_httpd.shutdown()
                pages_httpd.server_close()
                pages_httpd = None
                ctx_pages.set_offline(True)

                ppage.reload(wait_until="domcontentloaded")
                ppage.locator("#btn-welcome-import").wait_for(state="visible", timeout=10000)

                # Perform full ZIP import + search + backup + restore WHILE COMPLETELY OFFLINE on GitHub Pages subpath!
                ppage.locator("#import-file-input").set_input_files(str(iphone_zip))
                ppage.locator("#modal-dialog").wait_for(state="visible", timeout=10000)
                ppage.locator("#modal-footer button", has_text="Open chat").click()
                ppage.locator("#modal-root").wait_for(state="hidden", timeout=10000)

                assert ppage.locator("#btn-save-chat").is_disabled()
                assert "Session-only host" in ppage.locator("#btn-save-chat").inner_text()

                ppage.locator("#btn-toggle-search").click()
                ppage.locator("#search-input").fill("00000001-itinerary.pdf")
                ppage.locator("#search-results button").first.wait_for(state="visible", timeout=5000)
                ppage.locator("#search-results button").first.click()
                assert ppage.locator(".msg-bubble.is-highlighted").count() == 1

                # Download backup while offline & restore it while offline
                ppage.locator("#btn-download-backup").click()
                ppage.locator("#modal-dialog").wait_for(state="visible")
                with ppage.expect_download() as off_dl:
                    ppage.locator("#modal-footer button", has_text="Download unencrypted").click()
                off_bk_path = download_dir / f"offline_{off_dl.value.suggested_filename}"
                off_dl.value.save_as(str(off_bk_path))
                ppage.locator("#modal-root").wait_for(state="hidden", timeout=10000)

                ppage.locator("#restore-file-input").set_input_files(str(off_bk_path))
                ppage.locator("#modal-dialog").wait_for(state="visible", timeout=10000)
                ppage.locator("#modal-footer button", has_text="Restore chat").click()
                ppage.locator("#modal-root").wait_for(state="hidden", timeout=10000)
                assert ppage.locator('.att-card', has_text="00000001-itinerary.pdf").locator(".pill-linked").count() == 1

                # Confirm Service Worker CacheStorage still contains zero chat contents or media
                sw_after = ppage.evaluate(
                    """async () => {
                        const names = await caches.keys();
                        const cache = await caches.open(names[0]);
                        const keys = await cache.keys();
                        return keys.map(k => k.url);
                    }"""
                )
                assert sw_after == sw_info["cachedUrls"], "Service Worker cache must only hold versioned app shell assets"

                results["github_pages_subpath_csp_and_offline_reopen"] = "pass"
            finally:
                ctx_pages.close()

        # Verify zero unintended console errors (filtering out only our intentional CSP probe messages from Session 4)
        unexpected_console_errors = [
            msg for msg in console_errors
            if "evil.example" not in msg and "Content Security Policy" not in msg and "unsafe-inline" not in msg
        ]

        assert len(external_attempts) == 0, f"Unexpected external requests escaped browser: {external_attempts}"
        assert len(unexpected_console_errors) == 0, f"Unexpected console errors: {unexpected_console_errors}"
        assert len(page_errors) == 0, f"Page errors detected: {page_errors}"
        assert len(dialogs) == 0, f"Unexpected JS dialogs: {dialogs}"

        # Audit EVERY captured request across loopback and GitHub Pages sessions!
        assert_no_leaked_data_in_requests(loopback_requests, f"http://127.0.0.1:{port}/")
        assert_no_leaked_data_in_requests(pages_requests, f"https://rishi5429.github.io:{pages_port}/WhatsApp-Chat-Backup-/")

        server_log.close()
        server_log_text = server_log_path.read_text(encoding="utf-8", errors="replace")
        for secret_sample in SECRET_TEST_MARKERS:
            assert secret_sample not in server_log_text, f"Sensitive value leaked in server log: {secret_sample}"

        results["loopback_asset_requests_count"] = len([r for r in loopback_requests if not r["url"].startswith("blob:")])
        results["pages_asset_requests_count"] = len([r for r in pages_requests if not r["url"].startswith("blob:")])
        results["leaked_data_in_requests"] = 0
        results["server_log_privacy"] = "pass"
        print(json.dumps(results, indent=2))
        return 0
    finally:
        if pages_httpd is not None:
            try:
                pages_httpd.shutdown()
                pages_httpd.server_close()
            except Exception:
                pass
        try:
            server_log.close()
        except Exception:
            pass
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(work_tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
