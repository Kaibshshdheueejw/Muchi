import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const coreSource = fs.readFileSync(path.resolve("public/muchi-core.js"), "utf8");
const host = {};
new Function("globalThis", "self", "module", coreSource)(host, host, undefined);
const {
  parseTrackArtists,
  shouldMarqueeTrackTitle,
  detectWebPlatform,
  classifyKeyboardShortcut,
  shouldBlurPointerFocusedElement,
  computeLikeAccentForTrack,
  buildCatalogIdentityQueries,
  pickBestCatalogIdentityMatch,
  parseElrcLineWords,
  tokenizeLineForWordTiming,
  buildInterpolatedLineWords,
  synthesizeSyncedLyricsCore,
  enrichSyncedLyricsWordTimings,
  getWordTimingProgressAt,
} = host.MuchiCore;

test("parseTrackArtists handles collaborations, features in title, and compound band names", () => {
  assert.deepEqual(parseTrackArtists("Lady Gaga, Bruno Mars", "Die With A Smile"), [
    { name: "Lady Gaga", role: "Primary" },
    { name: "Bruno Mars", role: "Primary" },
  ]);

  assert.deepEqual(
    parseTrackArtists("The Weeknd, JENNIE & Lily-Rose Depp", "One Of The Girls"),
    [
      { name: "The Weeknd", role: "Primary" },
      { name: "JENNIE", role: "Primary" },
      { name: "Lily-Rose Depp", role: "Primary" },
    ]
  );

  assert.deepEqual(parseTrackArtists("Gracie Abrams", "us. (feat. Taylor Swift)"), [
    { name: "Gracie Abrams", role: "Primary" },
    { name: "Taylor Swift", role: "Featured" },
  ]);

  assert.deepEqual(parseTrackArtists("Tyler, The Creator", "See You Again (feat. Kali Uchis)"), [
    { name: "Tyler, The Creator", role: "Primary" },
    { name: "Kali Uchis", role: "Featured" },
  ]);

  assert.deepEqual(parseTrackArtists("Florence + The Machine", "Dog Days Are Over"), [
    { name: "Florence + The Machine", role: "Primary" },
  ]);

  assert.deepEqual(parseTrackArtists("AC/DC", "Back In Black"), [
    { name: "AC/DC", role: "Primary" },
  ]);

  assert.deepEqual(parseTrackArtists("Bad Bunny x Chencho Corleone", "Me Porto Bonito"), [
    { name: "Bad Bunny", role: "Primary" },
    { name: "Chencho Corleone", role: "Primary" },
  ]);

  // Deduplicates artist appearing in both primary field and feat. title
  assert.deepEqual(
    parseTrackArtists("Post Malone, Morgan Wallen", "I Had Some Help (feat. Morgan Wallen)"),
    [
      { name: "Post Malone", role: "Primary" },
      { name: "Morgan Wallen", role: "Primary" },
    ]
  );

  // Does not split single artist with capital X in name
  assert.deepEqual(parseTrackArtists("Lil Nas X", "MONTERO"), [
    { name: "Lil Nas X", role: "Primary" },
  ]);
});

test("shouldMarqueeTrackTitle uses pixel overflow when measured and length fallback when headless", () => {
  assert.equal(
    shouldMarqueeTrackTitle({
      title: "Santa Doesn't Know You Like I Do",
      active: true,
      textWidth: 205,
      containerWidth: 250,
    }),
    false
  );

  assert.equal(
    shouldMarqueeTrackTitle({
      title: "Santa Doesn't Know You Like I Do",
      active: true,
      textWidth: 205,
      containerWidth: 165,
    }),
    true
  );

  // Within 2px tolerance should stay static
  assert.equal(
    shouldMarqueeTrackTitle({
      title: "Short Enough",
      active: true,
      textWidth: 121,
      containerWidth: 120,
    }),
    false
  );

  // Inactive player never marquees
  assert.equal(
    shouldMarqueeTrackTitle({
      title: "A Very Very Long Track Name That Exceeds Limit",
      active: false,
      textWidth: 400,
      containerWidth: 140,
    }),
    false
  );

  // Headless / zero containerWidth fallback
  assert.equal(
    shouldMarqueeTrackTitle({
      title: "All Too Well (10 Minute Version)",
      active: true,
      textWidth: 0,
      containerWidth: 0,
      fallbackMaxLen: 24,
    }),
    true
  );
  assert.equal(
    shouldMarqueeTrackTitle({
      title: "Starboy",
      active: true,
      textWidth: 0,
      containerWidth: 0,
      fallbackMaxLen: 24,
    }),
    false
  );
});

