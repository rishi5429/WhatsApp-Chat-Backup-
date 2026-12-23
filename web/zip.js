/**
 * Safe browser-side ZIP archive inspection, WhatsApp ZIP import planning,
 * and versioned .chatarchive.zip backup creation / validation.
 *
 * Pure ES module compatible with Web Workers, browsers, and Node.js.
 * Uses vendored fflate (MIT) synchronously inside our worker with strict
 * size, entry-count, path-safety, and streaming inflation byte caps.
 */

import { Inflate, strFromU8, strToU8, zipSync } from "./vendor/fflate.js";
import { planBatchMatches } from "./matcher.js";
import { classifyMediaBytes } from "./media.js";
import { decodeTranscriptBytes, parseTranscript, sanitizeDisplayFilename } from "./parser.js";

export const BACKUP_FORMAT = "chat-archive-backup";
export const BACKUP_FORMAT_VERSION = 1;

export const ZIP_LIMITS = Object.freeze({
  maxArchiveBytes: 250 * 1024 * 1024, // 250 MB archive file
  maxExpandedBytes: 512 * 1024 * 1024, // 512 MB total uncompressed data
  maxEntryBytes: 150 * 1024 * 1024, // 150 MB single file uncompressed
  maxTranscriptBytes: 64 * 1024 * 1024, // 64 MB single transcript .txt
  maxFiles: 5000, // max central directory entries
});

const STORE_ONLY_EXTS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".mp4",
  ".m4v",
  ".mov",
  ".webm",
  ".ogv",
  ".mp3",
  ".m4a",
  ".ogg",
  ".oga",
  ".opus",
  ".aac",
  ".flac",
]);

const INFLATE_CHUNK_BYTES = 8192;

// Precomputed CRC-32 lookup table (IEEE 802.3)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function updateCrc32(crcState, chunk) {
  let c = (crcState ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i += 1) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function computeCrc32(bytes) {
  return updateCrc32(0, bytes);
}

export class ZipArchiveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ZipArchiveError";
    this.code = code;
  }
}

function mergeLimits(customLimits) {
  return {
    ...ZIP_LIMITS,
    ...(customLimits || {}),
  };
}

function readU16(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8)) >>> 0;
}

function readU32(bytes, offset) {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readU64Safe(bytes, offset) {
  const low = readU32(bytes, offset);
  const high = readU32(bytes, offset + 4);
  const val = low + high * 4294967296;
  if (!Number.isSafeInteger(val)) {
    throw new ZipArchiveError("SIZE_LIMIT_EXCEEDED", "ZIP entry size exceeds safe browser integer limits.");
  }
  return val;
}

function decodeZipFilename(rawBytes, utf8Flag) {
  if (utf8Flag) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    } catch {
      return new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    // Latin-1 fallback for older non-UTF8 ZIP tools.
    let out = "";
    for (let i = 0; i < rawBytes.length; i += 1) {
      out += String.fromCharCode(rawBytes[i]);
    }
    return out;
  }
}

/**
 * Normalize an archive path into clean forward-slash segments and reject traversal.
 */
export function normalizeZipInternalPath(rawPath, { strict = false } = {}) {
  if (typeof rawPath !== "string") return null;
  const cleaned = rawPath.replace(/[\x00-\x1f\x7f]/g, "").replace(/\\/g, "/").trim();
  if (!cleaned) return null;
  const parts = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === "..") {
      if (strict) return null;
      return null;
    }
  }
  return parts.join("/");
}

function isIgnorableMetadataPath(cleanPath, basename) {
  if (!cleanPath || !basename) return true;
  if (cleanPath === "__MACOSX" || cleanPath.startsWith("__MACOSX/")) return true;
  if (basename.startsWith("._") || basename === ".DS_Store" || basename === "Thumbs.db") return true;
  return false;
}

function findEocdOffset(bytes) {
  if (bytes.length < 22) return -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let pos = bytes.length - 22; pos >= minOffset; pos -= 1) {
    if (
      bytes[pos] === 0x50 &&
      bytes[pos + 1] === 0x4b &&
      bytes[pos + 2] === 0x05 &&
      bytes[pos + 3] === 0x06
    ) {
      const commentLen = readU16(bytes, pos + 20);
      if (pos + 22 + commentLen <= bytes.length) {
        return pos;
      }
    }
  }
  return -1;
}

