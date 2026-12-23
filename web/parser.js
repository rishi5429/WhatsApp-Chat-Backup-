/**
 * Browser-side WhatsApp exported transcript parser (zero runtime dependencies).
 * Pure ES module compatible with browsers, Web Workers, and Node.js.
 */

export const SCHEMA_VERSION = 1;
const MAX_STORED_WARNINGS = 500;
const MAX_EXCERPT_LENGTH = 160;
const MAX_FILENAME_LENGTH = 220;

// Unicode bidi/formatting marks that WhatsApp inserts around delimiters and markers.
const BIDI_MARKS_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const LEADING_BIDI_RE = /^[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/;
const SPACE_NORM_RE = /[\u00A0\u202F]/g;

// Android: "17/12/26, 18:42 - Maya: Hello" or "12/17/2026, 6:42 PM - Maya: Hello"
const ANDROID_HEADER_RE =
  /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?[Mm]\.?))?\s*[-–]\s*(.*)$/;

// iPhone: "[17/12/2026, 18:43:10] Dev: <attached: 00000001-notes.pdf>"
const IPHONE_HEADER_RE =
  /^\[(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?[Mm]\.?))?\]\s*(.*)$/;

// Heuristic for lines that look like a timestamped header but failed full validation.
const SUSPECT_HEADER_RE =
  /^\[?\d{1,4}[/.\-]\d{1,2}[/.\-]\d{1,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp]\.?[Mm]\.?)?(?:\]|\s*[-–])/;

// Attachment markers (explicit English markers only; line 1 of message body).
const ANDROID_ATTACHED_RE = /^(.+?)\s*\(file attached\)\s*$/i;
const IPHONE_ATTACHED_RE = /^<attached:\s*([^<>\r\n]+?)\s*>\s*$/i;
const ANDROID_OMITTED_RE = /^<media omitted>\s*$/i;
const IPHONE_OMITTED_RE =
  /^(image|video|audio|sticker|gif|document|contact card)\s+omitted(?:\s*[•·:\-]\s*(.+?))?\s*$/i;

// Known WhatsApp system notices that should be classified as kind: "system" even if they contain ": ".
const SYSTEM_NOTICE_PATTERNS = [
  /^Messages and calls are end-to-end encrypted\b/i,
  /^Your security code with\b.*\bchanged\b/i,
  /^Disappearing messages (?:were|are) (?:turned|enabled|disabled)\b/i,
  /^You changed the (?:subject|group description|group icon|settings)\b/i,
  /^.+?\s+changed the subject (?:from\s+.+\s+)?to\s+/i,
  /^.+?\s+changed the group (?:description|icon)\b/i,
  /^.+?\s+changed this group'?s (?:icon|settings)\b/i,
  /^.+?\s+created (?:this )?group\b/i,
  /^.+?\s+(?:added|removed)\s+/i,
  /^.+?\s+joined using (?:this group'?s|a) invite link\b/i,
  /^.+?\s+left$/i,
  /^You (?:were added|left|pinned a message|created group)\b/i,
  /^.+?\s+pinned a message$/i,
  /^(?:Missed )?(?:voice|video|group voice|group video) call\b/i,
  /^Waiting for this message\b/i,
  /^.+?\s+turned (?:on|off) disappearing messages\b/i,
];

// ZIP and common binary magic bytes for early import rejection.
const ZIP_SIGS = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
];

