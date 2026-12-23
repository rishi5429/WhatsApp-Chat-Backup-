#!/usr/bin/env python3
"""Offline-only loopback HTTP server for Chat Archive Reader.

Serves an exact allowlist of static frontend assets from ./web over 127.0.0.1
with strict security headers and zero access to user chats or attachments.
"""

from __future__ import annotations

import argparse
import errno
import ipaddress
import posixpath
import signal
import sys
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, Optional, Tuple
from urllib.parse import urlsplit

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = (BASE_DIR / "web").resolve()

# Exact static asset allowlist: URL path -> (relative filename in web/, Content-Type)
ALLOWLIST: Dict[str, Tuple[str, str]] = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/config.js": ("config.js", "text/javascript; charset=utf-8"),
    "/origin-policy.js": ("origin-policy.js", "text/javascript; charset=utf-8"),
    "/parser.js": ("parser.js", "text/javascript; charset=utf-8"),
    "/matcher.js": ("matcher.js", "text/javascript; charset=utf-8"),
    "/media.js": ("media.js", "text/javascript; charset=utf-8"),
    "/storage.js": ("storage.js", "text/javascript; charset=utf-8"),
    "/zip.js": ("zip.js", "text/javascript; charset=utf-8"),
    "/demo.js": ("demo.js", "text/javascript; charset=utf-8"),
    "/worker.js": ("worker.js", "text/javascript; charset=utf-8"),
    "/sw.js": ("sw.js", "text/javascript; charset=utf-8"),
    "/vendor/fflate.js": ("vendor/fflate.js", "text/javascript; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
}

