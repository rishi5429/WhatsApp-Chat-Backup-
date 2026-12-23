"""Unit tests for the offline loopback HTTP server (server.py)."""

from __future__ import annotations

import http.client
import io
import os
import sys
import threading
import unittest
from contextlib import redirect_stderr
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class ServerSecurityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.httpd = server.create_server(host="127.0.0.1", port=0, quiet_logs=False)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def _raw_request(self, method: str, path: str, headers: dict[str, str] | None = None, body: bytes | None = None) -> tuple[http.client.HTTPResponse, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            req_headers = {"Host": f"127.0.0.1:{self.port}"}
            if headers:
                req_headers.update(headers)
            conn.request(method, path, body=body, headers=req_headers)
            resp = conn.getresponse()
            data = resp.read()
            return resp, data
        finally:
            conn.close()

    def test_rejects_non_loopback_bind(self) -> None:
        for bad_host in ("0.0.0.0", "192.168.1.5", "8.8.8.8", "::"):
            with self.assertRaises(ValueError):
                server.create_server(host=bad_host, port=0)

    def test_allowlisted_assets_served_with_security_headers(self) -> None:
        routes = (
            "/",
            "/index.html",
            "/styles.css",
            "/app.js",
            "/config.js",
            "/origin-policy.js",
            "/parser.js",
            "/matcher.js",
            "/media.js",
            "/storage.js",
            "/zip.js",
            "/demo.js",
            "/worker.js",
            "/sw.js",
            "/vendor/fflate.js",
            "/favicon.svg",
        )
        for route in routes:
            resp, data = self._raw_request("GET", route)
            self.assertEqual(resp.status, 200, f"Expected 200 for {route}")
            self.assertGreater(len(data), 0)
            csp = resp.getheader("Content-Security-Policy") or ""
            self.assertIn("default-src 'none'", csp)
            self.assertIn("script-src 'self'", csp)
            self.assertNotIn("unsafe-inline", csp)
            self.assertNotIn("unsafe-eval", csp)
            self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
            self.assertEqual(resp.getheader("Referrer-Policy"), "no-referrer")
            self.assertEqual(resp.getheader("X-Frame-Options"), "DENY")
            self.assertEqual(resp.getheader("Cross-Origin-Opener-Policy"), "same-origin")
            self.assertEqual(resp.getheader("Cross-Origin-Embedder-Policy"), "require-corp")
            self.assertEqual(resp.getheader("Cross-Origin-Resource-Policy"), "same-origin")
            self.assertEqual(resp.getheader("Cache-Control"), "no-store")
            self.assertEqual(resp.getheader("Server"), "ChatArchiveReader")

    def test_head_returns_headers_with_empty_body(self) -> None:
        resp, data = self._raw_request("HEAD", "/index.html")
        self.assertEqual(resp.status, 200)
        self.assertEqual(data, b"")
        self.assertGreater(int(resp.getheader("Content-Length") or "0"), 0)

    def test_favicon_ico_returns_204(self) -> None:
        resp, data = self._raw_request("GET", "/favicon.ico")
        self.assertEqual(resp.status, 204)
        self.assertEqual(data, b"")

    def test_non_allowlisted_and_traversal_paths_blocked(self) -> None:
        blocked_paths = [
            "/server.py",
            "/README.md",
            "/../server.py",
            "/..%2fserver.py",
            "/%2e%2e/server.py",
            "/web/index.html",
            "/fixtures/demo-android.txt",
            "/.git/config",
            "/.nojekyll",
            "/vendor/",
            "/vendor/fflate.LICENSE.txt",
            "/vendor/../server.py",
            "//index.html",
            "//evil.example",
            "/index.html?chat=secret-name",
            "/index.html#frag",
            "/styles.css\\..\\server.py",
            "/nonexistent",
        ]
        for path in blocked_paths:
            resp, _ = self._raw_request("GET", path)
            self.assertEqual(resp.status, 404, f"Expected 404 for {path}")
            self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")

    def test_symlink_escape_rejected(self) -> None:
        link_path = server.WEB_DIR / "tmp_symlink_test.js"
        try:
            os.symlink(ROOT / "server.py", link_path)
            self.assertIsNone(server.resolve_allowlisted_asset("/tmp_symlink_test.js"))
        finally:
            if link_path.is_symlink() or link_path.exists():
                link_path.unlink()

    def test_disallowed_methods_return_405(self) -> None:
        for method in ("POST", "PUT", "DELETE", "PATCH", "OPTIONS", "TRACE"):
            resp, _ = self._raw_request(method, "/index.html")
            self.assertEqual(resp.status, 405, f"Expected 405 for {method}")
            self.assertEqual(resp.getheader("Allow"), "GET, HEAD")
            self.assertEqual(resp.getheader("X-Frame-Options"), "DENY")

    def test_host_header_rebinding_rejected(self) -> None:
        for bad_host in ("evil.example", "127.0.0.1.evil.example", f"127.0.0.1:{self.port + 1}", "evil:8000", ""):
            resp, _ = self._raw_request("GET", "/", headers={"Host": bad_host})
            self.assertEqual(resp.status, 403, f"Expected 403 for Host={bad_host!r}")

    def test_get_with_request_body_rejected(self) -> None:
        resp, _ = self._raw_request("GET", "/", headers={"Content-Length": "11"}, body=b"secret chat")
        self.assertEqual(resp.status, 400)

    def test_logs_omit_sensitive_paths_and_queries(self) -> None:
        stderr_buf = io.StringIO()
        with redirect_stderr(stderr_buf):
            self._raw_request("GET", "/secret-private-chat-name.txt?token=supersecret123")
            self._raw_request("POST", "/upload-my-diary", body=b"private body content")
        logged = stderr_buf.getvalue()
        self.assertNotIn("secret-private-chat-name", logged)
        self.assertNotIn("supersecret123", logged)
        self.assertNotIn("upload-my-diary", logged)
        self.assertNotIn("private body content", logged)
        self.assertIn("<non-allowlisted>", logged)


if __name__ == "__main__":
    unittest.main()
