import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildDemoBundle } from "../web/demo.js";
import { checkSingleFileMatch, planBatchMatches } from "../web/matcher.js";
import { classifyMediaBytes } from "../web/media.js";
import { classifyOriginPersistence } from "../web/origin-policy.js";
import { decodeTranscriptBytes, parseTranscript, sanitizeDisplayFilename } from "../web/parser.js";
import { strToU8, zipSync } from "../web/vendor/fflate.js";
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  ZipArchiveError,
  buildBackupArchive,
  buildPreviewForChosenZipTranscript,
  extractBackupFiles,
  extractSelectedZipEntries,
  inspectBackupArchive,
  inspectWhatsAppZip,
  scanZipEntries,
} from "../web/zip.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const FIXTURES = path.join(ROOT, "fixtures");
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIXTURES, "expected.json"), "utf8"));

function parseFixtureFile(relPath, options = {}) {
  const raw = fs.readFileSync(path.join(FIXTURES, relPath));
  const decoded = decodeTranscriptBytes(new Uint8Array(raw));
  assert.equal(decoded.ok, true, `Expected decode ok for ${relPath}: ${decoded.message || ""}`);
  const parsed = parseTranscript(decoded.text, { filename: path.basename(relPath), ...options });
  assert.equal(parsed.ok, true, `Expected parse ok for ${relPath}: ${parsed.message || ""}`);
  return parsed;
}

test("demo-android.txt matches independent expected.json", () => {
  const exp = EXPECTED["demo-android.txt"];
  const res = parseFixtureFile("demo-android.txt");

  assert.equal(res.format, exp.format);
  assert.equal(res.dateOrder, exp.dateOrder);
  assert.equal(res.dateAmbiguous, exp.dateAmbiguous);
  assert.equal(res.messageCount, exp.messageCount);
  assert.equal(res.systemCount, exp.systemCount);
  assert.equal(res.senderCount, exp.senderCount);
  assert.deepEqual(res.dateSpan, exp.dateSpan);
  assert.equal(res.warningCount, exp.warningCount);

  const senderMap = Object.fromEntries(res.senders.map((s) => [s.name, s.count]));
  assert.deepEqual(senderMap, exp.senders);

  const named = res.attachments.filter((a) => a.kind === "named").map((a) => a.filename);
  assert.deepEqual(named, exp.namedAttachments);
  assert.equal(res.omittedAttachmentCount, exp.omittedAttachmentCount);

  // Ordinary text filename must not become an attachment card
  for (const fn of exp.ordinaryTextFilenamesNotAttached) {
    assert.equal(named.includes(fn), false);
    assert.ok(res.messages.some((m) => m.body.includes(fn) && m.attachmentIds.length === 0));
  }

  // Identical timestamp order preserved
  const sameTs = res.messages.filter(
    (m) =>
      m.localDate === exp.sameTimestampCheck.localDate &&
      m.localTime === exp.sameTimestampCheck.localTime
  );
  assert.deepEqual(
    sameTs.map((m) => m.sender),
    exp.sameTimestampCheck.orderedSenders
  );

  // Regression: "Maya Patel: I added Dev Kulkarni to the spreadsheet" stays a normal message
  const addedMsg = res.messages.find((m) => m.body === exp.addedPhraseIsNormalMessage);
  assert.ok(addedMsg);
  assert.equal(addedMsg.kind, "message");
  assert.equal(addedMsg.sender, "Maya Patel");

  // Multiline with blank continuation line preserved
  assert.ok(res.messages.some((m) => m.body.includes("\n\n") && m.body.includes(exp.multilineContains)));

  // Marathi/Hindi + emoji preserved
  for (const sample of exp.unicodeSamples) {
    assert.ok(res.messages.some((m) => m.body.includes(sample)));
  }

  // Literal XSS probe preserved as plain text string
  assert.ok(res.messages.some((m) => m.body.includes(exp.xssProbeLiteral)));
});

test("demo-android-direct.txt matches expected.json", () => {
  const exp = EXPECTED["demo-android-direct.txt"];
  const res = parseFixtureFile("demo-android-direct.txt");
  assert.equal(res.messageCount, exp.messageCount);
  assert.equal(res.systemCount, exp.systemCount);
  assert.equal(res.senderCount, exp.senderCount);
  assert.deepEqual(res.dateSpan, exp.dateSpan);
  assert.deepEqual(res.attachments.map((a) => a.filename), exp.namedAttachments);
});

