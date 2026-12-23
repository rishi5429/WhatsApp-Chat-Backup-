/**
 * Safe media sniffing and validation (never trusts browser-reported MIME types).
 * Prevents active documents (SVG, HTML, XML, JS, executables, PDF) from rendering inline.
 */

import { sanitizeDisplayFilename } from "./parser.js";

// Extensions that must NEVER be rendered inline (download-only, treated as untrusted).
const ACTIVE_OR_DANGEROUS_EXTS = new Set([
  ".svg",
  ".svgz",
  ".html",
  ".htm",
  ".xhtml",
  ".xml",
  ".xsl",
  ".xslt",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".css",
  ".swf",
  ".mht",
  ".mhtml",
  ".hta",
  ".jsp",
  ".php",
  ".asp",
  ".aspx",
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".scr",
  ".jar",
  ".msi",
  ".apk",
  ".sh",
  ".dll",
]);

const RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const AUDIO_EXTS = new Set([".wav", ".ogg", ".oga", ".opus", ".mp3", ".m4a", ".flac", ".aac", ".weba"]);
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv"]);

function getExtension(filename) {
  const clean = sanitizeDisplayFilename(filename || "").toLowerCase();
  const idx = clean.lastIndexOf(".");
  return idx >= 0 ? clean.slice(idx) : "";
}

