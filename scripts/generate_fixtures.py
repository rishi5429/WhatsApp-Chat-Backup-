#!/usr/bin/env python3
"""Generate deterministic synthetic WhatsApp exports, media samples, and expected results.

All names, messages, phone numbers, and attachments are 100% fictional.
Uses Pillow and PyAV only at fixture-generation time; the reader app itself has
zero runtime dependencies.
"""

from __future__ import annotations

import argparse
import json
import math
import struct
import wave
import zipfile
from pathlib import Path
from typing import Any, Dict, List

import av
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = ROOT / "fixtures"
ATTACHMENTS_DIR = FIXTURES_DIR / "attachments"
DUP_A_DIR = ATTACHMENTS_DIR / "duplicates" / "folder-a"
DUP_B_DIR = ATTACHMENTS_DIR / "duplicates" / "folder-b"
EDGE_DIR = FIXTURES_DIR / "edge"


def ensure_dirs() -> None:
    for d in (FIXTURES_DIR, ATTACHMENTS_DIR, DUP_A_DIR, DUP_B_DIR, EDGE_DIR):
        d.mkdir(parents=True, exist_ok=True)


def make_sample_image(path: Path, fmt: str, size: tuple[int, int], bg: tuple[int, int, int], accent: tuple[int, int, int], label: str) -> None:
    img = Image.new("RGB", size, bg)
    draw = ImageDraw.Draw(img)
    w, h = size
    # Clean geometric synthetic trail map / card artwork (no real photos).
    draw.rectangle((10, 10, w - 10, h - 10), outline=accent, width=4)
    draw.line((28, h - 42, w // 3, h // 2, (2 * w) // 3, h // 3, w - 28, 56), fill=accent, width=6)
    for cx, cy in ((28, h - 42), (w // 3, h // 2), ((2 * w) // 3, h // 3), (w - 28, 56)):
        draw.ellipse((cx - 8, cy - 8, cx + 8, cy + 8), fill=(255, 255, 255), outline=accent, width=3)
    draw.text((24, 22), label, fill=(28, 36, 38))
    if fmt == "JPEG":
        img.save(path, format="JPEG", quality=88)
    else:
        img.save(path, format="PNG")


def make_wav_audio(path: Path, duration_sec: float = 1.2, sample_rate: int = 16000) -> None:
    num_samples = int(duration_sec * sample_rate)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(num_samples):
            t = i / sample_rate
            freq = 440.0 if t < 0.4 else (554.37 if t < 0.8 else 659.25)
            # Smooth fade in/out envelope to avoid clicks.
            env = 1.0
            local_t = t % 0.4
            if local_t < 0.03:
                env = local_t / 0.03
            elif local_t > 0.35:
                env = max(0.0, (0.4 - local_t) / 0.05)
            sample = int(9000 * env * math.sin(2.0 * math.pi * freq * t))
            frames += struct.pack("<h", sample)
        wf.writeframes(bytes(frames))


def make_video_mp4(path: Path, width: int = 160, height: int = 120, fps: int = 10, seconds: int = 1) -> None:
    """Create a valid, tiny H.264 (yuv420p) MP4 clip via PyAV."""
    container = av.open(str(path), mode="w", format="mp4")
    try:
        stream = container.add_stream("libx264", rate=fps)
        stream.width = width
        stream.height = height
        stream.pix_fmt = "yuv420p"
        stream.options = {"preset": "ultrafast", "crf": "28", "movflags": "+faststart"}

        total_frames = fps * seconds
        for idx in range(total_frames):
            img = Image.new("RGB", (width, height), (242, 239, 232))
            draw = ImageDraw.Draw(img)
            bar_x = 12 + int((width - 44) * (idx / max(1, total_frames - 1)))
            draw.rectangle((6, 6, width - 6, height - 6), outline=(15, 92, 92), width=3)
            draw.ellipse((bar_x, height // 2 - 12, bar_x + 24, height // 2 + 12), fill=(15, 92, 92))
            draw.text((14, 14), f"DEMO {idx + 1}", fill=(28, 36, 38))
            frame = av.VideoFrame.from_image(img)
            for packet in stream.encode(frame):
                container.mux(packet)

        for packet in stream.encode():
            container.mux(packet)
    finally:
        container.close()


def make_video_webm(path: Path, width: int = 160, height: int = 120, fps: int = 10, seconds: int = 1) -> None:
    """Create a valid, tiny VP8 WebM clip via PyAV (plays in both Chrome and Chromium)."""
    container = av.open(str(path), mode="w", format="webm")
    try:
        stream = container.add_stream("libvpx", rate=fps)
        stream.width = width
        stream.height = height
        stream.pix_fmt = "yuv420p"
        stream.bit_rate = 120000

        total_frames = fps * seconds
        for idx in range(total_frames):
            img = Image.new("RGB", (width, height), (234, 244, 242))
            draw = ImageDraw.Draw(img)
            bar_x = 12 + int((width - 44) * (idx / max(1, total_frames - 1)))
            draw.rectangle((6, 6, width - 6, height - 6), outline=(15, 92, 92), width=3)
            draw.rectangle((bar_x, height // 2 - 10, bar_x + 24, height // 2 + 10), fill=(15, 92, 92))
            draw.text((14, 14), f"WEBM {idx + 1}", fill=(28, 36, 38))
            frame = av.VideoFrame.from_image(img)
            for packet in stream.encode(frame):
                container.mux(packet)

        for packet in stream.encode():
            container.mux(packet)
    finally:
        container.close()


def _pdf_escape(text: str) -> bytes:
    safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    return safe.encode("latin-1", errors="replace")


def make_valid_pdf(path: Path, title: str, lines: List[str]) -> None:
    """Create a standards-compliant minimal PDF 1.4 document with valid xref table."""
    content_ops = [b"BT", b"/F1 16 Tf", b"50 760 Td", b"(" + _pdf_escape(title) + b") Tj", b"/F1 12 Tf", b"0 -28 Td"]
    for line in lines:
        content_ops.append(b"(" + _pdf_escape(line) + b") Tj")
        content_ops.append(b"0 -18 Td")
    content_ops.append(b"ET")
    stream_data = b"\n".join(content_ops)

    objects: List[bytes] = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        (
            b"3 0 obj\n"
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\n"
            b"endobj\n"
        ),
        b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        (
            f"5 0 obj\n<< /Length {len(stream_data)} >>\nstream\n".encode("ascii")
            + stream_data
            + b"\nendstream\nendobj\n"
        ),
    ]

    buf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: List[int] = [0]
    for obj in objects:
        offsets.append(len(buf))
        buf.extend(obj)

    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(offsets)}\n".encode("ascii"))
    buf.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))

    buf.extend(
        (
            f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n"
        ).encode("ascii")
    )
    path.write_bytes(bytes(buf))


def write_demo_android() -> None:
    """Group chat export (Android dash-delimited, unambiguous DMY because day > 12)."""
    lines = [
        "17/12/26, 18:40 - Messages and calls are end-to-end encrypted. No one outside of this chat can read or listen to them.",
        '17/12/26, 18:40 - Maya Patel created group "Weekend Trek Plan"',
        '17/12/26, 18:41 - Maya Patel changed the subject to "Trek: Sahyadri Plan"',
        "17/12/26, 18:42 - Maya Patel: नमस्कार मंडळी! उद्या सकाळी १० वाजता भेटूया का?",
        "17/12/26, 18:44 - Dev Kulkarni: बहुत बढ़िया! Yes, I am in ✅",
        "Note: let us meet at Gate 2 near the tea stall ☕",
        "",
        "Bring rain covers just in case.",
        "17/12/26, 18:46 - +91 98200 55102: Count me in too! Please double-check budget-draft.pdf before Saturday.",
        "17/12/26, 18:48 - Aarav Joshi: Here is the checklist page: https://example.org/trek-checklist",
        "18/12/26, 09:15 - Maya Patel: I added Dev Kulkarni to the spreadsheet",
        "18/12/26, 09:15 - Dev Kulkarni: Got it! Same-minute reply right after Maya.",
        "18/12/26, 09:18 - Maya Patel: IMG-20261218-WA0001.jpg (file attached)",
        "Morning trail map photo 🚀",
        "18/12/26, 09:20 - Dev Kulkarni: voice-note.wav (file attached)",
        "18/12/26, 09:22 - Aarav Joshi: clip-trail.webm (file attached)",
        "Short preview clip of the path",
        "18/12/26, 09:24 - Aarav Joshi: clip-trail.mp4 (file attached)",
        "18/12/26, 09:26 - Maya Patel: itinerary.pdf (file attached)",
        "Schedule PDF for everyone",
        "19/12/26, 10:05 - +91 98200 55102: <Media omitted>",
        "19/12/26, 10:08 - Dev Kulkarni: dup-photo.png (file attached)",
        "Two folders have dup-photo.png — needs review",
        "19/12/26, 10:12 - Aarav Joshi: trail-poster.png (file attached)",
        "19/12/26, 10:15 - Missed voice call",
        '20/12/26, 11:00 - Maya Patel: Safety check text: <img src=x onerror=alert(1)> <script>alert("xss")</script>',
    ]
    # Write UTF-8 with CRLF line endings to mimic typical Windows/Android export transfers.
    (FIXTURES_DIR / "demo-android.txt").write_bytes(("\r\n".join(lines) + "\r\n").encode("utf-8"))


def write_demo_android_direct() -> None:
    """Direct 1-to-1 Android chat export (unambiguous DMY)."""
    lines = [
        "17/12/26, 20:00 - Messages and calls are end-to-end encrypted.",
        "17/12/26, 20:01 - Maya Patel: Hi Dev, did you pack the lantern?",
        "17/12/26, 20:02 - Dev Kulkarni: Yes! Packing it right now.",
        "18/12/26, 07:30 - Maya Patel: diagram-route.png (file attached)",
        "Route sketch from parking",
        "18/12/26, 07:35 - Dev Kulkarni: Thanks, looks clear! See you soon 🎉",
    ]
    (FIXTURES_DIR / "demo-android-direct.txt").write_bytes(("\n".join(lines) + "\n").encode("utf-8"))


def write_demo_iphone() -> None:
    """iPhone bracketed export with 12-hour AM/PM times, seconds, bidi marks, and unambiguous DMY."""
    lrm = "\u200e"
    nnbsp = "\u202f"
    lines = [
        f"{lrm}[17/12/2026, 8:10:05{nnbsp}AM] Messages and calls are end-to-end encrypted.",
        f"[17/12/2026, 8:11:12{nnbsp}AM] Priya Nair: Good morning! Ready for the briefing?",
        f"[17/12/2026, 8:12:40{nnbsp}AM] Rohan Desai: होय, तयार आहे! Note: bring copy of plan-summary.pdf",
        f"{lrm}[17/12/2026, 8:14:00{nnbsp}AM] Priya Nair: {lrm}<attached: 00000001-itinerary.pdf>",
        "Updated morning schedule",
        f"{lrm}[18/12/2026, 1:05:33{nnbsp}PM] Rohan Desai: {lrm}image omitted",
        f"[18/12/2026, 1:05:33{nnbsp}PM] Priya Nair: Second message at the exact same second.",
        f"{lrm}[18/12/2026, 1:07:10{nnbsp}PM] Rohan Desai: {lrm}document omitted • packing-list.pdf",
        f"[18/12/2026, 1:09:45{nnbsp}PM] Priya Nair: Check notes at https://example.org/iphone-demo",
    ]
    # Include UTF-8 BOM to verify BOM stripping works cleanly.
    (FIXTURES_DIR / "demo-iphone.txt").write_bytes(b"\xef\xbb\xbf" + ("\n".join(lines) + "\n").encode("utf-8"))


def write_demo_ambiguous() -> None:
    """Ambiguous date fixture where DMY (day-first) and MDY (month-first) produce different dates."""
    lines = [
        "04/05/26, 09:00 - Maya Patel: Checking May 4 vs April 5.",
        "06/08/26, 14:20 - Dev Kulkarni: Checking Aug 6 vs June 8.",
        "07/09/26, 19:45 - Maya Patel: Both day-first and month-first are valid here.",
    ]
    (FIXTURES_DIR / "demo-ambiguous.txt").write_bytes(("\n".join(lines) + "\n").encode("utf-8"))


def write_edge_fixtures() -> None:
    # 1. Empty file
    (EDGE_DIR / "empty.txt").write_bytes(b"")
    # 2. Invalid UTF-8 bytes
    (EDGE_DIR / "invalid-utf8.txt").write_bytes(b"17/12/26, 10:00 - Maya: broken \xff\xfe bytes\n")
    # 3. Minimal ZIP archive containing a txt file (should be rejected with extract guidance)
    with zipfile.ZipFile(EDGE_DIR / "fake-archive.zip", "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("_chat.txt", "17/12/26, 10:00 - Maya: Hello from inside ZIP\n")
    # 4. Partial/malformed export (orphan line, suspect header, valid records)
    partial_lines = [
        "Orphan header note before first timestamp",
        "17/12/26, 10:00 - Maya Patel: Valid opening message",
        "32/13/26, 25:99 - Ghost: Invalid date and time header",
        "17/12/26, 10:05 - Dev Kulkarni: Valid closing message",
    ]
    (EDGE_DIR / "malformed-partial.txt").write_bytes(("\r\n".join(partial_lines) + "\r\n").encode("utf-8"))
    # 5. Active/dangerous formats (must NEVER render inline!)
    (EDGE_DIR / "active-xss.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">'
        '<script>alert("svg-xss")</script>'
        '<rect width="100" height="100" fill="red"/></svg>\n',
        encoding="utf-8",
    )
    (EDGE_DIR / "active-page.html").write_text(
        '<!doctype html><html><body><script>window.__xss=true;</script>active html</body></html>\n',
        encoding="utf-8",
    )
    (EDGE_DIR / "spoofed-image.png").write_text(
        "<!doctype html><html><body><script>alert(1)</script>not a png</body></html>\n",
        encoding="utf-8",
    )


def write_large_fixture(target: Path, count: int = 25000) -> None:
    """Optional 25,000-message synthetic performance fixture."""
    senders = ["Maya Patel", "Dev Kulkarni", "Aarav Joshi", "Priya Nair"]
    rows: List[str] = []
    for i in range(count):
        day = 13 + (i // 1000) % 15
        month = 12
        hour = (i // 60) % 24
        minute = i % 60
        sender = senders[i % len(senders)]
        extra = " keyword-needle-42" if i == 17 else ""
        rows.append(f"{day:02d}/{month:02d}/26, {hour:02d}:{minute:02d} - {sender}: Synthetic message #{i + 1}{extra}")
    target.write_bytes(("\n".join(rows) + "\n").encode("utf-8"))


def write_expected_json() -> None:
    """Independently authored expected counts, dates, senders, and attachments."""
    expected: Dict[str, Any] = {
        "demo-android.txt": {
            "format": "android",
            "dateOrder": "DMY",
            "dateAmbiguous": False,
            "messageCount": 19,
            "systemCount": 4,
            "senderCount": 4,
            "senders": {
                "Maya Patel": 5,
                "Dev Kulkarni": 4,
                "Aarav Joshi": 4,
                "+91 98200 55102": 2,
            },
            "dateSpan": {"start": "2026-12-17", "end": "2026-12-20"},
            "warningCount": 0,
            "namedAttachments": [
                "IMG-20261218-WA0001.jpg",
                "voice-note.wav",
                "clip-trail.webm",
                "clip-trail.mp4",
                "itinerary.pdf",
                "dup-photo.png",
                "trail-poster.png",
            ],
            "omittedAttachmentCount": 1,
            "ordinaryTextFilenamesNotAttached": ["budget-draft.pdf"],
            "sameTimestampCheck": {
                "localDate": "2026-12-18",
                "localTime": "09:15",
                "orderedSenders": ["Maya Patel", "Dev Kulkarni"],
            },
            "addedPhraseIsNormalMessage": "I added Dev Kulkarni to the spreadsheet",
            "multilineContains": "Bring rain covers just in case.",
            "unicodeSamples": [
                "नमस्कार मंडळी! उद्या सकाळी १० वाजता भेटूया का?",
                "बहुत बढ़िया! Yes, I am in ✅",
            ],
            "urlSample": "https://example.org/trek-checklist",
            "xssProbeLiteral": '<img src=x onerror=alert(1)> <script>alert("xss")</script>',
        },
        "demo-android-direct.txt": {
            "format": "android",
            "dateOrder": "DMY",
            "dateAmbiguous": False,
            "messageCount": 5,
            "systemCount": 1,
            "senderCount": 2,
            "senders": {"Maya Patel": 2, "Dev Kulkarni": 2},
            "dateSpan": {"start": "2026-12-17", "end": "2026-12-18"},
            "warningCount": 0,
            "namedAttachments": ["diagram-route.png"],
            "omittedAttachmentCount": 0,
        },
        "demo-iphone.txt": {
            "format": "iphone",
            "dateOrder": "DMY",
            "dateAmbiguous": False,
            "messageCount": 8,
            "systemCount": 1,
            "senderCount": 2,
            "senders": {"Priya Nair": 4, "Rohan Desai": 3},
            "dateSpan": {"start": "2026-12-17", "end": "2026-12-18"},
            "warningCount": 0,
            "namedAttachments": ["00000001-itinerary.pdf"],
            "omittedAttachmentCount": 2,
            "omittedHints": ["packing-list.pdf"],
            "ordinaryTextFilenamesNotAttached": ["plan-summary.pdf"],
            "sameTimestampCheck": {
                "localDate": "2026-12-18",
                "localTime": "13:05:33",
                "orderedSenders": ["Rohan Desai", "Priya Nair"],
            },
        },
        "demo-ambiguous.txt": {
            "format": "android",
            "dateAmbiguous": True,
            "messageCount": 3,
            "systemCount": 0,
            "senderCount": 2,
            "dmyDates": ["2026-05-04", "2026-08-06", "2026-09-07"],
            "mdyDates": ["2026-04-05", "2026-06-08", "2026-07-09"],
        },
    }
    (FIXTURES_DIR / "expected.json").write_text(
        json.dumps(expected, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate synthetic fixtures for Chat Archive Reader.")
    parser.add_argument(
        "--with-large",
        action="store_true",
        help="Also generate fixtures/edge/large-25k.txt (25,000 synthetic messages).",
    )
    args = parser.parse_args()

    ensure_dirs()
    write_demo_android()
    write_demo_android_direct()
    write_demo_iphone()
    write_demo_ambiguous()
    write_edge_fixtures()
    write_expected_json()

    # Valid synthetic media and document attachments
    make_sample_image(ATTACHMENTS_DIR / "IMG-20261218-WA0001.jpg", "JPEG", (320, 220), (235, 242, 240), (15, 92, 92), "SYNTHETIC TRAIL MAP")
    make_sample_image(ATTACHMENTS_DIR / "diagram-route.png", "PNG", (300, 200), (247, 244, 236), (124, 58, 29), "ROUTE SKETCH (DEMO)")
    make_sample_image(ATTACHMENTS_DIR / "manual-media.png", "PNG", (260, 180), (239, 236, 249), (71, 50, 125), "MANUAL OMITTED SAMPLE")
    make_sample_image(ATTACHMENTS_DIR / "00000099-trail-poster.png", "PNG", (260, 180), (240, 248, 242), (31, 92, 53), "NORMALIZED MATCH SAMPLE")
    make_sample_image(DUP_A_DIR / "dup-photo.png", "PNG", (220, 160), (254, 243, 220), (114, 75, 6), "DUPLICATE FOLDER A")
    make_sample_image(DUP_B_DIR / "dup-photo.png", "PNG", (280, 180), (223, 242, 231), (20, 83, 52), "DUPLICATE FOLDER B")
    make_wav_audio(ATTACHMENTS_DIR / "voice-note.wav")
    make_video_mp4(ATTACHMENTS_DIR / "clip-trail.mp4")
    make_video_webm(ATTACHMENTS_DIR / "clip-trail.webm")
    make_valid_pdf(
        ATTACHMENTS_DIR / "itinerary.pdf",
        "Sahyadri Weekend Trek — Synthetic Demo Itinerary",
        [
            "This is a fictional PDF generated for offline testing.",
            "07:00 - Meet at Gate 2 near the tea stall",
            "07:30 - Start trail walk (carry rain cover)",
            "12:30 - Lunch break and return",
        ],
    )
    make_valid_pdf(
        ATTACHMENTS_DIR / "00000001-itinerary.pdf",
        "iPhone Demo Briefing — Synthetic PDF",
        [
            "Fictional document fixture for iPhone <attached: ...> test.",
            "Verify download matches the original fixture bytes.",
        ],
    )
    (ATTACHMENTS_DIR / "unmatched-extra.txt").write_text(
        "Unmatched synthetic file for batch review verification.\n", encoding="utf-8"
    )

    if args.with_large:
        write_large_fixture(EDGE_DIR / "large-25k.txt", count=25000)

    print(f"Synthetic fixtures written to {FIXTURES_DIR}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
