import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadAppRuntime(filePath, platform = "android") {
  const code = readFileSync(filePath, "utf8");
  const makeEl = (id = "") => ({
    id,
    style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ""; } },
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {},
    getAttribute() { return ""; },
    removeAttribute() {},
    appendChild() {},
    append() {},
    prepend() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 40 }; },
    getContext() {
      return {
        clearRect() {}, fillRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
        moveTo() {}, lineTo() {}, closePath() {}, createLinearGradient() { return { addColorStop() {} }; },
        scale() {}, save() {}, restore() {}, translate() {},
      };
    },
    play() { return Promise.resolve(); },
    pause() {},
    load() {},
    innerHTML: "",
    textContent: "",
    value: "",
    paused: true,
    currentTime: 0,
    duration: 213,
    volume: 1,
    playbackRate: 1,
    src: "",
  });
  const elements = new Map();
  const storage = new Map([["aura.onboarded", "1"]]);
  const bridgeCalls = [];
  const bridge = {
    addListener() { return Promise.resolve({ remove: () => {} }); },
    async play(o) { bridgeCalls.push({ m: "play", ...o }); },
    async preload(o) { bridgeCalls.push({ m: "preload", ...o }); },
    async setNextTrack(o) { bridgeCalls.push({ m: "setNextTrack", ...o }); },
    async setQueue(o) { bridgeCalls.push({ m: "setQueue", ...o }); },
    async updateQueuePrefs(o) { bridgeCalls.push({ m: "updateQueuePrefs", ...o }); },
    async getPlaybackSnapshot() { return { active: false, playing: false, index: -1, queue: [] }; },
    async syncSession() {},
    async setAudioPrefs() {},
  };

  const instrumented = code.replace(
    "  loadHome();\n  loadTasteRecommendations();",
    "  window.__unitTestApi = { state, serializeTrackForNative, trackFromNativeSnapshot, applyNativeStateSnapshot, getNp: () => ({ npActive, npPlaying, npPos, npDur, nativeAppliedStateVersion }) };\n"
  );

  const doc = {
    hidden: false,
    visibilityState: "visible",
    body: makeEl("body"),
    head: makeEl("head"),
    documentElement: makeEl("html"),
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    createElement: (tag) => makeEl(tag),
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };

  const sandbox = {
    window: null,
    self: null,
    globalThis: null,
    performance: { now: () => Date.now() },
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: {
      onLine: true,
      userAgent: platform === "ios" ? "iPhone CapacitorApp" : "Android CapacitorApp",
      mediaSession: { metadata: null, playbackState: "none", setActionHandler() {}, setPositionState() {} },
      wakeLock: { request: async () => ({ release: async () => {} }) },
    },
    location: { origin: "capacitor://localhost", href: "capacitor://localhost/", protocol: "capacitor:", host: "localhost", pathname: "/", search: "", hash: "" },
    history: { pushState() {}, replaceState() {} },
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => platform,
      Plugins: { MuchiAudio: bridge },
    },
    MediaMetadata: class { constructor(init) { Object.assign(this, init); } },
    Audio: function () { return makeEl("audio"); },
    Image: function () { return makeEl("img"); },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    AbortController,
    AbortSignal,
    URL,
    URLSearchParams,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    Event: class { constructor(type) { this.type = type; } },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, tracks: [], results: [] }), text: async () => "{}" }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms || 0, 20)); t.unref(); return t; },
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    console,
    Math,
    Date,
    JSON,
    Promise,
    Set,
    Map,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    TypeError,
    Uint8Array,
    Int32Array,
    Float32Array,
    ArrayBuffer,
    DataView,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    btoa: (s) => Buffer.from(String(s), "binary").toString("base64"),
    atob: (s) => Buffer.from(String(s), "base64").toString("binary"),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    scrollTo() {},
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 2,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(instrumented, sandbox);
  return sandbox.__unitTestApi;
}

