/**
 * Self-contained 100% fictional demo archive for Chat Archive Reader.
 * Generates valid PNG, WAV, and PDF attachments in memory with zero external requests
 * so visitors can explore reading, search, media safety, backup, and restore immediately.
 */

import { strToU8, zlibSync } from "./vendor/fflate.js";
import { computeCrc32 } from "./zip.js";

function writeU32BE(buf, offset, val) {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function makePngChunk(typeStr, data) {
  const typeBytes = strToU8(typeStr);
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  writeU32BE(out, 8 + data.length, computeCrc32(crcInput));
  return out;
}

/**
 * Create a valid RGB PNG image depicting a synthetic trail-route card.
 */
export function buildDemoPngBytes(width = 320, height = 200) {
  const stride = 1 + width * 3;
  const raw = new Uint8Array(stride * height);

  const setPixel = (x, y, r, g, b) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = y * stride + 1 + x * 3;
    raw[idx] = r;
    raw[idx + 1] = g;
    raw[idx + 2] = b;
  };

  const drawDisc = (cx, cy, radius, r, g, b) => {
    const r2 = radius * radius;
    for (let dy = -radius; dy <= radius; dy += 1) {
      for (let dx = -radius; dx <= radius; dx += 1) {
        if (dx * dx + dy * dy <= r2) {
          setPixel(cx + dx, cy + dy, r, g, b);
        }
      }
    }
  };

  const drawLine = (x0, y0, x1, y1, radius, r, g, b) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1) * 2;
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const x = Math.round(x0 + (x1 - x0) * t);
      const y = Math.round(y0 + (y1 - y0) * t);
      drawDisc(x, y, radius, r, g, b);
    }
  };

  // Warm archival paper background + subtle contour grid
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter type 0
    for (let x = 0; x < width; x += 1) {
      const onBorder = x < 8 || x >= width - 8 || y < 8 || y >= height - 8;
      const onInnerBorder = !onBorder && (x === 14 || x === width - 15 || y === 14 || y === height - 15);
      const onGrid = (x % 40 === 0 || y % 40 === 0) && x > 14 && x < width - 15 && y > 14 && y < height - 15;
      if (onBorder) {
        setPixel(x, y, 232, 227, 216);
      } else if (onInnerBorder) {
        setPixel(x, y, 15, 92, 92);
      } else if (onGrid) {
        setPixel(x, y, 231, 238, 236);
      } else {
        setPixel(x, y, 246, 244, 239);
      }
    }
  }

  // Stylized trek route path & waypoints
  const pts = [
    [42, 152],
    [112, 108],
    [206, 76],
    [276, 48],
  ];
  for (let i = 0; i < pts.length - 1; i += 1) {
    drawLine(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], 3, 15, 92, 92);
  }
  for (const [px, py] of pts) {
    drawDisc(px, py, 9, 15, 92, 92);
    drawDisc(px, py, 5, 255, 255, 255);
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlibSync(raw, { level: 6 });
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const cIhdr = makePngChunk("IHDR", ihdr);
  const cIdat = makePngChunk("IDAT", compressed);
  const cIend = makePngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let off = 0;
  for (const part of [sig, cIhdr, cIdat, cIend]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

/**
 * Create a short, gentle 3-note mono WAV chime (16 kHz PCM).
 */
export function buildDemoWavBytes(durationSec = 0.9, sampleRate = 16000) {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataBytes = numSamples * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);

  out.set(strToU8("RIFF"), 0);
  view.setUint32(4, 36 + dataBytes, true);
  out.set(strToU8("WAVE"), 8);
  out.set(strToU8("fmt "), 12);
  view.setUint32(16, 16, true); // PCM header size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  out.set(strToU8("data"), 36);
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const freq = t < 0.3 ? 440 : t < 0.6 ? 554.37 : 659.25;
    const localT = t % 0.3;
    let env = 1;
    if (localT < 0.025) env = localT / 0.025;
    else if (localT > 0.25) env = Math.max(0, (0.3 - localT) / 0.05);
    const sample = Math.round(7000 * env * Math.sin(2 * Math.PI * freq * t));
    view.setInt16(44 + i * 2, sample, true);
  }
  return out;
}

/**
 * Create a standards-compliant minimal PDF 1.4 document with valid xref offsets.
 */
export function buildDemoPdfBytes() {
  const lines = [
    "Sahyadri Weekend Trek - Fictional Demo Itinerary",
    "Generated locally in Chat Archive Reader (100% synthetic).",
    "07:00 - Meet at Gate 2 near the tea stall",
    "07:30 - Follow trail-map.png ridge route",
    "12:30 - Lunch break and return",
  ];
  const ops = ["BT", "/F1 15 Tf", "50 760 Td", `(${lines[0]}) Tj`, "/F1 11 Tf", "0 -26 Td"];
  for (const line of lines.slice(1)) {
    ops.push(`(${line}) Tj`, "0 -18 Td");
  }
  ops.push("ET");
  const streamData = ops.join("\n");

  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${streamData.length} >>\nstream\n${streamData}\nendstream\nendobj\n`,
  ];

  let doc = "%PDF-1.4\n%DEMO\n";
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(doc.length);
    doc += obj;
  }
  const xrefPos = doc.length;
  doc += `xref\n0 ${offsets.length}\n`;
  doc += "0000000000 65535 f \n";
  for (const off of offsets.slice(1)) {
    doc += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  doc += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return strToU8(doc);
}

export function getDemoTranscriptText() {
  return [
    "17/12/26, 18:40 - Messages and calls are end-to-end encrypted. No one outside of this chat can read or listen to them.",
    '17/12/26, 18:40 - Maya Patel created group "Weekend Trek Demo"',
    "17/12/26, 18:42 - Maya Patel: नमस्कार मंडळी! Welcome to the fictional Chat Archive Reader demo.",
    "17/12/26, 18:44 - Dev Kulkarni: बहुत बढ़िया! Yes, I am in ✅",
    "Let us meet at Gate 2 near the tea stall ☕",
    "",
    "Bring rain covers just in case.",
    "17/12/26, 18:46 - +91 98200 55102: Note: budget-draft.pdf is mentioned in text only (not an attachment marker).",
    "17/12/26, 18:48 - Aarav Joshi: Copyable checklist URL (never opened automatically): https://example.org/trek-checklist",
    "18/12/26, 09:15 - Maya Patel: trail-map.png (file attached)",
    "Synthetic route map generated locally in your browser",
    "18/12/26, 09:16 - Dev Kulkarni: voice-chime.wav (file attached)",
    "18/12/26, 09:18 - Maya Patel: itinerary.pdf (file attached)",
    "Download-only PDF schedule sample",
    "19/12/26, 10:05 - +91 98200 55102: <Media omitted>",
    "You can test manual linking or try Download backup to export a portable .chatarchive.zip",
  ].join("\n") + "\n";
}

export function buildDemoBundle() {
  const transcriptText = getDemoTranscriptText();
  const pngBytes = buildDemoPngBytes();
  const wavBytes = buildDemoWavBytes();
  const pdfBytes = buildDemoPdfBytes();

  return {
    title: "Sahyadri Trek (Demo)",
    originalFilename: "demo-whatsapp-chat.txt",
    transcriptText,
    byteLength: strToU8(transcriptText).byteLength,
    mediaByFilename: new Map([
      ["trail-map.png", { name: "trail-map.png", bytes: pngBytes }],
      ["voice-chime.wav", { name: "voice-chime.wav", bytes: wavBytes }],
      ["itinerary.pdf", { name: "itinerary.pdf", bytes: pdfBytes }],
    ]),
  };
}
