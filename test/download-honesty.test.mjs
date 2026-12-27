import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

import { sanitizeForFilename, extFor, matchesAudiusFallback } from "../src/stream.js";

// Load public/ffmpeg-transcode.js into a lightweight sandbox to test browser helpers directly
const tcSrc = fs.readFileSync(new URL("../public/ffmpeg-transcode.js", import.meta.url), "utf8");
const tcWin = { console };
vm.runInNewContext(tcSrc, { window: tcWin, globalThis: tcWin, console, Uint8Array, DataView, ArrayBuffer, TextEncoder, Math, Number, String, Boolean, Error });
const MT = tcWin.MuchiTranscoder;

function makeBytes(prefix, totalLen = 2048) {
  const b = new Uint8Array(totalLen);
  b.set(prefix, 0);
  return b;
}

test("sanitizeForFilename handles Windows reserved names, trailing dots/spaces, illegal & control chars", () => {
  assert.equal(sanitizeForFilename("CON"), "_CON");
  assert.equal(sanitizeForFilename("con.mp3"), "_con.mp3");
  assert.equal(sanitizeForFilename("nul.flac"), "_nul.flac");
  assert.equal(sanitizeForFilename("AUX. "), "_AUX");
  assert.equal(sanitizeForFilename("COM1.wav"), "_COM1.wav");
  assert.equal(sanitizeForFilename("LPT9"), "_LPT9");
  assert.equal(sanitizeForFilename("Track: Name*?.mp3...   "), "Track Name .mp3");
  assert.equal(sanitizeForFilename("foo\x00\x1fbar\x7fbaz"), "foo bar baz");
  assert.equal(sanitizeForFilename("   ...   "), "download");
  assert.equal(sanitizeForFilename("Blinding Lights"), "Blinding Lights");
});

test("extFor maps webm, ogg, opus, m4a, mp3, flac, wav accurately", () => {
  assert.equal(extFor("audio/webm"), "webm");
  assert.equal(extFor("audio/webm; codecs=opus"), "opus");
  assert.equal(extFor("audio/ogg"), "ogg");
  assert.equal(extFor("audio/ogg; codecs=opus"), "opus");
  assert.equal(extFor("audio/opus"), "opus");
  assert.equal(extFor("audio/mp4"), "m4a");
  assert.equal(extFor("audio/alac"), "m4a");
  assert.equal(extFor("audio/mpeg"), "mp3");
  assert.equal(extFor("audio/flac"), "flac");
  assert.equal(extFor("audio/wav"), "wav");
});

test("matchesAudiusFallback rejects wrong remixes, covers, slowed, live, mashups, and duration mismatches", () => {
  const want = { title: "Blinding Lights", artist: "The Weeknd", duration: 200 };

  // Actual live bug seen in audit: 92.664s Pivalk Remix
  assert.equal(
    matchesAudiusFallback(
      { title: "The Weeknd - Blinding Lights (Pivalk Remix)", artist: "Pivalk", duration: 92.664 },
      want
    ),
    false
  );

  // Remix without duration mismatch still rejected
  assert.equal(
    matchesAudiusFallback(
      { title: "Blinding Lights (Club Remix)", artist: "The Weeknd", duration: 200 },
      want
    ),
    false
  );

  // Other mismatch descriptors rejected
  for (const suffix of ["Cover", "Slowed", "Reverb", "Sped Up", "Nightcore", "Karaoke", "Instrumental", "Mashup", "Live", "Radio Edit", "Bootleg"]) {
    assert.equal(
      matchesAudiusFallback({ title: `Blinding Lights (${suffix})`, artist: "The Weeknd", duration: 200 }, want),
      false,
      `should reject ${suffix}`
    );
  }

  // Wrong duration rejected even with exact title & artist
  assert.equal(
    matchesAudiusFallback({ title: "Blinding Lights", artist: "The Weeknd", duration: 120 }, want),
    false
  );

  // Wrong artist with artist name stuffed into title rejected
  assert.equal(
    matchesAudiusFallback({ title: "The Weeknd - Blinding Lights", artist: "Random Uploader", duration: 200 }, want),
    false
  );

  // Genuine match accepted
  assert.equal(
    matchesAudiusFallback({ title: "Blinding Lights", artist: "The Weeknd", duration: 200 }, want),
    true
  );

  // Slight duration difference within tolerance accepted
  assert.equal(
    matchesAudiusFallback({ title: "Blinding Lights", artist: "The Weeknd", duration: 204 }, want),
    true
  );

  // Explicitly requested remix is allowed
  assert.equal(
    matchesAudiusFallback(
      { title: "Blinding Lights (Pivalk Remix)", artist: "Pivalk", duration: 93 },
      { title: "Blinding Lights (Pivalk Remix)", artist: "Pivalk", duration: 93 }
    ),
    true
  );
});