test("Library sort chip (#libSortChipBtn) and Pin folder button (#libPinManageBtn) are removed while grid, sort, import, and context/long-press pin controls remain across all targets", () => {
  const targets = [
    "public/app.js",
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
    "android/app/src/main/assets/public/app.js",
    "ios/App/App/public/app.js",
  ];
  for (const file of targets) {
    const src = readFileSync(file, "utf8");
    assert.equal(src.includes("libSortChipBtn"), false, `${file} should not include libSortChipBtn`);
    assert.equal(src.includes("libPinManageBtn"), false, `${file} should not include libPinManageBtn`);
    assert.equal(src.includes("const sortLabel ="), false, `${file} should not include unused sortLabel`);
    assert.equal(src.includes("like Spotify"), false, `${file} should not include 'like Spotify' tooltip`);
    assert.equal(src.includes("Squares view (Spotify style)"), false, `${file} should not include 'Squares view (Spotify style)' toast`);
    assert.equal(src.includes('id="libSortBtn"'), true, `${file} must keep #libSortBtn`);
    assert.equal(src.includes('id="libImportSpotifyBtn"'), true, `${file} must keep #libImportSpotifyBtn`);
    assert.equal(src.includes('id="libGridToggle"'), true, `${file} must keep #libGridToggle`);
    assert.equal(src.includes('data-pin-id='), true, `${file} must attach data-pin-id for folder pinning`);
    assert.equal(src.includes('openPinFolderActionModal'), true, `${file} must wire openPinFolderActionModal for long-press pinning`);
    assert.equal(src.includes('Array.isArray(state.downloads) && state.downloads.length > 0'), true, `${file} must hide empty Downloads folder until a song is downloaded`);
  }
  const webJs = readFileSync("public/app.js", "utf8");
  assert.equal(webJs.includes("openLibFolderContextMenu"), true, "Web must open context menu on right-click");
});

test("serializeTrackForNative & trackFromNativeSnapshot preserve metadata, cap candidates, and filter blob/preview URLs", () => {
  for (const [file, plat] of [
    ["public/app.js", "android"],
    ["native-shell/android/public/app.js", "android"],
    ["native-shell/ios/public/app.js", "ios"],
  ]) {
    const api = loadAppRuntime(file, plat);

    const serialized = api.serializeTrackForNative({
      id: "yt:abc123def45",
      title: "Midnight City",
      artist: "M83",
      videoId: "abc123def45",
      _ytCandidates: ["v1", "v2", "v3", "v4", "v5", "v6", "v7"],
      isrc: "FRZ111100024",
      source: "youtube",
      streamUrl: "blob:https://localhost/1234",
      url: "blob:https://localhost/1234",
      duration: 244,
    });
    assert.equal(serialized.candidates, "v1,v2,v3,v4,v5");
    assert.equal(serialized.isrc, "FRZ111100024");
    assert.equal(serialized.duration, 244);
    assert.equal(serialized.durationMs, 244000);
    assert.equal(serialized.url, "");

    const audius = api.serializeTrackForNative({
      id: "au:999",
      title: "Dreamer",
      artist: "Solo",
      source: "audius",
      trackId: "999",
      duration: 180,
    });
    assert.match(audius.url, /discoveryprovider\.audius\.co\/v1\/tracks\/999\/stream/);

    const rebuilt = api.trackFromNativeSnapshot({
      title: "Starboy",
      artist: "The Weeknd",
      videoId: "34Na4j8AVgA",
      candidates: "c1,c2",
      durationMs: 230000,
      url: "yt:34Na4j8AVgA",
      isrc: "USUG11600976",
    });
    assert.equal(rebuilt.id, "yt:34Na4j8AVgA");
    assert.deepEqual(Array.from(rebuilt._ytCandidates), ["c1", "c2"]);
    assert.equal(rebuilt.duration, 230);
    assert.equal(rebuilt.streamUrl, "");
    assert.equal(rebuilt._playingViaAudio, true);
  }
});

