import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { normalizeQualityTier, pickPipedStream, pickInnertubeStream } from "../src/providers.js";
import { normalizeIsrc, extractIsrcFromText } from "../src/util.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadBrowserModule(relPath: string, exportKey: string) {
  const code = readFileSync(resolve(root, relPath), "utf8");
  const sandbox: Record<string, any> = {
    TextEncoder,
    TextDecoder,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Buffer,
    btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
    atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
    DOMException: globalThis.DOMException || Error,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  runInNewContext(code, sandbox, { filename: relPath });
  return sandbox[exportKey];
}

test("normalizeQualityTier maps aliases cleanly to canonical tiers", () => {
  assert.equal(normalizeQualityTier("auto"), "auto");
  assert.equal(normalizeQualityTier("flac"), "lossless");
  assert.equal(normalizeQualityTier("WAV"), "lossless");
  assert.equal(normalizeQualityTier("hi-res"), "auto");
  assert.equal(normalizeQualityTier("hires"), "lossless");
  assert.equal(normalizeQualityTier("lossless"), "lossless");
  assert.equal(normalizeQualityTier("high"), "high_m4a");
  assert.equal(normalizeQualityTier("high_m4a"), "high_m4a");
  assert.equal(normalizeQualityTier("256k"), "high_m4a");
  assert.equal(normalizeQualityTier("standard"), "standard");
  assert.equal(normalizeQualityTier("mp3"), "standard");
  assert.equal(normalizeQualityTier("320k"), "standard");
  assert.equal(normalizeQualityTier("data_saver"), "data_saver");
  assert.equal(normalizeQualityTier("low"), "data_saver");
  assert.equal(normalizeQualityTier("opus"), "data_saver");
});

test("pickPipedStream selects lossless, high_m4a, and data_saver streams accurately", () => {
  const pipedFixture = {
    duration: 215,
    title: "Test Track",
    uploader: "Test Artist",
    audioStreams: [
      { url: "https://cdn.example/opus-48.webm", mimeType: "audio/webm; codecs=\"opus\"", format: "WEBMA_OPUS", bitrate: 48000 },
      { url: "https://cdn.example/opus-160.webm", mimeType: "audio/webm; codecs=\"opus\"", format: "WEBMA_OPUS", bitrate: 160000 },
      { url: "https://cdn.example/m4a-256.m4a", mimeType: "audio/mp4; codecs=\"mp4a.40.2\"", format: "M4A", bitrate: 256000 },
      { url: "https://cdn.example/flac-990.flac", mimeType: "audio/flac", format: "FLAC", bitrate: 990000 },
    ],
  };

  const lo = pickPipedStream(pipedFixture, "lossless");
  assert.ok(lo);
  assert.equal(lo.format, "flac");
  assert.equal(lo.lossless, true);
  assert.equal(lo.url, "https://cdn.example/flac-990.flac");

  const hi = pickPipedStream(pipedFixture, "high_m4a");
  assert.ok(hi);
  assert.equal(hi.format, "m4a");
  assert.equal(hi.lossless, false);
  assert.equal(hi.url, "https://cdn.example/m4a-256.m4a");

  const saver = pickPipedStream(pipedFixture, "data_saver");
  assert.ok(saver);
  assert.equal(saver.format, "opus");
  assert.equal(saver.url, "https://cdn.example/opus-160.webm");
});

test("pickInnertubeStream prevents 48kbps M4A from overriding 160kbps Opus in auto mode", () => {
  const itFixture = {
    playabilityStatus: { status: "OK" },
    videoDetails: { durationSeconds: "198", title: "Demo", author: "Artist" },
    streamingData: {
      adaptiveFormats: [
        { itag: 139, url: "https://rr1.example/audio?itag=139", mimeType: "audio/mp4; codecs=\"mp4a.40.5\"", bitrate: 48000 },
        { itag: 251, url: "https://rr1.example/audio?itag=251", mimeType: "audio/webm; codecs=\"opus\"", bitrate: 160000 },
      ],
    },
  };

  const autoPicked = pickInnertubeStream(itFixture, "auto");
  assert.ok(autoPicked);
  assert.equal(autoPicked.format, "opus");
  assert.equal(autoPicked.quality, "251");

  const m4aForced = pickInnertubeStream(itFixture, "high_m4a");
  assert.ok(m4aForced);
  assert.equal(m4aForced.format, "m4a");
  assert.equal(m4aForced.quality, "139");
});