function parseZip64ExtraField(bytes, extraOffset, extraLen, compSize, uncompSize, localOffset) {
  let c = compSize;
  let u = uncompSize;
  let off = localOffset;
  const needU = uncompSize === 0xffffffff;
  const needC = compSize === 0xffffffff;
  const needO = localOffset === 0xffffffff;
  if (!needU && !needC && !needO) {
    return { compSize: c, uncompSize: u, localOffset: off };
  }
  let pos = extraOffset;
  const end = extraOffset + extraLen;
  while (pos + 4 <= end) {
    const tag = readU16(bytes, pos);
    const sz = readU16(bytes, pos + 2);
    pos += 4;
    if (pos + sz > end) break;
    if (tag === 0x0001) {
      let p = pos;
      if (needU) {
        if (p + 8 > pos + sz) throw new ZipArchiveError("CORRUPT_ZIP", "Damaged Zip64 header.");
        u = readU64Safe(bytes, p);
        p += 8;
      }
      if (needC) {
        if (p + 8 > pos + sz) throw new ZipArchiveError("CORRUPT_ZIP", "Damaged Zip64 header.");
        c = readU64Safe(bytes, p);
        p += 8;
      }
      if (needO) {
        if (p + 8 > pos + sz) throw new ZipArchiveError("CORRUPT_ZIP", "Damaged Zip64 header.");
        off = readU64Safe(bytes, p);
      }
      return { compSize: c, uncompSize: u, localOffset: off };
    }
    pos += sz;
  }
  throw new ZipArchiveError("CORRUPT_ZIP", "Missing Zip64 size metadata.");
}

/**
 * Inspect Central Directory headers in a ZIP byte buffer without decompressing payloads.
 * Enforces archive size, file count, per-entry size, total expanded size, encryption,
 * and compression support limits.
 */
export function scanZipEntries(input, customLimits = {}) {
  const limits = mergeLimits(customLimits);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);

  if (bytes.length === 0) {
    throw new ZipArchiveError("EMPTY_ZIP", "This ZIP file is empty.");
  }
  if (bytes.length > limits.maxArchiveBytes) {
    throw new ZipArchiveError(
      "ZIP_TOO_LARGE",
      `ZIP archive exceeds the ${Math.round(limits.maxArchiveBytes / (1024 * 1024))} MB safety limit.`
    );
  }

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) {
    throw new ZipArchiveError(
      "INVALID_ZIP",
      "This file does not appear to be a valid ZIP archive (missing End of Central Directory)."
    );
  }

  const diskNum = readU16(bytes, eocdOffset + 4);
  const cdDisk = readU16(bytes, eocdOffset + 6);
  let entryCount = readU16(bytes, eocdOffset + 10);
  const entriesOnDisk = readU16(bytes, eocdOffset + 8);
  let cdSize = readU32(bytes, eocdOffset + 12);
  let cdOffset = readU32(bytes, eocdOffset + 16);

  // Check for Zip64 EOCD Locator immediately before EOCD
  if (eocdOffset >= 20 && readU32(bytes, eocdOffset - 20) === 0x07064b50) {
    const z64Disk = readU32(bytes, eocdOffset - 16);
    const z64Offset = readU64Safe(bytes, eocdOffset - 12);
    const z64TotalDisks = readU32(bytes, eocdOffset - 4);
    if (z64Disk !== 0 || z64TotalDisks > 1) {
      throw new ZipArchiveError("UNSUPPORTED_ZIP", "Multi-disk ZIP archives are not supported.");
    }
    if (z64Offset + 56 > eocdOffset || readU32(bytes, z64Offset) !== 0x06064b50) {
      throw new ZipArchiveError("CORRUPT_ZIP", "This ZIP archive has a damaged Zip64 directory header.");
    }
    entryCount = readU64Safe(bytes, z64Offset + 32);
    cdSize = readU64Safe(bytes, z64Offset + 40);
    cdOffset = readU64Safe(bytes, z64Offset + 48);
  } else if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new ZipArchiveError("UNSUPPORTED_ZIP", "Multi-disk ZIP archives are not supported.");
  }

  if (entryCount > limits.maxFiles) {
    throw new ZipArchiveError(
      "TOO_MANY_FILES",
      `ZIP archive contains ${entryCount} entries, exceeding the ${limits.maxFiles}-file safety limit.`
    );
  }
  if (cdOffset + cdSize > eocdOffset || cdOffset > bytes.length) {
    throw new ZipArchiveError("CORRUPT_ZIP", "This ZIP archive appears truncated or damaged.");
  }

  const entries = [];
  const entriesByCleanPath = new Map();
  let totalDeclaredExpandedBytes = 0;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdEnd || readU32(bytes, cursor) !== 0x02014b50) {
      throw new ZipArchiveError("CORRUPT_ZIP", "This ZIP archive has a damaged or truncated file directory.");
    }

    const flags = readU16(bytes, cursor + 8);
    if ((flags & 1) !== 0) {
      throw new ZipArchiveError(
        "ENCRYPTED_ZIP",
        "Password-protected or encrypted ZIP archives are not supported. Export an unencrypted WhatsApp ZIP instead."
      );
    }

    const compression = readU16(bytes, cursor + 10);
    if (compression !== 0 && compression !== 8) {
      throw new ZipArchiveError(
        "UNSUPPORTED_COMPRESSION",
        `ZIP entry uses unsupported compression method (${compression}). Only standard Store and Deflate ZIPs are supported.`
      );
    }

    const crc32 = readU32(bytes, cursor + 16);
    const compSizeRaw = readU32(bytes, cursor + 20);
    const uncompSizeRaw = readU32(bytes, cursor + 24);
    const fnLen = readU16(bytes, cursor + 28);
    const extraLen = readU16(bytes, cursor + 30);
    const commentLen = readU16(bytes, cursor + 32);
    const extAttrs = readU32(bytes, cursor + 38);
    const localOffsetRaw = readU32(bytes, cursor + 42);

    const recordEnd = cursor + 46 + fnLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      throw new ZipArchiveError("CORRUPT_ZIP", "ZIP directory entry extends beyond directory bounds.");
    }

    const rawName = decodeZipFilename(
      bytes.subarray(cursor + 46, cursor + 46 + fnLen),
      (flags & 0x0800) !== 0
    );

    const { compSize, uncompSize, localOffset } = parseZip64ExtraField(
      bytes,
      cursor + 46 + fnLen,
      extraLen,
      compSizeRaw,
      uncompSizeRaw,
      localOffsetRaw
    );

    cursor = recordEnd;

    // Validate local header bounds for every entry (even directories/ignored)
    if (localOffset + 30 > bytes.length || readU32(bytes, localOffset) !== 0x04034b50) {
      throw new ZipArchiveError("CORRUPT_ZIP", "ZIP file entry header is damaged or missing.");
    }
    const lhFnLen = readU16(bytes, localOffset + 26);
    const lhExtraLen = readU16(bytes, localOffset + 28);
    const dataOffset = localOffset + 30 + lhFnLen + lhExtraLen;
    if (dataOffset + compSize > bytes.length) {
      throw new ZipArchiveError("CORRUPT_ZIP", "ZIP compressed entry data is truncated.");
    }

    const isDirectory = rawName.endsWith("/") || rawName.endsWith("\\") || ((extAttrs & 0x10) !== 0 && uncompSize === 0);
    if (isDirectory) {
      continue;
    }

    if (uncompSize > limits.maxEntryBytes) {
      throw new ZipArchiveError(
        "ENTRY_TOO_LARGE",
        `File "${sanitizeDisplayFilename(rawName) || "entry"}" exceeds the ${Math.round(limits.maxEntryBytes / (1024 * 1024))} MB per-file limit.`
      );
    }

    totalDeclaredExpandedBytes += uncompSize;
    if (totalDeclaredExpandedBytes > limits.maxExpandedBytes) {
      throw new ZipArchiveError(
        "EXPANDED_TOO_LARGE",
        `ZIP expanded size exceeds the ${Math.round(limits.maxExpandedBytes / (1024 * 1024))} MB safety limit.`
      );
    }

    const cleanPath = normalizeZipInternalPath(rawName);
    if (!cleanPath) {
      throw new ZipArchiveError(
        "UNSAFE_ZIP_PATH",
        "ZIP archive contains an invalid or unsafe file path (such as '..')."
      );
    }
    const basename = sanitizeDisplayFilename(cleanPath);
    const ignored = isIgnorableMetadataPath(cleanPath, basename);

    const entry = {
      key: `zip-${entries.length}`,
      rawName,
      cleanPath,
      basename,
      ignored,
      compression,
      crc32,
      compSize,
      uncompSize,
      dataOffset,
    };
    entries.push(entry);
    if (!ignored && !entriesByCleanPath.has(cleanPath)) {
      entriesByCleanPath.set(cleanPath, entry);
    }
  }

  return {
    archiveBytes: bytes.length,
    entryCount,
    totalDeclaredExpandedBytes,
    entries,
    entriesByCleanPath,
  };
}