const BINARY_SIGS = [
  [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF
  [0x1a, 0x45, 0xdf, 0xa3], // WebM/MKV
  [0x4f, 0x67, 0x67, 0x53], // OGG
];

function startsWithBytes(bytes, sig) {
  if (bytes.length < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Strip path segments, control characters, and bidi characters from an untrusted filename
 * before showing it or matching it as a basename.
 */
export function sanitizeDisplayFilename(raw) {
  if (typeof raw !== "string") return "";
  let cleaned = raw.replace(BIDI_MARKS_RE, "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  // Keep only the basename if a transcript or uploader includes directory separators.
  cleaned = cleaned.replace(/\\/g, "/");
  const idx = cleaned.lastIndexOf("/");
  if (idx >= 0) {
    cleaned = cleaned.slice(idx + 1);
  }
  cleaned = cleaned.trim();
  if (cleaned === "." || cleaned === "..") {
    return "";
  }
  if (cleaned.length > MAX_FILENAME_LENGTH) {
    cleaned = cleaned.slice(0, MAX_FILENAME_LENGTH);
  }
  return cleaned;
}

function truncateExcerpt(line) {
  const safe = String(line).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (safe.length <= MAX_EXCERPT_LENGTH) return safe;
  return `${safe.slice(0, MAX_EXCERPT_LENGTH - 1)}…`;
}

/**
 * Decode raw file bytes strictly as UTF-8 (with optional BOM) and normalize newlines.
 * Returns { ok: true, text, byteLength } or { ok: false, code, message }.
 */
export function decodeTranscriptBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  if (bytes.length === 0) {
    return {
      ok: false,
      code: "EMPTY_FILE",
      message: "This file is empty. Select a WhatsApp exported .txt transcript.",
    };
  }

  for (const sig of ZIP_SIGS) {
    if (startsWithBytes(bytes, sig)) {
      return {
        ok: false,
        code: "ZIP_FILE",
        message: "This looks like a ZIP archive. Extract its .txt transcript file first, then import the .txt file.",
      };
    }
  }

  if (
    (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) ||
    (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
  ) {
    return {
      ok: false,
      code: "INVALID_ENCODING",
      message: "This file appears to be UTF-16 encoded. Re-save the transcript as UTF-8 (.txt) and import again.",
    };
  }

  for (const sig of BINARY_SIGS) {
    if (startsWithBytes(bytes, sig)) {
      return {
        ok: false,
        code: "BINARY_FILE",
        message: "This file appears to be binary media or a document, not a .txt WhatsApp transcript.",
      };
    }
  }

  // Check for MP4 'ftyp' box or embedded NUL bytes in the leading slice.
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return {
      ok: false,
      code: "BINARY_FILE",
      message: "This file appears to be a video/audio file, not a .txt WhatsApp transcript.",
    };
  }

  const probeLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < probeLen; i += 1) {
    if (bytes[i] === 0x00) {
      return {
        ok: false,
        code: "BINARY_FILE",
        message: "This file contains null bytes and does not appear to be a UTF-8 text transcript.",
      };
    }
  }

  let slice = bytes;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    slice = bytes.subarray(3);
  }

  let text;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    text = decoder.decode(slice);
  } catch {
    return {
      ok: false,
      code: "INVALID_ENCODING",
      message: "Unable to decode this file as UTF-8 text. Verify it is an unmodified WhatsApp .txt export encoded in UTF-8.",
    };
  }

  // Normalize line endings cleanly.
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text.trim()) {
    return {
      ok: false,
      code: "EMPTY_FILE",
      message: "This file contains only blank space. Select a WhatsApp exported .txt transcript.",
    };
  }

  return { ok: true, text, byteLength: bytes.length };
}

function normalizeForHeaderMatch(line) {
  return line.replace(BIDI_MARKS_RE, "").replace(SPACE_NORM_RE, " ");
}

function expandYear(yearStr) {
  const num = Number.parseInt(yearStr, 10);
  if (yearStr.length === 2) {
    return 2000 + num;
  }
  return num;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function isValidDate(year, month, day) {
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) return false;
  return true;
}

function parseTime(hourStr, minStr, secStr, ampmRaw) {
  let hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minStr, 10);
  const hasSeconds = secStr !== undefined && secStr !== "";
  const second = hasSeconds ? Number.parseInt(secStr, 10) : 0;

  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (!Number.isInteger(second) || second < 0 || second > 59) return null;

  if (ampmRaw) {
    const ampm = ampmRaw.replace(/\./g, "").toLowerCase();
    if (ampm !== "am" && ampm !== "pm") return null;
    if (hour < 1 || hour > 12) return null;
    if (ampm === "am") {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else if (hour < 0 || hour > 23) {
    return null;
  }

  return { hour, minute, second, hasSeconds };
}

function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}

function pad4(n) {
  if (n < 10) return `000${n}`;
  if (n < 100) return `00${n}`;
  if (n < 1000) return `0${n}`;
  return `${n}`;
}