test("applyNativeStateSnapshot enforces version monotonicity, merges client metadata, and hydrates swipe-close recovery", () => {
  const api = loadAppRuntime("public/app.js", "android");
  api.state.queue = [
    {
      id: "itunes:1",
      title: "Blinding Lights",
      artist: "The Weeknd",
      artwork: "https://cdn.example.com/hd-cover.jpg",
      source: "itunes",
      duration: 200,
      album: "After Hours",
    },
  ];
  api.state.index = 0;

  assert.equal(api.applyNativeStateSnapshot({ active: false, playing: false, queue: [] }), false);

  const ok = api.applyNativeStateSnapshot({
    active: true,
    playing: true,
    version: 5,
    index: 1,
    positionMs: 42500,
    durationMs: 215000,
    shuffle: true,
    repeat: "all",
    queue: [
      {
        id: "itunes:1",
        title: "Blinding Lights",
        artist: "The Weeknd",
        videoId: "4NRXx6U8ABQ",
        artwork: "/cover-default.jpg",
        durationMs: 200000,
      },
      {
        id: "yt:fHI8X4OXluQ",
        title: "Blinding Lights",
        artist: "The Weeknd",
        videoId: "fHI8X4OXluQ",
        durationMs: 215000,
      },
    ],
  });
  assert.equal(ok, true);
  assert.equal(api.state.queue.length, 2);
  assert.equal(api.state.queue[0].album, "After Hours");
  assert.equal(api.state.queue[0].artwork, "https://cdn.example.com/hd-cover.jpg");
  assert.equal(api.state.queue[0].videoId, "4NRXx6U8ABQ");
  assert.equal(api.state.index, 1);
  assert.equal(api.state.shuffle, true);
  assert.equal(api.state.repeat, "all");
  assert.equal(api.state.playing, true);
  assert.equal(api.getNp().npPos, 42.5);
  assert.equal(api.getNp().npDur, 215);

  // Older version must be rejected when not forced
  const stale = api.applyNativeStateSnapshot({
    active: true,
    playing: false,
    version: 2,
    index: 0,
    queue: [{ title: "Stale", artist: "X" }],
  }, false);
  assert.equal(stale, false);
  assert.equal(api.state.index, 1);

  // Out-of-bounds index clamps cleanly to 0
  const forcedClamp = api.applyNativeStateSnapshot({
    active: true,
    playing: true,
    version: 1,
    index: 99,
    queue: [{ title: "Recovered", artist: "Artist", videoId: "vid99999999" }],
  }, true);
  assert.equal(forcedClamp, true);
  assert.equal(api.state.index, 0);
  assert.equal(api.state.queue[0].title, "Recovered");
});