test("detectWebPlatform keeps shrunk PC browsers in desktop mode and mobile touch browsers in mobile mode", () => {
  // Opera GX / Chrome on Windows shrunk to 650px width
  assert.equal(
    detectWebPlatform({
      hasCoarsePointer: false,
      anyCoarsePointer: false,
      hasHover: true,
      maxTouchPoints: 0,
      viewportWidth: 650,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 OPR/112.0.0.0",
    }),
    "desktop"
  );

  // MacBook Safari shrunk to 520px
  assert.equal(
    detectWebPlatform({
      hasCoarsePointer: false,
      anyCoarsePointer: false,
      hasHover: true,
      maxTouchPoints: 0,
      viewportWidth: 520,
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15",
    }),
    "desktop"
  );

  // Touchscreen Windows laptop with mouse/trackpad primary pointer
  assert.equal(
    detectWebPlatform({
      hasCoarsePointer: false,
      anyCoarsePointer: true,
      hasHover: true,
      maxTouchPoints: 10,
      viewportWidth: 600,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0",
    }),
    "desktop"
  );

  // Real iPhone / Android mobile browser
  assert.equal(
    detectWebPlatform({
      hasCoarsePointer: true,
      anyCoarsePointer: true,
      hasHover: false,
      maxTouchPoints: 5,
      viewportWidth: 390,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    }),
    "mobile"
  );

  assert.equal(
    detectWebPlatform({
      hasCoarsePointer: true,
      anyCoarsePointer: true,
      hasHover: false,
      maxTouchPoints: 5,
      viewportWidth: 412,
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36",
    }),
    "mobile"
  );
});

test("classifyKeyboardShortcut routes Spotify-style desktop shortcuts, media keys, and guards editable targets", () => {
  const baseCtx = {
    isNativeApp: false,
    isEditable: false,
    isFormControl: false,
    isSliderOrResizer: false,
    isModalOpen: false,
    searchKeyboardActive: false,
  };

  assert.deepEqual(classifyKeyboardShortcut({ code: "Space", key: " " }, baseCtx), {
    action: "togglePlay",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "ArrowRight" }, baseCtx), {
    action: "nextTrack",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "ArrowLeft" }, baseCtx), {
    action: "prevTrack",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "ArrowRight", shiftKey: true }, baseCtx), {
    action: "seekRelative",
    delta: 10,
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "ArrowLeft", shiftKey: true }, baseCtx), {
    action: "seekRelative",
    delta: -10,
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ code: "KeyM", key: "m" }, baseCtx), {
    action: "toggleMute",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ code: "KeyM", key: "M" }, baseCtx), {
    action: "toggleMute",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "?" }, baseCtx), {
    action: "openShortcutsHelp",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "/" }, baseCtx), {
    action: "focusSearch",
    preventDefault: true,
  });

  // Hardware / Bluetooth headset media keys
  assert.deepEqual(classifyKeyboardShortcut({ key: "MediaPlayPause" }, baseCtx), {
    action: "togglePlay",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "MediaTrackNext" }, baseCtx), {
    action: "nextTrack",
    preventDefault: true,
  });
  assert.deepEqual(classifyKeyboardShortcut({ key: "MediaTrackPrevious" }, baseCtx), {
    action: "prevTrack",
    preventDefault: true,
  });

  // Ignored while typing in input or searching
  assert.equal(
    classifyKeyboardShortcut({ code: "Space", key: " " }, { ...baseCtx, isEditable: true }),
    null
  );
  assert.equal(
    classifyKeyboardShortcut({ key: "ArrowRight" }, { ...baseCtx, isEditable: true }),
    null
  );
  assert.equal(
    classifyKeyboardShortcut({ code: "KeyM", key: "m" }, { ...baseCtx, searchKeyboardActive: true }),
    null
  );
  // Arrow keys ignored on range sliders & rail resizers
  assert.equal(
    classifyKeyboardShortcut({ key: "ArrowRight" }, { ...baseCtx, isSliderOrResizer: true }),
    null
  );
  // Ignored on Native mobile shell
  assert.equal(
    classifyKeyboardShortcut({ code: "Space", key: " " }, { ...baseCtx, isNativeApp: true }),
    null
  );
  // Ignored when Ctrl/Meta modifiers held (browser shortcuts like Cmd+M or Ctrl+Space)
  assert.equal(
    classifyKeyboardShortcut({ code: "KeyM", key: "m", ctrlKey: true }, baseCtx),
    null
  );
});