/**
 * Safely extract one entry from a scanned ZIP archive with streaming DEFLATE
 * byte limits and CRC-32 validation.
 */
export function extractZipEntry(zipBytes, entry, customLimits = {}, tracker = null) {
  const limits = mergeLimits(customLimits);
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes || 0);
  const maxForEntry = Math.min(
    limits.maxEntryBytes,
    typeof entry.maxAllowedBytes === "number" ? entry.maxAllowedBytes : limits.maxEntryBytes
  );
  const runningBase = tracker ? tracker.extractedBytes : 0;

  if (entry.compSize === 0 && entry.uncompSize === 0) {
    if (entry.crc32 !== 0) {
      throw new ZipArchiveError("CORRUPT_ZIP", `Entry "${entry.basename || entry.cleanPath}" has a checksum mismatch.`);
    }
    return new Uint8Array(0);
  }

  const slice = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compSize);

  if (entry.compression === 0) {
    if (entry.compSize !== entry.uncompSize) {
      throw new ZipArchiveError("CORRUPT_ZIP", `Stored entry "${entry.basename || entry.cleanPath}" has mismatched sizes.`);
    }
    if (entry.compSize > maxForEntry || runningBase + entry.compSize > limits.maxExpandedBytes) {
      throw new ZipArchiveError(
        "EXPANDED_TOO_LARGE",
        "ZIP extracted size exceeds browser safety limits."
      );
    }
    const out = slice.slice();
    if (computeCrc32(out) !== entry.crc32) {
      throw new ZipArchiveError("CORRUPT_ZIP", `Entry "${entry.basename || entry.cleanPath}" failed integrity check (CRC mismatch).`);
    }
    if (tracker) tracker.extractedBytes += out.length;
    return out;
  }

  if (entry.compression !== 8) {
    throw new ZipArchiveError("UNSUPPORTED_COMPRESSION", `Unsupported compression method ${entry.compression}.`);
  }

  const chunks = [];
  let totalOut = 0;
  let crcState = 0;
  let streamEnded = false;
  let inflateErr = null;

  const inflater = new Inflate((chunk, final) => {
    if (inflateErr) return;
    if (chunk && chunk.length > 0) {
      const nextOut = totalOut + chunk.length;
      if (nextOut > maxForEntry) {
        inflateErr = new ZipArchiveError(
          "ENTRY_TOO_LARGE",
          `File "${entry.basename || entry.cleanPath}" expands beyond the allowed size limit.`
        );
        return;
      }
      if (runningBase + nextOut > limits.maxExpandedBytes) {
        inflateErr = new ZipArchiveError(
          "EXPANDED_TOO_LARGE",
          "ZIP expanded data exceeds the safety limit (possible compressed archive bomb)."
        );
        return;
      }
      crcState = updateCrc32(crcState, chunk);
      chunks.push(chunk);
      totalOut = nextOut;
    }
    if (final) {
      streamEnded = true;
    }
  });

  try {
    for (let off = 0; off < slice.length; off += INFLATE_CHUNK_BYTES) {
      const end = Math.min(slice.length, off + INFLATE_CHUNK_BYTES);
      inflater.push(slice.subarray(off, end), end === slice.length);
      if (inflateErr) throw inflateErr;
    }
    if (slice.length === 0) {
      inflater.push(new Uint8Array(0), true);
    }
  } catch (err) {
    if (err instanceof ZipArchiveError) throw err;
    throw new ZipArchiveError(
      "CORRUPT_ZIP",
      `Could not decompress "${entry.basename || entry.cleanPath}" — the ZIP archive appears damaged.`
    );
  }

  if (inflateErr) throw inflateErr;
  if (!streamEnded || totalOut !== entry.uncompSize) {
    throw new ZipArchiveError(
      "CORRUPT_ZIP",
      `Decompressed size mismatch for "${entry.basename || entry.cleanPath}" — the ZIP archive appears damaged.`
    );
  }
  if (crcState !== entry.crc32) {
    throw new ZipArchiveError(
      "CORRUPT_ZIP",
      `Checksum verification failed for "${entry.basename || entry.cleanPath}" — the ZIP archive appears damaged.`
    );
  }

  const out = new Uint8Array(totalOut);
  let writeOffset = 0;
  for (const chunk of chunks) {
    out.set(chunk, writeOffset);
    writeOffset += chunk.length;
  }
  if (tracker) tracker.extractedBytes += out.length;
  return out;
}

