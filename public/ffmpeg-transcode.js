/* MUCHI — Web/Desktop Multi-Format Audio Transcoder (FFmpeg.wasm + Pure-JS PCM WAV/FLAC Lossless Fallback). */
(function (g) {
  "use strict";

  let scriptLoadPromise = null;
  let ffmpegInstance = null;
  let ffmpegLoadPromise = null;
  let cachedWasmBlobUrl = "";
  let cachedCoreBlobUrl = "";
  let jobLock = Promise.resolve();

  const CDN_FFMPEG_JS = "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.15/dist/umd/ffmpeg.js";
  const CDN_CORE_JS = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js";
  const CDN_CORE_WASM = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm";

  function detectAudioMagic(u8) {
    if (!u8 || u8.length < 4) return "";
    if (u8[0] === 0x66 && u8[1] === 0x4c && u8[2] === 0x61 && u8[3] === 0x43) return "flac";
    if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46
        && u8[8] === 0x57 && u8[9] === 0x41 && u8[10] === 0x56 && u8[11] === 0x45) return "wav";
    if (u8[0] === 0x4f && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) return "opus";
    if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return "webm";
    if ((u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) || (u8[0] === 0xff && (u8[1] & 0xe0) === 0xe0 && (u8[1] & 0x06) !== 0)) return "mp3";
    if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
      let headStr = "";
      const lim = Math.min(u8.length, 4096);
      for (let i = 0; i < lim; i++) headStr += String.fromCharCode(u8[i]);
      if (headStr.indexOf("alac") >= 0) return "alac";
      return "m4a";
    }
    return "";
  }

  function extAndMimeForTarget(target) {
    switch (String(target || "").toLowerCase()) {
      case "flac": return { ext: "flac", mime: "audio/flac" };
      case "wav": return { ext: "wav", mime: "audio/wav" };
      case "alac": return { ext: "m4a", mime: "audio/mp4" };
      case "mp3": return { ext: "mp3", mime: "audio/mpeg" };
      case "opus": return { ext: "opus", mime: "audio/ogg" };
      case "m4a":
      case "aac":
      default: return { ext: "m4a", mime: "audio/mp4" };
    }
  }

  function buildArgs(target, inPath, outPath) {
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

  // ── Single-Threaded FFmpeg.wasm Loader ──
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
      const localSrc = "/vendor/ffmpeg/ffmpeg.js";
      let localValid = false;
      try {
        const res = await fetch(localSrc, { credentials: "same-origin" });
        if (res && res.ok) {
          const ct = String(res.headers.get("content-type") || "").toLowerCase();
          if (!ct.includes("text/html")) {
            const text = await res.text();
            if (text && !/^\s*</.test(text) && text.includes("FFmpegWASM")) {
              localValid = true;
            }
          }
        }
      } catch {}
      if (localValid) {
        await injectScript(localSrc);
        if (g.FFmpegWASM && g.FFmpegWASM.FFmpeg) return;
      }
      // Fallback when local /vendor/ffmpeg/ is absent (uses CDN worker blob if needed)
      try {
        await injectScript(CDN_FFMPEG_JS);
        if (g.FFmpegWASM && g.FFmpegWASM.FFmpeg) return;
      } catch {}
      throw new Error("Could not load FFmpeg script");
    })().catch(function (err) {
      scriptLoadPromise = null;
      throw err;
    });
    return scriptLoadPromise;
  }

  async function resolveAssetUrl(localUrl, cdnUrl, mimeType, validateMagic) {
    try {
      const r = await fetch(localUrl, { credentials: "same-origin" });
      if (r && r.ok) {
        const ct = String(r.headers.get("content-type") || "").toLowerCase();
        if (!ct.includes("text/html")) {
          if (!validateMagic) {
            const text = await r.text();
            if (text && !/^\s*</.test(text)) {
              return (g.location && g.location.href) ? new URL(localUrl, g.location.href).href : localUrl;
            }
          } else {
            const buf = new Uint8Array(await r.arrayBuffer());
            if (buf.length > 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) {
              return URL.createObjectURL(new Blob([buf], { type: mimeType }));
            }
          }
        }
      }
    } catch {}
    const cr = await fetch(cdnUrl);
    if (!cr || !cr.ok) throw new Error("Failed to fetch " + cdnUrl);
    const cBuf = new Uint8Array(await cr.arrayBuffer());
    return URL.createObjectURL(new Blob([cBuf], { type: mimeType }));
  }

  async function ensureFfmpeg() {
    if (ffmpegInstance && ffmpegInstance.loaded) return ffmpegInstance;
    if (ffmpegLoadPromise) return ffmpegLoadPromise;
    ffmpegLoadPromise = (async function () {
      await loadFfmpegScript();
      const FFmpegCtor = g.FFmpegWASM && g.FFmpegWASM.FFmpeg;
      if (!FFmpegCtor) throw new Error("FFmpeg constructor unavailable");
      if (!cachedCoreBlobUrl) {
        cachedCoreBlobUrl = await resolveAssetUrl("/vendor/ffmpeg/ffmpeg-core.js", CDN_CORE_JS, "text/javascript", false);
      }
      if (!cachedWasmBlobUrl) {
        cachedWasmBlobUrl = await resolveAssetUrl("/vendor/ffmpeg/ffmpeg-core.wasm", CDN_CORE_WASM, "application/wasm", true);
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
      const args = buildArgs(target, inPath, outPath);
      const rc = await ffmpeg.exec(args, -1, options.signal ? { signal: options.signal } : undefined);
      if (rc !== 0) {
        throw new Error("FFmpeg conversion exited with status " + rc + (logs.length ? " (" + logs.slice(-4).join(" | ") + ")" : ""));
      }
      const outBytes = await ffmpeg.readFile(outPath, "binary", options.signal ? { signal: options.signal } : undefined);
      if (!outBytes || !outBytes.length) {
        throw new Error("FFmpeg produced empty audio output");
      }
      return { bytes: outBytes, ext: outInfo.ext, mime: outInfo.mime, transcoded: true };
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

    if (!target || target === "auto" || target === detected) {
      const info = extAndMimeForTarget(target && target !== "auto" ? target : srcExt);
      return { bytes: safeInput, ext: info.ext, mime: info.mime, transcoded: false };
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
    transcodeAudio: transcodeAudio,
    extAndMimeForTarget: extAndMimeForTarget,
    encodeWavFromPcm: encodeWavFromPcm,
    encodeFlacFromPcm: encodeFlacFromPcm,
  };
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
