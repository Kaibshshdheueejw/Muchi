import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const host = {
  URL,
  URLSearchParams,
  AbortController,
  DOMException,
  setTimeout,
  clearTimeout,
};
host.globalThis = host;

function loadUmd(relPath) {
  const src = fs.readFileSync(path.resolve(relPath), "utf8");
  new Function("globalThis", "self", "module", src)(host, host, undefined);
}

loadUmd("public/lyrics/types.js");
loadUmd("public/lyrics/parsers.js");
loadUmd("public/lyrics/matcher.js");
loadUmd("public/lyrics/cache.js");
loadUmd("public/lyrics/providers.js");
loadUmd("public/lyrics/sync-engine.js");
loadUmd("public/lyrics/lyrics-view.js");

const Types = host.MuchiLyricsTypes;
const Parsers = host.MuchiLyricsParsers;
const Matcher = host.MuchiLyricsMatcher;
const Cache = host.MuchiLyricsCache;
const Providers = host.MuchiLyricsProviders;
const SyncEngine = host.MuchiLyricsSync;
const LyricsView = host.MuchiLyricsView;

test("TrackLyrics AST types validate 4 sync modes cleanly", () => {
  assert.deepEqual(Types.SYNC_MODES, {
    WORD: "WORD",
    LINE: "LINE",
    PLAIN: "PLAIN",
    INSTRUMENTAL: "INSTRUMENTAL",
  });
  const inst = Types.createTrackLyrics({ mode: "INSTRUMENTAL", source: "lrclib" });
  assert.equal(inst.mode, "INSTRUMENTAL");
  assert.deepEqual(inst.lines, []);
  const invalid = Types.createTrackLyrics({ mode: "UNKNOWN", plainText: "Hello" });
  assert.equal(invalid.mode, "PLAIN");
});

test("Enhanced LRC parser handles [offset:+/-ms], trailing spaces, and 3500ms word endMs clamping", () => {
  const raw = [
    "[offset:+500]",
    "[00:05.00]<00:05.00>Hello <00:05.80>world",
    "[00:12.00]<00:12.00>Second <00:13.00>line",
  ].join("\n");
  const ast = Parsers.parseEnhancedLrc(raw, { source: "lrclib" });
  assert.equal(ast.mode, "WORD");
  assert.equal(ast.lrcOffsetMs, 500);
  assert.equal(ast.appliedOffset, true);
  assert.equal(ast.lines.length, 2);
  // [00:05.00] minus +500ms offset = 4500ms
  assert.equal(ast.lines[0].startMs, 4500);
  assert.equal(ast.lines[0].words[0].text, "Hello ");
  assert.equal(ast.lines[0].words[1].text, "world");
  assert.equal(ast.lines[0].words.map((w) => w.text).join(""), ast.lines[0].text);
  // Omitted endMs on word 1 ("world" at 5300ms before 11500ms next line) clamped to +3500ms max (8800ms)
  assert.equal(ast.lines[0].words[1].startMs, 5300);
  assert.equal(ast.lines[0].words[1].endMs, 8800);

  const legacyRows = Parsers.astToLegacySyncedRows(ast);
  assert.equal(legacyRows[0].exactWords, true);
  assert.equal(legacyRows[0].words[1].spaceBefore, true);
});

test("TTML parser handles syllable spans and ttm:role=\"x-bg\" background vocals", () => {
  const xml = `
    <tt><body><div>
      <p begin="00:10.000" end="00:14.000">
        <span begin="00:10.000" end="00:11.000">Lead</span> <span begin="00:11.000" end="00:12.200">line</span>
        <span ttm:role="x-bg" begin="00:12.400" end="00:13.800">(ooh yeah)</span>
      </p>
    </div></body></tt>`;
  const ast = Parsers.parseTtmlLyrics(xml, { source: "lyricsplus-ttml" });
  assert.equal(ast.mode, "WORD");
  assert.equal(ast.lines.length, 2);
  assert.equal(ast.lines[0].isBackground, false);
  assert.equal(ast.lines[0].text, "Lead line");
  assert.equal(ast.lines[1].isBackground, true);
  assert.equal(ast.lines[1].text, "(ooh yeah)");
});