function buildImportPreviewFromCandidate(scan, candidate, dateOrderOverride = null) {
  const effectiveOrder = dateOrderOverride || null;
  const parsed = effectiveOrder
    ? parseTranscript(candidate.transcriptText, {
        dateOrder: effectiveOrder,
        filename: candidate.basename,
      })
    : candidate.parsed;

  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code || "NO_MESSAGES",
      message: parsed.message || "Selected transcript could not be parsed.",
    };
  }

  const mediaEntries = scan.entries.filter((e) => !e.ignored && e.key !== candidate.entryKey);
  const fileItems = mediaEntries.map((e) => ({
    key: e.key,
    name: e.basename,
    size: e.uncompSize,
    relativePath: e.cleanPath,
    entry: e,
  }));

  const matchPlan = planBatchMatches(parsed.attachments, fileItems, {
    includeAlreadyLinked: false,
  });

  return {
    ok: true,
    mode: "preview",
    sourceKind: "whatsapp-zip",
    entryKey: candidate.entryKey,
    entryPath: candidate.cleanPath,
    originalFilename: candidate.basename,
    parsed: {
      ...parsed,
      transcriptText: candidate.transcriptText,
      byteLength: candidate.byteLength,
    },
    zipSummary: {
      archiveBytes: scan.archiveBytes,
      entryCount: scan.entryCount,
      mediaEntryCount: mediaEntries.length,
      totalDeclaredExpandedBytes: scan.totalDeclaredExpandedBytes,
      transcriptCount: candidate.totalCandidateCount,
    },
    matchPlan: {
      exactMatches: matchPlan.exactMatches.map((m) => ({
        refId: m.refId,
        expectedFilename: m.ref.filename,
        localDate: m.ref.localDate,
        sender: m.ref.sender,
        entryKey: m.fileItem.key,
        name: m.fileItem.name,
        relativePath: m.fileItem.relativePath,
        size: m.fileItem.size,
      })),
      normalizedProposals: matchPlan.normalizedProposals.map((m) => ({
        refId: m.refId,
        expectedFilename: m.ref.filename,
        localDate: m.ref.localDate,
        sender: m.ref.sender,
        entryKey: m.fileItem.key,
        name: m.fileItem.name,
        relativePath: m.fileItem.relativePath,
        size: m.fileItem.size,
      })),
      reviewGroups: matchPlan.reviewGroups.map((g) => ({
        groupKey: g.groupKey,
        filename: g.filename,
        reason: g.reason,
        refs: g.refs.map((r) => ({
          id: r.id,
          filename: r.filename,
          localDate: r.localDate,
          localTime: r.localTime,
          sender: r.sender,
        })),
        candidates: g.candidates.map((c) => ({
          key: c.key,
          entryKey: c.key,
          name: c.name,
          relativePath: c.relativePath,
          size: c.size,
        })),
      })),
      missingRefs: matchPlan.unmatchedRefs.map((r) => ({
        id: r.id,
        filename: r.filename,
        localDate: r.localDate,
        sender: r.sender,
      })),
      omittedRefs: matchPlan.omittedRefs.map((r) => ({
        id: r.id,
        hint: r.hint,
        mediaTypeHint: r.mediaTypeHint,
        localDate: r.localDate,
        sender: r.sender,
      })),
      unmatchedFiles: matchPlan.unmatchedFiles.map((f) => ({
        key: f.key,
        name: f.name,
        relativePath: f.relativePath,
        size: f.size,
      })),
      counts: matchPlan.counts,
    },
  };
}

