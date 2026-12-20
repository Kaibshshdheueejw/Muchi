#!/usr/bin/env node
/**
 * Validates Muchi's multi-resolution Vista+ PNG-in-ICO desktop icon
 * (16, 24, 32, 48, 64, 128, 256 px) rendered from assets/branding/muchi-app-icon.svg.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_ICO = path.resolve(__dirname, "../assets/icon.ico");
const SOURCE_SVG = path.resolve(__dirname, "../../assets/branding/muchi-app-icon.svg");
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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

function validatePngPayload(png, expectedSize) {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error(`Entry ${expectedSize}px is not a valid PNG payload`);
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let sawIend = false;
  const idatChunks = [];

  while (offset + 8 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) {
      throw new Error(`Entry ${expectedSize}px has truncated PNG chunk ${type}`);
    }
    const typeAndData = png.subarray(offset + 4, dataEnd);
    const storedCrc = png.readUInt32BE(dataEnd);
    if (crc32(typeAndData) !== storedCrc) {
      throw new Error(`Entry ${expectedSize}px has invalid CRC in PNG chunk ${type}`);
    }
    const data = png.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIend) throw new Error(`Entry ${expectedSize}px missing IEND chunk`);
  if (width !== expectedSize || height !== expectedSize) {
    throw new Error(`Entry dimension mismatch: expected ${expectedSize}x${expectedSize}, got ${width}x${height}`);
  }
  if (bitDepth !== 8 || colorType !== 6) {
    throw new Error(`Entry ${expectedSize}px must be 8-bit RGBA (colorType=6), got bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * 4;
  if (raw.length < (stride + 1) * height) {
    throw new Error(`Entry ${expectedSize}px has incomplete scanlines`);
  }
  // Top-left corner (0,0) must be transparent for the rounded squircle mask.
  // For filter types 0 (None), 1 (Sub), 2 (Up), 3 (Average), 4 (Paeth), the
  // first pixel has no left/up neighbors so its reconstructed alpha is raw[4].
  const topLeftAlpha = raw[4];
  if (topLeftAlpha !== 0) {
    throw new Error(`Entry ${expectedSize}px corner pixel (0,0) must be transparent (alpha=0), got ${topLeftAlpha}`);
  }
}

export function verifyIcoBuffer(buf, expectedSizes = SIZES) {
  if (buf.length < 6) throw new Error("ICO file too small");
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1) {
    throw new Error(`Invalid ICO header (reserved=${reserved}, type=${type})`);
  }
  if (count !== expectedSizes.length) {
    throw new Error(`Expected ${expectedSizes.length} ICO entries, found ${count}`);
  }
  if (buf.length < 6 + count * 16) throw new Error("Truncated ICO directory");

  const foundSizes = [];
  for (let i = 0; i < count; i++) {
    const entryOff = 6 + i * 16;
    const w = buf[entryOff] === 0 ? 256 : buf[entryOff];
    const h = buf[entryOff + 1] === 0 ? 256 : buf[entryOff + 1];
    const bytesInRes = buf.readUInt32LE(entryOff + 8);
    const imgOffset = buf.readUInt32LE(entryOff + 12);
    if (w !== h) throw new Error(`Non-square ICO entry ${w}x${h}`);
    if (imgOffset + bytesInRes > buf.length) throw new Error(`ICO entry ${w}px exceeds file bounds`);
    validatePngPayload(buf.subarray(imgOffset, imgOffset + bytesInRes), w);
    foundSizes.push(w);
  }

  for (const s of expectedSizes) {
    if (!foundSizes.includes(s)) {
      throw new Error(`Missing required ICO size ${s}px (found: ${foundSizes.join(",")})`);
    }
  }
  return foundSizes;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!fs.existsSync(OUT_ICO)) {
    console.error("Missing desktop icon:", OUT_ICO);
    process.exit(1);
  }
  const existing = fs.readFileSync(OUT_ICO);
  const foundSizes = verifyIcoBuffer(existing, SIZES);
  if (!process.argv.includes("--check") && !fs.existsSync(SOURCE_SVG)) {
    console.error("Missing canonical brand SVG:", SOURCE_SVG);
    process.exit(1);
  }
  console.log(`Desktop icon verified (${foundSizes.join(",")} px, ${existing.length} bytes, RGBA PNG-in-ICO)`);
}