test("Matcher preserves version qualifiers and strictly enforces +-3000ms tolerance", () => {
  assert.equal(
    Matcher.cleanTitlePreservingVersion("Midnight Dreams (Remastered 2023) [Official Video]"),
    "Midnight Dreams"
  );
  assert.equal(
    Matcher.cleanTitlePreservingVersion("Voodoo (feat. Singer) (Live) [Official Audio]"),
    "Voodoo (feat. Singer) (Live)"
  );
  const voodooMeta = Matcher.cleanTrackMetadata({
    title: "Voodoo (feat. 斯丹曼簇) [Official Video]",
    artist: "chisway",
    duration: 196,
  });
  assert.equal(voodooMeta.coreTitle, "Voodoo");
  assert.equal(voodooMeta.artist, "chisway");

  assert.equal(Matcher.isDurationWithinTolerance(200000, 202900), true);
  assert.equal(Matcher.isDurationWithinTolerance(200000, 203500), false);

  const acousticTrack = Matcher.cleanTrackMetadata({
    title: "Heartlines (Acoustic)",
    artist: "Broods - Topic",
    duration: 210,
  });
  const picked = Matcher.pickBestCandidate([
    { trackName: "Heartlines", artistName: "Broods", duration: 210, syncedLyrics: "[00:01.00]Original" },
    { trackName: "Heartlines (Acoustic)", artistName: "Broods", duration: 211, syncedLyrics: "[00:01.00]Acoustic" },
  ], acousticTrack);
  assert.equal(picked.trackName, "Heartlines (Acoustic)");

  const wrongDur = Matcher.pickBestCandidate([
    { trackName: "Heartlines (Acoustic)", artistName: "Broods", duration: 225, syncedLyrics: "[00:01.00]Too long" },
  ], acousticTrack);
  assert.equal(wrongDur, null);
});

test("Sync engine O(log n) binary search, user offset math, and intro/interlude gap detection", () => {
  const lines = [
    { startMs: 5000, endMs: 8000, text: "First line", words: [{ text: "First ", startMs: 5000, endMs: 6500 }, { text: "line", startMs: 6500, endMs: 8000 }] },
    { startMs: 14500, endMs: 18000, text: "After break", words: [{ text: "After ", startMs: 14500, endMs: 16000 }, { text: "break", startMs: 16000, endMs: 18000 }] },
  ];

  // Before first line: stays -1 (never highlights line 1 at 0:00) and flags intro gap
  assert.equal(SyncEngine.findActiveLineIndex(lines, 1500), -1);
  const introGap = SyncEngine.detectInstrumentalGap(lines, 1500);
  assert.equal(introGap.isInstrumentalGap, true);
  assert.equal(introGap.kind, "intro");

  // Mid first line + user offset shift
  const effMs = SyncEngine.computeEffectiveMs(5500, 0, 250); // 5750ms -> 50% of "First " (5000..6500)
  assert.equal(SyncEngine.findActiveLineIndex(lines, effMs), 0);
  const wordProg = SyncEngine.findActiveWordProgress(lines[0].words, effMs);
  assert.equal(wordProg.wordIdx, 0);
  assert.equal(wordProg.progress, 0.5);

  // Interlude > 4000ms (8000..14500 = 6500ms)
  const midGap = SyncEngine.detectInstrumentalGap(lines, 11000);
  assert.equal(midGap.isInstrumentalGap, true);
  assert.equal(midGap.kind, "interlude");
  assert.equal(midGap.remainingMs, 3500);
});

test("Waterfall provider resolves WORD primary, LRCLIB INSTRUMENTAL, and honors AbortController cancellation", async () => {
  // 1. Word-level priority
  const wordHit = await Providers.fetchTrackLyricsWaterfall(
    { id: "t:1", title: "Sunset", artist: "Aria", duration: 180 },
    {
      skipCache: true,
      fetch: async (url) => {
        if (url.includes("/api/lyrics")) {
          return {
            ok: true,
            json: async () => ({
              duration: 180,
              hasWordTiming: true,
              synced: [{ t: 2, text: "Sun glow", exactWords: true, words: [{ w: "Sun", t: 2 }, { w: "glow", t: 2.8, spaceBefore: true }] }],
            }),
          };
        }
        return { ok: false };
      },
    }
  );
  assert.equal(wordHit.mode, "WORD");
  assert.equal(wordHit.lines[0].words[0].text, "Sun ");

  // 2. Instrumental fallback via LRCLIB
  const instHit = await Providers.fetchTrackLyricsWaterfall(
    { id: "t:2", title: "Nocturne", artist: "Piano", duration: 150 },
    {
      skipCache: true,
      fetch: async (url) => {
        if (url.includes("lrclib.net/api/get")) {
          return {
            ok: true,
            json: async () => ({ instrumental: true, duration: 150 }),
          };
        }
        return { ok: false };
      },
    }
  );
  assert.equal(instHit.mode, "INSTRUMENTAL");

  // 3. Rapid skip abort returns null without throwing
  const ac = new AbortController();
  ac.abort();
  const aborted = await Providers.fetchTrackLyricsWaterfall(
    { id: "t:3", title: "Skip Me", artist: "Fast", duration: 120 },
    { skipCache: true, signal: ac.signal, fetch: async () => ({ ok: true, json: async () => ({}) }) }
  );
  assert.equal(aborted, null);

  // 4. Even if /api/lyrics (1A) only returns LINE, LyricsPlus (1B) still runs and upgrades to WORD
  if (Providers.resetCircuitBreaker) Providers.resetCircuitBreaker();
  let calledLp = false;
  const upgradedWord = await Providers.fetchTrackLyricsWaterfall(
    { id: "t:4", title: "English Song", artist: "Artist Name", duration: 200 },
    {
      skipCache: true,
      fetch: async (url) => {
        if (url.includes("/api/lyrics")) {
          return {
            ok: true,
            json: async () => ({
              duration: 200,
              hasWordTiming: false,
              synced: [{ t: 2, text: "Line only" }],
            }),
          };
        }
        if (url.includes("lyricsplus")) {
          calledLp = true;
          return {
            ok: true,
            json: async () => ({
              type: "Word",
              lyrics: [
                {
                  time: 2000,
                  duration: 1500,
                  text: "English words",
                  syllabus: [
                    { time: 2000, duration: 700, text: "English " },
                    { time: 2700, duration: 800, text: "words" },
                  ],
                },
              ],
            }),
          };
        }
        return { ok: false };
      },
    }
  );
  assert.equal(calledLp, true);
  assert.equal(upgradedWord.mode, "WORD");
  assert.equal(upgradedWord.lines[0].words[0].text, "English ");
});

