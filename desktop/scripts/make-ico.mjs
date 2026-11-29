#!/usr/bin/env node
/**
 * Generates multi-resolution Vista+ PNG-in-ICO desktop icon (16..256px)
 * for the Muchi Windows application without external native binaries.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_ICO = path.resolve(__dirname, "../assets/icon.ico");
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const ICON = {
  bg: [8, 22, 18],
  discA: [186, 255, 230],
  discB: [18, 196, 140],
  ink: [6, 36, 28],
  accent: [52, 211, 153],
};

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function renderDesktopPng(size) {
  const { bg, discA, discB, ink, accent } = ICON;
  const raw = Buffer.alloc(size * (size * 4 + 1));

  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0;
    const ny = ((y + 0.5) / size) * 100;
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 100;
      const dx = nx - 50;
      const dy = ny - 50;
      const dist = Math.hypot(dx, dy);

      // Rounded-square Windows squircle alpha mask
      const ax = Math.max(0, Math.abs(dx) - 29);
      const ay = Math.max(0, Math.abs(dy) - 29);
      const cornerDist = Math.hypot(ax, ay);
      const squircleAlpha = Math.max(0, Math.min(1, 20.5 - cornerDist));
      const pOff = rowOff + 1 + x * 4;
      if (squircleAlpha <= 0) {
        raw[pOff] = 0;
        raw[pOff + 1] = 0;
        raw[pOff + 2] = 0;
        raw[pOff + 3] = 0;
        continue;
      }

      const glow = Math.max(0, 1 - dist / 46) * 0.36;
      let r = bg[0] * (1 - glow) + accent[0] * glow;
      let g = bg[1] * (1 - glow) + accent[1] * glow;
      let b = bg[2] * (1 - glow) + accent[2] * glow;

      const ringDist = Math.abs(dist - 38);
      if (ringDist < 1.35) {
        const aRing = Math.max(0, 1 - ringDist / 1.35) * 0.58;
        r = r * (1 - aRing) + accent[0] * aRing;
        g = g * (1 - aRing) + accent[1] * aRing;
        b = b * (1 - aRing) + accent[2] * aRing;
      }

      if (dist <= 32.5) {
        const edge = Math.max(0, Math.min(1, 32.5 - dist));
        const tGrad = Math.max(0, Math.min(1, ((nx - 20) * 0.6 + (ny - 15) * 0.7) / 85));
        const dr = discA[0] * (1 - tGrad) + discB[0] * tGrad;
        const dg = discA[1] * (1 - tGrad) + discB[1] * tGrad;
        const db = discA[2] * (1 - tGrad) + discB[2] * tGrad;
        r = r * (1 - edge) + dr * edge;
        g = g * (1 - edge) + dg * edge;
        b = b * (1 - edge) + db * edge;

        const d1 = distToSegment(nx, ny, 33.5, 64.5, 33.5, 35.5);
        const d2 = distToSegment(nx, ny, 33.5, 35.5, 50.0, 56.5);
        const d3 = distToSegment(nx, ny, 50.0, 56.5, 66.5, 35.5);
        const d4 = distToSegment(nx, ny, 66.5, 35.5, 66.5, 64.5);
        const dDot = Math.hypot(nx - 50, ny - 66);
        const mDist = Math.min(d1, d2, d3, d4);
        const inkAlpha = Math.max(
          Math.max(0, Math.min(1, 4.4 - mDist)),
          Math.max(0, Math.min(1, 4.5 - dDot))
        );
        if (inkAlpha > 0) {
          r = r * (1 - inkAlpha) + ink[0] * inkAlpha;
          g = g * (1 - inkAlpha) + ink[1] * inkAlpha;
          b = b * (1 - inkAlpha) + ink[2] * inkAlpha;
        }
      }

      raw[pOff] = Math.round(Math.max(0, Math.min(255, r)));
      raw[pOff + 1] = Math.round(Math.max(0, Math.min(255, g)));
      raw[pOff + 2] = Math.round(Math.max(0, Math.min(255, b)));
      raw[pOff + 3] = Math.round(squircleAlpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function buildIcoBuffer(sizes = SIZES) {
  const images = sizes.map((size) => ({ size, png: renderDesktopPng(size) }));
  const headerSize = 6 + images.length * 16;
  const dir = Buffer.alloc(headerSize);
  dir.writeUInt16LE(0, 0); // reserved
  dir.writeUInt16LE(1, 2); // icon type
  dir.writeUInt16LE(images.length, 4);

  let offset = headerSize;
  for (let i = 0; i < images.length; i++) {
    const { size, png } = images[i];
    const entryOff = 6 + i * 16;
    dir[entryOff] = size >= 256 ? 0 : size;
    dir[entryOff + 1] = size >= 256 ? 0 : size;
    dir[entryOff + 2] = 0;
    dir[entryOff + 3] = 0;
    dir.writeUInt16LE(1, entryOff + 4); // planes
    dir.writeUInt16LE(32, entryOff + 6); // bpp
    dir.writeUInt32LE(png.length, entryOff + 8);
    dir.writeUInt32LE(offset, entryOff + 12);
    offset += png.length;
  }

  return Buffer.concat([dir, ...images.map((x) => x.png)]);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const checkOnly = process.argv.includes("--check");
  const ico = buildIcoBuffer(SIZES);
  if (checkOnly) {
    if (!fs.existsSync(OUT_ICO)) {
      console.error("Missing desktop icon:", OUT_ICO);
      process.exit(1);
    }
    const existing = fs.readFileSync(OUT_ICO);
    if (Buffer.compare(existing, ico) !== 0) {
      console.error("Desktop icon out of date; run: node desktop/scripts/make-ico.mjs");
      process.exit(1);
    }
    console.log(`Desktop icon verified (${SIZES.join(",")} px, ${ico.length} bytes)`);
  } else {
    fs.mkdirSync(path.dirname(OUT_ICO), { recursive: true });
    fs.writeFileSync(OUT_ICO, ico);
    console.log(`Generated ${path.relative(process.cwd(), OUT_ICO)} (${SIZES.join(",")} px, ${ico.length} bytes)`);
  }
}