/**
 * Inspect a WhatsApp .zip archive (or detect a .chatarchive.zip backup).
 * Returns either a backup-archive marker, a multi-transcript choice list, or an import preview.
 */
export function inspectWhatsAppZip(input, options = {}) {
  const limits = mergeLimits(options.limits);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  const scan = scanZipEntries(bytes, limits);

  // Detect portable backup archives automatically even when dropped on the main zone.
  if (scan.entriesByCleanPath.has("manifest.json")) {
    return {
      ok: true,
      mode: "backup_detected",
      scan,
    };
  }

  const txtEntries = scan.entries.filter(
    (e) => !e.ignored && e.basename.toLowerCase().endsWith(".txt")
  );
  if (txtEntries.length === 0) {
    return {
      ok: false,
      code: "NO_TRANSCRIPT_IN_ZIP",
      message:
        "No .txt chat transcript was found inside this ZIP archive. Select a WhatsApp chat export ZIP containing _chat.txt or a chat .txt file.",
    };
  }

  const tracker = { extractedBytes: 0 };
  const validCandidates = [];
  let lastDecodeOrParseError = null;

  for (const entry of txtEntries) {
    if (entry.uncompSize > limits.maxTranscriptBytes) {
      lastDecodeOrParseError = {
        code: "TRANSCRIPT_TOO_LARGE",
        message: `Transcript "${entry.basename}" exceeds the ${Math.round(limits.maxTranscriptBytes / (1024 * 1024))} MB transcript size limit.`,
      };
      continue;
    }

    const entryBytes = extractZipEntry(
      bytes,
      { ...entry, maxAllowedBytes: limits.maxTranscriptBytes },
      limits,
      tracker
    );
    const decoded = decodeTranscriptBytes(entryBytes);
    if (!decoded.ok) {
      lastDecodeOrParseError = decoded;
      continue;
    }
    const parsed = parseTranscript(decoded.text, {
      dateOrder: null,
      filename: entry.basename,
    });
    if (!parsed.ok) {
      lastDecodeOrParseError = parsed;
      continue;
    }

    validCandidates.push({
      entryKey: entry.key,
      cleanPath: entry.cleanPath,
      basename: entry.basename,
      transcriptText: decoded.text,
      byteLength: decoded.byteLength,
      parsed,
      totalCandidateCount: 0,
    });
  }

  if (validCandidates.length === 0) {
    return {
      ok: false,
      code: lastDecodeOrParseError?.code || "NO_TRANSCRIPT_IN_ZIP",
      message:
        lastDecodeOrParseError?.message ||
        "None of the .txt files inside this ZIP archive look like a valid WhatsApp chat transcript.",
    };
  }

  // Sort _chat.txt / WhatsApp Chat with... first for clean presentation
  validCandidates.sort((a, b) => {
    const aScore = a.basename.toLowerCase() === "_chat.txt" ? 0 : a.basename.toLowerCase().startsWith("whatsapp chat") ? 1 : 2;
    const bScore = b.basename.toLowerCase() === "_chat.txt" ? 0 : b.basename.toLowerCase().startsWith("whatsapp chat") ? 1 : 2;
    if (aScore !== bScore) return aScore - bScore;
    return a.cleanPath.localeCompare(b.cleanPath);
  });

  for (const c of validCandidates) {
    c.totalCandidateCount = validCandidates.length;
  }

  if (validCandidates.length > 1) {
    return {
      ok: true,
      mode: "choose_transcript",
      scan,
      candidatesByKey: new Map(validCandidates.map((c) => [c.entryKey, c])),
      candidates: validCandidates.map((c) => ({
        entryKey: c.entryKey,
        cleanPath: c.cleanPath,
        basename: c.basename,
        title: c.parsed.title,
        format: c.parsed.format,
        messageCount: c.parsed.messageCount,
        senderCount: c.parsed.senderCount,
        dateSpan: c.parsed.dateSpan,
        byteLength: c.byteLength,
      })),
      zipSummary: {
        archiveBytes: scan.archiveBytes,
        entryCount: scan.entryCount,
        totalDeclaredExpandedBytes: scan.totalDeclaredExpandedBytes,
      },
    };
  }

  const preview = buildImportPreviewFromCandidate(scan, validCandidates[0], options.dateOrder || null);
  return {
    ...preview,
    scan,
    candidatesByKey: new Map([[validCandidates[0].entryKey, validCandidates[0]]]),
  };
}

