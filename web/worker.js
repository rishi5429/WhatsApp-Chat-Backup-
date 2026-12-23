/**
 * Background Web Worker for ZIP inspection/extraction, transcript decoding/parsing,
 * fast search indexing, and portable .chatarchive.zip backup creation/validation.
 *
 * Security hardening: a page-level <meta> CSP on static hosts like GitHub Pages
 * does not automatically apply to separately served Workers, so this worker locks
 * down network and dynamic-eval globals at startup and never executes untrusted text.
 */

import { decodeTranscriptBytes, parseTranscript, sanitizeDisplayFilename } from "./parser.js";
import {
  ZIP_LIMITS,
  ZipArchiveError,
  buildBackupArchive,
  buildPreviewForChosenZipTranscript,
  extractBackupFiles,
  extractSelectedZipEntries,
  inspectBackupArchive,
  inspectWhatsAppZip,
} from "./zip.js";

// Defense-in-depth inside worker scope (no outbound network or dynamic code eval needed).
(function lockDownWorkerGlobals() {
  const blockedNetwork = () => {
    throw new Error("Network requests are disabled in Chat Archive Reader worker.");
  };
  const blockedEval = () => {
    throw new Error("Dynamic code evaluation is disabled in Chat Archive Reader worker.");
  };
  for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts"]) {
    if (name in globalThis) {
      try {
        Object.defineProperty(globalThis, name, {
          value: blockedNetwork,
          writable: false,
          configurable: false,
        });
      } catch {
        try {
          globalThis[name] = blockedNetwork;
        } catch {
          // Ignore non-configurable globals.
        }
      }
    }
  }
  for (const name of ["eval", "Function"]) {
    if (name in globalThis) {
      try {
        Object.defineProperty(globalThis, name, {
          value: blockedEval,
          writable: false,
          configurable: false,
        });
      } catch {
        // Ignore non-configurable eval in strict ESM scope.
      }
    }
  }
})();

let currentMessages = [];
let currentAttachmentsByMsg = new Map();
let searchHaystacks = [];

let nextImportSeq = 1;
const pendingImports = new Map();

async function sha256Hex(uint8) {
  if (!globalThis.crypto?.subtle?.digest) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", uint8);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function readSourceBytes(msg, maxBytes = null) {
  if (msg.file) {
    if (maxBytes && typeof msg.file.size === "number" && msg.file.size > maxBytes) {
      throw new ZipArchiveError(
        "ZIP_TOO_LARGE",
        `Archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB safety limit.`
      );
    }
    const buf = await msg.file.arrayBuffer();
    return new Uint8Array(buf);
  }
  if (msg.buffer) {
    const bytes = msg.buffer instanceof Uint8Array ? msg.buffer : new Uint8Array(msg.buffer);
    if (maxBytes && bytes.byteLength > maxBytes) {
      throw new ZipArchiveError(
        "ZIP_TOO_LARGE",
        `Archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB safety limit.`
      );
    }
    return bytes;
  }
  throw new ZipArchiveError("NO_DATA", "No file data was provided to the background worker.");
}

function serializeZipPreview(importId, preview) {
  return {
    importId,
    mode: "preview",
    sourceKind: preview.sourceKind,
    entryKey: preview.entryKey,
    entryPath: preview.entryPath,
    originalFilename: preview.originalFilename,
    parsed: preview.parsed,
    zipSummary: preview.zipSummary,
    matchPlan: preview.matchPlan,
  };
}

function serializeBackupPreview(importId, inspection) {
  return {
    importId,
    mode: "backup_preview",
    parsed: inspection.parsed,
    summary: inspection.summary,
    manifestAttachments: Array.isArray(inspection.manifest.attachments)
      ? inspection.manifest.attachments
      : [],
  };
}