test("normalizeIsrc and extractIsrcFromText handle standard and hyphenated ISRCs", () => {
  assert.equal(normalizeIsrc("us-um7-24-12345"), "USUM72412345");
  assert.equal(normalizeIsrc("invalid-isrc"), null);
  assert.equal(extractIsrcFromText("Provided to YouTube · ISRC: GB-AYE-69-00522 · EMI"), "GBAYE6900522");
  assert.equal(extractIsrcFromText("No identifier here"), null);
});

test("MuchiTranscoder detects container magic headers and maps target extensions", () => {
  const MT = loadBrowserModule("public/ffmpeg-transcode.js", "MuchiTranscoder");
  assert.equal(MT.detectAudioMagic(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0])), "flac");
  assert.equal(MT.detectAudioMagic(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])), "wav");
  assert.equal(MT.detectAudioMagic(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0])), "opus");
  assert.equal(MT.detectAudioMagic(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0])), "webm");
  assert.equal(MT.detectAudioMagic(new Uint8Array([0x49, 0x44, 0x33, 0x03])), "mp3");
  assert.deepEqual({ ...MT.extAndMimeForTarget("alac") }, { ext: "m4a", mime: "audio/mp4" });
  assert.deepEqual({ ...MT.extAndMimeForTarget("flac") }, { ext: "flac", mime: "audio/flac" });
  assert.deepEqual({ ...MT.extAndMimeForTarget("wav") }, { ext: "wav", mime: "audio/wav" });
});

test("MuchiMeta round-trips metadata & ISRC in MP3 and WAV containers", () => {
  const MM = loadBrowserModule("public/meta.js", "MuchiMeta");
  const dummyMp3 = new Uint8Array(2048);
  dummyMp3[0] = 0xff;
  dummyMp3[1] = 0xfb;

  const taggedMp3 = MM.embed(dummyMp3, "mp3", {
    title: "Lossless Echo",
    artist: "Test Ensemble",
    album: "Hi-Fi Sessions",
    isrc: "USUM72400001",
    lyrics: "[00:05.00] First line",
  });
  const readBackMp3 = MM.read(taggedMp3);
  assert.equal(readBackMp3.container, "mp3");
  assert.equal(readBackMp3.title, "Lossless Echo");
  assert.equal(readBackMp3.artist, "Test Ensemble");
  assert.equal(readBackMp3.album, "Hi-Fi Sessions");
  assert.equal(readBackMp3.isrc, "USUM72400001");
  assert.ok(readBackMp3.lyrics.includes("First line"));

  const wavHeader = new Uint8Array(44);
  wavHeader.set(Buffer.from("RIFF"), 0);
  wavHeader.set([36, 0, 0, 0], 4);
  wavHeader.set(Buffer.from("WAVEfmt "), 8);
  wavHeader.set(Buffer.from("data"), 36);
  const taggedWav = MM.embed(wavHeader, "wav", {
    title: "Studio Master",
    artist: "Muchi Band",
    isrc: "GBAYE6900522",
  });
  const readBackWav = MM.read(taggedWav);
  assert.equal(readBackWav.container, "wav");
  assert.equal(readBackWav.title, "Studio Master");
  assert.equal(readBackWav.artist, "Muchi Band");
  assert.equal(readBackWav.isrc, "GBAYE6900522");
});