export function buildPreviewForChosenZipTranscript(sessionState, entryKey, dateOrder = null) {
  const candidate = sessionState?.candidatesByKey?.get(entryKey);
  if (!candidate) {
    return {
      ok: false,
      code: "MISSING_TRANSCRIPT_CANDIDATE",
      message: "The chosen transcript entry could not be found in the ZIP session.",
    };
  }
  return buildImportPreviewFromCandidate(sessionState.scan, candidate, dateOrder);
}

/**
 * Extract only the selected media entries from an already-scanned ZIP archive.
 */
export function extractSelectedZipEntries(zipBytes, scan, entryKeys, customLimits = {}) {
  const limits = mergeLimits(customLimits);
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes || 0);
  const byKey = new Map(scan.entries.map((e) => [e.key, e]));
  const tracker = { extractedBytes: 0 };
  const extracted = [];

  for (const key of new Set(entryKeys || [])) {
    const entry = byKey.get(key);
    if (!entry || entry.ignored) continue;
    const data = extractZipEntry(bytes, entry, limits, tracker);
    const inspection = classifyMediaBytes(data.subarray(0, 1024), entry.basename);
    extracted.push({
      entryKey: entry.key,
      name: entry.basename,
      relativePath: entry.cleanPath,
      size: data.byteLength,
      bytes: data,
      inspection,
    });
  }

  return extracted;
}

function getExtLower(filename) {
  const clean = sanitizeDisplayFilename(filename || "").toLowerCase();
  const idx = clean.lastIndexOf(".");
  return idx >= 0 ? clean.slice(idx) : "";
}

function makeSafeArchiveFilenameSlug(title) {
  const base = sanitizeDisplayFilename(title || "chat-backup")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return (base || "chat-backup").slice(0, 64);
}

/**
 * Build a versioned, portable .chatarchive.zip containing manifest.json,
 * transcript/chat.txt, and all currently linked media files.
 */
export async function buildBackupArchive({
  chatMeta,
  transcriptText,
  attachments,
  attachmentStates,
  filePayloads,
  exportedAt = new Date().toISOString(),
  sha256Fn = null,
}) {
  const transcriptBytes = strToU8(transcriptText || "");
  const transcriptSha256 = sha256Fn ? await sha256Fn(transcriptBytes) : null;

  const zipTree = {
    "transcript/chat.txt": [transcriptBytes, { level: 6 }],
  };

  const fileRecordById = new Map();
  for (const item of filePayloads || []) {
    fileRecordById.set(item.id, item);
  }

  const archivedFilesMap = new Map();
  const manifestAttachments = [];
  let fileSeq = 1;

  for (const ref of attachments || []) {
    const st = attachmentStates?.[ref.id];
    if (!st || st.status !== "linked" || !st.linkedFileId) {
      continue;
    }
    const payload = fileRecordById.get(st.linkedFileId);
    if (!payload || !(payload.bytes instanceof Uint8Array)) {
      continue;
    }

    let archivedFile = archivedFilesMap.get(payload.id);
    if (!archivedFile) {
      const safeName = sanitizeDisplayFilename(payload.name || st.linkedFileName || "attachment") || "attachment";
      const seqLabel = String(fileSeq).padStart(4, "0");
      fileSeq += 1;
      const archivePath = `media/${seqLabel}-${safeName}`;
      const sha256 = sha256Fn ? await sha256Fn(payload.bytes) : null;
      const ext = getExtLower(safeName);
      const level = STORE_ONLY_EXTS.has(ext) ? 0 : 6;
      zipTree[archivePath] = [payload.bytes, { level }];

      archivedFile = {
        id: `f-${archivedFilesMap.size + 1}`,
        originalFileId: payload.id,
        archivePath,
        name: safeName,
        size: payload.bytes.byteLength,
        sha256,
        safeMime: payload.safeMime,
        downloadMime: payload.downloadMime,
        previewKind: payload.previewKind,
        unsafeActive: Boolean(payload.unsafeActive),
        spoofed: Boolean(payload.spoofed),
        label: payload.label,
      };
      archivedFilesMap.set(payload.id, archivedFile);
    }

    manifestAttachments.push({
      refId: ref.id,
      messageIndex: ref.messageIndex,
      kind: ref.kind,
      expectedFilename: ref.filename || null,
      status: "linked",
      fileId: archivedFile.id,
      archivePath: archivedFile.archivePath,
      linkedFileName: archivedFile.name,
      linkedFileSize: archivedFile.size,
    });
  }

  const manifestFiles = Array.from(archivedFilesMap.values()).map(({ originalFileId, ...rest }) => rest);

  const manifest = {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    app: "Chat Archive Reader",
    exportedAt,
    encrypted: false,
    chat: {
      title: String(chatMeta?.title || "Chat Archive"),
      originalFilename: sanitizeDisplayFilename(chatMeta?.originalFilename || "") || "chat.txt",
      format: chatMeta?.format || "unknown",
      dateOrder: chatMeta?.dateOrder === "MDY" ? "MDY" : "DMY",
      meSender: String(chatMeta?.meSender || ""),
      messageCount: Number(chatMeta?.messageCount) || 0,
      senderCount: Number(chatMeta?.senderCount) || 0,
      dateSpan: chatMeta?.dateSpan || null,
      transcriptPath: "transcript/chat.txt",
      transcriptBytes: transcriptBytes.byteLength,
      transcriptSha256,
    },
    attachments: manifestAttachments,
    files: manifestFiles,
  };

  const manifestBytes = strToU8(JSON.stringify(manifest, null, 2) + "\n");
  zipTree["manifest.json"] = [manifestBytes, { level: 6 }];

  const zipBytes = zipSync(zipTree);
  const slug = makeSafeArchiveFilenameSlug(manifest.chat.title);
  const filename = `${slug}.chatarchive.zip`;

  return {
    zipBytes,
    manifest,
    filename,
  };
}