# Strict offline Content-Security-Policy (no external hosts, no inline script/style, no eval).
CSP_HEADER = "; ".join(
    [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' blob:",
        "media-src 'self' blob:",
        "worker-src 'self'",
        "connect-src 'self'",
        "font-src 'self'",
        "object-src 'none'",
        "frame-src 'none'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ]
)

SECURITY_HEADERS: Tuple[Tuple[str, str], ...] = (
    ("Content-Security-Policy", CSP_HEADER),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("X-Frame-Options", "DENY"),
    ("Cross-Origin-Opener-Policy", "same-origin"),
    ("Cross-Origin-Embedder-Policy", "require-corp"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
    (
        "Permissions-Policy",
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    ),
    ("Cache-Control", "no-store"),
)

ALLOWED_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
ALLOWED_METHODS = {"GET", "HEAD"}


def is_loopback_bind_host(host: str) -> bool:
    """Return True only for explicit loopback addresses."""
    normalized = host.strip().lower()
    if normalized == "localhost":
        return True
    try:
        return ipaddress.ip_address(normalized).is_loopback
    except ValueError:
        return False


def is_allowed_host_header(host_header: Optional[str], expected_port: int) -> bool:
    """Validate Host header to prevent DNS rebinding against the local server."""
    if not host_header:
        return False
    raw = host_header.strip().lower()
    if not raw or any(ch in raw for ch in (" ", "\t", "/", "@", "\\")):
        return False

    hostname = raw
    port: Optional[int] = None
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return False
        hostname = raw[1:end]
        rest = raw[end + 1 :]
        if rest:
            if not rest.startswith(":"):
                return False
            try:
                port = int(rest[1:])
            except ValueError:
                return False
    elif ":" in raw:
        parts = raw.rsplit(":", 1)
        if ":" in parts[0]:
            return False
        hostname = parts[0]
        try:
            port = int(parts[1])
        except ValueError:
            return False

    if hostname not in ALLOWED_LOOPBACK_HOSTS:
        return False
    if port is not None and port != expected_port:
        return False
    return True


def resolve_allowlisted_asset(raw_path: str) -> Optional[Tuple[Path, str]]:
    """Resolve an exact allowlisted request target inside WEB_DIR, or return None."""
    if not raw_path or not raw_path.startswith("/"):
        return None
    # Reject raw percent-encoding tricks, backslashes, null bytes, or control chars.
    if "%" in raw_path or "\\" in raw_path or "\x00" in raw_path:
        return None
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw_path):
        return None

    parsed = urlsplit(raw_path)
    # Disallow scheme/netloc/fragments or unexpected query strings in static paths.
    if parsed.scheme or parsed.netloc:
        return None
    path = parsed.path
    # Reject double slashes or dot segments.
    if "//" in path or "/." in path or path.endswith("/."):
        return None
    if path != "/" and posixpath.normpath(path) != path:
        return None

    entry = ALLOWLIST.get(path)
    if entry is None:
        return None

    rel_name, content_type = entry
    candidate = (WEB_DIR / rel_name)
    # Reject symlinks pointing outside WEB_DIR (or symlinks altogether for strict safety).
    try:
        if candidate.is_symlink():
            return None
        resolved = candidate.resolve(strict=True)
        resolved.relative_to(WEB_DIR)
        if not resolved.is_file():
            return None
    except (OSError, ValueError):
        return None

    return resolved, content_type


class ChatArchiveHandler(BaseHTTPRequestHandler):
    """Static-only handler with strict allowlist and privacy-safe logging."""

    server_version = "ChatArchiveReader"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def version_string(self) -> str:
        return self.server_version

    def _raw_request_target(self) -> str:
        """Extract the raw request target before BaseHTTPRequestHandler normalizes '//'."""
        raw_line = getattr(self, "raw_requestline", b"")
        try:
            text = raw_line.decode("iso-8859-1")
        except Exception:
            return getattr(self, "path", "")
        parts = text.strip().split()
        if len(parts) >= 2:
            return parts[1]
        return getattr(self, "path", "")

    def _apply_security_headers(self) -> None:
        for name, value in SECURITY_HEADERS:
            self.send_header(name, value)

    def _send_bytes(
        self,
        status: HTTPStatus,
        body: bytes,
        content_type: str,
        head_only: bool = False,
        extra_headers: Tuple[Tuple[str, str], ...] = (),
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self._apply_security_headers()
        for name, value in extra_headers:
            self.send_header(name, value)
        self.end_headers()
        if not head_only and body:
            self.wfile.write(body)

    def _send_empty(
        self,
        status: HTTPStatus,
        extra_headers: Tuple[Tuple[str, str], ...] = (),
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self._apply_security_headers()
        for name, value in extra_headers:
            self.send_header(name, value)
        self.end_headers()

    def _check_request_guards(self) -> bool:
        expected_port = self.server.server_address[1]
        if not is_allowed_host_header(self.headers.get("Host"), expected_port):
            self._send_bytes(
                HTTPStatus.FORBIDDEN,
                b"Forbidden: invalid Host header.\n",
                "text/plain; charset=utf-8",
                head_only=(self.command == "HEAD"),
            )
            return False
        # Reject unexpected request bodies on GET/HEAD.
        content_length = self.headers.get("Content-Length")
        if content_length not in (None, "0") or self.headers.get("Transfer-Encoding"):
            self._send_bytes(
                HTTPStatus.BAD_REQUEST,
                b"Bad request: request body not allowed.\n",
                "text/plain; charset=utf-8",
                head_only=(self.command == "HEAD"),
            )
            return False
        return True

    def _serve_static(self, head_only: bool) -> None:
        if not self._check_request_guards():
            return

        raw_target = self._raw_request_target()
        # Silently return 204 for legacy /favicon.ico requests (app uses /favicon.svg).
        parsed = urlsplit(raw_target)
        if raw_target == "/favicon.ico" and not parsed.query:
            self._send_empty(HTTPStatus.NO_CONTENT)
            return

        # Allow only empty query strings on static routes.
        if parsed.query or "#" in raw_target:
            self._send_bytes(
                HTTPStatus.NOT_FOUND,
                b"Not found.\n",
                "text/plain; charset=utf-8",
                head_only=head_only,
            )
            return

        asset = resolve_allowlisted_asset(raw_target)
        if asset is None:
            self._send_bytes(
                HTTPStatus.NOT_FOUND,
                b"Not found.\n",
                "text/plain; charset=utf-8",
                head_only=head_only,
            )
            return

        file_path, content_type = asset
        try:
            data = file_path.read_bytes()
        except OSError:
            self._send_bytes(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                b"Internal server error.\n",
                "text/plain; charset=utf-8",
                head_only=head_only,
            )
            return

        self._send_bytes(HTTPStatus.OK, data, content_type, head_only=head_only)

    def _reject_method(self) -> None:
        self._send_bytes(
            HTTPStatus.METHOD_NOT_ALLOWED,
            b"Method not allowed.\n",
            "text/plain; charset=utf-8",
            head_only=False,
            extra_headers=(("Allow", "GET, HEAD"),),
        )

    def do_GET(self) -> None:  # noqa: N802
        self._serve_static(head_only=False)

    def do_HEAD(self) -> None:  # noqa: N802
        self._serve_static(head_only=True)

    def do_POST(self) -> None:  # noqa: N802
        self._reject_method()

    def do_PUT(self) -> None:  # noqa: N802
        self._reject_method()

    def do_DELETE(self) -> None:  # noqa: N802
        self._reject_method()

    def do_PATCH(self) -> None:  # noqa: N802
        self._reject_method()

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._reject_method()

    def do_TRACE(self) -> None:  # noqa: N802
        self._reject_method()

    def do_CONNECT(self) -> None:  # noqa: N802
        self._reject_method()

    def send_error(self, code: int, message: Optional[str] = None, explain: Optional[str] = None) -> None:
        """Override default HTML error response so security headers always apply."""
        try:
            status = HTTPStatus(code)
        except ValueError:
            status = HTTPStatus.INTERNAL_SERVER_ERROR
        body = f"{status.value} {status.phrase}\n".encode("utf-8")
        self._send_bytes(
            status,
            body,
            "text/plain; charset=utf-8",
            head_only=(getattr(self, "command", None) == "HEAD"),
        )

    def log_message(self, format: str, *args: object) -> None:
        """Emit minimal operational logs without arbitrary paths, queries, or payloads."""
        if getattr(self.server, "quiet_logs", False):
            return
        # Never log raw request paths, query strings, headers, or bodies.
        method = getattr(self, "command", "-")
        if method not in ALLOWED_METHODS:
            method = "OTHER"
        raw_target = self._raw_request_target()
        parsed_path = urlsplit(raw_target).path if raw_target else ""
        route = raw_target if raw_target in ALLOWLIST or raw_target == "/favicon.ico" else "<non-allowlisted>"
        if parsed_path != raw_target:
            route = "<non-allowlisted>"
        status_code = "-"
        if len(args) >= 2:
            status_code = str(args[1])
        sys.stderr.write(f"[server] {method} {route} -> {status_code}\n")
        sys.stderr.flush()

    def handle_one_request(self) -> None:
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True


class LoopbackServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: Tuple[str, int], quiet_logs: bool = False) -> None:
        self.quiet_logs = quiet_logs
        super().__init__(server_address, ChatArchiveHandler)


def create_server(host: str = "127.0.0.1", port: int = 8000, quiet_logs: bool = False) -> LoopbackServer:
    """Create a loopback-only HTTP server instance."""
    if not is_loopback_bind_host(host):
        raise ValueError("Refusing to bind to a non-loopback address. Use 127.0.0.1, ::1, or localhost.")
    return LoopbackServer((host, port), quiet_logs=quiet_logs)


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run Chat Archive Reader locally on loopback (offline-only, no external requests)."
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Loopback address to bind (default: 127.0.0.1). Non-loopback addresses are rejected.",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=8000,
        help="Port to listen on (default: 8000; use 0 for an ephemeral port).",
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="Suppress per-request operational logs.",
    )
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)

    if not (0 <= args.port <= 65535):
        sys.stderr.write("Error: --port must be between 0 and 65535.\n")
        return 2

    if not WEB_DIR.is_dir():
        sys.stderr.write(f"Error: web asset directory not found at {WEB_DIR}\n")
        return 1

    try:
        server = create_server(host=args.host, port=args.port, quiet_logs=args.quiet)
    except ValueError as exc:
        sys.stderr.write(f"Error: {exc}\n")
        return 2
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE:
            sys.stderr.write(f"Error: port {args.port} is already in use. Try --port 8080.\n")
        else:
            sys.stderr.write(f"Error: unable to start server: {exc}\n")
        return 1

    host, port = server.server_address[0], server.server_address[1]
    url_host = f"[{host}]" if ":" in host else host
    sys.stdout.write(
        f"Chat Archive Reader running at http://{url_host}:{port}/\n"
        "Mode: loopback-only, offline, read-only static assets (Ctrl+C to stop).\n"
    )
    sys.stdout.flush()

    def _handle_stop(_signum: int, _frame: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGINT, _handle_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_stop)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.stdout.write("\nStopping Chat Archive Reader.\n")
        sys.stdout.flush()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