test("demo-iphone.txt handles BOM, bidi marks, AM/PM, seconds, omitted hints", () => {
  const exp = EXPECTED["demo-iphone.txt"];
  const res = parseFixtureFile("demo-iphone.txt");
  assert.equal(res.format, exp.format);
  assert.equal(res.dateOrder, exp.dateOrder);
  assert.equal(res.messageCount, exp.messageCount);
  assert.equal(res.systemCount, exp.systemCount);
  assert.equal(res.senderCount, exp.senderCount);
  assert.equal(res.warningCount, exp.warningCount);
  assert.deepEqual(res.dateSpan, exp.dateSpan);

  const senderMap = Object.fromEntries(res.senders.map((s) => [s.name, s.count]));
  assert.deepEqual(senderMap, exp.senders);

  const named = res.attachments.filter((a) => a.kind === "named").map((a) => a.filename);
  assert.deepEqual(named, exp.namedAttachments);
  assert.equal(res.omittedAttachmentCount, exp.omittedAttachmentCount);
  const hints = res.attachments.filter((a) => a.kind === "omitted").map((a) => a.hint).filter(Boolean);
  assert.deepEqual(hints, exp.omittedHints);

  const sameTs = res.messages.filter(
    (m) =>
      m.localDate === exp.sameTimestampCheck.localDate &&
      m.localTime === exp.sameTimestampCheck.localTime
  );
  assert.deepEqual(
    sameTs.map((m) => m.sender),
    exp.sameTimestampCheck.orderedSenders
  );
});

test("demo-ambiguous.txt flags ambiguity and produces distinct DMY vs MDY dates", () => {
  const exp = EXPECTED["demo-ambiguous.txt"];
  const raw = fs.readFileSync(path.join(FIXTURES, "demo-ambiguous.txt"));
  const decoded = decodeTranscriptBytes(new Uint8Array(raw));
  const initial = parseTranscript(decoded.text, { filename: "demo-ambiguous.txt" });
  assert.equal(initial.ok, true);
  assert.equal(initial.dateAmbiguous, true);
  assert.equal(initial.needsDateConfirmation, true);

  const dmy = parseTranscript(decoded.text, { dateOrder: "DMY" });
  assert.deepEqual(dmy.messages.map((m) => m.localDate), exp.dmyDates);

  const mdy = parseTranscript(decoded.text, { dateOrder: "MDY" });
  assert.deepEqual(mdy.messages.map((m) => m.localDate), exp.mdyDates);
});

test("identical duplicate messages remain separate records", () => {
  const text = [
    "17/12/26, 10:00 - Maya: Same text",
    "17/12/26, 10:00 - Maya: Same text",
  ].join("\n");
  const res = parseTranscript(text);
  assert.equal(res.ok, true);
  assert.equal(res.messageCount, 2);
  assert.notEqual(res.messages[0].id, res.messages[1].id);
});

test("import error detection: empty, ZIP, invalid UTF-8, UTF-16, binary, partial malformed", () => {
  const emptyRes = decodeTranscriptBytes(new Uint8Array(fs.readFileSync(path.join(FIXTURES, "edge/empty.txt"))));
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.code, "EMPTY_FILE");

  const zipRes = decodeTranscriptBytes(new Uint8Array(fs.readFileSync(path.join(FIXTURES, "edge/fake-archive.zip"))));
  assert.equal(zipRes.ok, false);
  assert.equal(zipRes.code, "ZIP_FILE");

  const badUtf8 = decodeTranscriptBytes(new Uint8Array(fs.readFileSync(path.join(FIXTURES, "edge/invalid-utf8.txt"))));
  assert.equal(badUtf8.ok, false);
  assert.equal(badUtf8.code, "INVALID_ENCODING");

  const utf16 = decodeTranscriptBytes(new Uint8Array([0xff, 0xfe, 0x31, 0x00]));
  assert.equal(utf16.ok, false);
  assert.equal(utf16.code, "INVALID_ENCODING");

  const pdfBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "attachments/itinerary.pdf")));
  const binRes = decodeTranscriptBytes(pdfBytes);
  assert.equal(binRes.ok, false);
  assert.equal(binRes.code, "BINARY_FILE");

  const partial = parseFixtureFile("edge/malformed-partial.txt");
  assert.equal(partial.messageCount, 2);
  assert.equal(partial.warningCount, 2);
  assert.equal(partial.warnings[0].code, "ORPHAN_LINE");
  assert.equal(partial.warnings[0].line, 1);
  assert.equal(partial.warnings[1].code, "SUSPECT_HEADER");
  assert.equal(partial.warnings[1].line, 3);
});