test("computeLikeAccentForTrack extracts vibrant cover hues and clamps dark/light contrast", () => {
  // Saturated red/coral cover in dark mode
  const warmDark = computeLikeAccentForTrack({ rgb: [220, 45, 65], hue: 120, isLight: false });
  assert.ok(warmDark.hue >= 340 || warmDark.hue <= 10, `expected red hue, got ${warmDark.hue}`);
  assert.match(warmDark.color, /^hsl\(\d+ \d+% \d+%\)$/);
  assert.match(warmDark.glow, /^hsl\(\d+ \d+% \d+% \/ 0\.\d+\)$/);
  const darkLightness = Number(warmDark.color.match(/(\d+)%\)$/)[1]);
  assert.ok(darkLightness >= 60 && darkLightness <= 74, `dark mode lightness ${darkLightness} should be bright enough`);

  // Saturated cyan/blue cover in light mode clamps darker for crisp contrast
  const coolLight = computeLikeAccentForTrack({ rgb: [30, 190, 235], hue: 20, isLight: true });
  assert.ok(coolLight.hue >= 185 && coolLight.hue <= 205, `expected cyan hue, got ${coolLight.hue}`);
  const lightLightness = Number(coolLight.color.match(/(\d+)%\)$/)[1]);
  assert.ok(lightLightness >= 36 && lightLightness <= 48, `light mode lightness ${lightLightness} should stay rich on light surfaces`);

  // Distinct tracks produce distinct hues and CSS colors
  const trackA = computeLikeAccentForTrack({ rgb: [240, 80, 90], hue: 0, isLight: false });
  const trackB = computeLikeAccentForTrack({ rgb: [60, 120, 240], hue: 220, isLight: false });
  assert.notEqual(trackA.color, trackB.color);
  assert.notEqual(trackA.hue, trackB.hue);

  // Near-grayscale cover falls back to deterministic track hue instead of washed-out grey
  const grayCover = computeLikeAccentForTrack({ rgb: [122, 124, 125], hue: 268, isLight: false });
  assert.equal(grayCover.hue, 268);
  assert.equal(grayCover.color, "hsl(268 80% 68%)");

  // Missing RGB uses fallback hue cleanly
  const noRgb = computeLikeAccentForTrack({ rgb: null, hue: 145, isLight: false });
  assert.equal(noRgb.hue, 145);
  assert.equal(noRgb.color, "hsl(145 80% 68%)");
});