function asciiAt(bytes, offset, text) {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function bytesContainAscii(bytes, text, maxLen = 64) {
  const limit = Math.min(bytes.length, maxLen);
  const targetLen = text.length;
  for (let i = 0; i <= limit - targetLen; i += 1) {
    let ok = true;
    for (let j = 0; j < targetLen; j += 1) {
      if (bytes[i + j] !== text.charCodeAt(j)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function looksLikeActiveMarkup(bytes) {
  const sampleLen = Math.min(bytes.length, 512);
  let text = "";
  for (let i = 0; i < sampleLen; i += 1) {
    text += String.fromCharCode(bytes[i]);
  }
  const lower = text.trimStart().toLowerCase();
  return (
    lower.startsWith("<svg") ||
    lower.startsWith("<?xml") ||
    lower.startsWith("<!doctype html") ||
    lower.startsWith("<html") ||
    lower.startsWith("<script") ||
    lower.startsWith("<iframe") ||
    lower.startsWith("<object") ||
    lower.startsWith("<embed") ||
    lower.includes("<svg") ||
    lower.includes("<script")
  );
}

/**
 * Inspect leading file bytes and filename extension to determine safe preview behavior.
 *
 * @param {Uint8Array} headerBytes Leading bytes (up to 512 bytes recommended).
 * @param {string} filename Original filename (untrusted).
 * @returns {{
 *   previewKind: "image"|"audio"|"video"|"download",
 *   safeMime: string,
 *   downloadMime: string,
 *   unsafeActive: boolean,
 *   spoofed: boolean,
 *   label: string
 * }}
 */
export function classifyMediaBytes(headerBytes, filename) {
  const bytes = headerBytes instanceof Uint8Array ? headerBytes : new Uint8Array(headerBytes || 0);
  const ext = getExtension(filename);

  const downloadResult = (safeMime, label, extra = {}) => ({
    previewKind: "download",
    safeMime,
    downloadMime: "application/octet-stream",
    unsafeActive: Boolean(extra.unsafeActive),
    spoofed: Boolean(extra.spoofed),
    label,
  });

  if (ACTIVE_OR_DANGEROUS_EXTS.has(ext)) {
    return downloadResult(
      "application/octet-stream",
      "Active or executable file (preview disabled — download only)",
      { unsafeActive: true }
    );
  }

  // Reject markup disguised with a benign extension.
  if (looksLikeActiveMarkup(bytes)) {
    return downloadResult(
      "application/octet-stream",
      "Markup content detected (preview disabled — download only)",
      { unsafeActive: true, spoofed: RASTER_IMAGE_EXTS.has(ext) || AUDIO_EXTS.has(ext) || VIDEO_EXTS.has(ext) }
    );
  }

  // PDF: always download-only (never embedded inline via iframe/object/embed).
  if (asciiAt(bytes, 0, "%PDF-")) {
    return downloadResult("application/pdf", "PDF document (download only)");
  }

  // Safe raster images (PNG, JPEG, GIF, WebP).
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    if (ext && !RASTER_IMAGE_EXTS.has(ext)) {
      return downloadResult("application/octet-stream", "Mismatched image header (download only)", { spoofed: true });
    }
    return {
      previewKind: "image",
      safeMime: "image/png",
      downloadMime: "image/png",
      unsafeActive: false,
      spoofed: false,
      label: "PNG image",
    };
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    if (ext && !RASTER_IMAGE_EXTS.has(ext)) {
      return downloadResult("application/octet-stream", "Mismatched image header (download only)", { spoofed: true });
    }
    return {
      previewKind: "image",
      safeMime: "image/jpeg",
      downloadMime: "image/jpeg",
      unsafeActive: false,
      spoofed: false,
      label: "JPEG image",
    };
  }

  if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) {
    if (ext && !RASTER_IMAGE_EXTS.has(ext)) {
      return downloadResult("application/octet-stream", "Mismatched image header (download only)", { spoofed: true });
    }
    return {
      previewKind: "image",
      safeMime: "image/gif",
      downloadMime: "image/gif",
      unsafeActive: false,
      spoofed: false,
      label: "GIF image",
    };
  }

  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    if (ext && !RASTER_IMAGE_EXTS.has(ext)) {
      return downloadResult("application/octet-stream", "Mismatched image header (download only)", { spoofed: true });
    }
    return {
      previewKind: "image",
      safeMime: "image/webp",
      downloadMime: "image/webp",
      unsafeActive: false,
      spoofed: false,
      label: "WebP image",
    };
  }

  // Audio formats.
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WAVE")) {
    return {
      previewKind: "audio",
      safeMime: "audio/wav",
      downloadMime: "audio/wav",
      unsafeActive: false,
      spoofed: false,
      label: "WAV audio",
    };
  }

  if (asciiAt(bytes, 0, "OggS")) {
    if (ext === ".ogv") {
      return {
        previewKind: "video",
        safeMime: "video/ogg",
        downloadMime: "video/ogg",
        unsafeActive: false,
        spoofed: false,
        label: "OGG video",
      };
    }
    return {
      previewKind: "audio",
      safeMime: "audio/ogg",
      downloadMime: "audio/ogg",
      unsafeActive: false,
      spoofed: false,
      label: "OGG audio",
    };
  }

  if (asciiAt(bytes, 0, "fLaC")) {
    return {
      previewKind: "audio",
      safeMime: "audio/flac",
      downloadMime: "audio/flac",
      unsafeActive: false,
      spoofed: false,
      label: "FLAC audio",
    };
  }

  if (
    asciiAt(bytes, 0, "ID3") ||
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && AUDIO_EXTS.has(ext))
  ) {
    return {
      previewKind: "audio",
      safeMime: "audio/mpeg",
      downloadMime: "audio/mpeg",
      unsafeActive: false,
      spoofed: false,
      label: "MP3 audio",
    };
  }

  // MP4 / M4A / MOV container via ISO BMFF 'ftyp' box.
  if (bytes.length >= 12 && asciiAt(bytes, 4, "ftyp")) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    const isAudioBrand = brand === "M4A " || brand === "M4B " || brand === "M4P ";
    if (isAudioBrand || ext === ".m4a") {
      return {
        previewKind: "audio",
        safeMime: "audio/mp4",
        downloadMime: "audio/mp4",
        unsafeActive: false,
        spoofed: false,
        label: "M4A audio",
      };
    }
    if (brand === "qt  " || ext === ".mov") {
      return {
        previewKind: "video",
        safeMime: "video/quicktime",
        downloadMime: "video/quicktime",
        unsafeActive: false,
        spoofed: false,
        label: "MOV video",
      };
    }
    if (ext === ".mp4" || ext === ".m4v" || ["isom", "iso2", "avc1", "mp41", "mp42", "M4V "].includes(brand)) {
      return {
        previewKind: "video",
        safeMime: "video/mp4",
        downloadMime: "video/mp4",
        unsafeActive: false,
        spoofed: false,
        label: "MP4 video",
      };
    }
  }

  // WebM (EBML magic + webm doctype).
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3 &&
    bytesContainAscii(bytes, "webm", 64)
  ) {
    if (ext === ".weba") {
      return {
        previewKind: "audio",
        safeMime: "audio/webm",
        downloadMime: "audio/webm",
        unsafeActive: false,
        spoofed: false,
        label: "WebM audio",
      };
    }
    return {
      previewKind: "video",
      safeMime: "video/webm",
      downloadMime: "video/webm",
      unsafeActive: false,
      spoofed: false,
      label: "WebM video",
    };
  }

  // Plain text files remain download-only so browsers never interpret unexpected HTML.
  if (ext === ".txt") {
    return downloadResult("text/plain", "Text file (download only)");
  }

  const spoofed = RASTER_IMAGE_EXTS.has(ext) || AUDIO_EXTS.has(ext) || VIDEO_EXTS.has(ext);
  return downloadResult(
    "application/octet-stream",
    spoofed
      ? "File contents do not match its media extension (download only)"
      : "Document or unsupported format (download only)",
    { spoofed }
  );
}

/**
 * Inspect a browser File/Blob and return validated media classification metadata.
 */
export async function inspectMediaFile(blobOrFile, filename) {
  const headerSlice = blobOrFile.slice(0, 1024);
  const buffer = await headerSlice.arrayBuffer();
  return classifyMediaBytes(new Uint8Array(buffer), filename || blobOrFile.name || "");
}

/**
 * Format byte count into a concise human-readable string.
 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