test("MuchiTranscoder validates real audio magic bytes and rejects JSON/HTML/garbage", () => {
  const flac = MT.encodeFlacFromPcm([new Float32Array(4410), new Float32Array(4410)], 44100);
  const wav = MT.encodeWavFromPcm([new Float32Array(4410), new Float32Array(4410)], 44100);
  const mp3Id3 = makeBytes([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const m4a = makeBytes([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  const ogg = makeBytes([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
  const webm = makeBytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86]);
  const jsonErr = makeBytes([0x7b, 0x22, 0x65, 0x72, 0x72, 0x6f, 0x72, 0x22, 0x3a, 0x31, 0x7d]);
  const htmlErr = makeBytes([0x3c, 0x21, 0x44, 0x4f, 0x43, 0x54, 0x59, 0x50, 0x45]);
  const garbage = makeBytes([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);

  assert.equal(MT.isValidAudioMagic(flac), true);
  assert.equal(MT.isValidAudioMagic(wav), true);
  assert.equal(MT.isValidAudioMagic(mp3Id3), true);
  assert.equal(MT.isValidAudioMagic(m4a), true);
  assert.equal(MT.isValidAudioMagic(ogg), true);
  assert.equal(MT.isValidAudioMagic(webm), true);
  assert.equal(MT.isValidAudioMagic(jsonErr), false);
  assert.equal(MT.isValidAudioMagic(htmlErr), false);
  assert.equal(MT.isValidAudioMagic(garbage), false);
});

test("MuchiTranscoder.probeAudioBuffer detects lossless vs lossy honestly and detects WebM Opus codec", () => {
  const flac = MT.encodeFlacFromPcm([new Float32Array(4410), new Float32Array(4410)], 44100);
  const pFlac = MT.probeAudioBuffer(flac, "audio/flac", { "X-Muchi-Source": "lossless:test", "X-Muchi-Lossless": "true" }, 0.1);
  assert.equal(pFlac.isLossless, true);
  assert.equal(pFlac.codec, "flac");
  assert.equal(pFlac.sampleRate, 44100);
  assert.equal(pFlac.bitDepth, 16);

  // Even if a header falsely claims lossless on MP3 bytes, magic bytes win -> lossy!
  const mp3 = makeBytes([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 4096);
  const pMp3Fake = MT.probeAudioBuffer(mp3, "audio/flac", { "X-Muchi-Lossless": "true", "X-Muchi-Source": "audius" }, 200);
  assert.equal(pMp3Fake.isLossless, false);
  assert.equal(pMp3Fake.codec, "mp3");

  // WebM Opus magic + codec detection
  const webmBytes = makeBytes([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00], 4096);
  const opusTag = new TextEncoder().encode("A_OPUS");
  webmBytes.set(opusTag, 128);
  assert.equal(MT.detectWebmAudioCodec(webmBytes), "opus");
  const pWebm = MT.probeAudioBuffer(webmBytes, "audio/webm", { "X-Muchi-Source": "youtube" }, 200);
  assert.equal(pWebm.isLossless, false);
  assert.equal(pWebm.container, "webm");
  assert.equal(pWebm.codec, "opus");

  // extAndMimeForTarget fixes webm/ogg mapping
  const wm = MT.extAndMimeForTarget("webm");
  const og = MT.extAndMimeForTarget("ogg");
  assert.equal(wm.ext, "webm");
  assert.equal(wm.mime, "audio/webm");
  assert.equal(og.ext, "ogg");
  assert.equal(og.mime, "audio/ogg");
});