test("pickPipedStream and pickInnertubeStream handle standard tier cleanly", () => {
  const pipedFixture = {
    duration: 215,
    title: "Test Track",
    uploader: "Test Artist",
    audioStreams: [
      { url: "https://cdn.example/opus-48.webm", mimeType: "audio/webm; codecs=\"opus\"", format: "WEBMA_OPUS", bitrate: 48000 },
      { url: "https://cdn.example/opus-160.webm", mimeType: "audio/webm; codecs=\"opus\"", format: "WEBMA_OPUS", bitrate: 160000 },
      { url: "https://cdn.example/m4a-128.m4a", mimeType: "audio/mp4; codecs=\"mp4a.40.2\"", format: "M4A", bitrate: 128000 },
      { url: "https://cdn.example/m4a-256.m4a", mimeType: "audio/mp4; codecs=\"mp4a.40.2\"", format: "M4A", bitrate: 256000 },
    ],
  };
  const pipedStd = pickPipedStream(pipedFixture, "standard");
  assert.ok(pipedStd);
  assert.equal(pipedStd.lossless, false);
  assert.ok(pipedStd.url === "https://cdn.example/opus-160.webm" || pipedStd.url === "https://cdn.example/m4a-128.m4a");

  const itFixture = {
    playabilityStatus: { status: "OK" },
    videoDetails: { durationSeconds: "198", title: "Demo", author: "Artist" },
    streamingData: {
      adaptiveFormats: [
        { itag: 139, url: "https://rr1.example/audio?itag=139", mimeType: "audio/mp4; codecs=\"mp4a.40.5\"", bitrate: 48000 },
        { itag: 250, url: "https://rr1.example/audio?itag=250", mimeType: "audio/webm; codecs=\"opus\"", bitrate: 70000 },
        { itag: 251, url: "https://rr1.example/audio?itag=251", mimeType: "audio/webm; codecs=\"opus\"", bitrate: 160000 },
        { itag: 140, url: "https://rr1.example/audio?itag=140", mimeType: "audio/mp4; codecs=\"mp4a.40.2\"", bitrate: 128000 },
      ],
    },
  };
  const itStd = pickInnertubeStream(itFixture, "standard");
  assert.ok(itStd);
  assert.equal(itStd.lossless, false);
  assert.ok(["140", "250", "251"].includes(String(itStd.quality)));
});

