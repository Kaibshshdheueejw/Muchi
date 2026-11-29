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
  computeLikeAccentForTrack,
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