test("filename sanitization strips traversal and bidi control characters", () => {
  assert.equal(sanitizeDisplayFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeDisplayFilename("..\\..\\evil.exe\u202e.jpg"), "evil.exe.jpg");
  assert.equal(sanitizeDisplayFilename(".."), "");
  assert.equal(sanitizeDisplayFilename("."), "");
});

test("batch matcher handles exact, normalized, duplicates, repeated refs, omitted exclusion, and preserved links", () => {
  const refs = [
    { id: "r1", kind: "named", filename: "IMG-1.jpg", status: "linked" },
    { id: "r2", kind: "named", filename: "voice.wav", status: "awaiting" },
    { id: "r3", kind: "named", filename: "trail-poster.png", status: "awaiting" },
    { id: "r4", kind: "named", filename: "dup.png", status: "awaiting" },
    { id: "r5", kind: "named", filename: "repeat.pdf", status: "awaiting" },
    { id: "r6", kind: "named", filename: "repeat.pdf", status: "awaiting" },
    { id: "r7", kind: "omitted", filename: null, status: "omitted" },
  ];
  const files = [
    { key: "f1", name: "IMG-1.jpg", size: 100 },
    { key: "f2", name: "voice.wav", size: 200 },
    { key: "f3", name: "00000099-trail-poster.png", size: 300 },
    { key: "f4", name: "dup.png", size: 400, relativePath: "a/dup.png" },
    { key: "f5", name: "dup.png", size: 450, relativePath: "b/dup.png" },
    { key: "f6", name: "repeat.pdf", size: 500 },
    { key: "f7", name: "extra.txt", size: 20 },
  ];

  const plan = planBatchMatches(refs, files, { includeAlreadyLinked: false });
  assert.equal(plan.counts.preserved, 1);
  assert.equal(plan.counts.exact, 1);
  assert.equal(plan.exactMatches[0].refId, "r2");
  assert.equal(plan.counts.proposed, 1);
  assert.equal(plan.normalizedProposals[0].refId, "r3");
  assert.equal(plan.counts.ambiguous, 3); // dup.png (1 ref) + repeat.pdf (2 refs)
  assert.equal(plan.omittedRefs.length, 1);
  assert.equal(plan.unmatchedFiles.length, 2); // IMG-1.jpg (preserved ref skipped) + extra.txt

  assert.equal(checkSingleFileMatch(refs[1], { name: "voice.wav" }).exact, true);
  assert.equal(checkSingleFileMatch(refs[1], { name: "other.wav" }).needsConfirm, true);
  assert.equal(checkSingleFileMatch(refs[6], { name: "anything.png" }).needsConfirm, true);
});

test("media classifier allows safe raster/audio/video and blocks active/spoofed/PDF inline previews", () => {
  const pngBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "attachments/diagram-route.png")));
  assert.equal(classifyMediaBytes(pngBytes, "diagram-route.png").previewKind, "image");

  const jpgBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "attachments/IMG-20261218-WA0001.jpg")));
  assert.equal(classifyMediaBytes(jpgBytes, "IMG-20261218-WA0001.jpg").previewKind, "image");

  const wavBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "attachments/voice-note.wav")));
  assert.equal(classifyMediaBytes(wavBytes, "voice-note.wav").previewKind, "audio");

  const mp4Bytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "attachments/clip-trail.mp4")));
  assert.equal(classifyMediaBytes(mp4Bytes, "clip-trail.mp4").previewKind, "video");
  assert.equal(classifyMediaBytes(mp4Bytes, "clip-trail.mp4").safeMime, "video/mp4");

  const webmBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "attachments/clip-trail.webm")));
  assert.equal(classifyMediaBytes(webmBytes, "clip-trail.webm").previewKind, "video");
  assert.equal(classifyMediaBytes(webmBytes, "clip-trail.webm").safeMime, "video/webm");

  const pdfBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "attachments/itinerary.pdf")));
  const pdfInfo = classifyMediaBytes(pdfBytes, "itinerary.pdf");
  assert.equal(pdfInfo.previewKind, "download");
  assert.equal(pdfInfo.downloadMime, "application/octet-stream");

  const svgBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "edge/active-xss.svg")));
  const svgInfo = classifyMediaBytes(svgBytes, "active-xss.svg");
  assert.equal(svgInfo.previewKind, "download");
  assert.equal(svgInfo.unsafeActive, true);

  const htmlBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "edge/active-page.html")));
  const htmlInfo = classifyMediaBytes(htmlBytes, "active-page.html");
  assert.equal(htmlInfo.previewKind, "download");
  assert.equal(htmlInfo.unsafeActive, true);

  const spoofedBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "edge/spoofed-image.png")));
  const spoofedInfo = classifyMediaBytes(spoofedBytes, "spoofed-image.png");
  assert.equal(spoofedInfo.previewKind, "download");
  assert.equal(spoofedInfo.unsafeActive, true);
  assert.equal(spoofedInfo.spoofed, true);

  // Even a real PNG renamed to .svg must stay download-only.
  const pngAsSvg = classifyMediaBytes(pngBytes, "disguised.svg");
  assert.equal(pngAsSvg.previewKind, "download");
  assert.equal(pngAsSvg.unsafeActive, true);
});