/**
 * Validate a .chatarchive.zip backup and build a restore preview without mutating app state.
 */
export async function inspectBackupArchive(input, options = {}) {
  const limits = mergeLimits(options.limits);
  const sha256Fn = options.sha256Fn || null;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  const scan = scanZipEntries(bytes, limits);

  const manifestEntry = scan.entriesByCleanPath.get("manifest.json");
  if (!manifestEntry) {
    return {
      ok: false,
      code: "MISSING_MANIFEST",
      message:
        "This ZIP archive is missing manifest.json and is not a .chatarchive.zip backup. Use Import .txt or .zip for raw WhatsApp exports.",
    };
  }

  if (manifestEntry.uncompSize > 8 * 1024 * 1024) {
    return {
      ok: false,
      code: "INVALID_BACKUP",
      message: "Backup manifest.json exceeds the maximum allowed manifest size.",
    };
  }

  const tracker = { extractedBytes: 0 };
  const manifestRaw = extractZipEntry(bytes, manifestEntry, limits, tracker);
  let manifest;
  try {
    manifest = JSON.parse(strFromU8(manifestRaw));
  } catch {
    return {
      ok: false,
      code: "INVALID_MANIFEST_JSON",
      message: "Backup manifest.json is malformed and cannot be parsed.",
    };
  }

  if (!manifest || typeof manifest !== "object" || manifest.format !== BACKUP_FORMAT) {
    return {
      ok: false,
      code: "INVALID_BACKUP_FORMAT",
      message: "Unrecognized backup format. Expected a Chat Archive Reader .chatarchive.zip backup.",
    };
  }

  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    return {
      ok: false,
      code: "UNSUPPORTED_BACKUP_VERSION",
      message: `Unsupported backup format version (${String(manifest.formatVersion)}). Update Chat Archive Reader to open this backup.`,
    };
  }

  const chatInfo = manifest.chat;
  if (!chatInfo || typeof chatInfo !== "object") {
    return {
      ok: false,
      code: "INVALID_BACKUP",
      message: "Backup manifest is missing chat metadata.",
    };
  }

  const transcriptPath = normalizeZipInternalPath(chatInfo.transcriptPath, { strict: true });
  if (!transcriptPath) {
    return {
      ok: false,
      code: "INVALID_BACKUP",
      message: "Backup manifest has an invalid transcript path.",
    };
  }
  const transcriptEntry = scan.entriesByCleanPath.get(transcriptPath);
  if (!transcriptEntry) {
    return {
      ok: false,
      code: "MISSING_TRANSCRIPT",
      message: "Backup archive is missing its transcript file.",
    };
  }
  if (transcriptEntry.uncompSize > limits.maxTranscriptBytes) {
    return {
      ok: false,
      code: "TRANSCRIPT_TOO_LARGE",
      message: "Backup transcript exceeds the maximum allowed transcript size.",
    };
  }

  const transcriptBytes = extractZipEntry(
    bytes,
    { ...transcriptEntry, maxAllowedBytes: limits.maxTranscriptBytes },
    limits,
    tracker
  );

  if (sha256Fn && chatInfo.transcriptSha256) {
    const actualHash = await sha256Fn(transcriptBytes);
    if (actualHash !== chatInfo.transcriptSha256) {
      return {
        ok: false,
        code: "TRANSCRIPT_CHECKSUM_MISMATCH",
        message: "Backup transcript checksum failed verification; the archive may be damaged or altered.",
      };
    }
  }

  const decoded = decodeTranscriptBytes(transcriptBytes);
  if (!decoded.ok) {
    return {
      ok: false,
      code: decoded.code,
      message: `Backup transcript could not be decoded: ${decoded.message}`,
    };
  }

  const dateOrder = chatInfo.dateOrder === "MDY" ? "MDY" : chatInfo.dateOrder === "DMY" ? "DMY" : null;
  const parsed = parseTranscript(decoded.text, {
    dateOrder,
    filename: sanitizeDisplayFilename(chatInfo.originalFilename || "") || "chat.txt",
  });
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      message: `Backup transcript could not be parsed: ${parsed.message}`,
    };
  }

  const filesArr = Array.isArray(manifest.files) ? manifest.files : [];
  const attachmentsArr = Array.isArray(manifest.attachments) ? manifest.attachments : [];
  const fileMetaById = new Map();
  let presentFilesCount = 0;
  let missingFilesCount = 0;
  let totalMediaBytes = 0;

  for (const f of filesArr) {
    if (!f || typeof f !== "object" || typeof f.id !== "string") continue;
    const safePath = normalizeZipInternalPath(f.archivePath, { strict: true });
    const entry = safePath ? scan.entriesByCleanPath.get(safePath) : null;
    if (entry) {
      presentFilesCount += 1;
      totalMediaBytes += entry.uncompSize;
      fileMetaById.set(f.id, { ...f, archivePath: safePath, entry });
    } else {
      missingFilesCount += 1;
      fileMetaById.set(f.id, { ...f, archivePath: safePath, entry: null });
    }
  }

  const validRefIds = new Set(parsed.attachments.map((a) => a.id));
  let linkedRefsPresent = 0;
  let linkedRefsMissing = 0;
  for (const att of attachmentsArr) {
    if (!att || typeof att !== "object" || !validRefIds.has(att.refId)) continue;
    const meta = fileMetaById.get(att.fileId);
    if (meta && meta.entry) {
      linkedRefsPresent += 1;
    } else {
      linkedRefsMissing += 1;
    }
  }

  return {
    ok: true,
    mode: "backup_preview",
    scan,
    manifest,
    parsed: {
      ...parsed,
      transcriptText: decoded.text,
      byteLength: decoded.byteLength,
    },
    fileMetaById,
    summary: {
      title: String(chatInfo.title || parsed.title || "Restored chat"),
      originalFilename: sanitizeDisplayFilename(chatInfo.originalFilename || "") || "chat.txt",
      exportedAt: manifest.exportedAt || null,
      encrypted: Boolean(manifest.encrypted),
      dateOrder: parsed.dateOrder,
      meSender: typeof chatInfo.meSender === "string" ? chatInfo.meSender : "",
      messageCount: parsed.messageCount,
      senderCount: parsed.senderCount,
      dateSpan: parsed.dateSpan,
      totalAttachmentsInChat: parsed.attachments.length,
      linkedRefsPresent,
      linkedRefsMissing,
      presentFilesCount,
      missingFilesCount,
      totalMediaBytes,
      archiveBytes: bytes.length,
    },
  };
}