test("buildCatalogIdentityQueries and pickBestCatalogIdentityMatch repair noisy metadata without returning preview URLs", () => {
  const noisy = {
    title: "The Weeknd - Blinding Lights (Official Video) [4K] #pop",
    artist: "TheWeekndVEVO",
    duration: 200,
  };
  const queries = buildCatalogIdentityQueries(noisy);
  assert.ok(queries.length >= 2);
  assert.equal(queries.some((q) => /blinding lights/i.test(q) && /weeknd/i.test(q)), true);

  const candidates = [
    {
      id: "deezer:991",
      source: "deezer",
      title: "Blinding Lights (Acoustic Karaoke)",
      artist: "Karaoke Stars",
      duration: 198,
      previewUrl: "https://cdns-preview.dzcdn.net/stream/bad.mp3",
    },
    {
      id: "deezer:824803792",
      source: "deezer",
      title: "Blinding Lights",
      artist: "The Weeknd",
      album: "After Hours",
      duration: 200,
      isrc: "USUG11904206",
      previewUrl: "https://cdns-preview.dzcdn.net/stream/preview.mp3",
    },
    {
      id: "itunes:1499378116",
      source: "itunes",
      title: "Different Song",
      artist: "Other Artist",
      duration: 210,
      previewUrl: "https://audio-ssl.itunes.apple.com/preview.m4a",
    },
  ];
  const matched = pickBestCatalogIdentityMatch(candidates, noisy);
  assert.ok(matched);
  assert.equal(matched.title, "Blinding Lights");
  assert.equal(matched.artist, "The Weeknd");
  assert.equal(matched.isrc, "USUG11904206");
  assert.equal("previewUrl" in matched, false, "Must never expose 30s previewUrl");

  // Unknown singer ("YouTube" generic uploader): learns true artist when title + duration match cleanly
  const unknownSinger = {
    title: "Midnight City (Official Audio)",
    artist: "YouTube",
    duration: 243,
  };
  const identified = pickBestCatalogIdentityMatch(
    [
      {
        id: "itunes:444",
        source: "itunes",
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        duration: 243,
        previewUrl: "https://audio-ssl.itunes.apple.com/m83.m4a",
      },
    ],
    unknownSinger
  );
  assert.ok(identified);
  assert.equal(identified.artist, "M83");
  assert.equal(identified.title, "Midnight City");

  // Unrelated candidate must be strictly rejected rather than swapping to a wrong song
  const wrongMatch = pickBestCatalogIdentityMatch(
    [
      {
        id: "itunes:777",
        source: "itunes",
        title: "Completely Unrelated Track",
        artist: "Random Singer",
        duration: 200,
      },
    ],
    noisy
  );
  assert.equal(wrongMatch, null);
});

test("parseElrcLineWords preserves Enhanced LRC word timestamps cleanly and falls back on plain lines", () => {
  const elrc = parseElrcLineWords("<00:12.40>Yeah <00:12.90>I've <00:13.30>been <00:13.85>tryna <00:14.40>call", 12.4, 0);
  assert.equal(elrc.hasExactWordTiming, true);
  assert.equal(elrc.text, "Yeah I've been tryna call");
  assert.equal(elrc.words.length, 5);
  assert.deepEqual(elrc.words.map((w) => w.w), ["Yeah", "I've", "been", "tryna", "call"]);
  assert.equal(elrc.words[0].t, 12.4);
  assert.equal(elrc.words[1].t, 12.9);
  assert.equal(elrc.words[1].spaceBefore, true);
  assert.ok(elrc.words[4].end > elrc.words[4].t);

  // Syllable-joined ELRC without spaces keeps spaceBefore=false between syllables
  const syllables = parseElrcLineWords("<00:20.00>To<00:20.30>ge<00:20.60>ther <00:21.00>now", 20, 0);
  assert.equal(syllables.hasExactWordTiming, true);
  assert.equal(syllables.text, "Together now");
  assert.equal(syllables.words[0].spaceBefore, false);
  assert.equal(syllables.words[1].spaceBefore, false);
  assert.equal(syllables.words[2].spaceBefore, false);
  assert.equal(syllables.words[3].spaceBefore, true);

  // Out-of-order / negative offset guard
  const offset = parseElrcLineWords("<00:01.00>Hello <00:00.80>world", 0.5, 0.5);
  assert.equal(offset.hasExactWordTiming, true);
  assert.ok(offset.words[0].t >= 0);
  assert.ok(offset.words[1].t >= offset.words[0].t);

  // Line with <2 word tags degrades safely without inventing fake exactness
  const singleTag = parseElrcLineWords("<00:10.00>Just one tag", 10, 0);
  assert.equal(singleTag.hasExactWordTiming, false);
  assert.equal(singleTag.words, null);
  assert.equal(singleTag.text, "Just one tag");
});