test("parser handles 25,000 synthetic messages quickly", () => {
  const lines = [];
  for (let i = 0; i < 25000; i += 1) {
    const day = 13 + (i % 15);
    const hr = (i >> 4) % 24;
    const min = i % 60;
    lines.push(`${String(day).padStart(2, "0")}/12/26, ${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")} - Sender${i % 4}: Message #${i + 1}`);
  }
  const text = lines.join("\n");
  const start = performance.now();
  const res = parseTranscript(text, { filename: "large-25k.txt" });
  const elapsed = performance.now() - start;
  assert.equal(res.ok, true);
  assert.equal(res.messageCount, 25000);
  assert.ok(elapsed < 5000, `Expected < 5000ms, got ${elapsed.toFixed(1)}ms`);
});

async function sha256Node(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function readFixtureBytes(relPath) {
  return new Uint8Array(fs.readFileSync(path.join(FIXTURES, relPath)));
}

test("WhatsApp ZIP import matches unique files, holds duplicates for review, ignores macOS metadata, and extracts safely", () => {
  const androidZip = zipSync({
    "WhatsApp Chat with Sahyadri.txt": readFixtureBytes("demo-android.txt"),
    "IMG-20261218-WA0001.jpg": readFixtureBytes("attachments/IMG-20261218-WA0001.jpg"),
    "voice-note.wav": readFixtureBytes("attachments/voice-note.wav"),
    "itinerary.pdf": readFixtureBytes("attachments/itinerary.pdf"),
    "00000099-trail-poster.png": readFixtureBytes("attachments/00000099-trail-poster.png"),
    "duplicates/folder-a/dup-photo.png": readFixtureBytes("attachments/duplicates/folder-a/dup-photo.png"),
    "duplicates/folder-b/dup-photo.png": readFixtureBytes("attachments/duplicates/folder-b/dup-photo.png"),
    "unmatched-extra.txt": readFixtureBytes("attachments/unmatched-extra.txt"),
    "__MACOSX/._WhatsApp Chat with Sahyadri.txt": strToU8("appledouble junk"),
    ".DS_Store": strToU8("finder junk"),
  });

  const inspected = inspectWhatsAppZip(androidZip);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.mode, "preview");
  assert.equal(inspected.parsed.messageCount, EXPECTED["demo-android.txt"].messageCount);
  assert.equal(inspected.matchPlan.counts.exact, 3); // IMG, voice-note, itinerary
  assert.equal(inspected.matchPlan.counts.proposed, 1); // 00000099-trail-poster.png -> trail-poster.png
  assert.equal(inspected.matchPlan.reviewGroups.length, 1);
  assert.equal(inspected.matchPlan.reviewGroups[0].filename, "dup-photo.png");
  assert.equal(inspected.matchPlan.reviewGroups[0].candidates.length, 2);
  assert.equal(inspected.matchPlan.missingRefs.length, 2); // clip-trail.webm & clip-trail.mp4 omitted from ZIP
  assert.equal(inspected.matchPlan.omittedRefs.length, 1);

  const selectedKeys = [
    ...inspected.matchPlan.exactMatches.map((m) => m.entryKey),
    ...inspected.matchPlan.reviewGroups[0].candidates.map((c) => c.entryKey),
  ];
  const extracted = extractSelectedZipEntries(androidZip, inspected.scan, selectedKeys);
  assert.equal(extracted.length, 5);
  const jpgItem = extracted.find((e) => e.name === "IMG-20261218-WA0001.jpg");
  assert.deepEqual(jpgItem.bytes, readFixtureBytes("attachments/IMG-20261218-WA0001.jpg"));
  assert.equal(jpgItem.inspection.previewKind, "image");
});