test("Cache persists calibrator step +-50ms and upgrades cached LINE lyrics to WORD when online", async () => {
  const store = new Map();
  host.localStorage = {
    get length() { return store.size; },
    key: (i) => Array.from(store.keys())[i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  try {
    Cache.setSyncOffsetMs(0);
    assert.equal(Cache.stepSyncOffsetMs(50), 50);
    assert.equal(Cache.formatSyncOffsetLabel(Cache.getSyncOffsetMs()), "+50ms");
    assert.equal(Cache.stepSyncOffsetMs(-100), -50);
    const ast = Types.createTrackLyrics({ mode: "LINE", lines: [{ text: "Hi there", startMs: 1000, endMs: 2500, words: null }] });
    Cache.setCachedTrackLyrics({ id: "track:cache1", title: "Hi", artist: "Singer", duration: 180 }, ast);
    const hit = Cache.getCachedTrackLyrics({ id: "track:cache1" });
    assert.equal(hit.mode, "LINE");
    assert.equal(hit.lines[0].text, "Hi there");

    // offlineOnly returns cached LINE immediately without network
    let fetchedOffline = false;
    const offlineHit = await Providers.fetchTrackLyricsWaterfall(
      { id: "track:cache1", title: "Hi", artist: "Singer", duration: 180 },
      {
        offlineOnly: true,
        fetch: async () => {
          fetchedOffline = true;
          return { ok: false };
        },
      }
    );
    assert.equal(fetchedOffline, false);
    assert.equal(offlineHit.mode, "LINE");

    // Online fetch upgrades cached LINE -> WORD when provider returns word timing
    const upgraded = await Providers.fetchTrackLyricsWaterfall(
      { id: "track:cache1", title: "Hi", artist: "Singer", duration: 180 },
      {
        fetch: async (url) => {
          if (url.includes("/api/lyrics")) {
            return {
              ok: true,
              json: async () => ({
                duration: 180,
                hasWordTiming: true,
                synced: [{ t: 1, text: "Hi there", exactWords: true, words: [{ w: "Hi", t: 1 }, { w: "there", t: 1.5, spaceBefore: true }] }],
              }),
            };
          }
          return { ok: false };
        },
      }
    );
    assert.equal(upgraded.mode, "WORD");
    assert.equal(Cache.getCachedTrackLyrics({ id: "track:cache1" }).mode, "WORD");
  } finally {
    delete host.localStorage;
  }
});

test("LyricsView renders calibrator, gap banner, instrumental badge, and 3s manual scroll pause without Resume Sync pill", () => {
  const calHtml = LyricsView.calibratorControlsHTML(-150);
  assert.match(calHtml, /-150ms/);
  assert.match(calHtml, /data-ly-offset-step="-50"/);
  assert.match(calHtml, /data-ly-offset-step="50"/);

  const gapHtml = LyricsView.instrumentalGapBannerHTML({ isInstrumentalGap: true, kind: "intro", remainingMs: 4200 });
  assert.match(gapHtml, /Intro · 5s/);

  const instHtml = LyricsView.instrumentalTrackBadgeHTML("LRCLIB");
  assert.match(instHtml, /Instrumental Track/);
  assert.match(instHtml, /LRCLIB/);

  let pausedCount = 0;
  let appendedAnyChild = false;
  const fakeBox = {
    appendChild() { appendedAnyChild = true; },
    querySelector() { return null; },
  };
  assert.equal(LyricsView.isAutoScrollPaused(fakeBox), false);
  LyricsView.pauseAutoScrollForUser(fakeBox, () => {}, () => { pausedCount++; });
  assert.equal(LyricsView.isAutoScrollPaused(fakeBox), true);
  assert.equal(pausedCount, 1);
  assert.equal(appendedAnyChild, false);
  assert.equal("ensureResumeSyncPill" in LyricsView, false);
  LyricsView.clearManualScrollPause(fakeBox, false);
  assert.equal(LyricsView.isAutoScrollPaused(fakeBox), false);
});

test("fetchTrackLyricsWaterfall accepts 1A /api/lyrics WORD hit across MV-vs-studio duration gap while strict LRCLIB keeps 3s tolerance", async () => {
  const mvTrack = {
    id: "yt:voodoo_dur_test",
    title: "Voodoo (feat. 斯丹曼簇)",
    artist: "chisway",
    duration: 204,
  };
  const ast = await Providers.fetchTrackLyricsWaterfall(mvTrack, {
    skipCache: true,
    fetch: async (url) => {
      if (url.includes("/api/lyrics")) {
        return {
          ok: true,
          json: async () => ({
            duration: 191,
            hasWordTiming: true,
            source: "kugou-krc",
            synced: [
              {
                t: 4.89,
                text: "Ah ya ye",
                exactWords: true,
                words: [
                  { w: "Ah", t: 4.89, end: 5.2 },
                  { w: "ya", t: 5.2, end: 5.5, spaceBefore: true },
                  { w: "ye", t: 5.5, end: 6.0, spaceBefore: true },
                ],
              },
            ],
          }),
        };
      }
      return { ok: false };
    },
  });
  assert.equal(ast.mode, "WORD");
  assert.equal(ast.lines[0].words.length, 3);
  assert.equal(Matcher.isDurationWithinTolerance(191000, 204000), false);
});

test("Multi-word eLRC sub-tokens keep subsequent real tags on time and clamp [offset:] at 0ms", () => {
  const raw = [
    "[offset:+6000]",
    "[00:04.00]<00:04.00>I love you <00:05.80>always",
    "[00:10.00]<00:10.00>Next <00:10.60>line",
  ].join("\n");
  const ast = Parsers.parseEnhancedLrc(raw, { source: "lrclib" });
  assert.equal(ast.lines[0].startMs, 0);
  // Lookahead to next tag (00:05.80 - 6.00 = 0, clamped) preserves ordering and monotonic bounds
  for (let i = 1; i < ast.lines[0].words.length; i++) {
    assert.ok(ast.lines[0].words[i].startMs >= ast.lines[0].words[i - 1].startMs);
    assert.ok(ast.lines[0].words[i].endMs >= ast.lines[0].words[i].startMs);
  }

  const normalOffset = Parsers.parseEnhancedLrc(
    "[00:05.00]<00:05.00>I love <00:06.00>you <00:06.60>now\n[00:09.00]<00:09.00>Done <00:09.50>here",
    { source: "lrclib" }
  );
  const words = normalOffset.lines[0].words;
  assert.equal(words.length, 4);
  assert.equal(words[0].startMs, 5000);
  assert.ok(words[1].startMs > 5000 && words[1].startMs < 6000, "proportional sub-token stays inside parent span");
  assert.equal(words[1].endMs, 6000);
  assert.equal(words[2].startMs, 6000, "subsequent real word tag must NEVER be pushed late");
  assert.equal(words[3].startMs, 6600);
});

test("Waterfall rejects LyricsPlus DJ Mixed / Remix short clips and stale-duration caches", async () => {
  const longTrack = {
    id: "yt:badromance",
    title: "Bad Romance",
    artist: "Lady Gaga",
    album: "The Fame Monster",
    duration: 295,
  };
  let fellThroughToLrclib = false;
  const ast = await Providers.fetchTrackLyricsWaterfall(longTrack, {
    skipCache: true,
    fetch: async (url) => {
      if (url.includes("/api/lyrics")) return { ok: false };
      if (url.includes("lyricsplus")) {
        return {
          ok: true,
          json: async () => ({
            type: "Word",
            metadata: {
              title: "Bad Romance (Mixed)",
              artist: "Lady Gaga",
              album: "DJ Mix Session",
              duration: "1:36.897",
            },
            lyrics: [
              {
                time: 500,
                duration: 1200,
                text: "Ra ra",
                syllabus: [
                  { time: 500, duration: 500, text: "Ra " },
                  { time: 1000, duration: 700, text: "ra" },
                ],
              },
            ],
          }),
        };
      }
      if (url.includes("lrclib.net/api/get") && url.includes("duration=295")) {
        fellThroughToLrclib = true;
        return {
          ok: true,
          json: async () => ({
            trackName: "Bad Romance",
            artistName: "Lady Gaga",
            duration: 295,
            syncedLyrics: "[00:02.00]Oh oh oh oh oh\n[00:08.50]Caught in a bad romance",
          }),
        };
      }
      return { ok: false };
    },
  });
  assert.equal(fellThroughToLrclib, true);
  assert.equal(ast.mode, "LINE");
  assert.equal(ast.lines[0].startMs, 2000);
  assert.equal(Matcher.parseDurationStringSec("1:36.897"), 97);
});

test("Per-track sync offsets are isolated by song and stale-duration AST cache entries are rejected", () => {
  const store = new Map();
  host.localStorage = {
    get length() { return store.size; },
    key: (i) => Array.from(store.keys())[i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  try {
    Cache.setSyncOffsetMs(0);
    const trackA = { id: "yt:songA", title: "Fast Rap", artist: "Artist A", duration: 185 };
    const trackB = { id: "yt:songB", title: "Slow Ballad", artist: "Artist B", duration: 240 };

    assert.equal(Cache.stepTrackSyncOffsetMs(trackA, 250), 250);
    assert.equal(Cache.getTrackSyncOffsetMs(trackA), 250);
    assert.equal(Cache.getEffectiveUserOffsetMs(trackA), 250);
    assert.equal(Cache.getTrackSyncOffsetMs(trackB), 0);
    assert.equal(Cache.getEffectiveUserOffsetMs(trackB), 0);

    // Duration-stale AST cache eviction (> 6s mismatch)
    const ast200 = Types.createTrackLyrics({
      mode: "WORD",
      lines: [{ text: "Hello", startMs: 1000, endMs: 2500, words: [{ text: "Hello", startMs: 1000, endMs: 2500 }] }],
    });
    Cache.setCachedTrackLyrics({ ...trackA, duration: 200 }, ast200);
    assert.ok(Cache.getCachedTrackLyrics({ ...trackA, duration: 202 }), "within 6s returns cached AST");
    assert.equal(Cache.getCachedTrackLyrics({ ...trackA, duration: 245 }), null, ">6s shift rejects stale AST cache");

    const calHtml = LyricsView.calibratorControlsHTML(-250);
    assert.match(calHtml, /Show lyrics 50ms later/);
    assert.match(calHtml, /Show lyrics 50ms earlier/);
  } finally {
    delete host.localStorage;
  }
});

test("Adaptive playback clock freezes at 0ms on UNSTARTED/switching/mismatch, blends small drift, and snaps seeks", () => {
  const clock = SyncEngine.createAdaptivePlaybackClock();

  // Mid-song at 45s on Track A, then rapid switch to Track B (UNSTARTED = -1, switching = true)
  clock.sample({ trackKey: "trackA", rawMs: 45000, nowMs: 1000, playerState: 1, isPlaying: true, rate: 1, durationMs: 220000 });
  clock.anchor("trackB", 0, 1020, { playing: false, switching: true });
  assert.equal(
    clock.sample({ trackKey: "trackB", rawMs: 45000, nowMs: 1030, playerState: -1, isPlaying: true, isSwitching: true, rate: 1, durationMs: 228000 }),
    0,
    "must freeze at 0ms when switching tracks even if stale YouTube player still reports old time"
  );
  assert.equal(
    clock.sample({ trackKey: "trackB", rawMs: 45000, nowMs: 1050, playerState: 5, isPlaying: true, videoMismatch: true, rate: 1, durationMs: 228000 }),
    0,
    "must freeze at 0ms when videoMismatch is active"
  );

  // Genuine play starts at 0ms on Track B and advances smoothly without backward sawtooth
  assert.equal(
    clock.sample({ trackKey: "trackB", rawMs: 0, nowMs: 1100, playerState: 1, isPlaying: true, isSwitching: false, videoMismatch: false, rate: 1, durationMs: 228000 }),
    0
  );
  const t1 = clock.sample({ trackKey: "trackB", rawMs: 0, nowMs: 1200, playerState: 1, isPlaying: true, rate: 1, durationMs: 228000 });
  assert.ok(t1 >= 95 && t1 <= 105, "freewheels smoothly while YT raw tick stays stale");
  // Lookahead cap <= 360ms when YT tick lags
  const capped = clock.sample({ trackKey: "trackB", rawMs: 0, nowMs: 2000, playerState: 1, isPlaying: true, rate: 1, durationMs: 228000 });
  assert.ok(capped <= 365, "caps unconfirmed lookahead to ~360ms");

  // Micro jitter (-35ms backward raw jitter while estimated ~360ms) stays monotonic
  const monotonic = clock.sample({ trackKey: "trackB", rawMs: 325, nowMs: 2016, playerState: 1, isPlaying: true, rate: 1, durationMs: 228000 });
  assert.ok(monotonic >= capped, "blends sub-90ms jitter monotonically instead of snapping backward");

  // Manual seek (>450ms jump) snaps immediately
  const seeked = clock.sample({ trackKey: "trackB", rawMs: 30570, nowMs: 2100, playerState: 1, isPlaying: true, rate: 1, durationMs: 228000 });
  assert.equal(seeked, 30570, "snaps immediately on >450ms seek jump");
});

test("computeEffectiveMs subtracts outputLatencyMs & mvIntroOffsetMs, and Matcher rejects wrong-artist collisions + *VEVO suffix", () => {
  assert.equal(SyncEngine.getAutoAudioLatencyMs({ baseLatency: 0.04, outputLatency: 0.08 }), 120);
  assert.equal(SyncEngine.getAutoAudioLatencyMs({ baseLatency: 0.6, outputLatency: 0.4 }), 250);
  assert.equal(SyncEngine.getAutoAudioLatencyMs(null), 0);

  // Electric Feel: vocals start at 30.57s; at 30.50s + 120ms audio latency, vocal hasn't hit ear yet (30380ms < 30570ms)
  const eff = SyncEngine.computeEffectiveMs(30500, 0, 0, { outputLatencyMs: 120, mvIntroOffsetMs: 0 });
  assert.equal(eff, 30380);

  // MV with 8s spoken intro + studio lyrics (mvIntroOffsetMs = 8000) shifts lookup back cleanly
  assert.equal(SyncEngine.computeEffectiveMs(28000, 0, 0, { mvIntroOffsetMs: 8000 }), 20000);

  // VEVO channel suffix stripping
  const mgmtMeta = Matcher.cleanTrackMetadata({
    title: "MGMT - Electric Feel (Official HD Video)",
    artist: "MGMTVEVO",
    duration: 228,
  });
  assert.equal(mgmtMeta.artist, "MGMT");
  assert.equal(mgmtMeta.isMusicVideo, true);

  // Strict wrong-artist collision check: Tommy Richman vs Sparks the Rescue (different artist must be rejected!)
  const tommyMeta = Matcher.cleanTrackMetadata({
    title: "Tommy Richman - THOUGHT YOU WERE THE ONE (Official Music Video)",
    artist: "Tommy Richman",
    duration: 204,
  });
  assert.equal(tommyMeta.isMusicVideo, true);
  assert.equal(Matcher.isArtistMatch("Sparks the Rescue", "Tommy Richman").matched, false);
  const picked = Matcher.pickBestCandidate([
    { trackName: "Thought You Were the One", artistName: "Sparks the Rescue", duration: 205, syncedLyrics: "[00:16.18]Well this all sen in motion" },
    { trackName: "THOUGHT YOU WERE THE ONE", artistName: "Tommy Richman", duration: 178, syncedLyrics: "[00:26.29]I said I want a future with you" },
  ], tommyMeta);
  assert.ok(picked);
  assert.equal(picked.artistName, "Tommy Richman");

  // Version qualifier filtering: rejects MTV Unplugged unless requested
  const takeOnMeMeta = Matcher.cleanTrackMetadata({
    title: "a-ha - Take On Me (Official Video)",
    artist: "a-ha",
    duration: 225,
  });
  const takePick = Matcher.pickBestCandidate([
    { trackName: "Take On Me (MTV Unplugged)", artistName: "a-ha", duration: 225, syncedLyrics: "[00:05.00]Unplugged" },
    { trackName: "Take On Me", artistName: "a-ha", duration: 225, syncedLyrics: "[00:34.13]We're talking away" },
  ], takeOnMeMeta);
  assert.equal(takePick.trackName, "Take On Me");
});

test("MV intro offset is skipped when fetched lyrics already align with MV duration", async () => {
  const mvAlreadyAligned = await Providers.fetchTrackLyricsWaterfall(
    { id: "yt:4NRXx6U8ABQ", videoId: "4NRXx6U8ABQ", title: "The Weeknd - Blinding Lights (Official Video)", artist: "TheWeekndVEVO", duration: 263 },
    {
      skipCache: true,
      fetch: async (url) => {
        if (url.includes("/api/lyrics")) {
          return {
            ok: true,
            json: async () => ({
              duration: 263,
              hasWordTiming: true,
              mvIntroOffsetMs: 0,
              synced: [{ t: 35.99, text: "Yeah", exactWords: true, words: [{ w: "Yeah", t: 35.99, end: 37 }] }],
            }),
          };
        }
        return { ok: false };
      },
    }
  );
  assert.equal(mvAlreadyAligned.mode, "WORD");
  assert.equal(mvAlreadyAligned.mvIntroOffsetMs, 0);
  assert.equal(mvAlreadyAligned.lines[0].startMs, 35990);
});

test("Balanced TTML walker handles nested x-bg spans, ttm:agent, skips x-translation, and preserves trailing spaces", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="word">
  <body><div>
    <p begin="00:01.000" end="00:04.500" ttm:agent="v2">
      <span begin="00:01.000" end="00:01.500">Hold </span><span begin="00:01.500" end="00:02.000">on</span>
      <span ttm:role="x-bg"><span begin="00:02.100" end="00:02.600">(yeah </span><span begin="00:02.600" end="00:03.100">yeah)</span></span>
      <span ttm:role="x-translation" xml:lang="es">Espera</span>
      <span ttm:role="x-roman">ignored roman</span>
    </p>
  </div></body>
</tt>`;
  const ast = Parsers.parseTtmlLyrics(xml, { source: "lrcred" });
  assert.ok(ast);
  assert.equal(ast.mode, "WORD");
  assert.equal(ast.timingTier, "WORD");
  const sylAst = Parsers.parseTtmlLyrics(xml.replace('itunes:timing="word"', 'itunes:timing="syllable"'), { source: "lrcred" });
  assert.ok(sylAst);
  assert.equal(sylAst.timingTier, "SYLLABLE");
  const main = ast.lines.find((l) => !l.isBackground);
  const bg = ast.lines.find((l) => l.isBackground);
  assert.ok(main && bg);
  assert.equal(main.text, "Hold on");
  assert.equal(main.agent, "v2");
  assert.equal(main.words.map((w) => w.text).join(""), "Hold on");
  assert.equal(bg.text, "(yeah yeah)");
  assert.equal(bg.isBackground, true);
  assert.equal(bg.words.map((w) => w.text).join(""), "(yeah yeah)");
  assert.ok(!ast.plainText.includes("Espera"));
  assert.ok(!ast.plainText.includes("ignored roman"));
});

test("parseLyricsfileYaml decodes LRCLIB lyricsfile 1.0 with single-quote escaping and omitted end_ms", () => {
  const yaml = `version: '1.0'
metadata:
  title: Espresso
  duration_ms: 175000
lines:
- text: Now he's thinkin' 'bout me
  start_ms: 8800
  end_ms: 11778
  words:
  - text: 'Now '
    start_ms: 8800
  - text: 'he''s '
    start_ms: 9069
  - text: 'thinkin'' '
    start_ms: 9400
  - text: '''bout '
    start_ms: 9900
  - text: me
    start_ms: 10300
`;
  const ast = Parsers.parseLyricsfileYaml(yaml);
  assert.ok(ast);
  assert.equal(ast.mode, "WORD");
  assert.equal(ast.exactWords, true);
  assert.equal(ast.matchedDurationSec, 175);
  assert.equal(ast.lines.length, 1);
  assert.equal(ast.lines[0].text, "Now he's thinkin' 'bout me");
  assert.equal(ast.lines[0].words.length, 5);
  assert.equal(ast.lines[0].words[1].text, "he's ");
  assert.equal(ast.lines[0].words[1].startMs, 9069);
  assert.equal(ast.lines[0].words[1].endMs, 9400);
  assert.equal(ast.lines[0].words[4].endMs, 11778);
});

test("Health circuit breaker honors 402 long cooldown, ignores betterlyrics 401, obeys 429 Retry-After, and resets on 200", () => {
  Providers.resetCircuitBreaker();
  const before = Date.now();
  // 402 -> 6h cooldown
  Providers.recordProviderFailure("lrcred", 402, null, null);
  assert.equal(Providers.isProviderHealthy("lrcred", null), false);
  const s402 = Providers.getCircuitBreakerState().lrcred;
  assert.ok(s402.cooldownUntil - before >= 5 * 60 * 60 * 1000);

  // 401 on betterlyrics -> silent miss, NEVER trips breaker
  Providers.recordProviderFailure("betterlyrics", 401, null, null);
  assert.equal(Providers.isProviderHealthy("betterlyrics", null), true);

  // 429 with Retry-After: 120 -> ~120s cooldown
  Providers.recordProviderFailure("unison", 429, "120", null);
  assert.equal(Providers.isProviderHealthy("unison", null), false);
  const s429 = Providers.getCircuitBreakerState().unison;
  assert.ok(s429.cooldownUntil - before >= 110 * 1000 && s429.cooldownUntil - before <= 130 * 1000);

  // 200 success resets breaker
  Providers.recordProviderSuccess("lrcred", null);
  assert.equal(Providers.isProviderHealthy("lrcred", null), true);
  Providers.resetCircuitBreaker();
});

test("Remote /api/lyrics/config override disables dead hosts and swaps baseUrl dynamically", () => {
  try {
    Providers.applyRemoteConfig({
      disabledIds: ["lyricsovh"],
      overrides: { lrcred: { baseUrl: "https://mirror.lrc.red" } },
      providers: [],
    });
    const reg = Providers.getEffectiveRegistry(null);
    const ovh = reg.find((p) => p.id === "lyricsovh");
    const lrcRed = reg.find((p) => p.id === "lrcred");
    assert.equal(ovh.enabled, false);
    assert.equal(lrcRed.baseUrl, "https://mirror.lrc.red");
  } finally {
    Providers.applyRemoteConfig({ disabledIds: [], overrides: {}, providers: [] });
  }
});

test("Non-poisoning cache upgrades pre-v4 LINE entry immediately while locking genuine v4 WORD", () => {
  const preV4Line = {
    mode: "LINE",
    exactWords: false,
    engineVer: 3,
    upgradedCheckedAt: Date.now(),
    lines: [{ text: "Line", startMs: 1000, endMs: 3000, words: null }],
  };
  assert.equal(Cache.shouldAttemptWordUpgrade(preV4Line), true);

  const freshV4Line = {
    mode: "LINE",
    exactWords: false,
    engineVer: 4,
    upgradedCheckedAt: Date.now(),
    lines: [{ text: "Line", startMs: 1000, endMs: 3000, words: null }],
  };
  assert.equal(Cache.shouldAttemptWordUpgrade(freshV4Line), false);
  assert.equal(Cache.shouldAttemptWordUpgrade(freshV4Line, Date.now() + 25 * 60 * 60 * 1000), true);

  const genuineV4Word = {
    mode: "WORD",
    exactWords: true,
    engineVer: 4,
    upgradedCheckedAt: Date.now(),
    lines: [{ text: "Hi", startMs: 1000, endMs: 2000, words: [{ text: "Hi", startMs: 1000, endMs: 2000 }] }],
  };
  assert.equal(Cache.shouldAttemptWordUpgrade(genuineV4Word, Date.now() + 10 * 24 * 60 * 60 * 1000), false);
});

test("ISRC bridge retries Deezer using iTunes romanized title for non-Latin Hindi queries", async () => {
  const seen = [];
  const meta = Matcher.cleanTrackMetadata({ id: "yt:hindi1", title: "तुम ही हो", artist: "Arijit Singh", duration: 262 });
  const res = await Providers.bridgeTrackIsrc(meta, Matcher, async (url) => {
    seen.push(url);
    if (url.includes("itunes.apple.com")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{ trackName: "Tum Hi Ho", artistName: "Arijit Singh", collectionName: "Aashiqui 2", trackTimeMillis: 262000 }],
        }),
      };
    }
    if (url.includes("api.deezer.com/search")) {
      if (decodeURIComponent(url).includes("Tum Hi Ho")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 999, title: "Tum Hi Ho", artist: { name: "Arijit Singh" }, album: { title: "Aashiqui 2" }, duration: 262 }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }
    if (url.includes("api.deezer.com/track/999")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 999, isrc: "INT101300412", title: "Tum Hi Ho", artist: { name: "Arijit Singh" }, album: { title: "Aashiqui 2" }, duration: 262 }),
      };
    }
    return { ok: false, status: 404 };
  });
  assert.ok(res);
  assert.equal(res.isrc, "INT101300412");
  assert.ok(seen.some((u) => decodeURIComponent(u).includes("Tum Hi Ho")));
});

test("LyricsView renders compliant clickable attribution for lrc.red/Unison and detects RTL Arabic & Indic scripts", () => {
  const lrcRedHtml = LyricsView.providerAttributionHTML({
    mode: "WORD",
    timingTier: "SYLLABLE",
    _providerSource: "lrcred",
    _sourceUrl: "https://lrc.red/s/USUM72403305.ttml",
    _hasExactWordTiming: true,
  });
  assert.match(lrcRedHtml, /https:\/\/lrc\.red\/s\/USUM72403305\.ttml/);
  assert.match(lrcRedHtml, />lrc\.red<\/a>/);
  assert.match(lrcRedHtml, /data-lyrics-refresh="1"/);

  const unisonHtml = LyricsView.providerAttributionHTML({
    mode: "WORD",
    _providerSource: "unison",
    _sourceUrl: "https://unison.betterlyrics.org",
    _submitterName: "CommunityEditor",
    _hasExactWordTiming: true,
  });
  assert.match(unisonHtml, /Unison/);
  assert.match(unisonHtml, /CommunityEditor/);

  const xssHtml = LyricsView.providerAttributionHTML({
    mode: "WORD",
    _providerSource: "unison",
    _sourceUrl: "javascript:alert(1)",
  });
  assert.ok(!xssHtml.includes("javascript:"));

  const ar = LyricsView.getLineScriptAttrs("يا حبيبي");
  assert.equal(ar.isRtl, true);
  assert.equal(ar.isComplex, true);
  assert.equal(ar.dirAttr, ' dir="rtl"');

  const hi = LyricsView.getLineScriptAttrs("तुम ही हो");
  assert.equal(hi.isRtl, false);
  assert.equal(hi.isComplex, true);
  assert.match(hi.cls, /is-complex-script/);
});