function formatIsoDate(year, month, day) {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

function formatLocalTime(timeObj) {
  const base = `${pad2(timeObj.hour)}:${pad2(timeObj.minute)}`;
  return timeObj.hasSeconds ? `${base}:${pad2(timeObj.second)}` : base;
}

function computeSortKey(year, month, day, timeObj) {
  return (
    year * 10000000000 +
    month * 100000000 +
    day * 1000000 +
    timeObj.hour * 10000 +
    timeObj.minute * 100 +
    timeObj.second
  );
}

function matchHeaderLine(rawLine) {
  const cleaned = normalizeForHeaderMatch(rawLine);
  let match = cleaned.match(ANDROID_HEADER_RE);
  let style = "android";
  if (!match) {
    match = cleaned.match(IPHONE_HEADER_RE);
    style = "iphone";
  }
  if (!match) return null;

  const partA = Number.parseInt(match[1], 10);
  const partB = Number.parseInt(match[2], 10);
  const yearRaw = match[3];
  const year = expandYear(yearRaw);
  const timeObj = parseTime(match[4], match[5], match[6], match[7]);
  if (!timeObj) return null;

  const dmyValid = isValidDate(year, partB, partA);
  const mdyValid = isValidDate(year, partA, partB);
  if (!dmyValid && !mdyValid) return null;

  return {
    style,
    rawDate: `${match[1]}/${match[2]}/${yearRaw}`,
    rawTime: `${match[4]}:${match[5]}${match[6] ? `:${match[6]}` : ""}${match[7] ? ` ${match[7]}` : ""}`,
    partA,
    partB,
    year,
    timeObj,
    dmyValid,
    mdyValid,
    rest: match[8] ?? "",
  };
}

function isKnownSystemNotice(text) {
  const trimmed = text.replace(LEADING_BIDI_RE, "").trim();
  for (const re of SYSTEM_NOTICE_PATTERNS) {
    if (re.test(trimmed)) return true;
  }
  return false;
}

function splitSenderAndBody(rest) {
  // Strip only leading bidi marks around delimiter; preserve content spaces/breaks.
  const cleanedLead = rest.replace(LEADING_BIDI_RE, "");

  // Split at the first ": " (or trailing ":" with empty message body).
  // Check system notices only on the portion without a valid sender delimiter so
  // ordinary messages like "Maya: I added Dev" or "Dev: Maya left early" stay messages.
  const colonIdx = cleanedLead.indexOf(": ");
  if (colonIdx > 0) {
    const candidateSender = cleanedLead.slice(0, colonIdx).replace(BIDI_MARKS_RE, "").trim();
    const candidateBody = cleanedLead.slice(colonIdx + 2);
    // Reject obvious system notices that happen to contain ": " (e.g. 'Maya changed the subject to "Trip: Goa"').
    if (isKnownSystemNotice(candidateSender)) {
      return { kind: "system", sender: null, body: cleanedLead };
    }
    if (candidateSender.length > 0 && candidateSender.length <= 120) {
      return { kind: "message", sender: candidateSender, body: candidateBody };
    }
  } else if (cleanedLead.endsWith(":") && cleanedLead.length > 1) {
    const candidateSender = cleanedLead.slice(0, -1).replace(BIDI_MARKS_RE, "").trim();
    if (candidateSender.length > 0 && candidateSender.length <= 120 && !isKnownSystemNotice(candidateSender)) {
      return { kind: "message", sender: candidateSender, body: "" };
    }
  }

  return { kind: "system", sender: null, body: cleanedLead };
}

function looksLikeExplicitFilename(name) {
  // WhatsApp named attachments have a basename (often with extension); reject empty or bare punctuation.
  const cleaned = sanitizeDisplayFilename(name);
  if (!cleaned) return false;
  return cleaned.length > 0;
}

function extractAttachmentFromBody(body, messageId) {
  // Check only the first line of the message body so filenames or marker examples
  // quoted in later prose stay ordinary text.
  const newlineIdx = body.indexOf("\n");
  const firstLineRaw = newlineIdx >= 0 ? body.slice(0, newlineIdx) : body;
  const caption = newlineIdx >= 0 ? body.slice(newlineIdx + 1) : "";
  const firstLine = firstLineRaw.replace(BIDI_MARKS_RE, "").trim();

  if (!firstLine) {
    return { attachments: [], displayText: body };
  }

  // iPhone: <attached: 00000001-notes.pdf>
  let match = firstLine.match(IPHONE_ATTACHED_RE);
  if (match && looksLikeExplicitFilename(match[1])) {
    const filename = sanitizeDisplayFilename(match[1]);
    return {
      attachments: [
        {
          id: `att-${messageId}-0`,
          messageId,
          kind: "named",
          marker: "iphone_attached",
          filename,
          hint: null,
          mediaTypeHint: null,
        },
      ],
      displayText: caption,
    };
  }

  // Android: IMG-20261217-WA0001.jpg (file attached)
  match = firstLine.match(ANDROID_ATTACHED_RE);
  if (match && looksLikeExplicitFilename(match[1])) {
    const rawCandidate = match[1].trim();
    // Guard against ordinary prose like "See report.pdf (file attached) note" (already blocked by $)
    // and guard against long sentences ending in "(file attached)" with no extension.
    const hasExtension = /\.[A-Za-z0-9]{1,10}$/.test(rawCandidate);
    if (hasExtension) {
      const filename = sanitizeDisplayFilename(rawCandidate);
      return {
        attachments: [
          {
            id: `att-${messageId}-0`,
            messageId,
            kind: "named",
            marker: "android_attached",
            filename,
            hint: null,
            mediaTypeHint: null,
          },
        ],
        displayText: caption,
      };
    }
  }

  // Android omitted: <Media omitted>
  if (ANDROID_OMITTED_RE.test(firstLine)) {
    return {
      attachments: [
        {
          id: `att-${messageId}-0`,
          messageId,
          kind: "omitted",
          marker: "android_omitted",
          filename: null,
          hint: caption.trim() ? truncateExcerpt(caption.trim()) : null,
          mediaTypeHint: null,
        },
      ],
      displayText: caption,
    };
  }

  // iPhone omitted: image omitted / document omitted • report.pdf
  match = firstLine.match(IPHONE_OMITTED_RE);
  if (match) {
    const mediaTypeHint = match[1].toLowerCase();
    const hintRaw = match[2] ? sanitizeDisplayFilename(match[2]) : null;
    return {
      attachments: [
        {
          id: `att-${messageId}-0`,
          messageId,
          kind: "omitted",
          marker: "iphone_omitted",
          filename: null,
          hint: hintRaw || (caption.trim() ? truncateExcerpt(caption.trim()) : null),
          mediaTypeHint,
        },
      ],
      displayText: caption,
    };
  }

  return { attachments: [], displayText: body };
}

/**
 * Derive a clean default chat title from the imported filename.
 */
export function inferChatTitle(filename) {
  const safe = sanitizeDisplayFilename(filename || "");
  if (!safe) return "Imported chat";
  let title = safe.replace(/\.txt$/i, "").trim();
  title = title.replace(/^WhatsApp Chat with\s+/i, "").trim();
  title = title.replace(/^_chat$/i, "Imported WhatsApp chat").trim();
  return title || "Imported chat";
}

function analyzeDateOrder(rawRecords) {
  let dmyInvalid = 0;
  let mdyInvalid = 0;
  let hasDistinctPair = false;
  const distinctSamples = [];

  for (const rec of rawRecords) {
    if (!rec.header.dmyValid) dmyInvalid += 1;
    if (!rec.header.mdyValid) mdyInvalid += 1;
    if (rec.header.dmyValid && rec.header.mdyValid && rec.header.partA !== rec.header.partB) {
      hasDistinctPair = true;
      if (distinctSamples.length < 5) {
        const dmyIso = formatIsoDate(rec.header.year, rec.header.partB, rec.header.partA);
        const mdyIso = formatIsoDate(rec.header.year, rec.header.partA, rec.header.partB);
        distinctSamples.push({
          line: rec.lineStart,
          rawDate: rec.header.rawDate,
          dmyIso,
          mdyIso,
          excerpt: truncateExcerpt(rec.header.rest),
        });
      }
    }
  }

  if (rawRecords.length === 0) {
    return { inferredOrder: "DMY", ambiguous: false, samples: [] };
  }

  const dmyAllValid = dmyInvalid === 0;
  const mdyAllValid = mdyInvalid === 0;

  if (dmyAllValid && !mdyAllValid) {
    return { inferredOrder: "DMY", ambiguous: false, samples: [] };
  }
  if (mdyAllValid && !dmyAllValid) {
    return { inferredOrder: "MDY", ambiguous: false, samples: [] };
  }
  if (dmyAllValid && mdyAllValid) {
    if (hasDistinctPair) {
      return { inferredOrder: null, ambiguous: true, samples: distinctSamples };
    }
    return { inferredOrder: "DMY", ambiguous: false, samples: [] };
  }

  // Neither validates all records: pick whichever has fewer invalid records, or mark ambiguous on tie.
  if (dmyInvalid < mdyInvalid) {
    return { inferredOrder: "DMY", ambiguous: false, samples: [] };
  }
  if (mdyInvalid < dmyInvalid) {
    return { inferredOrder: "MDY", ambiguous: false, samples: [] };
  }
  return {
    inferredOrder: null,
    ambiguous: hasDistinctPair,
    samples: distinctSamples,
  };
}

/**
 * Parse a normalized UTF-8 WhatsApp transcript into structured records.
 *
 * @param {string} text Normalized transcript text (\n line endings).
 * @param {{ dateOrder?: "DMY"|"MDY"|null, filename?: string }} [options]
 */
export function parseTranscript(text, options = {}) {
  const normalizedText = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalizedText.split("\n");
  // Drop a single trailing empty line produced by a final newline at EOF.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const rawRecords = [];
  const warnings = [];
  let warningCount = 0;

  function addWarning(code, line, excerpt) {
    warningCount += 1;
    if (warnings.length < MAX_STORED_WARNINGS) {
      warnings.push({
        code,
        line,
        excerpt: truncateExcerpt(excerpt),
      });
    }
  }

  let current = null;
  let androidCount = 0;
  let iphoneCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const header = matchHeaderLine(rawLine);

    if (header) {
      if (header.style === "android") androidCount += 1;
      else iphoneCount += 1;

      const split = splitSenderAndBody(header.rest);
      current = {
        sourceOrder: rawRecords.length,
        lineStart: lineNo,
        lineEnd: lineNo,
        header,
        kind: split.kind,
        sender: split.sender,
        bodyLines: [split.body],
      };
      rawRecords.push(current);
      continue;
    }

    const cleanedForCheck = normalizeForHeaderMatch(rawLine);
    if (!current) {
      // Ignore pure leading blank lines, flag actual orphan content.
      if (cleanedForCheck.trim().length > 0) {
        const code = SUSPECT_HEADER_RE.test(cleanedForCheck) ? "SUSPECT_HEADER" : "ORPHAN_LINE";
        addWarning(code, lineNo, rawLine);
      }
      continue;
    }

    // Continuation line belonging to the current message (including blank continuation lines).
    if (SUSPECT_HEADER_RE.test(cleanedForCheck)) {
      addWarning("SUSPECT_HEADER", lineNo, rawLine);
    }
    current.bodyLines.push(rawLine);
    current.lineEnd = lineNo;
  }

  if (rawRecords.length === 0) {
    return {
      ok: false,
      code: "NO_MESSAGES",
      message: "No valid WhatsApp message headers were found in this file. Check that it is an exported .txt chat.",
      warningCount,
      warnings,
    };
  }

  const dateAnalysis = analyzeDateOrder(rawRecords);
  const requestedOrder = options.dateOrder === "DMY" || options.dateOrder === "MDY" ? options.dateOrder : null;
  const effectiveOrder = requestedOrder || dateAnalysis.inferredOrder || "DMY";
  const needsDateConfirmation = !requestedOrder && dateAnalysis.ambiguous;

  let format = "unknown";
  if (androidCount > 0 && iphoneCount > 0) format = "mixed";
  else if (androidCount > 0) format = "android";
  else if (iphoneCount > 0) format = "iphone";

  // Build finalized messages using the chosen date order (no timezone conversion).
  const messages = [];
  const attachments = [];
  const senderCounts = new Map();
  let namedAttachmentCount = 0;
  let omittedAttachmentCount = 0;

  for (const rec of rawRecords) {
    const h = rec.header;
    const isValidForOrder = effectiveOrder === "DMY" ? h.dmyValid : h.mdyValid;
    let day = effectiveOrder === "DMY" ? h.partA : h.partB;
    let month = effectiveOrder === "DMY" ? h.partB : h.partA;

    if (!isValidForOrder) {
      addWarning(
        "INVALID_DATE",
        rec.lineStart,
        `${h.rawDate} ${h.rawTime} is invalid for ${effectiveOrder === "DMY" ? "day-first" : "month-first"} order.`
      );
      // Fallback strictly for display/sorting stability while preserving warning.
      if (effectiveOrder === "DMY" && h.mdyValid) {
        month = h.partA;
        day = h.partB;
      } else if (effectiveOrder === "MDY" && h.dmyValid) {
        day = h.partA;
        month = h.partB;
      }
    }

    const localDate = formatIsoDate(h.year, month, day);
    const localTime = formatLocalTime(h.timeObj);
    const sortKey = computeSortKey(h.year, month, day, h.timeObj);
    const fullBody = rec.bodyLines.join("\n");
    const msgId = `m-${rec.sourceOrder}`;

    let msgAttachments = [];
    let displayText = fullBody;
    if (rec.kind === "message") {
      const extracted = extractAttachmentFromBody(fullBody, msgId);
      msgAttachments = extracted.attachments;
      displayText = extracted.displayText;
      if (rec.sender) {
        senderCounts.set(rec.sender, (senderCounts.get(rec.sender) || 0) + 1);
      }
    }

    for (const att of msgAttachments) {
      if (att.kind === "named") namedAttachmentCount += 1;
      else omittedAttachmentCount += 1;
      attachments.push({
        ...att,
        localDate,
        localTime,
        sender: rec.sender,
      });
    }

    messages.push({
      id: msgId,
      sourceOrder: rec.sourceOrder,
      lineStart: rec.lineStart,
      lineEnd: rec.lineEnd,
      originalTimestamp: `${h.rawDate}, ${h.rawTime}`,
      localDate,
      localTime,
      sortKey,
      sender: rec.sender,
      kind: rec.kind,
      rawBody: fullBody,
      body: displayText,
      attachmentIds: msgAttachments.map((a) => a.id),
    });
  }

  // Sort oldest to newest, preserving source order for identical timestamps.
  messages.sort((a, b) => {
    if (a.sortKey !== b.sortKey) return a.sortKey - b.sortKey;
    return a.sourceOrder - b.sourceOrder;
  });

  // Build attachment index mapped to sorted message positions.
  const msgIndexById = new Map();
  for (let i = 0; i < messages.length; i += 1) {
    msgIndexById.set(messages[i].id, i);
  }
  for (const att of attachments) {
    att.messageIndex = msgIndexById.get(att.messageId) ?? 0;
  }
  attachments.sort((a, b) => a.messageIndex - b.messageIndex);

  const senders = Array.from(senderCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const dateSpan =
    messages.length > 0
      ? { start: messages[0].localDate, end: messages[messages.length - 1].localDate }
      : null;

  // Sort warnings by line number so users see them in file order.
  warnings.sort((a, b) => a.line - b.line);

  return {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    title: inferChatTitle(options.filename),
    format,
    dateOrder: effectiveOrder,
    needsDateConfirmation,
    dateAmbiguous: dateAnalysis.ambiguous,
    dateSamples: dateAnalysis.samples,
    dateSpan,
    messageCount: messages.length,
    systemCount: messages.filter((m) => m.kind === "system").length,
    senderCount: senders.length,
    senders,
    attachmentCount: attachments.length,
    namedAttachmentCount,
    omittedAttachmentCount,
    warningCount,
    warnings,
    messages,
    attachments,
  };
}
