import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
  DISCORD_APP_ID,
  FALLBACK_IMAGE_KEY,
  REPO_BUTTON_URL,
  ACTIVITY_TYPE_LISTENING,
  STATUS_DISPLAY_TYPES,
  clampDiscordText,
  sanitizeArtworkUrl,
  buildActivityPayload,
  createDiscordRpc,
} = require("../desktop/discord-rpc.cjs");

test("constants use public client ID and fallback logo key", () => {
  assert.equal(DISCORD_APP_ID, "1584163001504759951");
  assert.equal(FALLBACK_IMAGE_KEY, "muchi_logo");
  assert.equal(REPO_BUTTON_URL, "https://github.com/Kaibshshdheueejw/Muchi");
  assert.equal(ACTIVITY_TYPE_LISTENING, 2);
  assert.deepEqual(STATUS_DISPLAY_TYPES, { name: 0, state: 1, details: 2 });
});

test("sanitizeArtworkUrl accepts public https URLs and unwraps /api/img proxy safely", () => {
  assert.equal(
    sanitizeArtworkUrl("https://is1-ssl.mzstatic.com/image/thumb/Music/600x600bb.jpg"),
    "https://is1-ssl.mzstatic.com/image/thumb/Music/600x600bb.jpg",
  );
  assert.equal(
    sanitizeArtworkUrl("/api/img?url=" + encodeURIComponent("https://i.scdn.co/image/abc123")),
    "https://i.scdn.co/image/abc123",
  );
  assert.equal(
    sanitizeArtworkUrl("http://127.0.0.1:41234/api/img?url=" + encodeURIComponent("https://i.ytimg.com/vi/abc/hqdefault.jpg")),
    "https://i.ytimg.com/vi/abc/hqdefault.jpg",
  );
});

test("sanitizeArtworkUrl rejects insecure, private, local, blob, data, and relative non-proxy URLs", () => {
  const rejected = [
    "",
    null,
    undefined,
    "http://example.com/cover.jpg",
    "http://127.0.0.1:3000/cover.jpg",
    "https://127.0.0.1/cover.jpg",
    "https://localhost/cover.jpg",
    "https://foo.local/cover.jpg",
    "https://192.168.1.10/cover.jpg",
    "https://10.0.0.5/cover.jpg",
    "https://172.16.0.9/cover.jpg",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/cover.jpg",
    "https://[::1]/cover.jpg",
    "https://user:pass@cdn.example.com/cover.jpg",
    "blob:http://127.0.0.1:41234/uuid-1234",
    "data:image/png;base64,iVBORw0KGgo=",
    "file:///C:/cover.jpg",
    "javascript:alert(1)",
    "/cover-default.jpg",
    "/api/img?url=" + encodeURIComponent("http://127.0.0.1/secret.png"),
    "/api/img?url=" + encodeURIComponent("http://example.com/insecure.png"),
    "/api/img?url=" + encodeURIComponent("https://192.168.0.1/cam.jpg"),
  ];
  for (const input of rejected) {
    assert.equal(sanitizeArtworkUrl(input), FALLBACK_IMAGE_KEY, `expected fallback for ${String(input)}`);
  }
});

test("clampDiscordText enforces Discord 2-128 char limits and strips control characters", () => {
  assert.equal(clampDiscordText(""), "Muchi");
  assert.equal(clampDiscordText("   \n\t  "), "Muchi");
  assert.equal(clampDiscordText("X"), "X ·");
  assert.equal(clampDiscordText("Hello\u0000\nWorld"), "Hello World");
  const longTitle = "A".repeat(200);
  const clamped = clampDiscordText(longTitle);
  assert.ok(clamped.length >= 2 && clamped.length <= 128);
  assert.ok(clamped.endsWith("…"));
});

test("buildActivityPayload returns null when hidden on pause or missing title", () => {
  assert.equal(buildActivityPayload(null), null);
  assert.equal(buildActivityPayload({ title: "  ", artist: "Artist", playing: true }), null);
  assert.equal(
    buildActivityPayload({ title: "Song", artist: "Artist", playing: false, hideWhenPaused: true }),
    null,
  );
});

test("buildActivityPayload maps playing activity fields, timestamps, display style, and button", () => {
  const now = 1_700_000_000_000;
  const payload = buildActivityPayload({
    title: "Nightcall",
    artist: "Kavinsky",
    album: "OutRun",
    artUrl: "https://cdn.example.com/nightcall.jpg",
    durationMs: 258_000,
    positionMs: 30_000,
    playing: true,
    isRadio: false,
    showProgress: true,
    hideWhenPaused: true,
    displayStyle: "details",
  }, now);

  assert.equal(payload.name, "Muchi");
  assert.equal(payload.type, 2);
  assert.equal(payload.statusDisplayType, 2);
  assert.equal(payload.details, "Nightcall");
  assert.equal(payload.state, "Kavinsky");
  assert.equal(payload.largeImageKey, "https://cdn.example.com/nightcall.jpg");
  assert.equal(payload.largeImageText, "OutRun");
  assert.equal(payload.startTimestamp, now - 30_000);
  assert.equal(payload.endTimestamp, now - 30_000 + 258_000);
  assert.equal(payload.smallImageKey, undefined);
  assert.equal(payload.smallImageText, undefined);
  assert.equal(payload.instance, false);
  assert.deepEqual(payload.buttons, [{ label: "Get Muchi", url: REPO_BUTTON_URL }]);

  const byState = buildActivityPayload({ title: "T", artist: "A", playing: true, displayStyle: "state" }, now);
  assert.equal(byState.statusDisplayType, 1);

  const byName = buildActivityPayload({ title: "T", artist: "A", playing: true, displayStyle: "name" }, now);
  assert.equal(byName.statusDisplayType, 0);
});