/**
 * Extract and re-validate every media file from an inspected .chatarchive.zip backup.
 * Always re-runs magic-byte classification on extracted bytes instead of trusting manifest MIME fields.
 */
export async function extractBackupFiles(zipBytes, inspection, options = {}) {
  const limits = mergeLimits(options.limits);
  const sha256Fn = options.sha256Fn || null;
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes || 0);
  const tracker = { extractedBytes: 0 };

  const filesByBackupId = new Map();
  const missingFileIds = new Set();

  for (const [backupFileId, meta] of inspection.fileMetaById.entries()) {
    if (!meta.entry) {
      missingFileIds.add(backupFileId);
      continue;
    }
    const fileBytes = extractZipEntry(bytes, meta.entry, limits, tracker);
    if (sha256Fn && meta.sha256) {
      const actualHash = await sha256Fn(fileBytes);
      if (actualHash !== meta.sha256) {
        throw new ZipArchiveError(
          "BACKUP_MEDIA_CORRUPT",
          `Backup media file "${sanitizeDisplayFilename(meta.name) || meta.id}" failed integrity verification.`
        );
      }
    }
    const safeName = sanitizeDisplayFilename(meta.name || meta.entry.basename) || "attachment";
    // Always re-verify leading bytes — never trust manifest MIME strings!
    const verifiedInspection = classifyMediaBytes(fileBytes.subarray(0, 1024), safeName);
    filesByBackupId.set(backupFileId, {
      backupFileId,
      name: safeName,
      size: fileBytes.byteLength,
      bytes: fileBytes,
      inspection: verifiedInspection,
    });
  }

  return {
    filesByBackupId,
    missingFileIds,
  };
}
