#!/usr/bin/env node
/**
 * Syncs single-threaded @ffmpeg/ffmpeg & @ffmpeg/core UMD assets from
 * node_modules into public/vendor/ffmpeg/ so Cloudflare Workers Static Assets,
 * local Express dev, and Electron extraResources serve them directly under 'self'.
 *
 * Excluded automatically from Android/iOS Capacitor bundles by
 * scripts/sync-native-bundle.mjs (allowlist-based).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEST_DIR = path.join(ROOT, "public", "vendor", "ffmpeg");
const CHECK_ONLY = process.argv.includes("--check");
const IF_PRESENT = process.argv.includes("--if-present");

const ASSETS = [
  {
    src: path.join(ROOT, "node_modules", "@ffmpeg", "ffmpeg", "dist", "umd", "ffmpeg.js"),
    name: "ffmpeg.js",
  },
  {
    src: path.join(ROOT, "node_modules", "@ffmpeg", "ffmpeg", "dist", "umd", "814.ffmpeg.js"),
    name: "814.ffmpeg.js",
  },
  {
    src: path.join(ROOT, "node_modules", "@ffmpeg", "core", "dist", "umd", "ffmpeg-core.js"),
    name: "ffmpeg-core.js",
  },
  {
    src: path.join(ROOT, "node_modules", "@ffmpeg", "core", "dist", "umd", "ffmpeg-core.wasm"),
    name: "ffmpeg-core.wasm",
  },
];

function main() {
  const missingSrc = ASSETS.filter((a) => !fs.existsSync(a.src));
  if (missingSrc.length) {
    if (IF_PRESENT) {
      console.log("sync-ffmpeg: @ffmpeg packages not present yet; skipping.");
      return;
    }
    throw new Error(
      "Missing FFmpeg runtime packages in node_modules: " +
        missingSrc.map((a) => path.relative(ROOT, a.src)).join(", ")
    );
  }

  if (CHECK_ONLY) {
    for (const asset of ASSETS) {
      const dst = path.join(DEST_DIR, asset.name);
      if (!fs.existsSync(dst)) {
        throw new Error(`Missing vendored FFmpeg asset: ${path.relative(ROOT, dst)}`);
      }
      const aStat = fs.statSync(asset.src);
      const dStat = fs.statSync(dst);
      if (aStat.size !== dStat.size) {
        throw new Error(`Size mismatch for vendored asset ${asset.name} (${dStat.size} vs ${aStat.size})`);
      }
    }
    console.log("sync-ffmpeg: check PASS (all 4 assets match node_modules)");
    return;
  }

  fs.mkdirSync(DEST_DIR, { recursive: true });
  let copied = 0;
  for (const asset of ASSETS) {
    const dst = path.join(DEST_DIR, asset.name);
    const srcStat = fs.statSync(asset.src);
    let needsCopy = true;
    if (fs.existsSync(dst)) {
      const dstStat = fs.statSync(dst);
      if (dstStat.size === srcStat.size) {
        const srcBuf = fs.readFileSync(asset.src);
        const dstBuf = fs.readFileSync(dst);
        if (Buffer.compare(srcBuf, dstBuf) === 0) needsCopy = false;
      }
    }
    if (needsCopy) {
      fs.copyFileSync(asset.src, dst);
      copied++;
    }
  }
  console.log(`sync-ffmpeg: ${copied ? `copied ${copied} file(s)` : "up to date"} in public/vendor/ffmpeg/`);
}

main();