test("Native Android and iOS services expose Spotify-grade background survival, native refill, and queue snapshot persistence", () => {
  const androidSvc = readFileSync("android/app/src/main/java/app/muchi/music/MuchiAudioService.java", "utf8");
  const androidPlug = readFileSync("android/app/src/main/java/app/muchi/music/MuchiAudioPlugin.java", "utf8");
  const androidMain = readFileSync("android/app/src/main/java/app/muchi/music/MainActivity.java", "utf8");
  const iosPlug = readFileSync("ios/App/App/MuchiAudioPlugin.swift", "utf8");
  const iosApp = readFileSync("ios/App/App/AppDelegate.swift", "utf8");
  const iosScene = readFileSync("ios/App/App/SceneDelegate.swift", "utf8");

  assert.equal(androidSvc.includes("if (isPlaybackActiveNow())"), true);
  assert.equal(androidSvc.includes("/api/related?limit=12"), true);
  assert.equal(androidSvc.includes("probeAudiusForTitleStatic"), true);
  assert.equal(androidSvc.includes("muchi_native_queue.json"), true);
  assert.equal(androidPlug.includes("setQueue"), true);
  assert.equal(androidPlug.includes("updateQueuePrefs"), true);
  assert.equal(androidPlug.includes("getPlaybackSnapshot"), true);
  assert.equal(androidMain.includes("ACTION_STOP"), false);

  assert.equal(iosPlug.includes("/api/related"), true);
  assert.equal(iosPlug.includes("probeAudiusForTitle"), true);
  assert.equal(iosPlug.includes("muchi_native_queue.json"), true);
  assert.equal(iosPlug.includes("func setQueue("), true);
  assert.equal(iosPlug.includes("func updateQueuePrefs("), true);
  assert.equal(iosPlug.includes("func getPlaybackSnapshot("), true);
  assert.equal(iosApp.includes("plugin.hasActivePlayback()"), true);
  assert.equal(iosScene.includes("plugin.hasActivePlayback()"), true);

  const androidManifest = readFileSync("android/app/src/main/AndroidManifest.xml", "utf8");
  const iosPlist = readFileSync("ios/App/App/Info.plist", "utf8");
  assert.equal(androidManifest.includes('android:foregroundServiceType="mediaPlayback"'), true);
  assert.equal(androidManifest.includes('android:stopWithTask="false"'), true);
  assert.equal(iosPlist.includes("<string>audio</string>"), true);

  // Verify early Cloudflare probe is reused instead of duplicate probe after search
  assert.equal(androidSvc.includes("earlyCfFuture.isDone()"), true);
  assert.equal(iosPlug.includes("if let cfReady = earlyCfHit"), true);

  // Verify 0ms native JS playback handoff (no 400ms/250ms artificial blocks) and lookahead pre-warming
  for (const jsFile of [
    "public/app.js",
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
  ]) {
    const js = readFileSync(jsFile, "utf8");
    assert.equal(js.includes("new Promise((res) => setTimeout(res, 400))"), false, `${jsFile}: must not block native handoff for 400ms`);
    assert.equal(js.includes("const warmTimeout = (IS_NATIVE && nativePlayer()) ? 250 : 3000;"), false, `${jsFile}: must not block native handoff for 250ms warmTimeout`);
    assert.equal(js.includes("if (useNativeAudioPipe && t.title) {"), true, `${jsFile}: must skip resolve wait on native when title is known`);
    assert.equal(js.includes("if (IS_NATIVE && nativePlayer()) {"), true, `${jsFile}: must immediately hand off yt: to native player`);
    assert.equal(js.includes("getSyncWarmStream("), true, `${jsFile}: must check synchronous warm stream cache before native handoff`);
    assert.equal(js.includes("state.index + 2"), true, `${jsFile}: must pre-warm two tracks ahead in queue`);
    assert.equal(js.includes("pWarm && Array.isArray(pWarm.tracks)") && js.includes(".slice(0, 2)"), true, `${jsFile}: must pre-warm top 2 playlist tracks on playlist open`);
  }
});

test("Native grid CSS normalizes .yt-group and card dimensions across web, android, and ios", () => {
  for (const cssFile of [
    "public/styles.css",
    "native-shell/android/public/styles.css",
    "native-shell/ios/public/styles.css",
  ]) {
    const css = readFileSync(cssFile, "utf8");
    assert.equal(css.includes(".lib-list.is-grid .yt-group {\n  display: contents !important;\n}"), true, `${cssFile}: .yt-group must participate in grid via display: contents`);
    assert.equal(css.includes("Spotify grid"), false, `${cssFile}: remove Spotify wording from grid CSS comment`);
  }
  const webCss = readFileSync("public/styles.css", "utf8");
  assert.equal(webCss.includes("grid-template-columns: repeat(auto-fill, minmax(146px, 168px))"), true, "Web must use compact grid tile columns");
  assert.equal(webCss.includes(".lib-folder-ctx-menu"), true, "Web must style .lib-folder-ctx-menu");
});