test("buildActivityPayload omits timestamps when paused, radio, or showProgress is false", () => {
  const now = 1_700_000_000_000;
  const paused = buildActivityPayload({
    title: "Midnight",
    artist: "Artist",
    durationMs: 200_000,
    positionMs: 40_000,
    playing: false,
    hideWhenPaused: false,
  }, now);
  assert.ok(paused);
  assert.equal(paused.startTimestamp, undefined);
  assert.equal(paused.endTimestamp, undefined);
  assert.equal(paused.smallImageKey, undefined);
  assert.equal(paused.smallImageText, "Paused");

  const radio = buildActivityPayload({
    title: "Lo-Fi Radio",
    artist: "Live",
    durationMs: 120_000,
    positionMs: 10_000,
    playing: true,
    isRadio: true,
    showProgress: true,
  }, now);
  assert.equal(radio.startTimestamp, undefined);
  assert.equal(radio.endTimestamp, undefined);
  assert.equal(radio.largeImageText, "Live Radio");

  const noProgress = buildActivityPayload({
    title: "Song",
    artist: "Artist",
    durationMs: 180_000,
    positionMs: 20_000,
    playing: true,
    showProgress: false,
  }, now);
  assert.equal(noProgress.startTimestamp, undefined);
  assert.equal(noProgress.endTimestamp, undefined);
});

test("createDiscordRpc handles missing Discord gracefully and falls back without buttons", async () => {
  const failingRpc = createDiscordRpc({
    loadLib: () => ({
      Client: class extends EventEmitter {
        login() {
          return Promise.reject(new Error("Could not connect"));
        }
        destroy() {
          return Promise.resolve();
        }
      },
    }),
  });
  assert.deepEqual(failingRpc.getStatus(), { enabled: false, connected: false, state: "off", label: "Off" });
  const statusAfterEnable = failingRpc.setEnabled(true);
  assert.equal(statusAfterEnable.enabled, true);
  assert.equal(statusAfterEnable.connected, false);
  assert.equal(statusAfterEnable.label, "Discord not detected");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(failingRpc.getStatus().label, "Discord not detected");
  await failingRpc.destroy();

  const sentPayloads = [];
  let clearedCount = 0;
  class MockClient extends EventEmitter {
    constructor() {
      super();
      this.user = {
        setActivity: async (payload) => {
          if (payload.buttons) {
            throw new Error("buttons rejected");
          }
          sentPayloads.push(payload);
        },
        clearActivity: async () => {
          clearedCount += 1;
        },
      };
    }
    async login() {
      this.emit("ready");
    }
    async destroy() {}
  }

  const rpc = createDiscordRpc({ loadLib: () => ({ Client: MockClient }) });
  rpc.setEnabled(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rpc.getStatus().label, "Connected");

  rpc.update({
    title: "Track One",
    artist: "Artist One",
    playing: true,
    durationMs: 200_000,
    positionMs: 15_000,
    showProgress: true,
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].buttons, undefined);
  assert.equal(sentPayloads[0].details, "Track One");

  rpc.clear();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(clearedCount >= 1);

  await rpc.destroy();
  assert.equal(rpc.getStatus().label, "Off");
});

test("Discord RPC stays strictly isolated to Windows Electron desktop", () => {
  const rootPkg = JSON.parse(readFileSync("package.json", "utf8"));
  const desktopPkg = JSON.parse(readFileSync("desktop/package.json", "utf8"));
  assert.equal(rootPkg.dependencies?.["@xhayper/discord-rpc"], undefined);
  assert.equal(rootPkg.devDependencies?.["@xhayper/discord-rpc"], undefined);
  assert.ok(desktopPkg.dependencies?.["@xhayper/discord-rpc"]);

  const scanDirs = ["public", "src", "native-shell", "android", "ios"];
  const forbidden = /@xhayper\/discord-rpc|discord-rpc|kizzyrpc/i;
  const exts = new Set([".js", ".mjs", ".cjs", ".ts", ".json", ".html", ".java", ".kt", ".swift", ".xml", ".gradle"]);

  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "build" || entry.name === "Pods" || entry.name === "vendor") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (exts.has(path.extname(entry.name))) {
        const text = readFileSync(full, "utf8");
        assert.ok(!forbidden.test(text), `forbidden Discord RPC reference found in ${full}`);
      }
    }
  }
  for (const d of scanDirs) walk(d);

  const mainCjs = readFileSync("desktop/main.cjs", "utf8");
  assert.ok(mainCjs.includes("contextIsolation: true"));
  assert.ok(mainCjs.includes("nodeIntegration: false"));
  assert.ok(mainCjs.includes("sandbox: true"));
  assert.ok(mainCjs.includes("extractMuchiAuthUrl"));
  assert.ok(mainCjs.includes("muchi://"));

  const preloadCjs = readFileSync("desktop/preload.cjs", "utf8");
  assert.ok(preloadCjs.includes("onAuthCallback"));

  const appJs = readFileSync("public/app.js", "utf8");
  assert.ok(appJs.includes("AUTH_SYNC_PATH_RE"));

  const rpcCjs = readFileSync("desktop/discord-rpc.cjs", "utf8");
  assert.ok(!/CLIENT_SECRET|BOT_TOKEN|USER_TOKEN|discord\.com\/api/i.test(rpcCjs));
});