function buildSearchIndex(messages, attachments) {
  currentMessages = messages || [];
  currentAttachmentsByMsg = new Map();
  for (const att of attachments || []) {
    if (!currentAttachmentsByMsg.has(att.messageId)) {
      currentAttachmentsByMsg.set(att.messageId, []);
    }
    currentAttachmentsByMsg.get(att.messageId).push(att);
  }
  searchHaystacks = currentMessages.map((msg) => {
    const atts = currentAttachmentsByMsg.get(msg.id) || [];
    const attNames = atts.map((a) => `${a.filename || ""} ${a.hint || ""}`).join(" ");
    return `${msg.sender || ""} ${msg.body || ""} ${attNames}`.toLowerCase();
  });
}

function makeSnippet(text, needleLower, maxLen = 110) {
  const source = String(text || "").replace(/\s+/g, " ").trim();
  if (!source) return "";
  if (!needleLower) {
    return source.length <= maxLen ? source : `${source.slice(0, maxLen - 1)}…`;
  }
  const idx = source.toLowerCase().indexOf(needleLower);
  if (idx < 0) {
    return source.length <= maxLen ? source : `${source.slice(0, maxLen - 1)}…`;
  }
  const half = Math.floor((maxLen - needleLower.length) / 2);
  const start = Math.max(0, idx - Math.max(20, half));
  const end = Math.min(source.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < source.length ? "…" : "";
  return `${prefix}${source.slice(start, end)}${suffix}`;
}

function runSearch(params) {
  const queryRaw = typeof params.query === "string" ? params.query.trim() : "";
  const queryLower = queryRaw.toLowerCase();
  const senderFilter = params.sender || "";
  const dateFrom = params.dateFrom || "";
  const dateTo = params.dateTo || "";
  const statusFilter = params.attachmentStatus || "";
  const statusByRefId = params.statusByRefId || {};
  const linkedNamesByRefId = params.linkedNamesByRefId || {};
  const maxResults = Number.isInteger(params.maxResults) ? params.maxResults : 500;

  const hasFilter = Boolean(queryLower || senderFilter || dateFrom || dateTo || statusFilter);
  if (!hasFilter) {
    return { total: 0, results: [], truncated: false };
  }

  let total = 0;
  const results = [];
  for (let i = 0; i < currentMessages.length; i += 1) {
    const msg = currentMessages[i];
    if (senderFilter && msg.sender !== senderFilter) continue;
    if (dateFrom && msg.localDate < dateFrom) continue;
    if (dateTo && msg.localDate > dateTo) continue;

    const atts = currentAttachmentsByMsg.get(msg.id) || [];
    if (statusFilter) {
      if (statusFilter === "any") {
        if (atts.length === 0) continue;
      } else {
        const matchesStatus = atts.some(
          (a) => (statusByRefId[a.id] || (a.kind === "omitted" ? "omitted" : "awaiting")) === statusFilter
        );
        if (!matchesStatus) continue;
      }
    }

    if (queryLower) {
      let haystack = searchHaystacks[i] || "";
      if (atts.length > 0) {
        for (const a of atts) {
          const linkedName = linkedNamesByRefId[a.id];
          if (linkedName) {
            haystack = `${haystack} ${linkedName.toLowerCase()}`;
          }
        }
      }
      if (!haystack.includes(queryLower)) continue;
    }

    total += 1;
    if (results.length < maxResults) {
      const attNames = atts
        .map((a) => linkedNamesByRefId[a.id] || a.filename || a.hint || (a.kind === "omitted" ? "Media omitted" : ""))
        .filter(Boolean)
        .join(" ");
      const snippetBase =
        msg.body && (!queryLower || msg.body.toLowerCase().includes(queryLower))
          ? msg.body
          : `${msg.body ? `${msg.body} — ` : ""}${attNames}`;
      results.push({
        messageIndex: i,
        messageId: msg.id,
        sender: msg.sender,
        kind: msg.kind,
        localDate: msg.localDate,
        localTime: msg.localTime,
        snippet: makeSnippet(snippetBase, queryLower),
      });
    }
  }

  return { total, results, truncated: total > results.length };
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const { requestId, type } = msg;

  try {
    if (type === "decode_and_parse") {
      const bytes = msg.file
        ? await readSourceBytes(msg, ZIP_LIMITS.maxTranscriptBytes)
        : msg.buffer;
      const decoded = decodeTranscriptBytes(bytes);
      if (!decoded.ok) {
        self.postMessage({ requestId, ok: false, error: decoded });
        return;
      }
      const parsed = parseTranscript(decoded.text, {
        dateOrder: msg.dateOrder || null,
        filename: msg.filename || "",
      });
      if (!parsed.ok) {
        self.postMessage({ requestId, ok: false, error: parsed });
        return;
      }
      if (msg.activate !== false) {
        buildSearchIndex(parsed.messages, parsed.attachments);
      }
      self.postMessage({
        requestId,
        ok: true,
        result: {
          ...parsed,
          transcriptText: decoded.text,
          byteLength: decoded.byteLength,
        },
      });
      return;
    }

    if (type === "reparse") {
      const parsed = parseTranscript(msg.text || "", {
        dateOrder: msg.dateOrder || null,
        filename: msg.filename || "",
      });
      if (!parsed.ok) {
        self.postMessage({ requestId, ok: false, error: parsed });
        return;
      }
      if (msg.activate !== false) {
        buildSearchIndex(parsed.messages, parsed.attachments);
      }
      self.postMessage({ requestId, ok: true, result: parsed });
      return;
    }

    if (type === "inspect_zip") {
      pendingImports.clear();
      const bytes = await readSourceBytes(msg, ZIP_LIMITS.maxArchiveBytes);
      const inspected = inspectWhatsAppZip(bytes);
      if (!inspected.ok) {
        self.postMessage({ requestId, ok: false, error: inspected });
        return;
      }

      const importId = `imp-${nextImportSeq++}`;
      if (inspected.mode === "backup_detected") {
        const backup = await inspectBackupArchive(bytes, { sha256Fn: sha256Hex });
        if (!backup.ok) {
          self.postMessage({ requestId, ok: false, error: backup });
          return;
        }
        pendingImports.set(importId, { kind: "backup", bytes, inspection: backup });
        self.postMessage({
          requestId,
          ok: true,
          result: serializeBackupPreview(importId, backup),
        });
        return;
      }

      pendingImports.set(importId, { kind: "zip", bytes, session: inspected });
      if (inspected.mode === "choose_transcript") {
        self.postMessage({
          requestId,
          ok: true,
          result: {
            importId,
            mode: "choose_transcript",
            candidates: inspected.candidates,
            zipSummary: inspected.zipSummary,
          },
        });
        return;
      }

      self.postMessage({
        requestId,
        ok: true,
        result: serializeZipPreview(importId, inspected),
      });
      return;
    }

    if (type === "select_zip_transcript" || type === "reparse_zip_transcript") {
      const pending = pendingImports.get(msg.importId);
      if (!pending || pending.kind !== "zip") {
        self.postMessage({
          requestId,
          ok: false,
          error: { code: "EXPIRED_IMPORT", message: "Import session expired. Please select the ZIP file again." },
        });
        return;
      }
      const preview = buildPreviewForChosenZipTranscript(
        pending.session,
        msg.entryKey,
        msg.dateOrder || null
      );
      if (!preview.ok) {
        self.postMessage({ requestId, ok: false, error: preview });
        return;
      }
      self.postMessage({
        requestId,
        ok: true,
        result: serializeZipPreview(msg.importId, preview),
      });
      return;
    }

    if (type === "commit_zip_import") {
      const pending = pendingImports.get(msg.importId);
      if (!pending || pending.kind !== "zip") {
        self.postMessage({
          requestId,
          ok: false,
          error: { code: "EXPIRED_IMPORT", message: "Import session expired. Please select the ZIP file again." },
        });
        return;
      }
      const extracted = extractSelectedZipEntries(
        pending.bytes,
        pending.session.scan,
        msg.entryKeys || []
      );
      pendingImports.delete(msg.importId);

      const transfer = Array.from(new Set(extracted.map((item) => item.bytes.buffer)));
      self.postMessage(
        {
          requestId,
          ok: true,
          result: { extracted },
        },
        transfer
      );
      return;
    }

    if (type === "inspect_backup") {
      pendingImports.clear();
      const bytes = await readSourceBytes(msg, ZIP_LIMITS.maxArchiveBytes);
      const backup = await inspectBackupArchive(bytes, { sha256Fn: sha256Hex });
      if (!backup.ok) {
        self.postMessage({ requestId, ok: false, error: backup });
        return;
      }
      const importId = `imp-${nextImportSeq++}`;
      pendingImports.set(importId, { kind: "backup", bytes, inspection: backup });
      self.postMessage({
        requestId,
        ok: true,
        result: serializeBackupPreview(importId, backup),
      });
      return;
    }

    if (type === "commit_backup_restore") {
      const pending = pendingImports.get(msg.importId);
      if (!pending || pending.kind !== "backup") {
        self.postMessage({
          requestId,
          ok: false,
          error: { code: "EXPIRED_IMPORT", message: "Backup restore session expired. Please select the file again." },
        });
        return;
      }
      const restored = await extractBackupFiles(pending.bytes, pending.inspection, {
        sha256Fn: sha256Hex,
      });
      pendingImports.delete(msg.importId);

      const files = Array.from(restored.filesByBackupId.values());
      const transfer = Array.from(new Set(files.map((item) => item.bytes.buffer)));
      self.postMessage(
        {
          requestId,
          ok: true,
          result: {
            files,
            missingFileIds: Array.from(restored.missingFileIds),
          },
        },
        transfer
      );
      return;
    }

    if (type === "build_backup_zip") {
      const filePayloads = [];
      let totalSize = new TextEncoder().encode(msg.transcriptText || "").byteLength;
      for (const item of msg.files || []) {
        const ab = item.blob ? await item.blob.arrayBuffer() : item.bytes?.buffer;
        const bytes = ab ? new Uint8Array(ab) : new Uint8Array(0);
        totalSize += bytes.byteLength;
        if (totalSize > ZIP_LIMITS.maxExpandedBytes) {
          throw new ZipArchiveError(
            "EXPANDED_TOO_LARGE",
            `Backup exceeds the ${Math.round(ZIP_LIMITS.maxExpandedBytes / (1024 * 1024))} MB portable archive limit.`
          );
        }
        filePayloads.push({
          id: item.id,
          name: sanitizeDisplayFilename(item.name || "attachment") || "attachment",
          bytes,
          safeMime: item.safeMime,
          downloadMime: item.downloadMime,
          previewKind: item.previewKind,
          unsafeActive: item.unsafeActive,
          spoofed: item.spoofed,
          label: item.label,
        });
      }

      const built = await buildBackupArchive({
        chatMeta: msg.chatMeta,
        transcriptText: msg.transcriptText,
        attachments: msg.attachments,
        attachmentStates: msg.attachmentStates,
        filePayloads,
        sha256Fn: sha256Hex,
      });

      self.postMessage(
        {
          requestId,
          ok: true,
          result: {
            zipBytes: built.zipBytes,
            filename: built.filename,
            manifest: built.manifest,
          },
        },
        [built.zipBytes.buffer]
      );
      return;
    }

    if (type === "discard_pending_import") {
      if (msg.importId) {
        pendingImports.delete(msg.importId);
      } else {
        pendingImports.clear();
      }
      self.postMessage({ requestId, ok: true });
      return;
    }

    if (type === "activate_index") {
      buildSearchIndex(msg.messages || [], msg.attachments || []);
      self.postMessage({ requestId, ok: true });
      return;
    }

    if (type === "search") {
      const result = runSearch(msg.params || {});
      self.postMessage({ requestId, ok: true, result });
      return;
    }

    self.postMessage({
      requestId,
      ok: false,
      error: { code: "UNKNOWN_TASK", message: "Unsupported worker task." },
    });
  } catch (err) {
    if (err instanceof ZipArchiveError) {
      self.postMessage({
        requestId,
        ok: false,
        error: { code: err.code, message: err.message },
      });
      return;
    }
    self.postMessage({
      requestId,
      ok: false,
      error: {
        code: err?.code || "WORKER_ERROR",
        message: err?.message || "An unexpected error occurred while processing the archive.",
      },
    });
  }
};