test("Native Spotify-speed playback pipeline enforces 512KB head prebuffer, gapless queueing, concurrent resolution, and background auto-advance", () => {
  const androidSvc = readFileSync("android/app/src/main/java/app/muchi/music/MuchiAudioService.java", "utf8");
  const iosPlug = readFileSync("ios/App/App/MuchiAudioPlugin.swift", "utf8");

  // 1. Inspect native ExoPlayer / AVQueuePlayer buffering parameters & 512KB head cache
  assert.equal(androidSvc.includes("200,\n                        500"), true, "Android DefaultLoadControl bufferForPlaybackMs is 200ms");
  assert.equal(androidSvc.includes("getCachedAudioFile(this, currentVideoId"), true, "Android checks disk cache synchronously before network");
  assert.equal(androidSvc.includes("getCachedStream(currentVideoId)"), true, "Android checks preloaded stream URL cache synchronously");
  assert.equal(androidSvc.includes("earlyCfFuture.get(160,"), true, "Android races Cloudflare backend within 160ms check window");
  assert.equal(androidSvc.includes("HEAD_PREBUFFER_BYTES = 512 * 1024"), true, "Android pre-buffers 512KB head chunks");
  assert.equal(androidSvc.includes("class PrebufferedDataSource extends BaseDataSource"), true, "Android implements PrebufferedDataSource");
  assert.equal(androidSvc.includes("prefetchHeadBytesAsync("), true, "Android prefetches 512KB bytes for upcoming tracks");
  assert.equal(androidSvc.includes("syncExoPlayerNextMediaItem()"), true, "Android prepares next track in ExoPlayer queue");
  assert.equal(androidSvc.includes("onMediaItemTransition(MediaItem mediaItem, int reason)"), true, "Android handles gapless MEDIA_ITEM_TRANSITION_REASON_AUTO");
  assert.equal(androidSvc.includes("race.poll(waitMs, java.util.concurrent.TimeUnit.MILLISECONDS)"), true, "Android returns first valid winner from CompletionService");
  assert.equal(androidSvc.includes("webSearchFutures"), true, "Android runs InnerTube WEB search queries concurrently");

  assert.equal(iosPlug.includes("automaticallyWaitsToMinimizeStalling = false"), true, "iOS disables automatic stalling delay");
  assert.equal(iosPlug.includes("preferredForwardBufferDuration = 180.0"), true, "iOS configures 180s forward buffer");
  assert.equal(iosPlug.includes("private var player: AVQueuePlayer?"), true, "iOS upgrades player to AVQueuePlayer");
  assert.equal(iosPlug.includes("private final class MuchiLocalRangeProxy"), true, "iOS provides localhost Range proxy for instant RAM byte serving");
  assert.equal(iosPlug.includes("headPrebufferBytes = 512 * 1024"), true, "iOS pre-buffers 512KB head chunks");
  assert.equal(iosPlug.includes("func syncAVQueueNextItem()"), true, "iOS inserts prepared next item into AVQueuePlayer");
  assert.equal(iosPlug.includes("func commitAVQueueAutoAdvance("), true, "iOS commits gapless AVQueuePlayer auto-advance");
  assert.equal(iosPlug.includes("webGroup.wait(timeout: .now() + 2.4)"), true, "iOS runs InnerTube WEB search queries concurrently");

  // 2. Verify native background track-end & next-song transition paths remain independent of JS suspension
  assert.equal(androidSvc.includes("endedNotified = true;\n                    advanceQueueNative(false);"), true, "Android auto-advances directly inside native Service on STATE_ENDED");
  assert.equal(iosPlug.includes(".AVPlayerItemDidPlayToEndTime"), true, "iOS observes AVPlayerItemDidPlayToEndTime natively");
  assert.equal(iosPlug.includes("self.advanceQueueNative(userSkip: false)"), true, "iOS auto-advances directly in Swift");

  // 3. Explicit manual play/reset paths keep clean replacement behavior
  assert.equal(androidSvc.includes("player.clearMediaItems();\n            } catch (Exception ignored) {}\n        }"), true);
  assert.equal(iosPlug.includes("p.replaceCurrentItem(with: item)"), true);
});