test("MuchiTranscoder encodeWavFromPcm and encodeFlacFromPcm produce valid WAV/FLAC headers and Meta roundtrips FLAC + M4A", () => {
  const MT = loadBrowserModule("public/ffmpeg-transcode.js", "MuchiTranscoder");
  const MM = loadBrowserModule("public/meta.js", "MuchiMeta");

  const sr = 44100;
  const ch = new Float32Array(2048);
  for (let i = 0; i < ch.length; i++) {
    ch[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.25;
  }

  const wavBytes = MT.encodeWavFromPcm([ch], sr);
  assert.equal(MT.detectAudioMagic(wavBytes), "wav");
  assert.ok(wavBytes.length > 44);

  const flacBytes = MT.encodeFlacFromPcm([ch], sr);
  assert.equal(MT.detectAudioMagic(flacBytes), "flac");
  assert.ok(flacBytes.length > 42);

  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  const taggedFlac = MM.embed(flacBytes, "flac", {
    title: "Lossless Reference",
    artist: "SpotiFLAC Artist",
    album: "Reference Disc",
    genre: "Electronic",
    year: "2025",
    trackNumber: "3",
    isrc: "USUM72500999",
    lyrics: "[00:01.00] Pure bit-perfect line",
    picture: { mime: "image/jpeg", data: fakeJpeg },
  });
  const readFlac = MM.read(taggedFlac);
  assert.equal(readFlac.container, "flac");
  assert.equal(readFlac.title, "Lossless Reference");
  assert.equal(readFlac.artist, "SpotiFLAC Artist");
  assert.equal(readFlac.album, "Reference Disc");
  assert.equal(readFlac.isrc, "USUM72500999");
  assert.ok(readFlac.lyrics.includes("Pure bit-perfect line"));
  assert.ok(readFlac.picture && readFlac.picture.data.length === fakeJpeg.length);

  // Build minimal valid ISO BMFF moov + mdat container for M4A ilst embed/read verification
  function mkBox(type: string, payload: Uint8Array) {
    const out = new Uint8Array(8 + payload.length);
    const len = out.length;
    out[0] = (len >>> 24) & 0xff;
    out[1] = (len >>> 16) & 0xff;
    out[2] = (len >>> 8) & 0xff;
    out[3] = len & 0xff;
    out.set(Buffer.from(type, "latin1"), 4);
    out.set(payload, 8);
    return out;
  }
  const ftyp = mkBox("ftyp", Buffer.from("M4A \x00\x00\x00\x00isomM4A ", "latin1"));
  const mvhd = mkBox("mvhd", new Uint8Array(96));
  const moov = mkBox("moov", mvhd);
  const mdat = mkBox("mdat", new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  const rawM4a = new Uint8Array(ftyp.length + moov.length + mdat.length);
  rawM4a.set(ftyp, 0);
  rawM4a.set(moov, ftyp.length);
  rawM4a.set(mdat, ftyp.length + moov.length);

  const taggedM4a = MM.embed(rawM4a, "m4a", {
    title: "AAC Master",
    artist: "Muchi Quartet",
    album: "High Bitrate",
    isrc: "JPPY02500111",
    lyrics: "[00:02.50] Seamless M4A line",
    picture: { mime: "image/jpeg", data: fakeJpeg },
  });
  const readM4a = MM.read(taggedM4a);
  assert.equal(readM4a.container, "mp4");
  assert.equal(readM4a.title, "AAC Master");
  assert.equal(readM4a.artist, "Muchi Quartet");
  assert.equal(readM4a.album, "High Bitrate");
  assert.equal(readM4a.isrc, "JPPY02500111");
  assert.ok(readM4a.lyrics.includes("Seamless M4A line"));
  assert.ok(readM4a.picture && readM4a.picture.data.length === fakeJpeg.length);
});

test("Adaptive playback clock resumes smoothly at preserved position after quality switch without pause/unpause", () => {
  const SyncEngine = loadBrowserModule("public/lyrics/sync-engine.js", "MuchiLyricsSync");
  const clock = SyncEngine.createAdaptivePlaybackClock();

  clock.sample({ trackKey: "yt:abc", rawMs: 24000, nowMs: 1000, playerState: 1, isPlaying: true, rate: 1, durationMs: 210000 });
  const tBefore = clock.sample({ trackKey: "yt:abc", rawMs: 24250, nowMs: 1250, playerState: 1, isPlaying: true, rate: 1, durationMs: 210000 });
  assert.ok(tBefore >= 24250);

  // Quality switch completes in-place: anchor with switching:false preserves current timestamp & keeps playing
  clock.anchor("yt:abc", 24250, 1260, { playing: true, switching: false });
  const afterAnchor = clock.sample({ trackKey: "yt:abc", rawMs: 24300, nowMs: 1360, playerState: 1, isPlaying: true, isSwitching: false, rate: 1, durationMs: 210000 });
  assert.ok(afterAnchor >= 24300 && afterAnchor <= 24500, "clock must not freeze at old position after quality change");

  // Even if rawMs momentarily trails by 60ms after seekTo/quality change, clock advances monotonically
  const nextTick = clock.sample({ trackKey: "yt:abc", rawMs: 24320, nowMs: 1460, playerState: 1, isPlaying: true, isSwitching: false, rate: 1, durationMs: 210000 });
  assert.ok(nextTick > afterAnchor, "clock continues advancing smoothly after quality change");

  // Switching lock preserves target position while YouTube transitions (-1 / 5 / switching) and unlocks smoothly at PLAYING (1)
  clock.anchor("yt:abc", 38500, 2000, { playing: true, switching: true });
  const duringSwitch = clock.sample({ trackKey: "yt:abc", rawMs: 0, nowMs: 2150, playerState: -1, isPlaying: false, isSwitching: true, rate: 1, durationMs: 210000 });
  assert.equal(duringSwitch, 38500, "clock must preserve resume target instead of dropping to 0 during stream switch");
  const afterResume = clock.sample({ trackKey: "yt:abc", rawMs: 38620, nowMs: 2350, playerState: 1, isPlaying: true, isSwitching: false, rate: 1, durationMs: 210000 });
  assert.ok(afterResume >= 38620 && afterResume <= 39000, "clock resumes cleanly from preserved position once playing");
});

test("MuchiCore dual-deck shadow quality switching helpers behave deterministically", () => {
  const MC = loadBrowserModule("public/muchi-core.js", "MuchiCore");

  const keys = MC.buildStreamCacheKeys({
    videoId: "vid123",
    title: "Echoes",
    artist: "Artist",
    isrc: "us-um7-24-00001",
    qualityTier: "LOSSLESS",
  });
  assert.equal(keys.tier, "lossless");
  assert.equal(keys.primaryKey, "vid123|q:lossless");
  assert.equal(keys.isrcKey, "isrc:US-UM7-24-00001|q:lossless");
  assert.equal(keys.queryKey, "q:echoes|artist|q:lossless");

  assert.equal(
    MC.computePredictiveSeekSec({ livePosSec: 42.1, durationSec: 200, bufferLeadSec: 0.14 }),
    42.24,
  );
  assert.equal(
    MC.computePredictiveSeekSec({ livePosSec: 199.9, durationSec: 200, bufferLeadSec: 0.25, minHeadroomSec: 0.4 }),
    199.6,
  );

  assert.equal(
    MC.evaluateShadowHandoffReadiness({
      seq: 2,
      activeSeq: 2,
      targetTrackKey: "t1",
      currentTrackKey: "t1",
      startedAtMs: 1000,
      nowMs: 2500,
      timeoutMs: 10000,
      readyState: 3,
      seekCompleted: true,
    }),
    "ready",
  );
  assert.equal(
    MC.evaluateShadowHandoffReadiness({
      seq: 2,
      activeSeq: 2,
      targetTrackKey: "t1",
      currentTrackKey: "t1",
      startedAtMs: 1000,
      nowMs: 2500,
      timeoutMs: 10000,
      readyState: 2,
      seekCompleted: false,
    }),
    "waiting",
  );
  assert.equal(
    MC.evaluateShadowHandoffReadiness({
      seq: 2,
      activeSeq: 2,
      targetTrackKey: "t1",
      currentTrackKey: "t1",
      startedAtMs: 1000,
      nowMs: 11500,
      timeoutMs: 10000,
      readyState: 2,
      seekCompleted: false,
    }),
    "timed_out",
  );
  assert.equal(
    MC.evaluateShadowHandoffReadiness({
      seq: 1,
      activeSeq: 2,
      targetTrackKey: "t1",
      currentTrackKey: "t1",
      startedAtMs: 1000,
      nowMs: 1500,
      readyState: 4,
      seekCompleted: true,
    }),
    "aborted",
  );

  const waitAct = MC.computeShadowCatchupAction({
    deckAPosSec: 40.0,
    targetSeekSec: 40.2,
    caughtUpSlackSec: 0.04,
    driftToleranceSec: 0.35,
    retriesUsed: 0,
    maxRetries: 2,
    durationSec: 200,
  });
  assert.equal(waitAct.action, "wait_raf");

  const resyncAct = MC.computeShadowCatchupAction({
    deckAPosSec: 41.0,
    targetSeekSec: 40.2,
    caughtUpSlackSec: 0.04,
    driftToleranceSec: 0.35,
    retriesUsed: 0,
    maxRetries: 2,
    durationSec: 200,
  });
  assert.equal(resyncAct.action, "resync");
  assert.ok(resyncAct.nextSeekSec >= 41.1);

  const swapAct = MC.computeShadowCatchupAction({
    deckAPosSec: 40.25,
    targetSeekSec: 40.2,
    caughtUpSlackSec: 0.04,
    driftToleranceSec: 0.35,
    retriesUsed: 0,
    maxRetries: 2,
    durationSec: 200,
  });
  assert.equal(swapAct.action, "swap");

  assert.equal(
    MC.planQualitySwitchStrategy({
      hasTrack: true,
      effPrev: "high_m4a",
      effNext: "lossless",
      wasPlaying: true,
      isNative: false,
      npActive: false,
      wasUsingAudio: false,
      trackVideoId: "abc",
      ytPlayingId: "abc",
    }),
    "web_dual_deck_audio",
  );
  assert.equal(
    MC.planQualitySwitchStrategy({
      hasTrack: true,
      effPrev: "high_m4a",
      effNext: "standard",
      wasPlaying: true,
      isNative: false,
      npActive: false,
      wasUsingAudio: false,
      trackVideoId: "abc",
      ytPlayingId: "abc",
    }),
    "yt_bitrate_update",
  );
  assert.equal(
    MC.planQualitySwitchStrategy({
      hasTrack: true,
      effPrev: "high_m4a",
      effNext: "lossless",
      wasPlaying: true,
      isNative: true,
      npActive: true,
      wasUsingAudio: false,
    }),
    "native_seamless",
  );
  assert.equal(
    MC.planQualitySwitchStrategy({
      hasTrack: true,
      effPrev: "high_m4a",
      effNext: "lossless",
      wasPlaying: false,
      isNative: false,
      npActive: false,
    }),
    "paused_defer",
  );
  assert.equal(
    MC.planQualitySwitchStrategy({
      hasTrack: true,
      effPrev: "high_m4a",
      effNext: "high_m4a",
      needsQualityReload: false,
      wasPlaying: true,
    }),
    "noop",
  );
});

test("MuchiCore cold-start lossless speedup helpers route URLs, plan instant-start, and gate next-deck prebuffering", () => {
  const MC = loadBrowserModule("public/muchi-core.js", "MuchiCore");

  // Lossless CDN direct URLs bypass /api/stream proxy when directUrl is HTTPS non-googlevideo
  const losslessPref = MC.pickPreferredStreamUrl(
    {
      url: "/api/stream?url=https%3A%2F%2Faudio.tidal.example%2Ftrack.flac",
      directUrl: "https://audio.tidal.example/track.flac",
      lossless: true,
      qualityTier: "lossless",
    },
    { apiBase: "" },
  );
  assert.equal(losslessPref.url, "https://audio.tidal.example/track.flac");
  assert.equal(losslessPref.fallbackUrl, "/api/stream?url=https%3A%2F%2Faudio.tidal.example%2Ftrack.flac");
  assert.equal(losslessPref.usingDirect, true);
  assert.equal(losslessPref.isLossless, true);

  // Googlevideo URLs remain proxied because they are IP-bound to backend/Worker
  const gvPref = MC.pickPreferredStreamUrl(
    {
      url: "/api/stream?url=https%3A%2F%2Frr1---sn.googlevideo.com%2Fvideoplayback",
      directUrl: "https://rr1---sn.googlevideo.com/videoplayback",
      lossless: false,
      qualityTier: "high_m4a",
    },
    { apiBase: "https://muchi.example" },
  );
  assert.equal(gvPref.url, "https://muchi.example/api/stream?url=https%3A%2F%2Frr1---sn.googlevideo.com%2Fvideoplayback");
  assert.equal(gvPref.usingDirect, false);

  // Cold-start strategy planning
  assert.equal(
    MC.planColdStartStrategy({
      qualityTier: "lossless",
      hasWarmLossless: true,
      hasVideoOrTitle: true,
    }),
    "direct_lossless",
  );
  assert.equal(
    MC.planColdStartStrategy({
      qualityTier: "lossless",
      hasWarmLossless: false,
      hasTrackStream: true,
      isLosslessStream: false,
      hasVideoOrTitle: true,
    }),
    "instant_m4a_with_shadow_lossless",
  );
  assert.equal(
    MC.planColdStartStrategy({
      qualityTier: "high_m4a",
      hasWarmLossless: false,
      hasVideoOrTitle: true,
    }),
    "standard",
  );
  assert.equal(
    MC.planColdStartStrategy({
      qualityTier: "lossless",
      isRadio: true,
      hasVideoOrTitle: true,
    }),
    "standard",
  );

  // Next-deck prebuffer eligibility
  assert.equal(
    MC.isEligibleNextDeckPrebuffer({
      isNative: false,
      showVideo: false,
      isPlaying: true,
      hasNextTrack: true,
      nextIsRadio: false,
      nextStreamUrl: "https://audio.tidal.example/next.flac",
      alreadyPrebufferedUrl: "",
    }),
    true,
  );
  assert.equal(
    MC.isEligibleNextDeckPrebuffer({
      isNative: false,
      showVideo: false,
      isPlaying: true,
      hasNextTrack: true,
      nextIsRadio: false,
      nextStreamUrl: "https://audio.tidal.example/next.flac",
      alreadyPrebufferedUrl: "https://audio.tidal.example/next.flac",
    }),
    false,
  );
  assert.equal(
    MC.isEligibleNextDeckPrebuffer({
      isNative: false,
      showVideo: false,
      isPlaying: false,
      hasNextTrack: true,
      nextIsRadio: false,
      nextStreamUrl: "/api/stream?url=abc",
    }),
    false,
  );
});

test("MuchiMeta opusTag embeds and round-trips >70KB cover art across multi-page OggS framing with valid CRC32 and page sequences", () => {
  const MT = loadBrowserModule("public/ffmpeg-transcode.js", "MuchiTranscoder");
  const MM = loadBrowserModule("public/meta.js", "MuchiMeta");
  assert.ok(MT && MM);

  function mkOggPage(packet: Uint8Array, headerType: number, granule: number, serial: number, seq: number) {
    const laces: number[] = [];
    let rem = packet.length;
    while (rem >= 255) { laces.push(255); rem -= 255; }
    laces.push(rem);
    const pg = new Uint8Array(27 + laces.length + packet.length);
    const dv = new DataView(pg.buffer);
    pg.set(Buffer.from("OggS", "latin1"), 0);
    pg[4] = 0;
    pg[5] = headerType;
    dv.setUint32(6, granule >>> 0, true);
    dv.setUint32(14, serial >>> 0, true);
    dv.setUint32(18, seq >>> 0, true);
    pg[26] = laces.length;
    pg.set(laces, 27);
    pg.set(packet, 27 + laces.length);
    // Ogg CRC32
    let crc = 0;
    for (let i = 0; i < pg.length; i++) {
      crc = (crc ^ ((pg[i] & 0xff) << 24)) >>> 0;
      for (let b = 0; b < 8; b++) crc = (crc & 0x80000000) ? (((crc << 1) ^ 0x04c11db7) >>> 0) : ((crc << 1) >>> 0);
    }
    dv.setUint32(22, crc >>> 0, true);
    return pg;
  }

  const opusHead = new Uint8Array(19);
  opusHead.set(Buffer.from("OpusHead", "latin1"), 0);
  opusHead[8] = 1;
  opusHead[9] = 2;
  const opusTags = Buffer.from("OpusTags\x05\x00\x00\x00Muchi\x00\x00\x00\x00", "latin1");
  const audioPkt1 = new Uint8Array(64).fill(0xaa);
  const audioPkt2 = new Uint8Array(64).fill(0xbb);
  const serial = 0x12345678;
  const p0 = mkOggPage(opusHead, 0x02, 0, serial, 0);
  const p1 = mkOggPage(opusTags, 0x00, 0, serial, 1);
  const p2 = mkOggPage(audioPkt1, 0x00, 960, serial, 2);
  const p3 = mkOggPage(audioPkt2, 0x04, 1920, serial, 3);
  const rawOpus = Buffer.concat([p0, p1, p2, p3]);

  // 72 KB fake JPEG cover art -> base64 metadata_block_picture > 96 KB (> 65,025 single Ogg page ceiling)
  const bigArt = new Uint8Array(72 * 1024);
  bigArt[0] = 0xff; bigArt[1] = 0xd8; bigArt[2] = 0xff; bigArt[3] = 0xe0;
  for (let i = 4; i < bigArt.length; i++) bigArt[i] = (i * 31) & 0xff;

  const tagged = MM.embed(new Uint8Array(rawOpus), "opus", {
    title: "Multi-Page Opus",
    artist: "High Art Ensemble",
    album: "Full Art Disc",
    isrc: "USUM72500777",
    lyrics: "[00:04.20] Cover art preserved",
    picture: { mime: "image/jpeg", data: bigArt },
  });

  // Parse all OggS pages sequentially to verify page sequence continuity, continuation flag, and CRC32
  const pages: { seq: number; hdrType: number; validCrc: boolean }[] = [];
  let pos = 0;
  while (pos + 27 <= tagged.length) {
    assert.equal(Buffer.from(tagged.subarray(pos, pos + 4)).toString("latin1"), "OggS");
    const segs = tagged[pos + 26];
    let bodyLen = 0;
    for (let i = 0; i < segs; i++) bodyLen += tagged[pos + 27 + i];
    const end = pos + 27 + segs + bodyLen;
    const pageCopy = new Uint8Array(tagged.subarray(pos, end));
    const dv = new DataView(pageCopy.buffer, pageCopy.byteOffset, pageCopy.byteLength);
    const seq = dv.getUint32(18, true);
    const storedCrc = dv.getUint32(22, true);
    dv.setUint32(22, 0, true);
    let calcCrc = 0;
    for (let i = 0; i < pageCopy.length; i++) {
      calcCrc = (calcCrc ^ ((pageCopy[i] & 0xff) << 24)) >>> 0;
      for (let b = 0; b < 8; b++) calcCrc = (calcCrc & 0x80000000) ? (((calcCrc << 1) ^ 0x04c11db7) >>> 0) : ((calcCrc << 1) >>> 0);
    }
    pages.push({ seq, hdrType: pageCopy[5], validCrc: (calcCrc >>> 0) === (storedCrc >>> 0) });
    pos = end;
  }
  assert.equal(pos, tagged.length, "Every byte in tagged Opus file must align to OggS page boundaries");
  assert.ok(pages.length >= 5, "OpusTags > 65 KB must span >= 2 pages plus BOS and 2 audio pages");
  assert.equal(pages[1].hdrType & 0x01, 0, "First OpusTags page does not set continuation flag");
  assert.equal(pages[2].hdrType & 0x01, 1, "Second OpusTags page sets continuation flag 0x01");
  for (let i = 0; i < pages.length; i++) {
    assert.equal(pages[i].seq, i, `Page ${i} must have sequential Ogg page_sequence_number`);
    assert.equal(pages[i].validCrc, true, `Page ${i} must have valid Ogg CRC32`);
  }

  const readBack = MM.read(tagged);
  assert.equal(readBack.container, "opus");
  assert.equal(readBack.title, "Multi-Page Opus");
  assert.equal(readBack.artist, "High Art Ensemble");
  assert.equal(readBack.isrc, "USUM72500777");
  assert.ok(readBack.lyrics.includes("Cover art preserved"));
  assert.ok(readBack.picture && readBack.picture.data.length === bigArt.length, "Full >70KB cover art must round-trip in Opus");

  // Re-tagging an already multi-page Opus file with smaller metadata shrinks pages cleanly without corrupting sequence
  const retagged = MM.embed(tagged, "opus", {
    title: "Shrunk Opus",
    artist: "High Art Ensemble",
  });
  const readRetagged = MM.read(retagged);
  assert.equal(readRetagged.title, "Shrunk Opus");
  assert.equal(readRetagged.picture, null);
});

test("Production _headers CSP and vendored FFmpeg.wasm files satisfy static-hosting & single-thread rules", () => {
  const headersRaw = readFileSync(resolve(root, "public/_headers"), "utf8");
  assert.ok(headersRaw.includes("'wasm-unsafe-eval'"), "public/_headers must permit wasm-unsafe-eval for FFmpeg.wasm");
  assert.ok(/connect-src[^;\r\n]*\bblob:/.test(headersRaw), "public/_headers connect-src must permit blob:");
  assert.equal(/Cross-Origin-Opener-Policy/i.test(headersRaw), false, "Must NOT set COOP header");
  assert.equal(/Cross-Origin-Embedder-Policy/i.test(headersRaw), false, "Must NOT set COEP header");

  for (const name of ["ffmpeg.js", "814.ffmpeg.js", "ffmpeg-core.js", "ffmpeg-core.wasm"]) {
    const fileBuf = readFileSync(resolve(root, "public/vendor/ffmpeg", name));
    assert.ok(fileBuf.length > 1000, `public/vendor/ffmpeg/${name} must be vendored`);
  }
  const nativeSyncSrc = readFileSync(resolve(root, "scripts/sync-native-bundle.mjs"), "utf8");
  assert.equal(nativeSyncSrc.includes("vendor"), false, "Native Capacitor bundle allowlist must stay free of FFmpeg.wasm");
});