test("WhatsApp ZIP import prompts user when multiple transcripts exist in one archive", () => {
  const multiZip = zipSync({
    "_chat.txt": readFixtureBytes("demo-iphone.txt"),
    "WhatsApp Chat with Trek.txt": readFixtureBytes("demo-android.txt"),
    "00000001-itinerary.pdf": readFixtureBytes("attachments/00000001-itinerary.pdf"),
    "notes-not-a-chat.txt": strToU8("Just plain meeting notes with no timestamps."),
  });

  const inspected = inspectWhatsAppZip(multiZip);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.mode, "choose_transcript");
  assert.equal(inspected.candidates.length, 2);
  assert.equal(inspected.candidates[0].basename, "_chat.txt");

  const preview = buildPreviewForChosenZipTranscript(
    { scan: inspected.scan, candidatesByKey: inspected.candidatesByKey },
    inspected.candidates[0].entryKey
  );
  assert.equal(preview.ok, true);
  assert.equal(preview.parsed.format, "iphone");
  assert.equal(preview.matchPlan.exactMatches.length, 1);
  assert.equal(preview.matchPlan.exactMatches[0].expectedFilename, "00000001-itinerary.pdf");
});

test("ZIP limits reject oversized archives, too many files, forged zip-bombs, encrypted ZIPs, traversal, and damaged data", () => {
  const sampleZip = zipSync({
    "_chat.txt": readFixtureBytes("demo-android-direct.txt"),
    "diagram-route.png": readFixtureBytes("attachments/diagram-route.png"),
  });

  assert.throws(
    () => scanZipEntries(sampleZip, { maxArchiveBytes: 100 }),
    (err) => err instanceof ZipArchiveError && err.code === "ZIP_TOO_LARGE"
  );
  assert.throws(
    () => scanZipEntries(sampleZip, { maxFiles: 1 }),
    (err) => err instanceof ZipArchiveError && err.code === "TOO_MANY_FILES"
  );
  assert.throws(
    () => scanZipEntries(sampleZip, { maxEntryBytes: 50 }),
    (err) => err instanceof ZipArchiveError && err.code === "ENTRY_TOO_LARGE"
  );
  assert.throws(
    () => scanZipEntries(sampleZip, { maxExpandedBytes: 100 }),
    (err) => err instanceof ZipArchiveError && err.code === "EXPANDED_TOO_LARGE"
  );

  // Encrypted general-purpose bit 0 set in central directory
  const encryptedZip = sampleZip.slice();
  const cdSig = [0x50, 0x4b, 0x01, 0x02];
  for (let i = 0; i < encryptedZip.length - 10; i += 1) {
    if (
      encryptedZip[i] === cdSig[0] &&
      encryptedZip[i + 1] === cdSig[1] &&
      encryptedZip[i + 2] === cdSig[2] &&
      encryptedZip[i + 3] === cdSig[3]
    ) {
      encryptedZip[i + 8] |= 1;
      break;
    }
  }
  assert.throws(
    () => scanZipEntries(encryptedZip),
    (err) => err instanceof ZipArchiveError && err.code === "ENCRYPTED_ZIP"
  );

  // Corrupt / non-ZIP bytes and truncated ZIP
  assert.throws(
    () => scanZipEntries(strToU8("not a zip archive at all")),
    (err) => err instanceof ZipArchiveError && err.code === "INVALID_ZIP"
  );
  assert.throws(
    () => scanZipEntries(sampleZip.subarray(0, sampleZip.length - 30)),
    (err) => err instanceof ZipArchiveError && (err.code === "INVALID_ZIP" || err.code === "CORRUPT_ZIP")
  );

  // Path traversal inside ZIP filename
  const traversalZip = zipSync({ "../escape.txt": strToU8("evil") });
  assert.throws(
    () => scanZipEntries(traversalZip),
    (err) => err instanceof ZipArchiveError && err.code === "UNSAFE_ZIP_PATH"
  );

  // Forged CRC mismatch inside stored/deflated payload
  const tamperedCrcZip = sampleZip.slice();
  const scanTampered = scanZipEntries(tamperedCrcZip);
  tamperedCrcZip[scanTampered.entries[0].dataOffset + 2] ^= 0xff; // flip compressed payload byte
  assert.throws(
    () => extractSelectedZipEntries(tamperedCrcZip, scanTampered, [scanTampered.entries[0].key]),
    (err) => err instanceof ZipArchiveError && err.code === "CORRUPT_ZIP"
  );

  // ZIP with only images (no .txt transcript)
  const mediaOnlyZip = zipSync({
    "diagram-route.png": readFixtureBytes("attachments/diagram-route.png"),
  });
  const noTxtRes = inspectWhatsAppZip(mediaOnlyZip);
  assert.equal(noTxtRes.ok, false);
  assert.equal(noTxtRes.code, "NO_TRANSCRIPT_IN_ZIP");

  // Streaming deflate cap catches zip-bomb even if Central Directory header lies about uncompressed size!
  const bigZeros = new Uint8Array(256 * 1024); // compresses tiny
  const bombZip = zipSync({ "_chat.txt": bigZeros }, { level: 9 });
  const bombScan = scanZipEntries(bombZip);
  // Lie in entry.uncompSize to simulate forged header claiming 10 bytes
  bombScan.entries[0].uncompSize = 10;
  assert.throws(
    () => extractSelectedZipEntries(bombZip, bombScan, [bombScan.entries[0].key], { maxEntryBytes: 65536 }),
    (err) => err instanceof ZipArchiveError && err.code === "ENTRY_TOO_LARGE"
  );
});