test("buildInterpolatedLineWords & enrichSyncedLyricsWordTimings keep real timing and never fake synthesized lyrics", () => {
  const words = buildInterpolatedLineWords("Oh, I've been waiting; tonight!", 10.0, 14.0);
  assert.equal(words.length, 5);
  assert.equal(words[0].t, 10);
  for (let i = 0; i < words.length; i++) {
    assert.ok(words[i].end > words[i].t, `word ${i} must have positive span`);
    if (i > 0) {
      assert.ok(words[i].t >= words[i - 1].end - 0.001, `word ${i} must be monotonic`);
    }
  }
  assert.ok(words[words.length - 1].end <= 14.0, "interpolated span must never overlap next line");

  // Long instrumental gap caps vocal duration cleanly instead of stretching 20s across 2 words
  const gapped = buildInterpolatedLineWords("Short line", 10.0, 35.0);
  assert.ok(gapped[gapped.length - 1].end < 18.0);

  // Enrichment skips synthesized fallback lyrics
  const synthRows = [
    { t: 5, text: "First synthesized line" },
    { t: 9, text: "Second synthesized line" },
  ];
  const untouched = enrichSyncedLyricsWordTimings(synthRows, { synthesized: true });
  assert.equal(Boolean(untouched[0].words), false);

  // Enrichment preserves ELRC exactWords while interpolating sibling standard rows
  const mixedRows = [
    {
      t: 10,
      text: "Yeah I've been",
      exactWords: true,
      words: [
        { w: "Yeah", t: 10.0, end: 10.5, spaceBefore: false },
        { w: "I've", t: 10.5, end: 11.1, spaceBefore: true },
        { w: "been", t: 11.1, end: 13.5, spaceBefore: true }, // overlaps next line at 12.0
      ],
    },
    { t: 12, text: "All on my own" },
  ];
  const enriched = enrichSyncedLyricsWordTimings(mixedRows, { synthesized: false });
  assert.equal(enriched[0].exactWords, true);
  assert.ok(enriched[0].words[2].end <= 12.0, "ELRC tail clamped against next line start");
  assert.equal(enriched[1].exactWords, false);
  assert.equal(enriched[1].words.length, 4);
  assert.equal(enriched[1].t, 12);
  assert.equal(enriched[1].text, "All on my own");
});

test("getWordTimingProgressAt tracks pre-start, mid-word progress, inter-word pause, and completion", () => {
  const words = [
    { w: "One", t: 10.0, end: 10.5 },
    { w: "two", t: 11.0, end: 12.0 },
    { w: "three", t: 12.0, end: 13.0 },
  ];
  assert.deepEqual(getWordTimingProgressAt(words, 9.8), { wordIdx: -1, progress: 0, allDone: false });
  assert.deepEqual(getWordTimingProgressAt(words, 10.25), { wordIdx: 0, progress: 0.5, allDone: false });
  // Inter-word breath between 10.5 and 11.0 holds word 0 as done
  assert.deepEqual(getWordTimingProgressAt(words, 10.7), { wordIdx: 0, progress: 1, allDone: false });
  assert.deepEqual(getWordTimingProgressAt(words, 11.5), { wordIdx: 1, progress: 0.5, allDone: false });
  assert.deepEqual(getWordTimingProgressAt(words, 13.4), { wordIdx: 2, progress: 1, allDone: true });
});

