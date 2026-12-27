/* MUCHI — Web/Desktop Multi-Format Audio Transcoder (FFmpeg.wasm + Pure-JS PCM WAV/FLAC Lossless Fallback). */
(function (g) {
  "use strict";

  let scriptLoadPromise = null;
  let ffmpegInstance = null;
  let ffmpegLoadPromise = null;
  let cachedWasmBlobUrl = "";
  let cachedCoreBlobUrl = "";
  let jobLock = Promise.resolve();

  const LOCAL_FFMPEG_JS = "/vendor/ffmpeg/ffmpeg.js";
  const LOCAL_CORE_JS = "/vendor/ffmpeg/ffmpeg-core.js";
  const LOCAL_CORE_WASM = "/vendor/ffmpeg/ffmpeg-core.wasm";

  function readAsciiSlice(u8, start, end) {
    let s = "";
    const lim = Math.min(u8.length, end);
    for (let i = Math.max(0, start); i < lim; i++) {
      const b = u8[i];
      s += (b >= 32 && b <= 126) ? String.fromCharCode(b) : " ";
    }
    return s;
  }

  function detectWebmAudioCodec(u8) {
    if (!u8 || u8.length < 16) return "";
    const head = readAsciiSlice(u8, 0, Math.min(u8.length, 16384));
    if (head.indexOf("A_OPUS") >= 0) return "opus";
    if (head.indexOf("A_VORBIS") >= 0) return "vorbis";
    if (head.indexOf("A_AAC") >= 0) return "aac";
    if (head.indexOf("A_FLAC") >= 0) return "flac";
    return "";
  }

  function detectOggAudioCodec(u8) {
    if (!u8 || u8.length < 36) return "";
    const head = readAsciiSlice(u8, 0, Math.min(u8.length, 256));
    if (head.indexOf("OpusHead") >= 0) return "opus";
    if (head.indexOf("vorbis") >= 0) return "vorbis";
    if (head.indexOf("FLAC") >= 0) return "flac";
    return "";
  }

  function detectAudioMagic(u8) {
    if (!u8 || u8.length < 4) return "";
    if (u8[0] === 0x66 && u8[1] === 0x4c && u8[2] === 0x61 && u8[3] === 0x43) return "flac";
    if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46
        && u8[8] === 0x57 && u8[9] === 0x41 && u8[10] === 0x56 && u8[11] === 0x45) return "wav";
    if (u8[0] === 0x4f && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) return "opus";
    if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return "webm";
    if ((u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33)
        || (u8[0] === 0xff && (u8[1] & 0xe0) === 0xe0 && (u8[1] & 0x06) !== 0)) return "mp3";
    if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
      const headStr = readAsciiSlice(u8, 0, Math.min(u8.length, 4096));
      if (headStr.indexOf("alac") >= 0) return "alac";
      return "m4a";
    }
    return "";
  }

  function isValidAudioMagic(u8) {
    return Boolean(detectAudioMagic(u8));
  }

  function parseFlacInfo(u8) {
    const out = { sampleRate: 0, channels: 0, bitDepth: 0, durationSec: 0 };
    if (!u8 || u8.length < 42) return out;
    if (u8[0] !== 0x66 || u8[1] !== 0x4c || u8[2] !== 0x61 || u8[3] !== 0x43) return out;
    const blockType = u8[4] & 0x7f;
    const blockLen = (u8[5] << 16) | (u8[6] << 8) | u8[7];
    if (blockType !== 0 || blockLen < 34) return out;
    const p = 8;
    const sr = (u8[p + 10] << 12) | (u8[p + 11] << 4) | (u8[p + 12] >>> 4);
    const ch = ((u8[p + 12] >>> 1) & 0x07) + 1;
    const bps = (((u8[p + 12] & 0x01) << 4) | (u8[p + 13] >>> 4)) + 1;
    const totalHi = u8[p + 13] & 0x0f;
    const totalLo = ((u8[p + 14] << 24) >>> 0) + (u8[p + 15] << 16) + (u8[p + 16] << 8) + u8[p + 17];
    const totalSamples = totalHi * 0x100000000 + totalLo;
    out.sampleRate = sr || 0;
    out.channels = ch || 0;
    out.bitDepth = bps || 0;
    if (sr > 0 && totalSamples > 0) out.durationSec = totalSamples / sr;
    return out;
  }

  function parseWavInfo(u8) {
    const out = { sampleRate: 0, channels: 0, bitDepth: 0, bitrateKbps: 0, durationSec: 0 };
    if (!u8 || u8.length < 44) return out;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let pos = 12;
    let byteRate = 0;
    let dataSize = 0;
    while (pos + 8 <= u8.length) {
      const id = readAsciiSlice(u8, pos, pos + 4);
      const size = dv.getUint32(pos + 4, true);
      if (id === "fmt " && size >= 16 && pos + 24 <= u8.length) {
        out.channels = dv.getUint16(pos + 10, true);
        out.sampleRate = dv.getUint32(pos + 12, true);
        byteRate = dv.getUint32(pos + 16, true);
        out.bitDepth = dv.getUint16(pos + 22, true);
        if (byteRate > 0) out.bitrateKbps = Math.round((byteRate * 8) / 1000);
      } else if (id === "data") {
        dataSize = size;
        break;
      }
      pos += 8 + size + (size & 1);
    }
    if (byteRate > 0 && dataSize > 0) out.durationSec = dataSize / byteRate;
    return out;
  }

  function parseMp3FirstFrame(u8) {
    const out = { sampleRate: 0, bitrateKbps: 0 };
    if (!u8 || u8.length < 16) return out;
    let pos = 0;
    if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33 && u8.length >= 10) {
      const tagSize = ((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f);
      pos = 10 + tagSize;
    }
    const brV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const brV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
    const srV1 = [44100, 48000, 32000, 0];
    const srV2 = [22050, 24000, 16000, 0];
    const srV25 = [11025, 12000, 8000, 0];
    const lim = Math.min(u8.length - 4, pos + 4096);
    for (let i = pos; i < lim; i++) {
      if (u8[i] === 0xff && (u8[i + 1] & 0xe0) === 0xe0) {
        const ver = (u8[i + 1] >>> 3) & 0x03;
        const layer = (u8[i + 1] >>> 1) & 0x03;
        const brIdx = (u8[i + 2] >>> 4) & 0x0f;
        const srIdx = (u8[i + 2] >>> 2) & 0x03;
        if (ver === 1 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
        out.bitrateKbps = ver === 3 ? brV1L3[brIdx] : brV2L3[brIdx];
        out.sampleRate = ver === 3 ? srV1[srIdx] : (ver === 2 ? srV2[srIdx] : srV25[srIdx]);
        break;
      }
    }
    return out;
  }

  function parseOggOpusSampleRate(u8) {
    if (!u8 || u8.length < 64) return { sampleRate: 0, channels: 0 };
    const head = readAsciiSlice(u8, 0, Math.min(u8.length, 256));
    const idx = head.indexOf("OpusHead");
    if (idx < 0 || idx + 16 > u8.length) return { sampleRate: 0, channels: 0 };
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    return {
      channels: u8[idx + 9] || 0,
      sampleRate: dv.getUint32(idx + 12, true) || 48000,
    };
  }

  function probeAudioBuffer(u8, sourceMime, headers, durationHint) {
    const bytes = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8 || 0);
    const getHdr = function (name) {
      if (!headers) return "";
      if (typeof headers.get === "function") return headers.get(name) || "";
      const k = Object.keys(headers).find(function (x) { return x.toLowerCase() === name.toLowerCase(); });
      return k ? String(headers[k] || "") : "";
    };
    const hdrSource = getHdr("X-Muchi-Source");
    const hdrQuality = getHdr("X-Muchi-Quality");
    const hdrLossless = getHdr("X-Muchi-Lossless").toLowerCase();
    const hdrCodec = getHdr("X-Muchi-Codec").toLowerCase();
    const hdrBitrateRaw = Number(getHdr("X-Muchi-Bitrate") || 0) || 0;
    const hdrBitrateKbps = hdrBitrateRaw > 1000 ? Math.round(hdrBitrateRaw / 1000) : Math.round(hdrBitrateRaw);

    const magic = detectAudioMagic(bytes);
    let container = magic || "";
    let codec = "";
    let sampleRate = 0;
    let bitDepth = 0;
    let channels = 0;
    let durationSec = Number(durationHint) || 0;
    let bitrateKbps = hdrBitrateKbps || 0;
    let bitrateEstimated = false;

    if (magic === "flac") {
      codec = "flac";
      const info = parseFlacInfo(bytes);
      sampleRate = info.sampleRate;
      bitDepth = info.bitDepth;
      channels = info.channels;
      if (info.durationSec > 0) durationSec = info.durationSec;
    } else if (magic === "wav") {
      codec = "pcm";
      const info = parseWavInfo(bytes);
      sampleRate = info.sampleRate;
      bitDepth = info.bitDepth;
      channels = info.channels;
      if (info.bitrateKbps > 0) bitrateKbps = info.bitrateKbps;
      if (info.durationSec > 0) durationSec = info.durationSec;
    } else if (magic === "alac") {
      container = "m4a";
      codec = "alac";
    } else if (magic === "m4a") {
      container = "m4a";
      codec = hdrCodec === "alac" ? "alac" : "aac";
    } else if (magic === "mp3") {
      codec = "mp3";
      const info = parseMp3FirstFrame(bytes);
      if (info.sampleRate > 0) sampleRate = info.sampleRate;
      if (!bitrateKbps && info.bitrateKbps > 0) {
        bitrateKbps = info.bitrateKbps;
        bitrateEstimated = true;
      }
    } else if (magic === "webm") {
      container = "webm";
      codec = detectWebmAudioCodec(bytes) || (hdrCodec || "opus");
      if (codec === "opus") sampleRate = 48000;
    } else if (magic === "opus") {
      const oggCodec = detectOggAudioCodec(bytes);
      codec = oggCodec || (hdrCodec || "opus");
      container = codec === "opus" ? "opus" : "ogg";
      if (codec === "opus") {
        const info = parseOggOpusSampleRate(bytes);
        sampleRate = info.sampleRate || 48000;
        channels = info.channels || 0;
      }
    } else {
      const m = String(sourceMime || "").toLowerCase();
      if (m.includes("flac")) { container = "flac"; codec = "flac"; }
      else if (m.includes("wav")) { container = "wav"; codec = "pcm"; }
      else if (m.includes("webm")) { container = "webm"; codec = hdrCodec || "opus"; }
      else if (m.includes("opus")) { container = "opus"; codec = "opus"; }
      else if (m.includes("ogg")) { container = "ogg"; codec = hdrCodec || "vorbis"; }
      else if (m.includes("mpeg") || m.includes("mp3")) { container = "mp3"; codec = "mp3"; }
      else if (m.includes("mp4") || m.includes("aac") || m.includes("m4a")) { container = "m4a"; codec = "aac"; }
    }

    if (durationSec > 0 && bytes.length > 0 && (!bitrateKbps || bitrateEstimated)) {
      const est = Math.round((bytes.length * 8) / durationSec / 1000);
      if (est >= 16 && est <= 10000) {
        bitrateKbps = est;
        bitrateEstimated = true;
      }
    }

    const magicIsLossless = (magic === "flac" || magic === "wav" || magic === "alac");
    const isLossless = magicIsLossless && hdrLossless !== "false";

    return {
      container: container,
      codec: codec,
      isLossless: isLossless,
      bitrateKbps: bitrateKbps,
      bitrateEstimated: bitrateEstimated,
      sampleRate: sampleRate,
      bitDepth: bitDepth,
      channels: channels,
      durationSec: durationSec,
      source: hdrSource,
      qualityLabel: hdrQuality,
      sizeBytes: bytes.length,
    };
  }

  function extAndMimeForTarget(target) {
    switch (String(target || "").toLowerCase()) {
      case "flac": return { ext: "flac", mime: "audio/flac" };
      case "wav": return { ext: "wav", mime: "audio/wav" };
      case "alac": return { ext: "m4a", mime: "audio/mp4" };
      case "mp3": return { ext: "mp3", mime: "audio/mpeg" };
      case "opus": return { ext: "opus", mime: "audio/ogg" };
      case "ogg": return { ext: "ogg", mime: "audio/ogg" };
      case "webm": return { ext: "webm", mime: "audio/webm" };
      case "m4a":
      case "aac":
      default: return { ext: "m4a", mime: "audio/mp4" };
    }
  }

  function buildArgs(target, inPath, outPath, opts) {
    if (opts && opts.streamCopy) {
      return ["-y", "-i", inPath, "-vn", "-c:a", "copy", outPath];
    }
    switch (String(target || "").toLowerCase()) {
      case "flac":
        return ["-y", "-i", inPath, "-vn", "-c:a", "flac", "-compression_level", "5", outPath];
      case "wav":
        return ["-y", "-i", inPath, "-vn", "-c:a", "pcm_s16le", outPath];
      case "alac":
        return ["-y", "-i", inPath, "-vn", "-c:a", "alac", "-movflags", "+faststart", outPath];
      case "mp3":
        return ["-y", "-i", inPath, "-vn", "-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3", outPath];
      case "opus":
        return ["-y", "-i", inPath, "-vn", "-c:a", "libopus", "-b:a", "160k", "-vbr", "on", outPath];
      case "m4a":
      case "aac":
      default:
        return ["-y", "-i", inPath, "-vn", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", outPath];
    }
  }

  // ── Pure-JS Lossless WAV (RIFF PCM 16-bit LE) & Verbatim FLAC Encoder ──
  function floatToInt16Clamp(sample) {
    const s = Math.max(-1, Math.min(1, Number(sample) || 0));
    return s < 0 ? Math.max(-32768, Math.round(s * 32768)) : Math.min(32767, Math.round(s * 32767));
  }

  function encodeWavFromPcm(channelsFloat32, sampleRate) {
    const channels = Array.isArray(channelsFloat32) && channelsFloat32.length ? channelsFloat32 : [new Float32Array(0)];
    const numCh = Math.min(2, channels.length);
    const ch0 = channels[0];
    const ch1 = numCh > 1 ? channels[1] : ch0;
    const numSamples = ch0.length;
    const sr = Math.max(8000, Math.round(Number(sampleRate) || 44100));
    const dataBytes = numSamples * numCh * 2;
    const out = new Uint8Array(44 + dataBytes);
    const dv = new DataView(out.buffer);
    out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
    dv.setUint32(4, 36 + dataBytes, true);
    out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
    out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true); // PCM
    dv.setUint16(22, numCh, true);
    dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * numCh * 2, true);
    dv.setUint16(32, numCh * 2, true);
    dv.setUint16(34, 16, true);
    out.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
    dv.setUint32(40, dataBytes, true);
    let pos = 44;
    if (numCh === 1) {
      for (let i = 0; i < numSamples; i++) {
        dv.setInt16(pos, floatToInt16Clamp(ch0[i]), true);
        pos += 2;
      }
    } else {
      for (let i = 0; i < numSamples; i++) {
        dv.setInt16(pos, floatToInt16Clamp(ch0[i]), true);
        dv.setInt16(pos + 2, floatToInt16Clamp(ch1[i]), true);
        pos += 4;
      }
    }
    return out;
  }

  function flacCrc8(bytes, start, len) {
    let crc = 0;
    for (let i = 0; i < len; i++) {
      crc ^= bytes[start + i] & 0xff;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x80) ? (((crc << 1) ^ 0x07) & 0xff) : ((crc << 1) & 0xff);
      }
    }
    return crc & 0xff;
  }

  function flacCrc16(bytes, start, len) {
    let crc = 0;
    for (let i = 0; i < len; i++) {
      crc ^= (bytes[start + i] & 0xff) << 8;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x8000) ? (((crc << 1) ^ 0x8005) & 0xffff) : ((crc << 1) & 0xffff);
      }
    }
    return crc & 0xffff;
  }

  function encodeUtf8NumberBytes(val) {
    const v = Number(val) >>> 0;
    if (v <= 0x7f) return [v];
    if (v <= 0x7ff) return [0xc0 | (v >>> 6), 0x80 | (v & 0x3f)];
    if (v <= 0xffff) return [0xe0 | (v >>> 12), 0x80 | ((v >>> 6) & 0x3f), 0x80 | (v & 0x3f)];
    if (v <= 0x1fffff) return [0xf0 | (v >>> 18), 0x80 | ((v >>> 12) & 0x3f), 0x80 | ((v >>> 6) & 0x3f), 0x80 | (v & 0x3f)];
    return [0xf8 | (v >>> 24), 0x80 | ((v >>> 18) & 0x3f), 0x80 | ((v >>> 12) & 0x3f), 0x80 | ((v >>> 6) & 0x3f), 0x80 | (v & 0x3f)];
  }

  function flacSampleRateBits(sr) {
    switch (sr) {
      case 88200: return 1;
      case 176400: return 2;
      case 192000: return 3;
      case 8000: return 4;
      case 16000: return 5;
      case 22050: return 6;
      case 24000: return 7;
      case 32000: return 8;
      case 44100: return 9;
      case 48000: return 10;
      case 96000: return 11;
      default: return 0;
    }
  }

  function encodeFlacFromPcm(channelsFloat32, sampleRate) {
    const channels = Array.isArray(channelsFloat32) && channelsFloat32.length ? channelsFloat32 : [new Float32Array(0)];
    const numCh = Math.min(2, channels.length);
    const ch0 = channels[0];
    const ch1 = numCh > 1 ? channels[1] : ch0;
    const totalSamples = ch0.length;
    const sr = Math.max(8000, Math.round(Number(sampleRate) || 44100));
    const blockSize = 4096;
    const srBits = flacSampleRateBits(sr);
    const maxFrameBytes = 16 + numCh * (1 + blockSize * 2) + 2;

    const chunks = [];
    let totalLen = 0;

    // fLaC magic (4 bytes) + last-metadata-block STREAMINFO (4 + 34 bytes = 38 bytes)
    const head = new Uint8Array(42);
    head.set([0x66, 0x4c, 0x61, 0x43], 0);
    head[4] = 0x80; // isLast=1, type=0 (STREAMINFO)
    head[5] = 0x00;
    head[6] = 0x00;
    head[7] = 34;
    const minBlk = Math.min(blockSize, Math.max(16, totalSamples));
    head[8] = (minBlk >>> 8) & 0xff;
    head[9] = minBlk & 0xff;
    head[10] = (blockSize >>> 8) & 0xff;
    head[11] = blockSize & 0xff;
    // minFrameSize (24-bit) = 0, maxFrameSize (24-bit) = maxFrameBytes
    head[15] = (maxFrameBytes >>> 16) & 0xff;
    head[16] = (maxFrameBytes >>> 8) & 0xff;
    head[17] = maxFrameBytes & 0xff;
    // 20 bits sampleRate | 3 bits (channels-1) | 5 bits (bps-1=15) | 36 bits totalSamples
    const chCode = (numCh - 1) & 0x7;
    const bpsCode = 15; // 16-bit
    const totalHi4 = Math.floor(totalSamples / 0x100000000) & 0x0f;
    const totalLo32 = totalSamples >>> 0;
    head[18] = (sr >>> 12) & 0xff;
    head[19] = (sr >>> 4) & 0xff;
    head[20] = ((sr & 0x0f) << 4) | (chCode << 1) | ((bpsCode >>> 4) & 0x01);
    head[21] = ((bpsCode & 0x0f) << 4) | totalHi4;
    head[22] = (totalLo32 >>> 24) & 0xff;
    head[23] = (totalLo32 >>> 16) & 0xff;
    head[24] = (totalLo32 >>> 8) & 0xff;
    head[25] = totalLo32 & 0xff;
    // MD5 left zero (16 bytes: 26..41) — optional in FLAC spec
    chunks.push(head);
    totalLen += head.length;

    let sampleOffset = 0;
    let frameIndex = 0;
    while (sampleOffset < totalSamples) {
      const n = Math.min(blockSize, totalSamples - sampleOffset);
      const bsCode = n === 4096 ? 12 : (n <= 256 ? 6 : 7);
      const numBytes = encodeUtf8NumberBytes(frameIndex);
      const bsExtra = bsCode === 6 ? 1 : (bsCode === 7 ? 2 : 0);
      const srExtra = srBits === 0 ? 2 : 0;
      const frameHdrLen = 4 + numBytes.length + bsExtra + srExtra + 1;
      const framePayloadLen = numCh * (1 + n * 2);
      const frame = new Uint8Array(frameHdrLen + framePayloadLen + 2);

      // Sync code + fixed block size strategy (0)
      frame[0] = 0xff;
      frame[1] = 0xf8;
      frame[2] = ((bsCode & 0x0f) << 4) | (srBits & 0x0f);
      // Channel assignment: 0 = mono, 1 = L/R independent | bps=4 (16-bit) | reserved=0
      frame[3] = ((chCode & 0x0f) << 4) | (4 << 1);
      let fp = 4;
      for (let i = 0; i < numBytes.length; i++) frame[fp++] = numBytes[i];
      if (bsCode === 6) {
        frame[fp++] = (n - 1) & 0xff;
      } else if (bsCode === 7) {
        frame[fp++] = ((n - 1) >>> 8) & 0xff;
        frame[fp++] = (n - 1) & 0xff;
      }
      if (srBits === 0) {
        frame[fp++] = (sr >>> 8) & 0xff;
        frame[fp++] = sr & 0xff;
      }
      frame[fp] = flacCrc8(frame, 0, fp);
      fp += 1;

      // Byte-aligned verbatim subframes (type 1 => header byte 0x02, no wasted bits)
      for (let c = 0; c < numCh; c++) {
        frame[fp++] = 0x02;
        const src = c === 0 ? ch0 : ch1;
        for (let i = 0; i < n; i++) {
          const s16 = floatToInt16Clamp(src[sampleOffset + i]);
          frame[fp++] = (s16 >>> 8) & 0xff;
          frame[fp++] = s16 & 0xff;
        }
      }

      const crc16 = flacCrc16(frame, 0, fp);
      frame[fp++] = (crc16 >>> 8) & 0xff;
      frame[fp++] = crc16 & 0xff;

      chunks.push(frame.subarray(0, fp));
      totalLen += fp;
      sampleOffset += n;
      frameIndex += 1;
    }

    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return out;
  }

  async function decodeViaWebAudio(inputBytes, signal) {
    const AudioCtx = g.AudioContext || g.webkitAudioContext || g.OfflineAudioContext;
    if (!AudioCtx) throw new Error("Web Audio API unavailable");
    if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
    const copyBuf = inputBytes.slice().buffer;
    if (g.AudioContext || g.webkitAudioContext) {
      const Ctx = g.AudioContext || g.webkitAudioContext;
      const ctx = new Ctx();
      try {
        const decoded = await ctx.decodeAudioData(copyBuf);
        const channels = [];
        const chCount = Math.min(2, decoded.numberOfChannels || 1);
        for (let c = 0; c < chCount; c++) {
          channels.push(new Float32Array(decoded.getChannelData(c)));
        }
        return { channels, sampleRate: decoded.sampleRate || 44100 };
      } finally {
        try { await ctx.close(); } catch {}
      }
    }
    throw new Error("AudioContext decode unavailable");
  }

  function resampleLinear(src, srcRate, dstRate) {
    if (!src || !src.length || srcRate === dstRate) return src;
    const outLen = Math.max(1, Math.round((src.length * dstRate) / srcRate));
    const out = new Float32Array(outLen);
    const ratio = srcRate / dstRate;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(src.length - 1, i0 + 1);
      const frac = pos - i0;
      out[i] = src[i0] * (1 - frac) + src[i1] * frac;
    }
    return out;
  }

  function oggCrc32(bytes) {
    let crc = 0;
    for (let i = 0; i < bytes.length; i++) {
      crc = (crc ^ ((bytes[i] & 0xff) << 24)) >>> 0;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x80000000) ? (((crc << 1) ^ 0x04c11db7) >>> 0) : ((crc << 1) >>> 0);
      }
    }
    return crc >>> 0;
  }

  function buildOggPage(packets, headerType, granulePos, serial, seqNo) {
    const laces = [];
    let bodyLen = 0;
    for (let p = 0; p < packets.length; p++) {
      const pkt = packets[p];
      bodyLen += pkt.length;
      let rem = pkt.length;
      while (rem >= 255) {
        laces.push(255);
        rem -= 255;
      }
      laces.push(rem);
    }
    const page = new Uint8Array(27 + laces.length + bodyLen);
    const dv = new DataView(page.buffer);
    page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
    page[4] = 0; // version
    page[5] = headerType & 0xff;
    const gNum = Math.max(0, Math.floor(Number(granulePos) || 0));
    dv.setUint32(6, gNum >>> 0, true);
    dv.setUint32(10, Math.floor(gNum / 0x100000000) >>> 0, true);
    dv.setUint32(14, serial >>> 0, true);
    dv.setUint32(18, seqNo >>> 0, true);
    dv.setUint32(22, 0, true);
    page[26] = laces.length & 0xff;
    page.set(laces, 27);
    let offset = 27 + laces.length;
    for (let p = 0; p < packets.length; p++) {
      page.set(packets[p], offset);
      offset += packets[p].length;
    }
    dv.setUint32(22, oggCrc32(page), true);
    return page;
  }

  async function encodeOpusViaWebCodecs(inputBytes, onProgress, signal) {
    if (typeof g.AudioEncoder !== "function" || typeof g.AudioData !== "function") {
      throw new Error("WebCodecs AudioEncoder unavailable");
    }
    if (typeof onProgress === "function") onProgress(0.15);
    const decoded = await decodeViaWebAudio(inputBytes, signal);
    if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
    const numCh = Math.min(2, Math.max(1, decoded.channels.length || 1));
    const targetRate = 48000;
    const channels = [];
    for (let c = 0; c < numCh; c++) {
      channels.push(resampleLinear(decoded.channels[c], decoded.sampleRate || 44100, targetRate));
    }
    const totalFrames = channels[0].length;
    if (!totalFrames) throw new Error("Empty audio buffer for Opus encoding");

    const cfg = { codec: "opus", sampleRate: targetRate, numberOfChannels: numCh, bitrate: 160000 };
    const sup = await g.AudioEncoder.isConfigSupported(cfg);
    if (!sup || !sup.supported) throw new Error("WebCodecs Opus config unsupported");

    const encodedPackets = [];
    let opusHeadDesc = null;
    let encError = null;
    const encoder = new g.AudioEncoder({
      output: function (chunk, meta) {
        if (meta && meta.decoderConfig && meta.decoderConfig.description && !opusHeadDesc) {
          opusHeadDesc = new Uint8Array(meta.decoderConfig.description);
        }
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        const samples = Math.max(120, Math.round(((Number(chunk.duration) || 20000) * targetRate) / 1000000));
        encodedPackets.push({ data: buf, samples: samples });
      },
      error: function (err) {
        encError = err || new Error("AudioEncoder error");
      },
    });
    encoder.configure(cfg);

    const chunkFrames = 48000; // 1 second per AudioData chunk
    let offset = 0;
    while (offset < totalFrames) {
      if (signal && signal.aborted) {
        try { encoder.close(); } catch {}
        throw new DOMException("Aborted", "AbortError");
      }
      if (encError) {
        try { encoder.close(); } catch {}
        throw encError;
      }
      const n = Math.min(chunkFrames, totalFrames - offset);
      const planar = new Float32Array(n * numCh);
      for (let c = 0; c < numCh; c++) {
        planar.set(channels[c].subarray(offset, offset + n), c * n);
      }
      const audioData = new g.AudioData({
        format: "f32-planar",
        sampleRate: targetRate,
        numberOfFrames: n,
        numberOfChannels: numCh,
        timestamp: Math.round((offset * 1000000) / targetRate),
        data: planar,
      });
      encoder.encode(audioData);
      audioData.close();
      offset += n;
      if (typeof onProgress === "function") {
        onProgress(0.2 + 0.65 * (offset / totalFrames));
      }
    }

    await encoder.flush();
    encoder.close();
    if (encError) throw encError;
    if (!encodedPackets.length) throw new Error("Opus encoder produced zero packets");

    // RFC 7845 OpusHead + OpusTags + OggS pages
    let opusHead;
    if (opusHeadDesc && opusHeadDesc.length >= 19 && opusHeadDesc[0] === 0x4f && opusHeadDesc[1] === 0x70) {
      opusHead = opusHeadDesc;
    } else {
      opusHead = new Uint8Array(19);
      const hd = new DataView(opusHead.buffer);
      opusHead.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
      opusHead[8] = 1; // version
      opusHead[9] = numCh;
      hd.setUint16(10, 312, true); // pre-skip (6.5ms @ 48kHz)
      hd.setUint32(12, decoded.sampleRate || 48000, true);
      hd.setInt16(16, 0, true); // output gain
      opusHead[18] = 0; // channel mapping family
    }

    const vendor = new TextEncoder().encode("Muchi");
    const opusTags = new Uint8Array(8 + 4 + vendor.length + 4);
    const td = new DataView(opusTags.buffer);
    opusTags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // "OpusTags"
    td.setUint32(8, vendor.length, true);
    opusTags.set(vendor, 12);
    td.setUint32(12 + vendor.length, 0, true);

    const serial = 0x4d554348;
    const pages = [];
    let seqNo = 0;
    pages.push(buildOggPage([opusHead], 0x02, 0, serial, seqNo++)); // BOS
    pages.push(buildOggPage([opusTags], 0x00, 0, serial, seqNo++));

    let granule = 0;
    let idx = 0;
    while (idx < encodedPackets.length) {
      const batch = [];
      let segCount = 0;
      while (idx < encodedPackets.length && batch.length < 25) {
        const pkt = encodedPackets[idx];
        const neededSegs = Math.floor(pkt.data.length / 255) + 1;
        if (batch.length > 0 && segCount + neededSegs > 250) break;
        batch.push(pkt.data);
        segCount += neededSegs;
        granule += pkt.samples;
        idx += 1;
      }
      const isLast = idx >= encodedPackets.length;
      pages.push(buildOggPage(batch, isLast ? 0x04 : 0x00, granule, serial, seqNo++));
    }

    let totalBytes = 0;
    for (let i = 0; i < pages.length; i++) totalBytes += pages[i].length;
    const out = new Uint8Array(totalBytes);
    let pos = 0;
    for (let i = 0; i < pages.length; i++) {
      out.set(pages[i], pos);
      pos += pages[i].length;
    }
    if (typeof onProgress === "function") onProgress(0.98);
    return { bytes: out, ext: "opus", mime: "audio/ogg", transcoded: true };
  }

  // ── Single-Threaded Local FFmpeg.wasm Loader (CSP-safe: zero external CDN fallback) ──
  function injectScript(src) {
    return new Promise(function (resolve, reject) {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error("Could not load FFmpeg script: " + src)); };
      document.head.appendChild(s);
    });
  }

  function loadFfmpegScript() {
    if (g.FFmpegWASM && g.FFmpegWASM.FFmpeg) return Promise.resolve();
    if (scriptLoadPromise) return scriptLoadPromise;
    scriptLoadPromise = (async function () {
      const res = await fetch(LOCAL_FFMPEG_JS, { credentials: "same-origin" });
      if (!res || !res.ok) {
        throw new Error("Local FFmpeg script unavailable (" + LOCAL_FFMPEG_JS + " HTTP " + (res ? res.status : "ERR") + ")");
      }
      const ct = String(res.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) {
        throw new Error("Local FFmpeg script returned HTML instead of JS");
      }
      const text = await res.text();
      if (!text || /^\s*</.test(text) || !text.includes("FFmpegWASM")) {
        throw new Error("Local FFmpeg script payload is invalid");
      }
      await injectScript(LOCAL_FFMPEG_JS);
      if (g.FFmpegWASM && g.FFmpegWASM.FFmpeg) return;
      throw new Error("FFmpegWASM global missing after loading " + LOCAL_FFMPEG_JS);
    })().catch(function (err) {
      scriptLoadPromise = null;
      throw err;
    });
    return scriptLoadPromise;
  }

  async function resolveLocalAssetUrl(localUrl, mimeType, validateMagic) {
    const r = await fetch(localUrl, { credentials: "same-origin" });
    if (!r || !r.ok) {
      throw new Error("Local FFmpeg asset unavailable (" + localUrl + " HTTP " + (r ? r.status : "ERR") + ")");
    }
    const ct = String(r.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) {
      throw new Error("Local FFmpeg asset returned HTML: " + localUrl);
    }
    if (!validateMagic) {
      const text = await r.text();
      if (!text || /^\s*</.test(text)) {
        throw new Error("Local FFmpeg asset payload is invalid: " + localUrl);
      }
      return (g.location && g.location.href) ? new URL(localUrl, g.location.href).href : localUrl;
    }
    const buf = new Uint8Array(await r.arrayBuffer());
    if (!(buf.length > 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d)) {
      throw new Error("Local FFmpeg WASM magic invalid: " + localUrl);
    }
    return URL.createObjectURL(new Blob([buf], { type: mimeType }));
  }

  async function ensureFfmpeg() {
    if (ffmpegInstance && ffmpegInstance.loaded) return ffmpegInstance;
    if (ffmpegLoadPromise) return ffmpegLoadPromise;
    ffmpegLoadPromise = (async function () {
      await loadFfmpegScript();
      const FFmpegCtor = g.FFmpegWASM && g.FFmpegWASM.FFmpeg;
      if (!FFmpegCtor) throw new Error("FFmpeg constructor unavailable");
      if (!cachedCoreBlobUrl) {
        cachedCoreBlobUrl = await resolveLocalAssetUrl(LOCAL_CORE_JS, "text/javascript", false);
      }
      if (!cachedWasmBlobUrl) {
        cachedWasmBlobUrl = await resolveLocalAssetUrl(LOCAL_CORE_WASM, "application/wasm", true);
      }
      const inst = new FFmpegCtor();
      await inst.load({
        coreURL: cachedCoreBlobUrl,
        wasmURL: cachedWasmBlobUrl,
      });
      ffmpegInstance = inst;
      return inst;
    })().catch(function (err) {
      ffmpegLoadPromise = null;
      throw err;
    });
    return ffmpegLoadPromise;
  }

  function withJobLock(fn) {
    const run = jobLock.then(fn, fn);
    jobLock = run.catch(function () {});
    return run;
  }

  async function transcodeViaFfmpeg(inputBytes, srcExt, target, options) {
    const outInfo = extAndMimeForTarget(target);
    const ffmpeg = await ensureFfmpeg();
    const stamp = Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
    const inPath = "in_" + stamp + "." + (srcExt === "alac" ? "m4a" : srcExt);
    const outPath = "out_" + stamp + "." + outInfo.ext;

    const logs = [];
    const onLog = function (ev) {
      if (ev && ev.message) {
        logs.push(String(ev.message));
        if (logs.length > 25) logs.shift();
      }
    };
    const onProg = typeof options.onProgress === "function"
      ? function (ev) {
          if (ev && typeof ev.progress === "number") {
            options.onProgress(Math.max(0.05, Math.min(0.99, ev.progress)));
          }
        }
      : null;

    ffmpeg.on("log", onLog);
    if (onProg) ffmpeg.on("progress", onProg);
    try {
      const workerBytes = inputBytes instanceof Uint8Array ? inputBytes.slice() : new Uint8Array(inputBytes || 0);
      await ffmpeg.writeFile(inPath, workerBytes, options.signal ? { signal: options.signal } : undefined);
      const args = buildArgs(target, inPath, outPath, { streamCopy: Boolean(options.streamCopy) });
      const rc = await ffmpeg.exec(args, -1, options.signal ? { signal: options.signal } : undefined);
      if (rc !== 0) {
        throw new Error("FFmpeg exited with status " + rc + (logs.length ? " (" + logs.slice(-4).join(" | ") + ")" : ""));
      }
      const outBytes = await ffmpeg.readFile(outPath, "binary", options.signal ? { signal: options.signal } : undefined);
      if (!outBytes || !outBytes.length) {
        throw new Error("FFmpeg produced empty audio output");
      }
      return {
        bytes: outBytes,
        ext: outInfo.ext,
        mime: outInfo.mime,
        transcoded: !options.streamCopy,
        remuxed: Boolean(options.streamCopy),
      };
    } finally {
      ffmpeg.off("log", onLog);
      if (onProg) ffmpeg.off("progress", onProg);
      try { await ffmpeg.deleteFile(inPath); } catch (_) {}
      try { await ffmpeg.deleteFile(outPath); } catch (_) {}
    }
  }

  async function transcodeAudio(inputBytes, sourceExtHint, targetFormat, opts) {
    const options = opts || {};
    const target = String(targetFormat || "").toLowerCase().trim();
    const safeInput = inputBytes instanceof Uint8Array ? inputBytes.slice() : new Uint8Array(inputBytes || 0);
    const detected = detectAudioMagic(safeInput);
    const srcExt = detected || String(sourceExtHint || "m4a").toLowerCase().replace(/[^a-z0-9]/g, "") || "m4a";
    const webmCodec = detected === "webm" ? detectWebmAudioCodec(safeInput) : "";

    // Remux Opus-in-WebM -> Ogg Opus via FFmpeg stream-copy (-c:a copy) for both "opus" and "auto"
    // so metadata/cover tags can be written without lossy re-encoding to ~160 kbps!
    if (detected === "webm" && webmCodec === "opus" && (!target || target === "auto" || target === "opus" || target === "ogg")) {
      return withJobLock(async function () {
        if (options.signal && options.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        try {
          const res = await transcodeViaFfmpeg(safeInput, "webm", "opus", {
            signal: options.signal,
            onProgress: options.onProgress,
            streamCopy: true,
          });
          return {
            bytes: res.bytes,
            ext: "opus",
            mime: "audio/ogg",
            transcoded: false,
            remuxed: true,
            codec: "opus",
          };
        } catch (remuxErr) {
          if (remuxErr && (remuxErr.name === "AbortError" || remuxErr.message === "cancelled")) throw remuxErr;
          console.warn("[MuchiTranscoder] Opus WebM -> Ogg stream-copy remux failed; keeping original WebM:", remuxErr);
          return {
            bytes: safeInput,
            ext: "webm",
            mime: "audio/webm",
            transcoded: false,
            remuxed: false,
            remuxError: String((remuxErr && remuxErr.message) || remuxErr),
            codec: "opus",
          };
        }
      });
    }

    if (!target || target === "auto" || target === detected) {
      const info = extAndMimeForTarget(target && target !== "auto" ? target : srcExt);
      return { bytes: safeInput, ext: info.ext, mime: info.mime, transcoded: false, remuxed: false };
    }

    const outInfo = extAndMimeForTarget(target);
    return withJobLock(async function () {
      if (options.signal && options.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (target === "opus" && typeof g.AudioEncoder === "function" && typeof g.AudioData === "function") {
        try {
          return await encodeOpusViaWebCodecs(safeInput, options.onProgress, options.signal);
        } catch (wcErr) {
          if (wcErr && (wcErr.name === "AbortError" || wcErr.message === "cancelled")) throw wcErr;
        }
      }
      try {
        return await transcodeViaFfmpeg(safeInput, srcExt, target, options);
      } catch (ffErr) {
        if (ffErr && (ffErr.name === "AbortError" || ffErr.message === "cancelled")) throw ffErr;
        if (target === "wav" || target === "flac") {
          if (typeof options.onProgress === "function") options.onProgress(0.35);
          const decoded = await decodeViaWebAudio(safeInput, options.signal);
          if (typeof options.onProgress === "function") options.onProgress(0.75);
          const outBytes = target === "wav"
            ? encodeWavFromPcm(decoded.channels, decoded.sampleRate)
            : encodeFlacFromPcm(decoded.channels, decoded.sampleRate);
          if (typeof options.onProgress === "function") options.onProgress(0.98);
          return { bytes: outBytes, ext: outInfo.ext, mime: outInfo.mime, transcoded: true };
        }
        throw ffErr;
      }
    });
  }

  g.MuchiTranscoder = {
    detectAudioMagic: detectAudioMagic,
    detectWebmAudioCodec: detectWebmAudioCodec,
    detectOggAudioCodec: detectOggAudioCodec,
    isValidAudioMagic: isValidAudioMagic,
    probeAudioBuffer: probeAudioBuffer,
    transcodeAudio: transcodeAudio,
    extAndMimeForTarget: extAndMimeForTarget,
    encodeWavFromPcm: encodeWavFromPcm,
    encodeFlacFromPcm: encodeFlacFromPcm,
  };
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