test("Portable .chatarchive.zip backup and restore preserves transcript, Me setting, media bytes, and re-validates unsafe payloads", async () => {
  const transcriptText = fs.readFileSync(path.join(FIXTURES, "demo-android.txt"), "utf8");
  const parsed = parseTranscript(transcriptText, { filename: "demo-android.txt" });
  const imgBytes = readFixtureBytes("attachments/IMG-20261218-WA0001.jpg");
  const pdfBytes = readFixtureBytes("attachments/itinerary.pdf");
  const svgBytes = readFixtureBytes("edge/active-xss.svg");

  const attImg = parsed.attachments.find((a) => a.filename === "IMG-20261218-WA0001.jpg");
  const attPdf = parsed.attachments.find((a) => a.filename === "itinerary.pdf");
  const attOmit = parsed.attachments.find((a) => a.kind === "omitted");

  const attachmentStates = {
    [attImg.id]: { status: "linked", linkedFileId: "f-img", linkedFileName: "IMG-20261218-WA0001.jpg" },
    [attPdf.id]: { status: "linked", linkedFileId: "f-pdf", linkedFileName: "itinerary.pdf" },
    // Manually linked omitted media (testing spoofed/active SVG safety on restore too!)
    [attOmit.id]: { status: "linked", linkedFileId: "f-svg", linkedFileName: "active-xss.svg" },
  };

  const built = await buildBackupArchive({
    chatMeta: {
      title: "Sahyadri Backup Test",
      originalFilename: "demo-android.txt",
      format: parsed.format,
      dateOrder: parsed.dateOrder,
      meSender: "Maya Patel",
      messageCount: parsed.messageCount,
      senderCount: parsed.senderCount,
      dateSpan: parsed.dateSpan,
    },
    transcriptText,
    attachments: parsed.attachments,
    attachmentStates,
    filePayloads: [
      { id: "f-img", name: "IMG-20261218-WA0001.jpg", bytes: imgBytes, safeMime: "image/jpeg", downloadMime: "image/jpeg", previewKind: "image", unsafeActive: false, spoofed: false, label: "JPEG image" },
      { id: "f-pdf", name: "itinerary.pdf", bytes: pdfBytes, safeMime: "application/pdf", downloadMime: "application/octet-stream", previewKind: "download", unsafeActive: false, spoofed: false, label: "PDF document" },
      { id: "f-svg", name: "active-xss.svg", bytes: svgBytes, safeMime: "application/octet-stream", downloadMime: "application/octet-stream", previewKind: "download", unsafeActive: true, spoofed: false, label: "Active file" },
    ],
    exportedAt: "2026-12-23T00:00:00.000Z",
    sha256Fn: sha256Node,
  });

  assert.equal(built.filename, "Sahyadri-Backup-Test.chatarchive.zip");
  assert.equal(built.manifest.format, BACKUP_FORMAT);
  assert.equal(built.manifest.formatVersion, BACKUP_FORMAT_VERSION);
  assert.equal(built.manifest.encrypted, false);

  const inspected = await inspectBackupArchive(built.zipBytes, { sha256Fn: sha256Node });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.summary.title, "Sahyadri Backup Test");
  assert.equal(inspected.summary.meSender, "Maya Patel");
  assert.equal(inspected.summary.linkedRefsPresent, 3);
  assert.equal(inspected.summary.linkedRefsMissing, 0);

  const restored = await extractBackupFiles(built.zipBytes, inspected, { sha256Fn: sha256Node });
  assert.equal(restored.filesByBackupId.size, 3);

  const restoredFiles = Array.from(restored.filesByBackupId.values());
  const rPdf = restoredFiles.find((f) => f.name === "itinerary.pdf");
  const rSvg = restoredFiles.find((f) => f.name === "active-xss.svg");
  assert.deepEqual(rPdf.bytes, pdfBytes);
  assert.equal(rSvg.inspection.previewKind, "download");
  assert.equal(rSvg.inspection.unsafeActive, true);

  // Tamper check: corrupt manifest version should fail cleanly
  const badVerManifest = { ...built.manifest, formatVersion: 99 };
  const badVerZip = zipSync({
    "manifest.json": strToU8(JSON.stringify(badVerManifest)),
    "transcript/chat.txt": strToU8(transcriptText),
  });
  const badVerRes = await inspectBackupArchive(badVerZip, { sha256Fn: sha256Node });
  assert.equal(badVerRes.ok, false);
  assert.equal(badVerRes.code, "UNSUPPORTED_BACKUP_VERSION");

  // Tamper check: modified transcript without updating SHA-256 must fail
  const tamperedTxtZip = zipSync({
    "manifest.json": strToU8(JSON.stringify(built.manifest)),
    "transcript/chat.txt": strToU8(transcriptText + "\n19/12/26, 12:00 - Mallory: Forged line\n"),
  });
  const tamperedRes = await inspectBackupArchive(tamperedTxtZip, { sha256Fn: sha256Node });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.code, "TRANSCRIPT_CHECKSUM_MISMATCH");
});