test("tokenizeLineForWordTiming & buildInterpolatedLineWords handle bilingual CJK/Latin lines accurately", () => {
  const mixed = tokenizeLineForWordTiming("Voodoo 魔咒 falls 下来, tonight");
  assert.deepEqual(
    mixed.map((x) => ({ w: x.w, spaceBefore: x.spaceBefore })),
    [
      { w: "Voodoo", spaceBefore: false },
      { w: "魔", spaceBefore: true },
      { w: "咒", spaceBefore: false },
      { w: "falls", spaceBefore: true },
      { w: "下", spaceBefore: true },
      { w: "来,", spaceBefore: false },
      { w: "tonight", spaceBefore: true },
    ]
  );

  const timed = buildInterpolatedLineWords("Voodoo 魔咒, tonight.", 20.0, 24.5);
  assert.equal(timed.length, 4);
  assert.equal(timed[0].t, 20.0);
  assert.ok(timed[3].end <= 24.5);
  for (let i = 1; i < timed.length; i++) {
    assert.ok(timed[i].t >= timed[i - 1].end - 0.001, `word ${i} starts after prior end`);
  }

  const synthWithOnset = synthesizeSyncedLyricsCore("Voodoo shadows\n迷雾散开\n\nChorus line", 191, 14.6);
  assert.equal(synthWithOnset.length, 3);
  assert.equal(synthWithOnset[0].t, 14.6, "vocalStartSec anchors first sung line");
  assert.ok(synthWithOnset[1].t > synthWithOnset[0].t);
  assert.ok(synthWithOnset[2].t > synthWithOnset[1].t && synthWithOnset[2].t < 191);

  const synthDefault = synthesizeSyncedLyricsCore("Line one\nLine two", 180, 120);
  assert.ok(synthDefault[0].t < 10, "out-of-range vocalStartSec (>38% dur) safely falls back to intro pad");
});

test("buildInterpolatedLineWords keeps slow ballad phrasing while clamping huge instrumental gaps", () => {
  // Slow ballad line (5.2s span across 5 words) keeps natural held duration close to endSec
  const ballad = buildInterpolatedLineWords("Hold me close right now", 10.0, 15.2);
  assert.equal(ballad.length, 5);
  assert.ok(ballad[ballad.length - 1].end >= 14.5, "slow ballad holds naturally through the bar");
  assert.ok(ballad[ballad.length - 1].end <= 15.2, "never overlaps next line");

  // Fast rapid rap line before long 25s instrumental solo stops inside the vocal phrase
  const interlude = buildInterpolatedLineWords("Two words", 10.0, 35.0);
  assert.ok(interlude[interlude.length - 1].end <= 13.5, "2-word phrase finishes well before 25s solo");
});

test("shouldBlurPointerFocusedElement blurs non-editable buttons/cards after pointer clicks while preserving inputs & sliders", () => {
  // Buttons, links, song cards, tabs, menu items should release pointer focus so keyboard shortcuts never highlight them
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "BUTTON" }), true);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "A" }), true);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "DIV", role: "button" }), true);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "DIV", tabIndex: 0 }), true);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "INPUT", type: "button" }), true);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "INPUT", type: "submit" }), true);

  // Editable text fields, sliders, checkboxes, selects, and body must NEVER be blurred by pointer guard
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "INPUT", type: "text" }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "INPUT", type: "search" }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "INPUT", type: "range" }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "INPUT", type: "checkbox" }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "TEXTAREA" }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "SELECT" }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "DIV", isContentEditable: true }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "DIV", role: "slider", tabIndex: 0 }), false);
  assert.equal(shouldBlurPointerFocusedElement({ tagName: "BODY" }), false);
  assert.equal(shouldBlurPointerFocusedElement(null), false);
});