test("origin policy keeps shared GitHub Pages hostnames session-only and allows loopback or dedicated HTTPS origins", () => {
  assert.equal(
    classifyOriginPersistence({ protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:8000" }).persistentAllowed,
    true
  );
  assert.equal(
    classifyOriginPersistence({ protocol: "http:", hostname: "localhost", origin: "http://localhost:8000" }).persistentAllowed,
    true
  );

  const ghPages = classifyOriginPersistence({
    protocol: "https:",
    hostname: "rishi5429.github.io",
    origin: "https://rishi5429.github.io",
  });
  assert.equal(ghPages.persistentAllowed, false);
  assert.equal(ghPages.reason, "shared_pages_origin");

  const customDomain = classifyOriginPersistence({
    protocol: "https:",
    hostname: "archive.custom-domain.example",
    origin: "https://archive.custom-domain.example",
  });
  assert.equal(customDomain.persistentAllowed, true);
  assert.equal(customDomain.reason, "dedicated_https_origin");

  const insecureHttp = classifyOriginPersistence({
    protocol: "http:",
    hostname: "archive.custom-domain.example",
    origin: "http://archive.custom-domain.example",
  });
  assert.equal(insecureHttp.persistentAllowed, false);
  assert.equal(insecureHttp.reason, "insecure_http");
});

test("self-contained demo bundle generates valid synthetic media and parses cleanly", () => {
  const demo = buildDemoBundle();
  const parsed = parseTranscript(demo.transcriptText, { filename: demo.originalFilename });
  assert.equal(parsed.ok, true);
  assert.ok(parsed.messageCount >= 8);
  const png = demo.mediaByFilename.get("trail-map.png");
  const wav = demo.mediaByFilename.get("voice-chime.wav");
  const pdf = demo.mediaByFilename.get("itinerary.pdf");
  assert.equal(classifyMediaBytes(png.bytes, png.name).previewKind, "image");
  assert.equal(classifyMediaBytes(wav.bytes, wav.name).previewKind, "audio");
  assert.equal(classifyMediaBytes(pdf.bytes, pdf.name).previewKind, "download");
});

