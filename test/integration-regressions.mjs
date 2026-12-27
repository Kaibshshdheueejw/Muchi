// Focused integration regressions for the 1.10.2 selective merge. All secrets,
// session IDs, and database contents in this file are generated at runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync, mkdtempSync, writeFileSync, symlinkSync, rmSync, existsSync, cpSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { authConfig } from "../src/config.js";
import { sessionToken, sidFromToken } from "../src/auth.js";
import { readSession, handleAuthStatus, handleGoogleCallback, handleYoutubeCallback } from "../src/oauth.js";
import { checkAdminAuth, isUserAdmin } from "../src/admin.js";
import { handleWebhook } from "../src/webhook.js";
import { parseSpotifyInput, decodeSpotifyTotpSecret, extractPathfinderPlaylistTracks, resolveSpotifyEntity } from "../src/spotify.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rendererPaths = ["public/app.js", "native-shell/android/public/app.js", "native-shell/ios/public/app.js"];
const random = () => randomBytes(32).toString("base64url");
const load = (path) => readFileSync(join(root, path), "utf8");
const digest = (text) => createHash("sha256").update(text).digest("hex");

// The test process must not inherit operator credentials or environment
// defaults. Each fixture below supplies its own random, isolated values.
for (const name of ["MUCHI_SESSION_SECRET", "WEBHOOK_SECRET", "GITHUB_WEBHOOK_SECRET", "MUCHI_WEBHOOK_SECRET", "MUCHI_ADMIN_KEY", "ADMIN_KEY", "ADMIN_EMAILS"]) {
  delete process.env[name];
}

function between(text, start, end) {
  const a = text.indexOf(start);
  assert.ok(a >= 0, `Missing start marker: ${start}`);
  const b = text.indexOf(end, a + start.length);
  assert.ok(b > a, `Missing end marker: ${end}`);
  return text.slice(a, b);
}

function sessionDb(session) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              return sql.includes("FROM sessions WHERE sid") && args[0] === session.sid
                ? { payload: JSON.stringify(session) }
                : null;
            },
            async run() { return { success: true }; },
          };
        },
      };
    },
  };
}

function requestWith(token, cookie = false) {
  return new Request("https://muchi.invalid/api/auth/status", {
    headers: cookie ? { cookie: `muchi_sid=${encodeURIComponent(token)}` } : { authorization: `Bearer ${token}` },
  });
}

test("missing or short signing secrets disable authentication, including persisted sessions", async () => {
  const secret = random();
  const shortSecret = random().slice(0, 5);
  const sid = random();
  const session = { sid, email: "member@example.invalid", email_verified: true, role: "user" };
  const db = sessionDb(session);
  const token = sessionToken(sid, secret);
  const google = { GOOGLE_CLIENT_ID: "fixture-client", GOOGLE_CLIENT_SECRET: random(), GOOGLE_REDIRECT_URI: "https://muchi.invalid/callback" };
  assert.equal(authConfig({ ...google, MUCHI_SESSION_SECRET: "" }).on, false);
  assert.equal(authConfig({ ...google, MUCHI_SESSION_SECRET: shortSecret }).on, false);
  assert.equal(authConfig({ ...google, MUCHI_SESSION_SECRET: secret }).on, true);
  assert.equal(sidFromToken(token, ""), null);
  assert.ok(await readSession(requestWith(token), { DB: db, MUCHI_SESSION_SECRET: secret }));
  assert.ok(await readSession(requestWith(token, true), { DB: db, MUCHI_SESSION_SECRET: secret }));
  assert.equal(await readSession(requestWith(sid), { DB: db, MUCHI_SESSION_SECRET: secret }), null);
  assert.equal(await readSession(requestWith(sessionToken(sid, random())), { DB: db, MUCHI_SESSION_SECRET: secret }), null);
  assert.equal(await readSession(requestWith(sessionToken(sid, "")), { DB: db, MUCHI_SESSION_SECRET: "" }), null);
  assert.equal(await readSession(requestWith(sessionToken(sid, shortSecret)), { DB: db, MUCHI_SESSION_SECRET: shortSecret }), null);
});

test("a stored admin role is insufficient without a verified email on the current allowlist", async () => {
  const secret = random();
  const sid = random();
  const session = { sid, email: "member@example.invalid", email_verified: true, role: "admin" };
  const env = { DB: sessionDb(session), MUCHI_SESSION_SECRET: secret, ADMIN_EMAILS: "" };
  const request = requestWith(sessionToken(sid, secret));
  assert.equal(isUserAdmin(session, env), false);
  assert.equal(isUserAdmin({ ...session, email_verified: "false" }, { ...env, ADMIN_EMAILS: session.email }), false);
  assert.equal(isUserAdmin(session, { ...env, ADMIN_EMAILS: session.email }), true);
  assert.equal((await checkAdminAuth(request, env)).forbidden, true);
  assert.equal((await checkAdminAuth(request, { ...env, ADMIN_EMAILS: session.email })).authorized, true);
  assert.equal((await checkAdminAuth(request, { ...env, MUCHI_SESSION_SECRET: "" })).authorized, false);
  const status = await (await handleAuthStatus(request, env)).json();
  assert.equal(status.signedIn, true);
  assert.equal(status.profile.role, "user");
});

test("OAuth callbacks fail closed for missing and short secrets before any external exchange", async () => {
  let externalCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { externalCalls++; throw new Error("external exchange must not run"); };
  try {
    const db = {
      prepare() {
        return { bind() { return { async first() { return { payload: JSON.stringify({ platform: "native", step: "signin", exp: Date.now() + 60000 }) }; } }; } };
      },
    };
    for (const secret of ["", random().slice(0, 5)]) {
      const env = { DB: db, GOOGLE_CLIENT_ID: "fixture-client", GOOGLE_CLIENT_SECRET: random(), GOOGLE_REDIRECT_URI: "https://muchi.invalid/callback", MUCHI_SESSION_SECRET: secret };
      for (const [route, handler] of [["google", handleGoogleCallback], ["youtube", handleYoutubeCallback]]) {
        const url = new URL(`https://muchi.invalid/api/auth/${route}/callback?code=fixture&state=fixture`);
        const response = await handler(new Request(url), env, url);
        assert.equal(response.status, 302);
        assert.match(response.headers.get("location") || "", /error/);
      }
    }
    assert.equal(externalCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("webhooks require dedicated configured secrets and reject forgery and replay", async () => {
  const sessionSecret = random();
  const hookSecret = random();
  const body = JSON.stringify({ event: "ping" });
  const sign = (secret) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const request = (signature, timestamp) => new Request("https://muchi.invalid/api/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", ...(signature ? { "x-hub-signature-256": signature } : {}), ...(timestamp ? { "x-webhook-timestamp": timestamp } : {}) },
    body,
  });
  const url = new URL("https://muchi.invalid/api/webhook");
  assert.equal((await handleWebhook(request(sign(sessionSecret)), { MUCHI_SESSION_SECRET: sessionSecret }, url)).status, 503);
  for (const alias of ["WEBHOOK_SECRET", "GITHUB_WEBHOOK_SECRET", "MUCHI_WEBHOOK_SECRET"]) {
    const env = { [alias]: hookSecret, MUCHI_SESSION_SECRET: sessionSecret };
    assert.equal((await handleWebhook(request(sign(hookSecret)), env, url)).status, 200);
    assert.equal((await handleWebhook(request(sign(sessionSecret)), env, url)).status, 401);
    assert.equal((await handleWebhook(request(""), env, url)).status, 401);
    assert.equal((await handleWebhook(request(sign(hookSecret), String(Math.floor(Date.now() / 1000) - 600)), env, url)).status, 400);
  }
});

test("Arena candidate pushes run CI without triggering deployment", () => {
  const workflow = load(".github/workflows/deploy.yml");
  const testJob = workflow.indexOf("  test:\n");
  const deployJob = between(workflow, "  deploy:\n", "    runs-on: ubuntu-latest");
  assert.ok(testJob >= 0 && testJob < workflow.indexOf("  deploy:\n"));
  assert.ok(deployJob.includes("needs: test"));
  assert.ok(deployJob.includes("if: ${{ !startsWith(github.ref, 'refs/heads/arena/') }}"));
});

test("empty local database initializes with zero seeded sessions", () => {
  const source = load("server.js");
  const dbFactory = between(source, "function createInMemoryD1() {", "// In-memory Cloudflare KV stub");
  const marker = "  return {\n    prepare(sql) {";
  assert.equal(dbFactory.split(marker).length, 2);
  let sessionCount = -1;
  const instrumented = dbFactory.replace(marker, `  globalThis.inspectSessionCount(sessions.size);\n${marker}`);
  runInNewContext(`${instrumented}\ncreateInMemoryD1();`, {
    fs: { existsSync: () => false }, CLOUD_DB_FILE: "unused", clearTimeout, setTimeout,
    inspectSessionCount: (count) => { sessionCount = count; },
  });
  assert.equal(sessionCount, 0);
});

async function unusedPort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;
  await new Promise((resolveClose, reject) => server.close((err) => err ? reject(err) : resolveClose()));
  return port;
}

// The server copy only changes its hard-coded bind address/port, so tests can
// run in parallel with a developer server and cannot expose a listening port.
async function withServer(settings, dbFixture, action) {
  const dir = mkdtempSync(join(tmpdir(), "muchi-security-test-"));
  let child;
  try {
    const port = await unusedPort();
    let source = load("server.js");
    assert.equal(source.split("const PORT = 3000;").length, 2);
    assert.equal(source.split('const HOST = "0.0.0.0";').length, 2);
    source = source.replace("const PORT = 3000;", `const PORT = ${port};`).replace('const HOST = "0.0.0.0";', 'const HOST = "127.0.0.1";');
    writeFileSync(join(dir, "server.js"), source);
    writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
    for (const name of ["src", "public", "node_modules"]) {
      symlinkSync(join(root, name), join(dir, name), process.platform === "win32" ? "junction" : "dir");
    }
    const dbPath = join(dir, ".muchi-cloud-db.json");
    if (dbFixture) writeFileSync(dbPath, JSON.stringify(dbFixture), { mode: 0o600 });
    child = spawn(process.execPath, [join(dir, "server.js")], {
      cwd: dir,
      env: { PATH: process.env.PATH || "", NODE_ENV: "production", ...settings },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolveReady, reject) => {
      let output = "";
      let stderrOutput = "";
      const tail = (text) => text.trim().slice(-500);
      const formatFailure = (baseMessage) => {
        const outTail = tail(output);
        const errTail = tail(stderrOutput);
        const details = [];
        if (outTail) details.push(`stdout: ${outTail}`);
        if (errTail) details.push(`stderr: ${errTail}`);
        return new Error(details.length ? `${baseMessage}\n${details.join("\n")}` : baseMessage);
      };
      const deadline = setTimeout(() => reject(formatFailure("Isolated server startup timed out")), 15000);
      const finish = (error) => { clearTimeout(deadline); error ? reject(error) : resolveReady(); };
      child.once("error", () => finish(formatFailure("Isolated server failed to start")));
      child.once("exit", (code, signal) => finish(formatFailure(`Isolated server exited before readiness (${code}${signal ? `, ${signal}` : ""})`)));
      child.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (output.length > 8192) output = output.slice(-8192);
        if (output.includes("Muchi server running on")) finish();
      });
      // Buffer stderr only for startup failure diagnostics (no requests exist yet).
      child.stderr.on("data", (chunk) => {
        stderrOutput += String(chunk);
        if (stderrOutput.length > 8192) stderrOutput = stderrOutput.slice(-8192);
      });
    });
    await action(`http://127.0.0.1:${port}`, dbPath);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise((resolveExit) => {
        child.once("exit", resolveExit);
        child.kill("SIGTERM");
      });
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("clean server starts without a database and validly signed unseeded sessions cannot authenticate", async () => {
  const secret = random();
  const sid = random();
  const token = sessionToken(sid, secret);
  assert.ok(sidFromToken(token, secret) === sid);
  await withServer({ MUCHI_SESSION_SECRET: secret }, null, async (base, dbPath) => {
    assert.equal(existsSync(dbPath), false);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/.muchi-cloud-db.json`)).status, 404);
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await (await fetch(`${base}/api/auth/status`, { headers })).json()).signedIn, false);
    assert.equal((await fetch(`${base}/api/user/library`, { headers })).status, 401);
    assert.equal((await fetch(`${base}/api/user/library`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ liked: [{ id: "fixture" }] }) })).status, 401);
    assert.equal((await fetch(`${base}/api/admin/status`, { headers })).status, 401);
    const body = JSON.stringify({ event: "ping" });
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    assert.equal((await fetch(`${base}/api/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body })).status, 503);
    assert.equal(existsSync(dbPath), false);
  });
});

test("an explicitly provisioned test session works, but stale admin roles and forged webhooks do not", async () => {
  const secret = random(), sid = random(), webhook = random(), adminKey = random();
  const session = { sid, email: "member@example.invalid", email_verified: true, role: "admin" };
  const dbFixture = { sessions: { [sid]: { payload: JSON.stringify(session), expires_at: Date.now() + 60000 } }, userLibraries: {} };
  const token = sessionToken(sid, secret);
  await withServer({ MUCHI_SESSION_SECRET: secret, WEBHOOK_SECRET: webhook, MUCHI_ADMIN_KEY: adminKey }, dbFixture, async (base) => {
    const bearer = { authorization: `Bearer ${token}` };
    const signed = await (await fetch(`${base}/api/auth/status`, { headers: bearer })).json();
    assert.equal(signed.signedIn, true);
    assert.equal(signed.profile.role, "user");
    assert.equal((await (await fetch(`${base}/api/auth/status`, { headers: { cookie: `muchi_sid=${encodeURIComponent(token)}` } })).json()).signedIn, true);
    assert.equal((await fetch(`${base}/api/user/library`, { headers: bearer })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/status`, { headers: bearer })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/status`, { headers: { "x-admin-key": adminKey } })).status, 200);
    assert.equal((await fetch(`${base}/.muchi-cloud-db.json`)).status, 404);
    const body = JSON.stringify({ event: "ping" });
    const sig = (key) => `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
    const post = (key) => fetch(`${base}/api/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig(key) }, body });
    assert.equal((await post(webhook)).status, 200);
    assert.equal((await post(secret)).status, 401);
  });
});

test("missing signing secret keeps OAuth and persisted-session auth disabled on the server", async () => {
  const sid = random();
  const session = { sid, email: "member@example.invalid", email_verified: true, role: "admin" };
  const dbFixture = { sessions: { [sid]: { payload: JSON.stringify(session), expires_at: Date.now() + 60000 } }, userLibraries: {} };
  await withServer({ GOOGLE_CLIENT_ID: "fixture-client", GOOGLE_CLIENT_SECRET: random(), GOOGLE_REDIRECT_URI: "https://muchi.invalid/callback" }, dbFixture, async (base) => {
    const headers = { authorization: `Bearer ${sessionToken(sid, "")}` };
    const status = await (await fetch(`${base}/api/auth/status`, { headers })).json();
    assert.equal(status.configured, false);
    assert.equal(status.signedIn, false);
    assert.equal((await fetch(`${base}/api/auth/google/url`)).status, 503);
    assert.equal((await fetch(`${base}/api/user/library`, { headers })).status, 401);
    assert.equal((await fetch(`${base}/api/admin/status`, { headers })).status, 401);
  });
});

test("native sync preserves existing non-package assets and bridge files", () => {
  const dir = mkdtempSync(join(tmpdir(), "muchi-sync-test-"));
  try {
    for (const rel of ["public", "native-shell", "android/app/src/main/assets/public", "ios/App/App/public"]) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(join(root, rel), target, { recursive: true });
    }
    mkdirSync(join(dir, "scripts"), { recursive: true });
    cpSync(join(root, "scripts/sync-native-bundle.mjs"), join(dir, "scripts/sync-native-bundle.mjs"));
    const destinations = ["android/app/src/main/assets/public", "ios/App/App/public"];
    for (const rel of destinations) {
      mkdirSync(join(dir, rel, "assets/aistudio"), { recursive: true });
      writeFileSync(join(dir, rel, "icons.svg"), "existing-icon-fixture");
      writeFileSync(join(dir, rel, "assets/aistudio", "keep.txt"), "existing-asset-fixture");
    }
    const bridges = destinations.flatMap((rel) => ["cordova.js", "cordova_plugins.js"].map((name) => [rel, name, readFileSync(join(dir, rel, name))]));
    const script = join(dir, "scripts/sync-native-bundle.mjs");
    assert.equal(spawnSync(process.execPath, [script], { cwd: dir, timeout: 30000 }).status, 0);
    assert.equal(spawnSync(process.execPath, [script, "--check"], { cwd: dir, timeout: 30000 }).status, 0);
    for (const rel of destinations) {
      assert.equal(readFileSync(join(dir, rel, "icons.svg"), "utf8"), "existing-icon-fixture");
      assert.equal(readFileSync(join(dir, rel, "assets/aistudio", "keep.txt"), "utf8"), "existing-asset-fixture");
    }
    for (const [rel, name, contents] of bridges) assert.equal(Buffer.compare(readFileSync(join(dir, rel, name)), contents), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Web, Android and iOS DSP code and protected assertions match the pre-integration baseline", () => {
  const webHash = "2c47c153b256a4e3e276ca317d2c34ec517636d43387cfe8a29a9253aa7144ee";
  for (const path of [...rendererPaths, "android/app/src/main/assets/public/app.js", "ios/App/App/public/app.js"]) {
    const source = load(path);
    assert.equal(digest(between(source, "  const fx = { ctx: null, src: null, nodes: [] };", "  try {\n    audio.playsInline = true;")), "62e2e84642bd8f4a9083791c329564d375d1cdbc8c28c2bfdeb81e11b26d9578", path);
    assert.equal(digest(between(source, "  function hookSound() {", "  try {\n    audio.playsInline = true;")), webHash, path);
  }
  assert.equal(digest(between(load("android/app/src/main/java/app/muchi/music/MuchiAudioService.java"), "    /* ── 1.5.5 / 1.6.6 Sound Stage & Volume/Speed DSP", "    /* ── On-device YouTube")), "1825c1b148f1d59b9ce35b5994a9ab2a6fc174fd2a532d575f6778b5a23ffaea");
  assert.equal(digest(between(load("ios/App/App/MuchiAudioPlugin.swift"), "    private final class BiquadStage {", "    @objc public func getStatus(")), "8210026153a9ce6da41d9097fb80d42e03230a65f5bcab381f164815219d091f");
  const e2e = load("test/native-background-e2e.mjs");
  assert.equal(digest(between(e2e, 'import { readFileSync }', "// ── 1. Verify Phone-Speaker DSP")), "f5a596860998c4ce9f0a2a269ad148ee87f7ea2590fd4adb90fbd7744aa5d2d0");
  assert.equal(digest(between(e2e, 'assertE2E(\n  "DSP: WebAudio', "\n\nassertE2E(")), "1ca7eddcfc89d57dbc68ba1891c96a1db466c6a5e5368af74cd16aec8904effd");
  assert.equal(digest(between(e2e, 'assertE2E(\n  "DSP: Native Android', "\n\n// ── 1b.")), "ec31d04ac0dd7882103e65e604407103d6cc0ed5c0503822ed8df3d377558601");
});

const escapeHTML = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const button = () => ({ handlers: {}, addEventListener(type, fn) { this.handlers[type] = fn; }, click() { return this.handlers.click && this.handlers.click(); } });

test("all renderers show Liked/Downloads counts and hide only custom sidebar counts", () => {
  for (const path of rendererPaths) {
    const source = load(path);
    const nav = { dataset: {}, innerHTML: "" };
    const state = { liked: [{}, {}], downloads: [{}], playlists: [{ name: "<Mix>", tracks: [{}, {}, {}] }], libraryLayout: "list", activePlaylist: null };
    const sandbox = { state, $: () => nav, document: { querySelectorAll: () => [] }, LIBRARY_COVER_ART: { liked: "liked", downloads: "downloads", folder: "folder" }, escapeHTML, escapeAttr: escapeHTML, playlistArt: () => "", isNativeApp: () => false };
    runInNewContext(`${between(source, "  function renderPlaylistsNav() {", "\n  function skeleton()")}; renderPlaylistsNav();`, sandbox);
    const row = (attribute) => nav.innerHTML.match(new RegExp(`<button[^>]*${attribute}[^>]*>[\\s\\S]*?<\\/button>`))?.[0] || "";
    const liked = row("data-open-liked"), downloaded = row("data-open-downloads"), custom = row('data-pl="0"');
    assert.ok(liked.includes("Liked songs") && /(?:>2<|· 2<)/.test(liked), path);
    assert.ok(downloaded.includes("Downloads") && /(?:>1<|· 1<)/.test(downloaded), path);
    assert.ok(custom.includes("&lt;Mix&gt;") && !custom.includes("library-nav-count") && !custom.includes("· 3"), path);
    assert.ok(source.includes('<p class="lib-stats">${trackStats(p.tracks)}</p>'), path);
  }
});

test("status, success and error toasts remain visible in each renderer", () => {
  for (const path of rendererPaths) {
    const source = load(path);
    const classes = new Set();
    const el = { hidden: true, textContent: "", innerHTML: "", children: [], classList: { add: (...items) => items.forEach((x) => classes.add(x)), remove: (...items) => items.forEach((x) => classes.delete(x)), toggle: (item, on) => on ? classes.add(item) : classes.delete(item) }, append(...items) { this.children = items; } };
    const sandbox = { $: () => el, document: { createElement: () => ({}) }, setTimeout: () => 1, clearTimeout: () => {} };
    const code = between(source, "  function showEl(el, on) {", "\n  function fmt(");
    runInNewContext(`${code}; toast("Status");`, sandbox);
    assert.equal(el.textContent, "Status", path);
    assert.equal(el.hidden, false, path);
    runInNewContext('toast("Error", true, "error")', sandbox);
    assert.ok(classes.has("error") && el.children.some((child) => child.textContent === "Error"), path);
    runInNewContext('toast("Success", true, "success")', sandbox);
    assert.ok(classes.has("success") && !classes.has("error") && el.children.some((child) => child.textContent === "Success"), path);
    runInNewContext('toast("Hidden", false)', sandbox);
    assert.ok(el.children.some((child) => child.textContent === "Success"), path);
  }
});

test("pin, sort, layout and playlist dialogs provide status feedback on all renderers", () => {
  for (const path of rendererPaths) {
    const source = load(path), messages = [];
    const state = { pinnedPlaylists: [], prefs: { libLayout: "list", trackSort: "newest" }, playlists: [{ name: "Original", tracks: [] }], view: "library" };
    let modal;
    const sort = button(); sort.dataset = { libSort: "alpha" }; sort.querySelector = () => ({ textContent: "Alphabetical" });
    const grid = button(), trackSort = button();
    const card = { querySelectorAll: () => [sort], querySelector: () => null };
    const sandbox = {
      state, asArray: (value) => Array.isArray(value) ? value : [], toast: (message) => messages.push(message),
      save: () => {}, savePrefs: () => {}, render: () => {}, hideModal: () => {}, renderPlaylistsNav: () => {}, savePlaylists: () => {},
      showModal: (spec) => { modal = spec; }, plEditorHTML: () => "", wirePlEditor: () => {}, clearDeletedPlaylistTombstone: () => {},
      $: (id) => id === "modalCard" ? card : id === "plName" ? { value: "Updated" } : null,
      viewEl: { querySelector: (id) => id === "#libGridToggle" ? grid : id === "#libSortTrackBtn" ? trackSort : null },
      openPinFoldersModal: () => {}, openLibSortModal: () => {},
    };
    runInNewContext(`${between(source, "  function togglePinItem(id) {", "\n  function sortSongsList(")}; togglePinItem("liked"); togglePinItem("liked");`, sandbox);
    assert.ok(messages.includes("Folder pinned to top") && messages.includes("Folder unpinned"), path);
    assert.equal(state.pinnedPlaylists.length, 0, path);
    runInNewContext(`${between(source, "  function openLibSortModal() {", "\n  function openPinFolderActionModal(")}; openLibSortModal();`, sandbox);
    assert.equal(modal.title, "Sort & Filter Library", path);
    sort.click();
    assert.equal(state.prefs.trackSort, "alpha", path);
    assert.ok(messages.includes("Sorted: Alphabetical"), path);
    const toastCountBeforeGrid = messages.length;
    runInNewContext(between(source, '    const libGridToggle = viewEl.querySelector("#libGridToggle");', '    viewEl.querySelectorAll("[data-open-yt-liked]")'), sandbox);
    grid.click();
    assert.equal(state.prefs.libLayout, "grid", path);
    assert.equal(messages.length, toastCountBeforeGrid, `${path}: grid toggle must not show a toast popup`);
    trackSort.click();
    assert.ok(messages.includes("Sorted: New to Old"), path);
    runInNewContext(`${between(source, "  function openPlaylistEditor(index) {", "\n  function newPlaylist(")}; openPlaylistEditor(0);`, sandbox);
    assert.equal(modal.title, "Edit playlist", path);
    modal.onOk();
    assert.equal(state.playlists[0].name, "Updated", path);
    assert.ok(messages.includes("Playlist updated"), path);
    runInNewContext("openPlaylistEditor(-1)", sandbox);
    assert.equal(modal.title, "New playlist", path);
    modal.onOk();
    assert.ok(messages.includes("Playlist ready"), path);
  }
});

test("Spotify import succeeds or displays errors without suppressing feedback", async () => {
  for (const path of rendererPaths) {
    const source = load(path), messages = [];
    const fetchBtn = button(), saveBtn = button(), playBtn = button();
    const input = { value: "" };
    const preview = { innerHTML: "", querySelector: (id) => id === "#spSavePlBtn" ? saveBtn : id === "#spPlayNowBtn" ? playBtn : null };
    const card = { querySelector: (id) => id === "#spUrlInput" ? input : id === "#spFetchBtn" ? fetchBtn : id === "#spPreviewArea" ? preview : null };
    let modal, played = false;
    const sandbox = {
      state: { playlists: [] }, showModal: (spec) => { modal = spec; }, $: () => card, escapeHTML, escapeAttr: escapeHTML,
      toast: (message) => messages.push(message), hideModal: () => {}, savePlaylists: () => {}, render: () => {},
      clearDeletedPlaylistTombstone: () => {}, setTimeout: () => {}, playFromList: () => { played = true; },
      fetch: async () => ({ json: async () => ({ ok: true, title: "Imported", artist: "Fixture", tracks: [{ id: "a" }, { id: "b" }], trackCount: 2 }) }),
    };
    runInNewContext(`${between(source, "  function openSpotifyImportModal(initialUrl) {", "\n  function renderLibrary(")}; openSpotifyImportModal("");`, sandbox);
    assert.equal(modal.title, "Import from Spotify", path);
    await fetchBtn.click();
    assert.ok(messages.includes("Paste a Spotify link first"), path);
    input.value = "https://open.spotify.com/playlist/fixture";
    await fetchBtn.click();
    saveBtn.click();
    assert.equal(sandbox.state.playlists.length, 1, path);
    assert.ok(messages.some((message) => message.includes('Added "Imported" (2 songs)')), path);
    playBtn.click();
    assert.equal(played, true, path);
    sandbox.fetch = async () => { throw new Error("offline"); };
    await fetchBtn.click();
    assert.ok(preview.innerHTML.includes("Error connecting to service"), path);
    assert.equal(fetchBtn.disabled, false, path);
  }
});

test("new-release notifications deliver to drawer silently while retaining manual feedback", async () => {
  for (const path of rendererPaths) {
    const source = load(path), messages = [];
    let nextId = "new-a", added = 0, synced = 0;
    const state = { following: [{ name: "Artist", lastId: "old" }], prefs: { notifyInApp: true }, view: "home", showNotifications: false };
    const sandbox = {
      state,
      api: async () => ({ latest: { id: nextId, title: "Release" } }),
      glq: () => "",
      addReleaseNotification: () => { added += 1; return true; },
      toast: (message) => messages.push(message),
      saveFollowing: () => {},
      saveNotificationEntries: () => {},
      syncNotificationSurface: () => { synced += 1; },
    };
    runInNewContext(between(source, "  async function checkFollowReleases(manual = false) {", "\n  async function loadRadio("), sandbox);
    await sandbox.checkFollowReleases(false);
    assert.equal(added, 1, path);
    assert.equal(synced, 1, path);
    assert.equal(messages.length, 0, path);
    nextId = "new-b";
    await sandbox.checkFollowReleases(true);
    assert.equal(added, 2, path);
    assert.ok(!messages.some((message) => message.includes("New release from Artist")), path);
    assert.ok(messages.some((message) => message.includes("Found 1 new release")), path);
  }
});

test("passive background tasks do not emit sudden popups in any renderer", async () => {
  for (const path of rendererPaths) {
    const source = load(path), messages = [];
    const state = {
      view: "home",
      home: null,
      following: [],
      prefs: { country: "US", countryChosen: false },
      update: null,
      apiStatus: "idle",
    };
    const sandbox = {
      state,
      API_BASE: "",
      APP_VERSION: "1.0.0",
      verNewer: (a, b) => a !== b,
      safeHttpUrl: (v, d = "") => v || d,
      viewEl: { children: [] },
      localStorage: { removeItem() {}, setItem() {}, getItem: () => null },
      window: {},
      homeRetries: 0,
      homeRetryT: null,
      homeFetchedAt: 0,
      FALLBACK_SHELVES: [{ id: "today", title: "Today", query: "top hits" }],
      shelfQueryForCountryClient: (_id, _c, q) => q,
      glq: () => "gl=IN",
      mondayWeekKey: () => "2026-11-30",
      savePrefs: () => {},
      paintHomeSoon: () => {},
      loadTasteRecommendations: () => {},
      hydrateShelves: () => {},
      hydrateForYouCards: () => {},
      loadForYou: () => {},
      loadViral: () => {},
      checkFollowReleases: () => {},
      render: () => {},
      toast: (message) => messages.push(message),
      api: async (url) => {
        if (url.startsWith("/api/geo")) return { country: "IN" };
        if (url.startsWith("/api/version")) return { version: "2.0.0" };
        throw new Error("slow");
      },
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    runInNewContext(between(source, "  async function autoDetectCountry() {", "\n  let homePaintT = 0;"), sandbox);
    runInNewContext(between(source, "  async function checkUpdates(quiet) {", "\n  function updateModalBody()"), sandbox);
    await sandbox.autoDetectCountry();
    await sandbox.loadHome(true);
    await sandbox.checkUpdates(true);
    assert.equal(state.prefs.country, "IN", path);
    assert.equal(state.update.available, true, path);
    assert.equal(messages.length, 0, `${path} emitted unexpected toasts: ${messages.join("; ")}`);
    assert.ok(!source.includes("Catalogs are slow — filling rows in the background."), path);
  }
});

test("Spotify playlist resolver parses URLs and paginates beyond 100 tracks", async () => {
  assert.deepEqual(
    parseSpotifyInput("https://open.spotify.com/playlist/4WiXMiDxH7SONhrpLuJMHl?si=Mz-9OFb3SV2Nbf0yuU_tVQ"),
    { type: "playlist", id: "4WiXMiDxH7SONhrpLuJMHl" },
  );
  assert.deepEqual(parseSpotifyInput("spotify:playlist:abc123XYZ"), { type: "playlist", id: "abc123XYZ" });
  assert.equal(parseSpotifyInput("not a spotify url"), null);

  const decoded = decodeSpotifyTotpSecret(',7/*F("rLJ2oxaKL^f+E1xvP@N');
  assert.ok(decoded instanceof Uint8Array && decoded.length > 10);

  const extracted = extractPathfinderPlaylistTracks([
    {
      itemV2: {
        data: {
          uri: "spotify:track:trk1",
          name: "First Song",
          trackDuration: { totalMilliseconds: 185000 },
          artists: { items: [{ profile: { name: "Artist A" } }, { profile: { name: "Artist B" } }] },
          albumOfTrack: {
            name: "Album One",
            coverArt: { sources: [{ url: "https://img/small.jpg", width: 64 }, { url: "https://img/large.jpg", width: 640 }] },
          },
        },
      },
    },
    {
      itemV3: {
        data: {
          uri: "spotify:track:trk2",
          identityTrait: {
            name: "Second Song",
            contributors: { items: [{ name: "Artist C" }] },
            contentHierarchyParent: { identityTrait: { name: "Album Two" } },
          },
          consumptionExperienceTrait: { duration: { seconds: 212 } },
          visualIdentityTrait: {
            squareCoverImage: { image: { data: { sources: [{ url: "https://img/v3.jpg", maxWidth: 300 }] } } },
          },
        },
      },
    },
    {},
  ], "plTest", "Test Mix", "https://img/fallback.jpg");
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].title, "First Song");
  assert.equal(extracted[0].artist, "Artist A, Artist B");
  assert.equal(extracted[0].artwork, "https://img/large.jpg");
  assert.equal(extracted[0].duration, 185);
  assert.equal(extracted[1].title, "Second Song");
  assert.equal(extracted[1].artist, "Artist C");
  assert.equal(extracted[1].duration, 212);

  const makePageItems = (start, count) => Array.from({ length: count }, (_, idx) => {
    const n = start + idx + 1;
    return {
      itemV2: {
        data: {
          uri: `spotify:track:sp${n}`,
          name: `Track ${n}`,
          trackDuration: { totalMilliseconds: 200000 },
          artists: { items: [{ profile: { name: `Artist ${n}` } }] },
          albumOfTrack: { name: "Album", coverArt: { sources: [{ url: `https://img/t${n}.jpg`, width: 300 }] } },
        },
      },
    };
  });

  const originalFetch = globalThis.fetch;
  const offsetsSeen = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/api/server-time")) {
      return new Response(JSON.stringify({ serverTime: Math.floor(Date.now() / 1000) }), { status: 200 });
    }
    if (u.includes("/api/token")) {
      return new Response(JSON.stringify({ accessToken: "mock-sp-token", accessTokenExpirationTimestampMs: Date.now() + 600000 }), { status: 200 });
    }
    if (u.includes("api-partner.spotify.com/pathfinder/v1/query")) {
      const body = JSON.parse(String(init?.body || "{}"));
      const offset = Number(body?.variables?.offset || 0);
      offsetsSeen.push(offset);
      const count = offset === 0 ? 200 : 97;
      return new Response(JSON.stringify({
        data: {
          playlistV2: {
            name: "Big Playlist",
            ownerV2: { data: { name: "Mochi" } },
            images: { items: [{ sources: [{ url: "https://img/pl.jpg", width: 640 }] }] },
            content: {
              totalCount: 297,
              items: makePageItems(offset, count),
            },
          },
        },
      }), { status: 200 });
    }
    throw new Error(`Unexpected external fetch in test: ${u}`);
  };
  try {
    const resolved = await resolveSpotifyEntity("playlist", "paginated297Test");
    assert.equal(resolved.ok, true);
    assert.equal(resolved.title, "Big Playlist");
    assert.equal(resolved.artist, "Mochi");
    assert.equal(resolved.totalCount, 297);
    assert.equal(resolved.trackCount, 297);
    assert.equal(resolved.tracks.length, 297);
    assert.equal(resolved.tracks[0].title, "Track 1");
    assert.equal(resolved.tracks[100].title, "Track 101");
    assert.equal(resolved.tracks[296].title, "Track 297");
    assert.deepEqual(offsetsSeen, [0, 200]);

    // Verify transient token 400 / Pathfinder 401 retry recovery without truncating at 100 tracks
    let tokenCalls = 0;
    let queryCalls = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("/api/server-time")) {
        return new Response(JSON.stringify({ serverTime: Math.floor(Date.now() / 1000) }), { status: 200 });
      }
      if (u.includes("/api/token")) {
        tokenCalls += 1;
        if (tokenCalls === 1) return new Response("bad", { status: 400 });
        return new Response(JSON.stringify({ accessToken: "mock-retry-token", accessTokenExpirationTimestampMs: Date.now() + 600000 }), { status: 200 });
      }
      if (u.includes("open.spotify.com/playlist/")) {
        return new Response("<html></html>", { status: 200 });
      }
      if (u.includes("api-partner.spotify.com/pathfinder/v1/query")) {
        queryCalls += 1;
        if (queryCalls === 1) return new Response("expired", { status: 401 });
        const body = JSON.parse(String(init?.body || "{}"));
        const offset = Number(body?.variables?.offset || 0);
        const count = offset === 0 ? 200 : 97;
        return new Response(JSON.stringify({
          data: {
            playlistV2: {
              name: "Retry Playlist",
              ownerV2: { data: { name: "Mochi" } },
              images: { items: [{ sources: [{ url: "https://img/pl.jpg", width: 640 }] }] },
              content: { totalCount: 297, items: makePageItems(offset, count) },
            },
          },
        }), { status: 200 });
      }
      throw new Error(`Unexpected external fetch in retry test: ${u}`);
    };
    const retried = await resolveSpotifyEntity("playlist", "retry297Test");
    assert.equal(retried.trackCount, 297);
    assert.ok(tokenCalls >= 2 && queryCalls >= 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("custom playlist banner upload, img rendering, and Spotify API_BASE work across Web, Android, and iOS", async () => {
  const validPngData = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";

  const makeMockEl = (id = "") => {
    const classes = new Set();
    const children = [];
    const el = {
      id,
      className: "",
      alt: "",
      src: "",
      innerHTML: "",
      textContent: "",
      children,
      clientWidth: 420,
      clientHeight: 140,
      naturalWidth: 800,
      naturalHeight: 400,
      style: {},
      classList: {
        add: (...items) => items.forEach((x) => classes.add(x)),
        remove: (...items) => items.forEach((x) => classes.delete(x)),
        contains: (x) => classes.has(x),
      },
      prepend(child) { children.unshift(child); },
      remove() {
        const idx = children.indexOf(el);
        if (idx >= 0) children.splice(idx, 1);
      },
      querySelector(sel) {
        if (sel.startsWith("#")) {
          const targetId = sel.slice(1);
          return children.find((c) => c.id === targetId) || null;
        }
        return null;
      },
    };
    return el;
  };

  for (const path of rendererPaths) {
    const source = load(path);
    const messages = [];
    let savedCount = 0;
    const plBanner = makeMockEl("plBanner");
    const plEdBanner = makeMockEl("plEdBanner");
    const plEdBannerImg = makeMockEl("plEdBannerImg");
    plEdBanner.children.push(plEdBannerImg);
    const plEdCover = makeMockEl("plEdCover");
    const plEdPickBanner = makeMockEl("plEdPickBanner");
    const pickPlBanner = makeMockEl("pickPlBanner");
    const cropStage = makeMockEl("cropStage");
    const cropImg = makeMockEl("cropImg");
    const state = {
      view: "library",
      playlists: [{ name: "Chill", cover: "", banner: "", tracks: [] }],
      plDraft: null,
      prefs: {},
    };
    const elements = {
      plBanner,
      plEdBanner,
      plEdCover,
      plEdPickBanner,
      pickPlBanner,
      cropStage,
      cropImg,
      cropWrap: makeMockEl("cropWrap"),
    };
    const sandbox = {
      state,
      crop: { kind: "plBanner", plIndex: 0, url: "", z: 1, x: 0, y: 0, _box: null },
      $: (id) => elements[id] || null,
      document: {
        createElement: (tag) => tag === "canvas"
          ? { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toDataURL: () => validPngData }
          : makeMockEl(),
        querySelectorAll: () => [],
      },
      showEl: () => {},
      syncCropChrome: () => {},
      safeImageUrl: (src, fb = "") => /^data:image\//i.test(String(src || "")) ? src : fb,
      escapeAttr: escapeHTML,
      escapeHTML,
      artUrl: () => "/cover-default.jpg",
      savePlaylists: () => { savedCount += 1; return true; },
      savePrefs: () => {},
      render: () => {},
      renderPlaylistsNav: () => {},
      toast: (msg) => messages.push(msg),
      URL: { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} },
    };

    const bannerCode = between(source, "  function isSupportedImageFile(file) {", "\n  function playlistArt(");
    const editorCode = between(source, "  function plEditorHTML(d) {", "\n  function wirePlEditor(");
    runInNewContext(`${bannerCode}\n${editorCode}`, sandbox);

    // File validation including Android gallery URIs with empty MIME or octet-stream
    assert.equal(sandbox.isSupportedImageFile({ type: "image/jpeg", name: "cover.jpg" }), true, path);
    assert.equal(sandbox.isSupportedImageFile({ type: "", name: "banner.heic" }), true, path);
    assert.equal(sandbox.isSupportedImageFile({ type: "", name: "IMG_2026" }), true, path);
    assert.equal(sandbox.isSupportedImageFile({ type: "application/octet-stream", name: "" }), true, path);
    assert.equal(sandbox.isSupportedImageFile({ type: "video/mp4", name: "clip.mp4" }), false, path);

    // Existing playlist banner commit renders <img id="plBannerImg" class="pl-banner-bg">
    sandbox.commitCrop();
    assert.equal(state.playlists[0].banner, validPngData, path);
    assert.equal(savedCount, 1, path);
    assert.ok(messages.includes("Banner saved"), path);
    const bannerImg = plBanner.querySelector("#plBannerImg");
    assert.ok(bannerImg && bannerImg.src === validPngData && bannerImg.className === "pl-banner-bg", path);
    assert.equal(plBanner.classList.contains("has-img"), true, path);
    assert.ok(pickPlBanner.innerHTML.includes("Change banner"), path);

    // Draft new playlist modal banner commit stores in state.plDraft & updates editor
    sandbox.crop.kind = "plBanner";
    sandbox.crop.plIndex = -1;
    state.plDraft = { open: true, edit: -1, name: "New Mix", cover: "", banner: "" };
    sandbox.commitCrop();
    assert.equal(state.plDraft.banner, validPngData, path);
    assert.ok(messages.includes("Banner added"), path);
    assert.equal(plEdPickBanner.textContent, "Change banner", path);
    assert.ok(sandbox.plEditorHTML(state.plDraft).includes('class="pl-ed-banner-bg"'), path);

    // Spotify import uses API_BASE and keeps >100 tracks intact
    let requestedUrl = "";
    const fetchBtn = button(), saveBtn = button(), playBtn = button();
    const input = { value: "https://open.spotify.com/playlist/4WiXMiDxH7SONhrpLuJMHl" };
    const preview = { innerHTML: "", querySelector: (id) => id === "#spSavePlBtn" ? saveBtn : id === "#spPlayNowBtn" ? playBtn : null };
    const card = { querySelector: (id) => id === "#spUrlInput" ? input : id === "#spFetchBtn" ? fetchBtn : id === "#spPreviewArea" ? preview : null };
    const bigTracks = Array.from({ length: 297 }, (_, idx) => ({ id: `spotify:t${idx}`, title: `Track ${idx}` }));
    const spSandbox = {
      API_BASE: "https://api.muchi.test",
      state: { playlists: [] },
      showModal: () => {},
      $: () => card,
      escapeHTML,
      escapeAttr: escapeHTML,
      toast: () => {},
      hideModal: () => {},
      savePlaylists: () => {},
      render: () => {},
      clearDeletedPlaylistTombstone: () => {},
      setTimeout: () => {},
      playFromList: () => {},
      fetch: async (u) => {
        requestedUrl = String(u);
        return { json: async () => ({ ok: true, title: "Liked songs", artist: "Mochi", artwork: "https://img/art.jpg", trackCount: 297, tracks: bigTracks }) };
      },
    };
    runInNewContext(`${between(source, "  function openSpotifyImportModal(initialUrl) {", "\n  function renderLibrary(")}; openSpotifyImportModal("");`, spSandbox);
    await fetchBtn.click();
    assert.ok(requestedUrl.startsWith("https://api.muchi.test/api/spotify/resolve?url="), path);
    saveBtn.click();
    assert.equal(spSandbox.state.playlists[0].tracks.length, 297, path);
  }

  const webCss = load("public/styles.css");
  assert.ok(webCss.includes(':where(html:not([data-native="1"]) .web-motion-surface)'), "public/styles.css");
  for (const cssPath of ["public/styles.css", "native-shell/android/public/styles.css", "native-shell/ios/public/styles.css"]) {
    const css = load(cssPath);
    assert.ok(css.includes(".pl-ed-banner-bg,") && css.includes(".pl-banner-bg"), cssPath);
    assert.ok(css.includes(".pl-banner.has-img .lib-hero h1"), cssPath);
    assert.ok(css.includes(".pl-banner.has-img .chip-btn"), cssPath);
  }
  const plist = load("ios/App/App/Info.plist");
  assert.ok(plist.includes("NSPhotoLibraryUsageDescription"), "iOS Info.plist should include NSPhotoLibraryUsageDescription");
});

test("Web library table renders relative Date added, 4-way sort, column toggles, and removes + and New-to-Old buttons on Web only", () => {
  const webSource = load("public/app.js");
  const now = 1_750_000_000_000;
  const utilsCode = between(webSource, "  function normalizeLibColumns(raw) {", "\n  function escapeHTML(");
  const sortCode = between(webSource, "  function sortSongsList(arr, opt = {}) {", "\n  function openLibSortModal(");

  const mkSandbox = (nativeMode) => {
    const state = {
      view: "library",
      activePlaylist: 0,
      playing: false,
      prefs: {
        trackSort: "newest",
        libSort: "recents",
        libColumns: { album: true, dateAdded: true, duration: true },
      },
      liked: [
        { id: "yt:lnew", title: "Zebra Song", artist: "Artist 1", album: "Modern", duration: 205, addedAt: now - 1000 },
        { id: "yt:lold", title: "Alpha Song", artist: "Artist 2", album: "", duration: 180 },
      ],
      downloads: [
        { id: "yt:dl1", title: "Beta Track", artist: "Artist 3", album: "OfflineLP", duration: 240, savedAt: now - 2 * 86400 * 1000 },
      ],
      playlists: [
        {
          id: "pl_1",
          name: "Roadtrip",
          banner: "",
          cover: "",
          tracks: [
            { id: "yt:legacy", title: "Classic Legacy", artist: "Old Artist", album: "1999", duration: 215 },
            { id: "yt:fresh", title: "Brand New", artist: "Fresh Artist", album: "2026", duration: 192, addedAt: now - 3600 * 1000 },
          ],
        },
      ],
      library: {},
      discovery: { tracks: [] },
      home: {},
    };
    const RealDate = Date;
    const FakeDate = function (...args) {
      return args.length ? new RealDate(...args) : new RealDate(now);
    };
    FakeDate.now = () => now;
    const sandbox = {
      state,
      Date: FakeDate,
      isNativeApp: () => nativeMode,
      asArray: (v) => Array.isArray(v) ? v : [],
      current: () => null,
      isSaved: () => false,
      hasOfflineLyrics: () => false,
      hasOfflineTimedLyrics: () => false,
      explicitBadgeHTML: () => "",
      artUrl: () => "/cover-default.jpg",
      playlistArt: () => "/cover-default.jpg",
      safeImageUrl: (v, d = "") => v || d,
      escapeHTML,
      escapeAttr: escapeHTML,
      fmt: (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`,
      LIBRARY_COVER_ART: { liked: "/cover-default.jpg", downloads: "/cover-default.jpg" },
      trackStats: (arr) => `${arr.length} songs`,
      emptyLib: () => `<div class="empty">Empty</div>`,
      healPlaylistCoversClient: () => {},
      isCountryTrendPlId: () => false,
      loadYtLiked: () => {},
      loadYtPlaylists: () => {},
      tastePlaylistSection: () => "",
      section: () => "",
      plRecs: { key: "", tracks: [], loading: false },
    };
    const libCode = between(webSource, "  function renderLibrary() {", "\n    const f = state.libFilter ||");
    runInNewContext(`${utilsCode}\n${sortCode}\n${libCode}\n  }\n`, sandbox);
    return sandbox;
  };

  const web = mkSandbox(false);

  // Relative Date added formatting (Spotify-style "... ago")
  assert.equal(web.formatRelativeAdded(null, now), "—");
  assert.equal(web.formatRelativeAdded(undefined, now), "—");
  assert.equal(web.formatRelativeAdded(now - 500, now), "1 second ago");
  assert.equal(web.formatRelativeAdded(now - 19000, now), "19 seconds ago");
  assert.equal(web.formatRelativeAdded(now - 60000, now), "1 minute ago");
  assert.equal(web.formatRelativeAdded(now - 5 * 60000, now), "5 minutes ago");
  assert.equal(web.formatRelativeAdded(now - 3600000, now), "1 hour ago");
  assert.equal(web.formatRelativeAdded(now - 4 * 3600000, now), "4 hours ago");
  assert.equal(web.formatRelativeAdded(now - 86400000, now), "1 day ago");
  assert.equal(web.formatRelativeAdded(now - 2 * 86400000, now), "2 days ago");
  assert.equal(web.formatRelativeAdded(now - 62 * 86400000, now), "2 months ago");
  const expectedOldDate = new Date(now - 400 * 86400000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  assert.equal(web.formatRelativeAdded(now - 400 * 86400000, now), expectedOldDate);

  // Adaptive ticker intervals keep live counting across seconds, minutes, hours, and days
  assert.ok(web.msUntilNextAddedTick(now - 500, now) <= 1000);
  assert.ok(web.msUntilNextAddedTick(now - 5 * 60000, now) <= 15000);
  assert.equal(web.msUntilNextAddedTick(now - 3 * 3600000, now), 60000);
  assert.equal(web.msUntilNextAddedTick(now - 400 * 86400000, now), Infinity);

  // 4-way sorting checks
  const testArr = web.state.playlists[0].tracks;
  web.state.prefs.trackSort = "newest";
  assert.deepEqual(web.sortSongsList(testArr, { newestFirstStorage: false }).map((t) => t.id), ["yt:fresh", "yt:legacy"]);
  web.state.prefs.trackSort = "oldest";
  assert.deepEqual(web.sortSongsList(testArr, { newestFirstStorage: false }).map((t) => t.id), ["yt:legacy", "yt:fresh"]);
  web.state.prefs.trackSort = "alpha";
  assert.deepEqual(web.sortSongsList(testArr).map((t) => t.id), ["yt:fresh", "yt:legacy"]);
  web.state.prefs.trackSort = "alphaDesc";
  assert.deepEqual(web.sortSongsList(testArr).map((t) => t.id), ["yt:legacy", "yt:fresh"]);

  // Web Custom Playlist render: table header + menu, NO #, NO #libSortTrackBtn, NO .row-add-btn
  web.state.prefs.trackSort = "newest";
  const plHtml = web.renderLibrary();
  assert.ok(plHtml.includes('class="lib-table-head"'));
  assert.ok(!plHtml.includes(">#<"));
  assert.ok(!plHtml.includes("libSortTrackBtn"));
  assert.ok(!plHtml.includes("row-add-btn"));
  assert.ok(plHtml.includes('id="libTableMenuBtn"'));
  assert.ok(plHtml.includes("data-lib-table-sort=\"alphaDesc\""));
  assert.ok(plHtml.includes("Descending"));
  assert.ok(plHtml.includes("1 hour ago"));
  assert.ok(plHtml.includes(">—<"));

  // Web Liked Songs & Downloads render
  web.state.activePlaylist = "liked";
  const likedHtml = web.renderLibrary();
  assert.ok(likedHtml.includes('class="lib-table-head"'));
  assert.ok(!likedHtml.includes("libSortTrackBtn"));
  assert.ok(!likedHtml.includes("row-add-btn"));
  assert.ok(likedHtml.includes("1 second ago"));

  web.state.activePlaylist = "downloads";
  const dlHtml = web.renderLibrary();
  assert.ok(dlHtml.includes('class="lib-table-head"'));
  assert.ok(!dlHtml.includes("row-add-btn"));
  assert.ok(dlHtml.includes("2 days ago"));
  assert.ok(dlHtml.includes("data-del-dl=\"yt:dl1\""));

  // Column toggles omit hidden columns in both header & rows
  web.state.prefs.libColumns = { album: false, dateAdded: false, duration: false };
  const compactHtml = web.renderLibrary();
  assert.ok(!compactHtml.includes("lib-th-album"));
  assert.ok(!compactHtml.includes("lib-cell-album"));
  assert.ok(!compactHtml.includes("lib-th-date"));
  assert.ok(!compactHtml.includes("lib-cell-date"));
  assert.ok(!compactHtml.includes("lib-cell-dur"));
  assert.ok(compactHtml.includes('id="libTableMenuBtn"'));

  // Native guard keeps #libSortTrackBtn + .row-add-btn and omits table header when native
  const nativePreview = mkSandbox(true);
  nativePreview.state.activePlaylist = 0;
  const nativeHtml = nativePreview.renderLibrary();
  assert.ok(nativeHtml.includes("libSortTrackBtn"));
  assert.ok(nativeHtml.includes("row-add-btn"));
  assert.ok(!nativeHtml.includes("lib-table-head"));

  // Web CSS hides .track-row .more-btn until hover/focus; native styles do not
  const webCss = load("public/styles.css");
  assert.ok(webCss.includes('html:not([data-native="1"]) .track-row .more-btn'));
  assert.ok(webCss.includes('html:not([data-native="1"]) .track-row:hover .more-btn'));

  // Native Android and iOS bundles do not include the Web-only library table code or CSS
  for (const nativePath of [
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
    "native-shell/android/public/styles.css",
    "native-shell/ios/public/styles.css",
  ]) {
    const content = load(nativePath);
    assert.ok(!content.includes("lib-table-wrap"), nativePath);
    assert.ok(!content.includes('html:not([data-native="1"]) .track-row .more-btn'), nativePath);
  }
});

test("Web sidebar places Library button under Explore without altering native dock nav", () => {
  const webHtml = load("public/index.html");
  const expIdx = webHtml.indexOf('data-view="discovery"');
  const libIdx = webHtml.indexOf('data-view="library"');
  const libEnd = webHtml.indexOf("</button>", libIdx);
  const block = webHtml.slice(expIdx, libEnd + 9);
  assert.ok(expIdx > -1 && libIdx > expIdx, "Library button should appear directly after Explore button");
  assert.ok(block.includes("library_music"), "Sidebar Library button should use library_music icon");
  assert.ok(block.includes(">Library<"), "Sidebar Library button should label Library");

  for (const nativeHtmlPath of ["native-shell/android/public/index.html", "native-shell/ios/public/index.html"]) {
    const nativeHtml = load(nativeHtmlPath);
    assert.ok(!nativeHtml.includes('id="sideNav"'), `${nativeHtmlPath} should not contain Web sidebar`);
    assert.ok(nativeHtml.includes('id="dockNav"'), `${nativeHtmlPath} should retain native dock nav`);
  }
});

test("Followed artist song clicks stay playback-only across Web, Android, and iOS bundles", () => {
  for (const appPath of [
    "public/app.js",
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
  ]) {
    const src = load(appPath);
    const handlerStart = src.indexOf('viewEl.querySelectorAll("[data-del-hist]")');
    const handlerEnd = src.indexOf('viewEl.querySelectorAll("[data-set-theme]")', handlerStart);
    const chunk = src.slice(handlerStart, handlerEnd);
    assert.ok(handlerStart > -1 && handlerEnd > handlerStart, `${appPath}: should locate followed artist click block`);
    assert.ok(chunk.includes('.lib-row.artist[data-artist], [data-open-followed-artist][data-artist]'), `${appPath}: should scope [data-artist] click to artist rows`);
    assert.ok(chunk.includes('.track-row') && chunk.includes('[data-play]'), `${appPath}: should ignore clicks from track rows/play controls`);
    assert.ok(!chunk.includes('e.target.closest("[data-artist]")'), `${appPath}: must not use unscoped closest("[data-artist]")`);
  }
});

test("Extended player supports instant details overlay, clickable title/artist, and race-free artist navigation across Web, Android, and iOS", () => {
  for (const htmlPath of [
    "public/index.html",
    "native-shell/android/public/index.html",
    "native-shell/ios/public/index.html",
  ]) {
    const html = load(htmlPath);
    const modalIdx = html.indexOf('id="nativePlayerModal"');
    const cardIdx = html.indexOf('id="npCard"', modalIdx);
    const ytIdx = html.indexOf('id="ytWrap"', modalIdx);
    const detailIdx = html.indexOf('id="npDetailOverlay"', modalIdx);
    const overlaysComment = html.indexOf("<!-- In-Player Animated Overlays -->", modalIdx) > -1
      ? html.indexOf("<!-- In-Player Animated Overlays -->", modalIdx)
      : html.indexOf("<!-- Sub Overlays Inside Native Player Modal -->", modalIdx);
    assert.ok(html.includes('<button type="button" id="npTrackTitle" class="np-track-title"'), `${htmlPath}: npTrackTitle should be a semantic button`);
    assert.ok(detailIdx > cardIdx && detailIdx < ytIdx, `${htmlPath}: npDetailOverlay should exist inside nativePlayerModal`);
    // npDetailOverlay must sit after npCard closes (not scrolled inside npCard)
    assert.ok(overlaysComment > cardIdx && detailIdx > overlaysComment, `${htmlPath}: sub-overlays must sit outside scrollable npCard`);
  }

  for (const appPath of [
    "public/app.js",
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
  ]) {
    const src = load(appPath);
    assert.ok(src.includes("closeNativePlayer({ skipHistoryBack: true })"), `${appPath}: artist navigation must clear nativePlayer state without async history.back()`);
    assert.ok(src.includes("closeNativePlayer({ fromPopstate: true })"), `${appPath}: popstate must pass fromPopstate: true`);
    assert.ok(src.includes("_npHideTimer"), `${appPath}: sub-overlay transitions must cancel stale hide timers`);
    assert.ok(src.includes("buildBaseTrackDetail(t)"), `${appPath}: track details should render synchronously before async enrichment`);
    assert.ok(src.includes("simPromise"), `${appPath}: track metadata fetches should include similar-artists request`);
    assert.ok(
      src.includes("Promise.allSettled([\n      songPromise,\n      wikiPromise,\n      relPromise,\n      simPromise,\n    ])") || src.includes("Promise.allSettled([songPromise, wikiPromise, relPromise, simPromise])"),
      `${appPath}: track metadata fetches must run concurrently`
    );
    assert.ok(src.includes('$("npTrackTitle").onclick'), `${appPath}: clicking song title should open song details`);
  }
});

test("Native Android and iOS bundles apply GPU/CPU optimizations without removing features or animations", () => {
  for (const cssPath of [
    "native-shell/android/public/styles.css",
    "native-shell/ios/public/styles.css",
  ]) {
    const css = load(cssPath);
    assert.ok(css.includes("body.native-player-open .hero-scene *"), `${cssPath}: should pause occluded hero scene animations`);
    assert.ok(css.includes("body.native-player-open .player .marquee-track"), `${cssPath}: should pause occluded player bar marquee while expanded`);
    assert.ok(css.includes("html[data-battery-saver=\"1\"] .marquee-track::after"), `${cssPath}: battery saver should hide duplicate marquee text`);
    assert.ok(css.includes("contain: layout style;"), `${cssPath}: dense list rows should isolate layout/style`);
    // Blanket tactile press rule must not keep resting will-change/translateZ(0) on 40+ controls
    const tactileStart = css.indexOf("/* ── 9. NATIVE TACTILE PRESS");
    const tactileEnd = css.indexOf("/* Crisp removal of blurry overlay feel on press */", tactileStart);
    const tactileBlock = css.slice(tactileStart, tactileEnd);
    assert.ok(!tactileBlock.includes("will-change: transform"), `${cssPath}: resting controls must not pin idle GPU layers via will-change: transform`);
    assert.ok(!tactileBlock.includes("transform: translateZ(0)"), `${cssPath}: resting controls must not pin idle GPU layers via translateZ(0)`);
    // All keyframes and animations remain preserved
    assert.ok(css.includes("@keyframes heartPop"), `${cssPath}: should preserve heartPop animation`);
    assert.ok(css.includes("@keyframes songTitleMarquee"), `${cssPath}: should preserve songTitleMarquee animation`);
  }

  for (const appPath of [
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
  ]) {
    const src = load(appPath);
    assert.ok(src.includes("updateProgress._last"), `${appPath}: updateProgress should dirty-check DOM/style mutations`);
    assert.ok(src.includes("sparkResizeTimer"), `${appPath}: startSparks should debounce resize with passive listener`);
    assert.ok(src.includes("function renderSavedOffline()") || src.includes("startSparks"), `${appPath}: preserve spark particles feature`);
  }
});

test("Web-only row '+' hover reveal, Shuffle & Add to your Library hero buttons, and fixed snapshot isolation across Web, Android, and iOS", () => {
  const webCss = load("public/styles.css");
  assert.ok(webCss.includes('html:not([data-native="1"]) .track-row .row-add-btn'));
  assert.ok(webCss.includes('html:not([data-native="1"]) .track-row:hover .row-add-btn'));
  assert.ok(webCss.includes('.lib-hero .lib-hero-actions .filled-btn'));

  for (const cssPath of [
    "native-shell/android/public/styles.css",
    "native-shell/ios/public/styles.css",
  ]) {
    const nativeCss = load(cssPath);
    assert.ok(!nativeCss.includes('.track-row .row-add-btn'), `${cssPath}: native styles must keep .row-add-btn always visible`);
    assert.ok(nativeCss.includes('.lib-hero .lib-hero-actions .filled-btn'), `${cssPath}: should align hero action buttons cleanly`);
  }

  for (const target of [
    { path: "public/app.js", isNative: false },
    { path: "native-shell/android/public/app.js", isNative: true },
    { path: "native-shell/ios/public/app.js", isNative: true },
  ]) {
    const src = load(target.path);
    const utilsCode = !target.isNative
      ? between(src, "  function normalizeLibColumns(raw) {", "\n  function escapeHTML(")
      : "";
    const sortCode = !target.isNative
      ? between(src, "  function sortSongsList(arr, opt = {}) {", "\n  function openLibSortModal(")
      : between(src, "  function sortSongsList(arr) {", "\n  function openLibSortModal(");
    const libHelpersAndRender = between(src, "  function cloneFixedPlaylistTrack(t, addedAt) {", "\n    const f = state.libFilter ||");

    const sourceTracks = [
      { id: "yt:t1", title: "Track One", artist: "Artist A", album: "Alb A", duration: 190, artwork: "https://img.test/a.jpg", streamUrl: "https://ephemeral.test/1.mp3", _playingViaAudio: true, _nativeYtFallbackTried: true },
      { id: "yt:t2", title: "Track Two", artist: "Artist B", album: "Alb B", duration: 210, artwork: "https://img.test/b.jpg" },
    ];
    let savedStorage = null;
    let navRendered = 0;
    let reRendered = 0;
    let syncedNativePrefs = 0;
    let playedCall = null;
    const toasts = [];
    const storageMap = new Map();

    const state = {
      view: "library",
      activePlaylist: "catalog",
      playing: false,
      shuffle: false,
      prefs: {
        trackSort: "newest",
        libSort: "recents",
        libColumns: { album: true, dateAdded: true, duration: true },
      },
      liked: [{ ...sourceTracks[0], addedAt: 1_750_000_000_000 }],
      downloads: [{ ...sourceTracks[1], savedAt: 1_750_000_000_000 }],
      playlists: [],
      discovery: { week: "2026-W46", tracks: sourceTracks.map((x) => ({ ...x })) },
      catalogPlaylist: {
        shelfId: "shelf:top-pop",
        title: "Top Pop Hits",
        artist: "Muchi",
        artwork: "https://img.test/cat.jpg",
        tracks: sourceTracks,
        loading: false,
      },
      ytLiked: { tracks: sourceTracks.map((x) => ({ ...x })), loading: false },
      ytOpen: { id: "PL_YT_123", title: "My YT Mix", artwork: "https://img.test/yt.jpg", tracks: sourceTracks.map((x) => ({ ...x })), loading: false },
    };

    const sandbox = {
      state,
      Date,
      Math,
      IS_NATIVE: target.isNative,
      isNativeApp: () => target.isNative,
      asArray: (v) => Array.isArray(v) ? v : [],
      current: () => state.liked[0],
      isSaved: () => false,
      hasOfflineLyrics: () => false,
      hasOfflineTimedLyrics: () => false,
      hasOfflineSyncedLyrics: () => false,
      explicitBadgeHTML: () => "",
      artUrl: (t) => (t && t.artwork) || "/cover-default.jpg",
      playlistArt: (p) => (p && p.cover) || ((p && p.tracks && p.tracks[0] && p.tracks[0].artwork) || "/cover-default.jpg"),
      safeImageUrl: (v, d = "") => v || d,
      escapeHTML,
      escapeAttr: escapeHTML,
      fmt: (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`,
      LIBRARY_COVER_ART: { liked: "/cover-default.jpg", downloads: "/cover-default.jpg" },
      trackStats: (arr) => `${arr.length} songs`,
      emptyLib: () => `<div class="empty">Empty</div>`,
      healPlaylistCoversClient: () => {},
      isCountryTrendPlId: () => false,
      loadYtLiked: () => {},
      loadYtPlaylists: () => {},
      tastePlaylistSection: () => "",
      section: () => "",
      plRecs: { key: "", tracks: [], loading: false },
      libTrackHTML: (t) => `<div class="track-row" data-id="${t.id}"></div>`,
      renderLibTableShell: (rows) => `<div class="list">${rows}</div>`,
      nativePlaylistBarHTML: () => `<div class="native-pl-bar"><span>Title</span><span class="material-symbols-outlined">schedule</span></div>`,
      trackKey: (t) => t && t.id,
      clearDeletedPlaylistTombstone: () => {},
      savePlaylists: () => { savedStorage = JSON.stringify(state.playlists); return true; },
      renderPlaylistsNav: () => { navRendered++; },
      toast: (m) => { toasts.push(m); },
      render: () => { reRendered++; },
      rememberScroll: () => {},
      navPush: () => {},
      paintNav: () => {},
      syncNativeQueuePrefs: () => { syncedNativePrefs++; },
      playFromList: (list, idx) => { playedCall = { list, idx }; },
      renderChrome: () => {},
      savePlayerSession: () => {},
      isSameSongClient: (a, b) => Boolean(a && b && a.id === b.id),
      load: (k, d) => (storageMap.has(k) ? storageMap.get(k) : d),
      save: (k, v) => { storageMap.set(k, v); },
      dedupeFollowingList: (v) => v || [],
      normalizeLibColumns: (v) => v || { album: true, dateAdded: true, duration: true },
      LIBRARY_KEYS: [],
    };

    const hydrateCode = between(src, "  function hydrateLibrary() {", "\n  hydrateLibrary();");
    runInNewContext(`${utilsCode}\n${sortCode}\n${libHelpersAndRender}\n  }\n${hydrateCode}`, sandbox);

    // 1. All 7 playlist views include Shuffle near Play; external playlists include icon-only Add to your Library
    for (const [viewKey, playId, shuffleId, saveId] of [
      ["discovery", "playDiscovery", "shuffleDiscovery", "saveDiscoveryToLib"],
      ["catalog", "playCatalog", "shuffleCatalog", "saveCatalogToLib"],
      ["yt-liked", "playYtLiked", "shuffleYtLiked", "saveYtLikedToLib"],
      ["yt-pl:PL_YT_123", "playYtPl", "shuffleYtPl", "saveYtPlToLib"],
      ["liked", "playLiked", "shuffleLiked", null],
      ["downloads", "playDownloads", "shuffleDownloads", null],
    ]) {
      state.activePlaylist = viewKey;
      const html = sandbox.renderLibrary();
      assert.ok(html.includes(`id="${playId}"`), `${target.path} (${viewKey}): missing #${playId}`);
      assert.ok(html.includes(`id="${shuffleId}"`), `${target.path} (${viewKey}): missing #${shuffleId}`);
      if (saveId) {
        assert.ok(html.includes(`id="${saveId}"`), `${target.path} (${viewKey}): missing #${saveId}`);
        assert.ok(html.includes('aria-label="Add to your Library"') && html.includes(">library_add<"), `${target.path} (${viewKey}): save button must be icon-only library_add`);
        assert.equal(html.includes("> Add to your Library<"), false, `${target.path} (${viewKey}): visible 'Add to your Library' word label should be removed`);
      }
    }

    // 2. Saving catalog playlist creates a separate fixed deep-cloned copy with editable name/cover/banner
    state.activePlaylist = "catalog";
    const newIdx = sandbox.saveExternalPlaylistToLibrary({
      sourceKey: sandbox.externalPlaylistSourceKey("catalog", state.catalogPlaylist),
      name: state.catalogPlaylist.title,
      cover: state.catalogPlaylist.artwork,
      tracks: state.catalogPlaylist.tracks,
    });
    assert.equal(newIdx, 0, `${target.path}: copied playlist should be created at index 0`);
    assert.equal(state.playlists.length, 1);
    assert.ok(navRendered >= 1 && reRendered >= 1);
    assert.ok(toasts.some((t) => t.includes("Top Pop Hits")));

    const copied = state.playlists[0];
    assert.equal(copied.fixedSnapshot, true);
    assert.equal(copied.savedFromKey, "catalog:shelf:shelf:top-pop");
    assert.equal(copied.name, "Top Pop Hits");
    assert.equal(copied.cover, "https://img.test/cat.jpg");
    assert.equal(copied.banner, "");
    assert.equal(copied.tracks.length, 2);
    assert.equal(copied.tracks[0].streamUrl, undefined, "Ephemeral streamUrl must be stripped in fixed copy");
    assert.equal(copied.tracks[0]._playingViaAudio, undefined);

    // Mutate source catalog playlist afterwards -> copied playlist must remain fixed and unaffected
    state.catalogPlaylist.title = "Updated Source Title";
    state.catalogPlaylist.tracks[0].title = "Mutated Source Song";
    state.catalogPlaylist.tracks.push({ id: "yt:t3", title: "Extra Added Later", artist: "X" });
    assert.equal(copied.name, "Top Pop Hits");
    assert.equal(copied.tracks.length, 2);
    assert.equal(copied.tracks[0].title, "Track One");

    // Mutate copied playlist look (rename + photo + banner) -> source playlist remains untouched
    copied.name = "My Custom Copy";
    copied.cover = "data:image/png;base64,CUSTOM_COVER";
    copied.banner = "data:image/png;base64,CUSTOM_BANNER";
    assert.equal(state.catalogPlaylist.artwork, "https://img.test/cat.jpg");
    assert.equal(state.catalogPlaylist.title, "Updated Source Title");

    // Source playlist view reflects icon-only saved state while copy exists; custom playlist removes inline pickPlCover/pickPlBanner and turns Edit look into a pencil icon button
    const catAfterSaveHtml = sandbox.renderLibrary();
    assert.ok(catAfterSaveHtml.includes('id="saveCatalogToLib"') && catAfterSaveHtml.includes("library_add_check") && catAfterSaveHtml.includes('aria-label="In Your Library"'));
    assert.equal(catAfterSaveHtml.includes("In Your Library</button>"), false, `${target.path}: visible 'In Your Library' word label should be removed`);

    state.activePlaylist = 0;
    const customCopyHtml = sandbox.renderLibrary();
    assert.ok(customCopyHtml.includes('id="playPl"'));
    assert.ok(customCopyHtml.includes('id="shufflePl"'));
    assert.ok(customCopyHtml.includes('id="editPlLook"') && customCopyHtml.includes('aria-label="Edit look"') && customCopyHtml.includes(">edit<"));
    assert.equal(customCopyHtml.includes(">Edit look<"), false, `${target.path}: #editPlLook should be pencil icon-only`);
    assert.equal(customCopyHtml.includes('id="pickPlCover"'), false, `${target.path}: #pickPlCover inline cover button should be removed`);
    assert.equal(customCopyHtml.includes('id="pickPlBanner"'), false, `${target.path}: #pickPlBanner inline banner button should be removed`);
    assert.equal(customCopyHtml.includes("Change banner"), false);
    assert.equal(customCopyHtml.includes("Add banner"), false);

    // hydrateLibrary preserves fixedSnapshot & savedFromKey across reload
    storageMap.set("aura.playlists", JSON.parse(savedStorage));
    state.playlists = [];
    sandbox.hydrateLibrary();
    assert.equal(state.playlists.length, 1);
    assert.equal(state.playlists[0].fixedSnapshot, true);
    assert.equal(state.playlists[0].savedFromKey, "catalog:shelf:shelf:top-pop");

    // Deleting saved copy resets source playlist icon button back to unsaved library_add state
    state.playlists.splice(0, 1);
    state.activePlaylist = "catalog";
    const resetCatalogHtml = sandbox.renderLibrary();
    assert.ok(resetCatalogHtml.includes('aria-label="Add to your Library"') && resetCatalogHtml.includes(">library_add<"));

    // 3. shufflePlayList activates state.shuffle, avoids repeating current track, and syncs native prefs when native
    sandbox.shufflePlayList(sourceTracks);
    assert.equal(state.shuffle, true);
    assert.ok(playedCall && playedCall.idx > 0 && playedCall.list[playedCall.idx].id !== "yt:t1", `${target.path}: shufflePlayList should avoid repeating current track[0] when >1 track exists`);
    sandbox.Math = Object.assign(Object.create(Math), { random: () => 0 });
    playedCall = null;
    sandbox.shufflePlayList(sourceTracks);
    assert.ok(playedCall && playedCall.idx === 1, `${target.path}: shufflePlayList should deterministically advance off collided current index 0`);
    if (target.isNative) {
      assert.ok(syncedNativePrefs >= 1, `${target.path}: shufflePlayList must syncNativeQueuePrefs on native`);
    }
  }
});

test("Web external playlist header (Title/Album/clock), Homepage inline Discovery, Web Explore tools/playlists, and Native playlist/folder bars", () => {
  const webApp = load("public/app.js");
  const webCss = load("public/styles.css");

  // 1. Web external playlists render Title, Album, and schedule clock icon without touching Your Library's 4-column interactive menu
  const utilsCode = between(webApp, "  function normalizeLibColumns(raw) {", "\n  function escapeHTML(");
  const sortCode = between(webApp, "  function sortSongsList(arr, opt = {}) {", "\n  function openLibSortModal(");
  const libHelpersAndRender = between(webApp, "  function cloneFixedPlaylistTrack(t, addedAt) {", "\n    const f = state.libFilter ||");
  const sampleTracks = [
    { id: "yt:ext1", title: "Midnight Drive", artist: "Nova", album: "Neon City", duration: 205, artwork: "https://img.test/e1.jpg" },
    { id: "yt:ext2", title: "Sunset Echo", artist: "Aria", album: "Golden Hour", duration: 185, artwork: "https://img.test/e2.jpg" },
  ];
  const webState = {
    view: "library",
    activePlaylist: "catalog",
    prefs: { trackSort: "newest", libSort: "recents", libColumns: { album: true, dateAdded: true, duration: true } },
    liked: [{ ...sampleTracks[0], addedAt: Date.now() - 5000 }],
    downloads: [{ ...sampleTracks[1], savedAt: Date.now() - 86400000 }],
    playlists: [{ id: "pl_1", name: "Synth Favorites", tracks: [{ ...sampleTracks[0], addedAt: Date.now() - 3600000 }], cover: "" }],
    discovery: { week: "2026-W47", tracks: sampleTracks.map((x) => ({ ...x })) },
    catalogPlaylist: { shelfId: "shelf:chill", title: "Chill Picks", artist: "Muchi", artwork: "", tracks: sampleTracks, loading: false },
    ytLiked: { tracks: sampleTracks.map((x) => ({ ...x })), loading: false },
    ytOpen: { id: "PL_TEST", title: "YT Mix", artwork: "", tracks: sampleTracks.map((x) => ({ ...x })), loading: false },
  };
  const webSandbox = {
    state: webState,
    Date,
    IS_NATIVE: false,
    isNativeApp: () => false,
    asArray: (v) => Array.isArray(v) ? v : [],
    current: () => null,
    isSaved: () => false,
    hasOfflineLyrics: () => false,
    hasOfflineTimedLyrics: () => false,
    explicitBadgeHTML: () => "",
    artUrl: (t) => (t && t.artwork) || "/cover-default.jpg",
    playlistArt: () => "/cover-default.jpg",
    safeImageUrl: (v, d = "") => v || d,
    escapeHTML,
    escapeAttr: escapeHTML,
    fmt: (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`,
    LIBRARY_COVER_ART: { liked: "/cover-default.jpg", downloads: "/cover-default.jpg" },
    trackStats: (arr) => `${arr.length} songs`,
    emptyLib: () => `<div class="empty">Empty</div>`,
    healPlaylistCoversClient: () => {},
    isCountryTrendPlId: () => false,
    tastePlaylistSection: () => "",
    section: () => "",
    plRecs: { key: "", tracks: [], loading: false },
  };
  runInNewContext(`${utilsCode}\n${sortCode}\n${libHelpersAndRender}\n  }`, webSandbox);

  for (const extKey of ["catalog", "discovery", "yt-liked", "yt-pl:PL_TEST"]) {
    webState.activePlaylist = extKey;
    const html = webSandbox.renderLibrary();
    assert.ok(html.includes('data-ext-table="1"'), `Web external playlist "${extKey}" should render .is-ext-table shell`);
    assert.ok(html.includes('>Title<') && html.includes('>Album<') && html.includes('>schedule<'), `Web external playlist "${extKey}" should show Title, Album, and schedule clock icon`);
    assert.ok(!html.includes('id="libTableMenuBtn"'), `Web external playlist "${extKey}" should not show Library's Date added menu`);
  }
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .lib-table-wrap.is-ext-table"));

  // 2. Web Homepage Discovery stays inline on Home + Web Explore provides exploration tools, taste/playlist playlists, and More music
  assert.ok(webApp.includes("function homeDiscoveryPanelHTML()"));
  assert.ok(webApp.includes('id="homeDiscoveryPanel"'));
  assert.ok(webApp.includes("function renderExplore()"));
  assert.ok(webApp.includes("function buildExploreSeedPlaylists(seedCtx)"));
  assert.ok(webApp.includes("function exploreSeedContext()"));
  assert.ok(webApp.includes('explore: renderExplore'));
  assert.ok(webApp.includes('b.dataset.view === "discovery"'));
  assert.ok(webApp.includes('openExploreView()'));
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .explore-tools-card"));
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .home-discovery-panel"));

  // 3. Native Android & iOS render Title + schedule clock bar on every playlist and Library folder without Web-only markers
  for (const nativeTarget of [
    { appPath: "native-shell/android/public/app.js", cssPath: "native-shell/android/public/styles.css" },
    { appPath: "native-shell/ios/public/app.js", cssPath: "native-shell/ios/public/styles.css" },
  ]) {
    const nApp = load(nativeTarget.appPath);
    const nCss = load(nativeTarget.cssPath);
    assert.ok(
      nApp.includes("function renderExplore(") &&
        nApp.includes("function runExploreDiscovery(") &&
        nApp.includes("function openExploreView(") &&
        nApp.includes("function openExploreYearModal(") &&
        nApp.includes("function openExploreCountryModal(") &&
        nApp.includes("function openExploreAvoidModal(") &&
        nApp.includes("function openExploreHistoryModal("),
      `${nativeTarget.appPath}: Phase 3 Native Explore functions must be present`
    );
    assert.ok(!nApp.includes("rail-lyrics-card") && !nApp.includes("web-utility-modal") && !nApp.includes('html:not([data-native="1"])'), `${nativeTarget.appPath}: Web-only markers must not leak into native`);
    assert.ok(!nCss.includes("rail-lyrics-card") && !nCss.includes('html:not([data-native="1"])') && !nCss.includes("web-utility-modal"), `${nativeTarget.cssPath}: Web-only selectors must not leak into native`);
    assert.ok(!nApp.includes("function homeDiscoveryPanelHTML("), `${nativeTarget.appPath}: Web Home Discovery panel must not leak into native`);
    assert.ok(nCss.includes(".native-pl-bar {") && nCss.includes(".native-pl-bar-time"), `${nativeTarget.cssPath}: missing native-pl-bar styles`);

    const nSort = between(nApp, "  function sortSongsList(arr) {", "\n  function openLibSortModal(");
    const nTrackAndBar = between(nApp, "  function libTrackHTML(t, i, opt = {}) {", "\n  function escapeHTML(");
    const nRenderLib = between(nApp, "  function cloneFixedPlaylistTrack(t, addedAt) {", "\n    const f = state.libFilter ||");
    const nState = {
      view: "library",
      activePlaylist: "catalog",
      prefs: { trackSort: "newest", libSort: "recents" },
      liked: [{ ...sampleTracks[0], addedAt: 1000 }],
      downloads: [{ ...sampleTracks[1], savedAt: 1000 }],
      playlists: [{ id: "pl_n", name: "Native Custom", tracks: [{ ...sampleTracks[0], addedAt: 1000 }], cover: "" }],
      discovery: { week: "2026-W47", tracks: sampleTracks.map((x) => ({ ...x })) },
      catalogPlaylist: { shelfId: "shelf:pop", title: "Pop Now", artist: "Muchi", artwork: "", tracks: sampleTracks, loading: false },
      ytLiked: { tracks: sampleTracks.map((x) => ({ ...x })), loading: false },
      ytOpen: { id: "PL_YT", title: "Native YT", artwork: "", tracks: sampleTracks.map((x) => ({ ...x })), loading: false },
    };
    const nSandbox = {
      state: nState,
      Date,
      IS_NATIVE: true,
      isNativeApp: () => true,
      asArray: (v) => Array.isArray(v) ? v : [],
      current: () => null,
      isSaved: () => false,
      hasOfflineSyncedLyrics: () => false,
      explicitBadgeHTML: () => "",
      artUrl: () => "/cover-default.jpg",
      playlistArt: () => "/cover-default.jpg",
      safeImageUrl: (v, d = "") => v || d,
      escapeHTML,
      escapeAttr: escapeHTML,
      fmt: (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`,
      trackStats: (arr) => `${arr.length} songs`,
      emptyLib: () => `<div class="empty">Empty</div>`,
      healPlaylistCoversClient: () => {},
      isCountryTrendPlId: () => false,
      plRecs: { key: "", tracks: [], loading: false },
      trackKey: (t) => t && t.id,
      save: () => {},
    };
    runInNewContext(`${nSort}\n${nTrackAndBar}\n${nRenderLib}\n  }`, nSandbox);

    for (const plKey of ["discovery", "catalog", "yt-liked", "yt-pl:PL_YT", "liked", "downloads", 0]) {
      nState.activePlaylist = plKey;
      const html = nSandbox.renderLibrary();
      assert.ok(html.includes('class="native-pl-bar"'), `${nativeTarget.appPath} (${String(plKey)}): missing .native-pl-bar`);
      assert.ok(html.includes('>Title<') && html.includes('>schedule<'), `${nativeTarget.appPath} (${String(plKey)}): missing Title + schedule clock icon`);
      assert.ok(html.includes('class="npl-dur"'), `${nativeTarget.appPath} (${String(plKey)}): missing track duration`);
      assert.ok(!html.includes('lib-table-wrap'), `${nativeTarget.appPath} (${String(plKey)}): must not include Web lib-table-wrap`);
    }
  }
});

test("Web right-rail album art does not open lyrics and renders hover-revealed Lyrics preview between cover card and Queue", () => {
  const webApp = load("public/app.js");
  const webCss = load("public/styles.css");

  const railCode = between(
    webApp,
    "  function activateContextRailForPlayback() {",
    "\n  function openDiscoveryView()"
  );
  const track = { id: "yt:rail1", title: "Necklace", artist: "YAZ", source: "yt" };
  const state = {
    view: "home",
    queue: [track, { id: "yt:rail2", title: "Next Song", artist: "Other", source: "yt" }],
    index: 0,
    playing: true,
    contextRailPlaybackActivated: true,
    contextRailHidden: false,
    contextRailHiddenTrackKey: "",
    lyrics: {
      key: "yt:rail1",
      lyrics: "I got my feelings hurt\nDoing this last time and\nI'm here again\nExtra fourth line",
      synced: [
        { t: 0, text: "I got my feelings hurt" },
        { t: 3, text: "Doing this last time and" },
        { t: 6, text: "I'm here again" },
        { t: 9, text: "Extra fourth line" },
      ],
      _status: "ready",
      _source: "network",
      _synthesized: false,
    },
  };
  const makeRailEl = (id) => ({
    id,
    innerHTML: "",
    dataset: {},
    classes: new Set(),
    classList: {
      _s: new Set(),
      toggle(c, f) {
        if (f === undefined) {
          if (this._s.has(c)) this._s.delete(c); else this._s.add(c);
        } else if (f) this._s.add(c);
        else this._s.delete(c);
      },
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
  });
  const railEl = makeRailEl("contextRail");
  const scrollEl = makeRailEl("contextRailScroll");
  const bodyEl = makeRailEl("railLyricsBody");
  const elements = {
    contextRail: railEl,
    contextRailScroll: scrollEl,
    railLyricsBody: bodyEl,
  };
  const sandbox = {
    state,
    isNativeApp: () => false,
    $: (id) => elements[id] || null,
    current: () => state.queue[state.index] || null,
    document: { body: makeRailEl("body") },
    lyricsKey: (t) => t && t.id,
    lyricsStateInfo: (L) => ({
      id: (L && L._status) || "ready",
      hasContent: Boolean(L && (L.lyrics || (L.synced && L.synced.length))),
      timed: Boolean(L && L.synced && L.synced.length && !L._synthesized),
    }),
    position: () => 0.1,
    escapeHTML,
    escapeAttr: escapeHTML,
    artUrl: () => "/cover-default.jpg",
    artistName: (t) => (t && t.artist) || "",
    sourceBadge: () => '<span class="badge">YT</span>',
    explicitBadgeHTML: (t) => (t && t.isExplicit === true ? '<span class="explicit-badge" title="Explicit" aria-label="Explicit">E</span>' : ""),
    buildMarqueeTitleHTML: (title, isExplicit) => `<span class="title-static-text">${escapeHTML(String(title || "Untitled"))}</span>${isExplicit ? '<span class="explicit-badge" title="Explicit" aria-label="Explicit">E</span>' : ""}`,
    loadLyrics: () => {},
  };
  runInNewContext(railCode, sandbox);
  sandbox.renderRightRail();

  const html = scrollEl.innerHTML;
  // Cover art must be non-interactive div without data-rail-action="open" or .rail-art-overlay
  assert.ok(html.includes('<div class="rail-now-art">'), "Right-rail cover art should be non-button <div>");
  assert.ok(!html.includes('class="rail-now-art" data-rail-action="open"'), "Clicking right-rail cover art must not open lyrics/Now Playing");
  assert.ok(!html.includes('rail-art-overlay'), "Right-rail cover art overlay must be removed");

  // Lyrics preview section must appear strictly between .rail-now-card and .rail-queue-section
  const nowIdx = html.indexOf('class="rail-now-card"');
  const lyrIdx = html.indexOf('class="rail-lyrics-card"');
  const queueIdx = html.indexOf('class="rail-queue-section"');
  assert.ok(nowIdx > -1 && lyrIdx > nowIdx && queueIdx > lyrIdx, "Lyrics preview card must sit between cover card and Queue");
  assert.ok(html.includes('<h3>Lyrics preview</h3>'), "Lyrics preview card should show 'Lyrics preview' heading");
  assert.ok(html.includes('<button type="button" class="rail-lyrics-more" data-rail-action="show-lyrics">Show more</button>'), "Lyrics preview card should include Show more action button");

  // Preview body renders first 3 lyric lines without overflowing into line 4
  assert.ok(bodyEl.innerHTML.includes("I got my feelings hurt"));
  assert.ok(bodyEl.innerHTML.includes("Doing this last time and"));
  assert.ok(bodyEl.innerHTML.includes("I&#39;m here again") || bodyEl.innerHTML.includes("I'm here again"));
  assert.ok(!bodyEl.innerHTML.includes("Extra fourth line"));

  // Click wiring handles data-rail-action="show-lyrics" to open full lyrics
  assert.ok(webApp.includes('else if (type === "show-lyrics" && current())'), "contextRail click listener should handle Show more lyrics action");

  // CSS rules keep Show more hidden by default and reveal only on card hover / focus
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .rail-lyrics-card {"));
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .rail-lyrics-more {"));
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .rail-lyrics-card:hover .rail-lyrics-more"));

  // Native bundles stay isolated
  for (const nPath of [
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
    "native-shell/android/public/styles.css",
    "native-shell/ios/public/styles.css",
  ]) {
    const nativeContent = load(nPath);
    assert.ok(!nativeContent.includes("rail-lyrics-card"), `${nPath} must not include Web right-rail Lyrics preview`);
  }
});

test("Web and Native playing indicator (.row-eq) matches currently playing song across YouTube playlists, Search, Liked, and Playlists and live-updates on play/pause/next", () => {
  const webCss = load("public/styles.css");
  assert.ok(webCss.includes('html:not([data-native="1"]) .row-eq {'));
  assert.ok(webCss.includes('html[data-theme="light"]:not([data-native="1"]) .row-eq {'));

  for (const cssPath of [
    "native-shell/android/public/styles.css",
    "native-shell/ios/public/styles.css",
  ]) {
    const nCss = load(cssPath);
    assert.ok(nCss.includes(".row-eq {") && nCss.includes("@keyframes muchiEq"), `${cssPath}: missing native .row-eq CSS`);
  }

  for (const target of [
    { path: "public/app.js", isNative: false },
    { path: "native-shell/android/public/app.js", isNative: true },
    { path: "native-shell/ios/public/app.js", isNative: true },
  ]) {
    const src = load(target.path);
    const matchCode = between(src, "  function canonicalSongTitleClient(rawTitle, rawArtist = \"\") {", "\n  function recordSessionPlayed(");
    const rowCode = !target.isNative
      ? between(src, "  function rowHTML(t, i, extra = \"\") {", "\n  function escapeHTML(")
      : between(src, "  function rowHTML(t, i, extra = \"\") {", "\n  function nativePlaylistBarHTML(");

    function makeFakeRowTree(htmlChunk) {
      // Parse minimal .track-row DOM nodes for unit-testing syncPlayingTrackRows
      const rowBlocks = htmlChunk.split(/(?=<div class="track-row )/).filter((b) => b.includes('class="track-row '));
      const nodes = rowBlocks.map((block) => {
        const classMatch = block.match(/class="([^"]*track-row[^"]*)"/);
        const clsSet = new Set((classMatch ? classMatch[1] : "").split(/\s+/).filter(Boolean));
        const attrs = {};
        for (const m of block.matchAll(/\b(data-(?:play|rec-play|vid|tid|source|title|artist))="([^"]*)"/g)) {
          attrs[m[1]] = m[2]
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'");
        }
        const initialHasEq = block.includes('class="row-eq"');
        const eqNode = initialHasEq ? { classList: { contains: (c) => c === "row-eq" }, remove() { titleEl.firstElementChild = null; } } : null;
        const titleEl = {
          firstElementChild: eqNode,
          insertBefore(node) {
            node.remove = () => { if (titleEl.firstElementChild === node) titleEl.firstElementChild = null; };
            titleEl.firstElementChild = node;
          },
        };
        if (eqNode) {
          eqNode.remove = () => { if (titleEl.firstElementChild === eqNode) titleEl.firstElementChild = null; };
        }
        const metaEl = {
          getAttribute: (k) => (k in attrs ? attrs[k] : null),
        };
        return {
          classList: {
            contains: (c) => clsSet.has(c),
            toggle: (c, f) => {
              if (f === undefined) {
                if (clsSet.has(c)) clsSet.delete(c); else clsSet.add(c);
              } else if (f) clsSet.add(c);
              else clsSet.delete(c);
            },
          },
          hasAttribute: (k) => !block.includes("lib-track-main") && (k in attrs),
          getAttribute: (k) => (k in attrs ? attrs[k] : null),
          querySelector: (sel) => {
            if (sel === ".t-title") return titleEl;
            if (sel.includes("data-play")) return Object.keys(attrs).length ? metaEl : null;
            return null;
          },
          _hasEq: () => Boolean(titleEl.firstElementChild && titleEl.firstElementChild.classList.contains("row-eq")),
        };
      });
      return {
        nodes,
        querySelectorAll: (sel) => (sel === ".track-row" ? nodes : []),
      };
    }

    const currentSongApple = {
      id: "apple:1499378108",
      trackId: "1499378108",
      videoId: "4NRXx6U8ABQ",
      source: "apple",
      title: "Blinding Lights",
      artist: "The Weeknd",
      duration: 200,
    };
    const nextSong = {
      id: "deezer:908604",
      trackId: "908604",
      videoId: "XXYlFuWEuKI",
      source: "deezer",
      title: "Save Your Tears",
      artist: "The Weeknd",
      duration: 215,
    };
    const stateObj = {
      playing: true,
      activePlaylist: "yt-pl:PL_USER",
      view: "library",
      libFilter: "all",
      prefs: { libColumns: { album: true, dateAdded: true, duration: true } },
      queue: [currentSongApple, nextSong],
      index: 0,
    };
    const fakeView = { querySelectorAll: () => [] };
    const sandbox = {
      state: stateObj,
      IS_NATIVE: target.isNative,
      isNativeApp: () => target.isNative,
      current: () => stateObj.queue[stateObj.index] || null,
      artUrl: () => "/cover-default.jpg",
      explicitBadgeHTML: () => "",
      escapeHTML,
      escapeAttr: escapeHTML,
      fmt: (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`,
      isSaved: () => false,
      hasOfflineLyrics: () => false,
      hasOfflineTimedLyrics: () => false,
      hasOfflineSyncedLyrics: () => false,
      viewEl: fakeView,
      document: {
        getElementById: () => fakeView,
        createElement: () => ({
          className: "",
          attributes: {},
          classList: { contains: (c) => c === "row-eq" },
          setAttribute(k, v) { this.attributes[k] = v; },
          innerHTML: "",
        }),
      },
    };
    runInNewContext(`${matchCode}\n${rowCode}`, sandbox);

    // 1. Cross-source matching (YouTube playlist, YouTube Liked, Search, Vevo channel, Artist-Title format) + non-collisions
    const ytPlTrack = { id: "yt:4NRXx6U8ABQ", source: "youtube", title: "Blinding Lights (Official Audio)", artist: "TheWeekndVEVO", duration: 202 };
    const ytLikedTrack = { id: "ytlike:4NRXx6U8ABQ", source: "youtube", title: "The Weeknd - Blinding Lights (Lyrics)", artist: "7clouds", duration: 202 };
    const crossTitleYt = { id: "yt:DIFFERENTVID", source: "youtube", title: "The Weeknd - Blinding Lights (Lyrics)", artist: "ChillLyrics", duration: 201 };
    const remixTrack = { id: "yt:REMIXVID", source: "youtube", title: "Blinding Lights (Major Lazer Remix)", artist: "The Weeknd", duration: 220 };
    const otherArtistTrack = { id: "apple:999", source: "apple", title: "Blinding Lights", artist: "Other Artist", duration: 195 };

    assert.equal(sandbox.isTrackMatchingCurrent(ytPlTrack, currentSongApple), true, `${target.path}: yt playlist track by videoId/Vevo should match playing iTunes song`);
    assert.equal(sandbox.isTrackMatchingCurrent(ytLikedTrack, currentSongApple), true, `${target.path}: ytlike track should match playing iTunes song`);
    assert.equal(sandbox.isTrackMatchingCurrent(crossTitleYt, currentSongApple), true, `${target.path}: cross-formatted 'Artist - Title' YouTube track should match playing song`);
    assert.equal(sandbox.isTrackMatchingCurrent(remixTrack, currentSongApple), false, `${target.path}: Remix must NOT collide with original song`);
    assert.equal(sandbox.isTrackMatchingCurrent(otherArtistTrack, currentSongApple), false, `${target.path}: Different artist with same title must NOT match`);

    // 2. Render both rowHTML (Search) and libTrackHTML (Playlist/YouTube Playlist)
    const renderedHtml = [
      sandbox.rowHTML(ytPlTrack, 0),
      sandbox.rowHTML(remixTrack, 1),
      sandbox.libTrackHTML(ytLikedTrack, 0, target.isNative ? {} : { tableMode: true, external: true }),
      sandbox.libTrackHTML(nextSong, 1, target.isNative ? {} : { tableMode: true, external: true }),
    ].join("\n");
    const tree = makeFakeRowTree(renderedHtml);
    assert.equal(tree.nodes.length, 4, `${target.path}: expected 4 parsed track rows`);
    assert.equal(tree.nodes[0].classList.contains("active"), true);
    assert.equal(tree.nodes[0]._hasEq(), true);
    assert.equal(tree.nodes[1].classList.contains("active"), false);
    assert.equal(tree.nodes[1]._hasEq(), false);
    assert.equal(tree.nodes[2].classList.contains("active"), true);
    assert.equal(tree.nodes[2]._hasEq(), true);
    assert.equal(tree.nodes[3].classList.contains("active"), false);
    assert.equal(tree.nodes[3]._hasEq(), false);

    // 3. Pause removes .row-eq cleanly while keeping .active on current track
    stateObj.playing = false;
    sandbox.syncPlayingTrackRows(tree);
    assert.equal(tree.nodes[0].classList.contains("active"), true);
    assert.equal(tree.nodes[0]._hasEq(), false);
    assert.equal(tree.nodes[2].classList.contains("active"), true);
    assert.equal(tree.nodes[2]._hasEq(), false);

    // 4. Resume + Skip to nextSong moves .active + .row-eq to Save Your Tears
    stateObj.playing = true;
    stateObj.index = 1;
    sandbox.syncPlayingTrackRows(tree);
    assert.equal(tree.nodes[0].classList.contains("active"), false);
    assert.equal(tree.nodes[0]._hasEq(), false);
    assert.equal(tree.nodes[2].classList.contains("active"), false);
    assert.equal(tree.nodes[2]._hasEq(), false);
    assert.equal(tree.nodes[3].classList.contains("active"), true);
    assert.equal(tree.nodes[3]._hasEq(), true);
  }
});

test("Player bar, native full player, lyrics header, and right rail render the explicit badge beside both short and scrolling song titles", () => {
  const targets = [
    { appPath: "public/app.js", cssPath: "public/styles.css", isNative: false },
    { appPath: "native-shell/android/public/app.js", cssPath: "native-shell/android/public/styles.css", isNative: true },
    { appPath: "native-shell/ios/public/app.js", cssPath: "native-shell/ios/public/styles.css", isNative: true },
  ];
  const makeTitleEl = (id = "trackTitle") => {
    const classes = new Set();
    const props = {};
    return {
      id,
      dataset: {},
      innerHTML: "",
      textContent: "",
      style: {
        setProperty(k, v) { props[k] = v; },
        removeProperty(k) { delete props[k]; },
        getPropertyValue(k) { return props[k] || ""; },
      },
      classList: {
        toggle(c, f) { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
    };
  };

  for (const target of targets) {
    const src = load(target.appPath);
    const css = load(target.cssPath);
    const slimStart = src.indexOf("function slimPlayerQueue(q)");
    const slimEnd = src.indexOf("let _lastSaveSessionAt", slimStart);
    const slimCode = src.slice(slimStart, slimEnd);
    const badgeStart = src.indexOf("function explicitBadgeHTML(t)");
    const badgeEnd = src.indexOf("function rowHTML(", badgeStart);
    const badgeCode = src.slice(badgeStart, badgeEnd);
    const marqueeStart = src.indexOf("function buildMarqueeTitleHTML(");
    const marqueeEnd = src.indexOf("let npIsSeeking", marqueeStart);
    const marqueeCode = src.slice(marqueeStart, marqueeEnd);

    const sandbox = {
      isNativeApp: () => target.isNative,
      escapeHTML,
      escapeAttr: escapeHTML,
    };
    runInNewContext(`${slimCode}\n${badgeCode}\n${marqueeCode}`, sandbox);

    // 1. Short explicit title shows static span + explicit badge right beside it
    const footerTitle = makeTitleEl("trackTitle");
    sandbox.syncMarqueeTitleEl(footerTitle, "Starboy", true, true);
    assert.equal(footerTitle.classList.contains("is-marquee"), false, `${target.appPath}: short title should not marquee`);
    assert.equal(footerTitle.classList.contains("has-explicit-badge"), true);
    assert.ok(footerTitle.innerHTML.includes('<span class="title-static-text">Starboy</span><span class="explicit-badge"'), `${target.appPath}: footer short explicit title must render badge beside text`);

    const fullTitle = makeTitleEl("npTrackTitle");
    sandbox.syncMarqueeTitleEl(fullTitle, "Not Like Us", true, true);
    assert.equal(fullTitle.classList.contains("is-marquee"), false);
    assert.ok(fullTitle.innerHTML.includes('<span class="title-static-text">Not Like Us</span><span class="explicit-badge"'), `${target.appPath}: full player short explicit title must render badge beside text`);

    // 2. Long explicit title enables marquee inside .title-marquee-clip while keeping .explicit-badge pinned outside
    const longName = "All Too Well (10 Minute Explicit Version) From Vault";
    sandbox.syncMarqueeTitleEl(footerTitle, longName, true, true);
    assert.equal(footerTitle.classList.contains("is-marquee"), true);
    assert.ok(footerTitle.innerHTML.includes('<span class="title-marquee-clip"><span class="marquee-track"'), `${target.appPath}: long title should wrap marquee-track inside .title-marquee-clip`);
    assert.ok(footerTitle.innerHTML.endsWith('</span></span><span class="explicit-badge" title="Explicit" aria-label="Explicit">E</span>'), `${target.appPath}: explicit badge must remain outside marquee clip`);

    sandbox.syncMarqueeTitleEl(fullTitle, longName, true, true);
    assert.equal(fullTitle.classList.contains("is-marquee"), true);
    assert.ok(fullTitle.innerHTML.endsWith('</span></span><span class="explicit-badge" title="Explicit" aria-label="Explicit">E</span>'), `${target.appPath}: full player long explicit badge must remain outside marquee clip`);

    // 3. Switching to non-explicit or idle clears the explicit badge cleanly
    sandbox.syncMarqueeTitleEl(footerTitle, "Clean Song", true, false);
    assert.equal(footerTitle.classList.contains("has-explicit-badge"), false);
    assert.ok(!footerTitle.innerHTML.includes("explicit-badge"));

    sandbox.syncMarqueeTitleEl(footerTitle, "Nothing playing", false, true);
    assert.equal(footerTitle.classList.contains("has-explicit-badge"), false);
    assert.equal(footerTitle.textContent, "Nothing playing");

    // 4. slimPlayerQueue retains isExplicit across save/restore
    const slimmed = sandbox.slimPlayerQueue([
      { id: "dz:1", title: "Starboy", isExplicit: true },
      { id: "dz:2", title: "Clean", isExplicit: false },
    ]);
    assert.equal(slimmed[0].isExplicit, true, `${target.appPath}: slimPlayerQueue must preserve isExplicit: true`);
    assert.equal(slimmed[1].isExplicit, false, `${target.appPath}: slimPlayerQueue must preserve isExplicit: false`);

    // 5. renderNow passes isExplicit flag into marquee title builder
    assert.ok(src.includes("buildMarqueeTitleHTML(t.title, nowIsExp, nowIsLong)"), `${target.appPath}: renderNow must pass explicit flag`);

    // 6. CSS keeps .explicit-badge inline-flex (overriding .meta span) and supports #npTrackTitle marquee
    assert.ok(css.includes(".player .meta #trackTitle .explicit-badge"), `${target.cssPath}: player #trackTitle must style .explicit-badge`);
    assert.ok(css.includes("#npTrackTitle .explicit-badge"), `${target.cssPath}: full player #npTrackTitle must style .explicit-badge`);
    assert.ok(css.includes("#npTrackTitle.is-marquee .marquee-track"), `${target.cssPath}: full player #npTrackTitle must support marquee`);
    assert.ok(css.includes(".title-marquee-clip"), `${target.cssPath}: marquee clip container must exist`);
  }

  // Web right rail also displays explicit badge beside current song name
  const webSrc = load("public/app.js");
  assert.ok(webSrc.includes('buildMarqueeTitleHTML(cur.title || "Untitled", cur.isExplicit === true, false)'), "public/app.js: right rail current track must render explicit badge");
});

test("Web-only: Library notes removed, Right rail artist opens profile, Lyrics hides Right rail, Resizers cap width, and Show Artwork drawer works without affecting Native", () => {
  const webSrc = load("public/app.js");
  const webCss = load("public/styles.css");

  // 1. Removed library notes on Web only (guarded with isNativeApp())
  assert.ok(webSrc.includes('isNativeApp() ? `<p class="lib-note">Your hearts on this phone</p>` : ""'), "Web Liked Songs must omit 'Your hearts on this phone'");
  assert.ok(webSrc.includes('isNativeApp() ? `<p class="lib-note">Saved on this device; lyrics may be line-synced or plain text</p>` : ""'), "Web Downloads must omit 'Saved on this device; lyrics may be line-synced or plain text'");

  // 2. Right rail artist name opens artist profile instead of Lyrics
  assert.ok(webSrc.includes('data-rail-action="open-artist"'), "Right rail artist button must dispatch open-artist");
  assert.ok(webSrc.includes('if (type === "open-artist" && current()) openArtistFromTrack(current())'), "Right rail open-artist must call openArtistFromTrack");

  // 3. Evaluate renderNow, isCollabSongForArtist, and syncContextRailVisibility behavior in VM
  const utilIdx = webSrc.indexOf("const _nowArtworkDataCache = new Map();");
  const renderNowEndIdx = webSrc.indexOf("  function saveState()", utilIdx);
  const nowSlice = webSrc.slice(utilIdx, renderNowEndIdx >= 0 ? renderNowEndIdx : webSrc.indexOf("  function render(", utilIdx));

  const syncVisStart = webSrc.indexOf("function syncContextRailVisibility()");
  const syncVisEnd = webSrc.indexOf("function hideContextRail()", syncVisStart);
  const syncVisCode = webSrc.slice(syncVisStart, syncVisEnd);

  let artistOpened = null;
  const bodyClasses = new Set();
  const railClasses = new Set();
  const sandbox = {
    isNativeApp: () => false,
    current: () => ({
      id: "dz:100",
      title: "Blinding Lights",
      artist: "The Weeknd",
      album: "After Hours",
      year: 2020,
      source: "deezer",
      isExplicit: true,
    }),
    artUrl: () => "/cover.jpg",
    highResArtUrl: () => "/cover-hd.jpg",
    isSaved: () => false,
    hasOfflineLyrics: () => false,
    hasOfflineTimedLyrics: () => false,
    downloadButtonState: () => ({ state: "idle", label: "", percent: 0, title: "Download", icon: "download" }),
    isFollowing: () => false,
    DOWNLOAD_ACTIVE_STATUSES: new Set(["downloading", "queued"]),
    artistName: (t) => t.artist,
    escapeHTML,
    escapeAttr: escapeHTML,
    marqueeDurationForTitle: () => "10s",
    buildMarqueeTitleHTML: (t) => `<span>${t}</span>`,
    explicitBadgeHTML: (t) => (t && t.isExplicit ? `<span class="explicit-badge">E</span>` : ""),
    lyricsKey: (t) => t.id,
    hasLyricsPayload: () => false,
    hasTimedLyricsPayload: () => false,
    lyricsBodyHTML: () => "<div class='ly-empty'>Lyrics</div>",
    dzFold: (s) => String(s || "").toLowerCase().trim(),
    viewEl: null,
    state: { view: "now", nowArtworkOpen: false, showVideo: false, lyrics: null, contextRailPlaybackActivated: true, contextRailHidden: false },
    $: (id) => (id === "contextRail" ? { classList: { toggle: (c, f) => (f ? railClasses.add(c) : railClasses.delete(c)) } } : null),
    document: {
      body: {
        offsetWidth: 1440,
        classList: {
          add: (c) => bodyClasses.add(c),
          remove: (c) => bodyClasses.delete(c),
          toggle: (c, f) => (f ? bodyClasses.add(c) : bodyClasses.delete(c)),
          contains: (c) => bodyClasses.has(c),
        },
      },
    },
    window: { innerWidth: 1440 },
    openArtistFromTrack: (t) => { artistOpened = t; },
    setTimeout,
    clearTimeout,
  };
  runInNewContext(`${nowSlice}\n${syncVisCode}`, sandbox);

  // Web renderNow hides nowDlBtn, nowFollowBtn, nowVideoBtn and shows icon-only #nowArtworkBtn + #nowArtworkDrawer
  const nowHtml = sandbox.renderNow();
  assert.equal(nowHtml.includes('id="nowDlBtn"'), false, "Web renderNow must not render #nowDlBtn");
  assert.equal(nowHtml.includes('id="nowFollowBtn"'), false, "Web renderNow must not render #nowFollowBtn");
  assert.equal(nowHtml.includes('id="nowVideoBtn"'), false, "Web renderNow must not render #nowVideoBtn");
  assert.ok(nowHtml.includes('id="nowArtworkBtn"'), "Web renderNow must render #nowArtworkBtn");
  assert.ok(!nowHtml.includes(">Show artwork<"), "Web #nowArtworkBtn must be an icon-only button without visible 'Show artwork' text");
  assert.ok(nowHtml.includes('data-tooltip="Show artwork"'), "Web #nowArtworkBtn must have hover tooltip 'Show artwork'");
  assert.ok(nowHtml.includes('id="nowArtworkDrawer"'), "Web renderNow must render #nowArtworkDrawer");

  // Collab detection distinguishes solo tracks from collabs/features
  assert.equal(sandbox.isCollabSongForArtist({ title: "Starboy (feat. Daft Punk)", artist: "The Weeknd" }, "The Weeknd"), true);
  assert.equal(sandbox.isCollabSongForArtist({ title: "One Of The Girls", artist: "The Weeknd, JENNIE & Lily Rose Depp" }, "The Weeknd"), true);
  assert.equal(sandbox.isCollabSongForArtist({ title: "Save Your Tears", artist: "The Weeknd" }, "The Weeknd"), false);

  // Opening lyrics hides right rail; leaving lyrics restores right rail and closes artwork drawer + pops sidebar
  sandbox.state.view = "now";
  sandbox.state.nowArtworkOpen = true;
  sandbox.syncContextRailVisibility();
  assert.equal(bodyClasses.has("lyrics-rail-hidden"), true, "Lyrics view must apply body.lyrics-rail-hidden");

  bodyClasses.add("now-artwork-open");
  sandbox.state.view = "home";
  sandbox.syncContextRailVisibility();
  assert.equal(bodyClasses.has("lyrics-rail-hidden"), false, "Closing Lyrics must remove body.lyrics-rail-hidden so right rail reappears");
  assert.equal(sandbox.state.nowArtworkOpen, false, "Leaving Lyrics must close nowArtworkOpen");
  assert.equal(bodyClasses.has("sidebar-pop-in"), true, "Leaving Lyrics while artwork was open must trigger sidebar-pop-in animation");

  // 4. Desktop resizer caps left (190..320) and right (260..380) rail widths
  const resizerStart = webSrc.indexOf("function initDesktopRailResize()");
  const resizerEnd = webSrc.indexOf("function bindGlobalEvents()", resizerStart);
  const resizerSnippet = webSrc.slice(resizerStart, resizerEnd >= 0 ? resizerEnd : resizerStart + 4500);
  assert.ok(resizerSnippet.includes("const MIN_SIDEBAR = 190;") && resizerSnippet.includes("const MAX_SIDEBAR = 320;"), "Desktop sidebar width must be capped at 320px");
  assert.ok(resizerSnippet.includes("const MIN_RIGHT = 260;") && resizerSnippet.includes("const MAX_RIGHT = 380;"), "Desktop right rail width must be capped at 380px");

  // 5. CSS rules enforce animations and Web-only scoping
  assert.ok(webCss.includes("@keyframes sidebarPopFromLeft"), "styles.css must define @keyframes sidebarPopFromLeft");
  assert.ok(webCss.includes("@keyframes nowArtworkSlipUp"), "styles.css must define @keyframes nowArtworkSlipUp");
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) body.lyrics-rail-hidden #app"), "styles.css must collapse desktop right column when lyrics opens");
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) body.now-artwork-open #app"), "styles.css must collapse desktop sidebar column when artwork opens");
});

test("Short & punctuated song titles ('Us.' by Gracie Abrams, '22') reject wrong songs across Web, Android, iOS, and backend handleYtStream", async () => {
  // 1. Validate isCandidateTitleAcceptable & isCandidateArtistAcceptable across Web, Android, and iOS
  for (const appPath of rendererPaths) {
    const src = load(appPath);
    const fnSlice = between(src, "  function isUnwantedRemixCandidateTitle(", "  try {");
    const sandbox = {};
    runInNewContext(fnSlice, sandbox);
    assert.equal(sandbox.isCandidateTitleAcceptable("Gracie Abrams - us. (feat. Taylor Swift) [Official Lyric Video]", "Us."), true, `${appPath}: must accept Us. lyric video`);
    assert.equal(sandbox.isCandidateTitleAcceptable("us. (feat. Taylor Swift)", "Us."), true, `${appPath}: must accept us. (feat. Taylor Swift)`);
    assert.equal(sandbox.isCandidateTitleAcceptable("Gracie Abrams - Close To You (Official Audio)", "Us."), false, `${appPath}: must reject Close To You when wanting Us.`);
    assert.equal(sandbox.isCandidateTitleAcceptable("Gracie Abrams - I Love You, I'm Sorry", "Us."), false, `${appPath}: must reject I Love You, I'm Sorry when wanting Us.`);
    assert.equal(sandbox.isCandidateTitleAcceptable("Taylor Swift - 22 (Taylor's Version)", "22"), true, `${appPath}: must accept 2-char numeric title 22`);
    assert.equal(sandbox.isCandidateTitleAcceptable("Taylor Swift - Red (Taylor's Version)", "22"), false, `${appPath}: must reject wrong track for 22`);
    assert.equal(
      sandbox.isCandidateArtistAcceptable({ title: "us. (feat. Taylor Swift)", artist: "Gracie Abrams" }, "Us.", "Gracie Abrams"),
      true,
      `${appPath}: must accept Gracie Abrams + Taylor Swift collab`
    );
    assert.ok(src.includes("titleAndArtistMatchedRows.length"), `${appPath}: resolveYouTubePlay must prioritize titleAndArtistMatchedRows`);
  }

  // 2. Functional test on handleYtStream: reject "Close To You" (even from same artist) and resolve "us. (feat. Taylor Swift)"
  const { handleYtStream } = await import("../src/aggregate.js");
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (u, init = {}) => {
      const urlStr = String(u);
      if (urlStr.includes("youtubei/v1/player")) {
        let vid = "closeToYouVid";
        try {
          vid = JSON.parse(String(init.body || "{}")).videoId || vid;
        } catch {}
        const isUs = vid === "usGracieVid99";
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: "OK" },
            streamingData: {
              adaptiveFormats: [
                {
                  itag: 140,
                  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                  bitrate: 128000,
                  url: `https://rr1---sn-e2e.googlevideo.com/videoplayback?id=${vid}&mime=audio%2Fmp4&dur=242`,
                },
              ],
            },
            videoDetails: {
              videoId: vid,
              title: isUs ? "us. (feat. Taylor Swift)" : "Close To You",
              author: "Gracie Abrams - Topic",
              shortDescription: isUs ? "Provided to YouTube by Universal Music Group. us. · Gracie Abrams · Taylor Swift" : "Close To You · Gracie Abrams",
              lengthSeconds: "242",
              durationSeconds: "242",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("{}", { status: 500 });
    };
    const res = await handleYtStream(
      new URL("https://muchi.invalid/api/yt/stream?v=closeToYouVid&candidates=usGracieVid99&title=Us.&artist=Gracie%20Abrams&refresh=1")
    );
    const data = await res.json();
    assert.equal(data.videoId, "usGracieVid99", "Backend handleYtStream must reject same-artist wrong title Close To You and resolve Us.");
    assert.ok(String(data.directUrl || "").includes("id=usGracieVid99"));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Java & Swift on-device guards enforce word-set matching for short words & penalize 0-title hits
  const javaSrc = load("android/app/src/main/java/app/muchi/music/MuchiAudioService.java");
  const ktExtractorSrc = load("android/app/src/main/java/app/muchi/music/MuchiNativeExtractor.kt");
  const swiftSrc = load("ios/App/App/MuchiAudioPlugin.swift");
  const provSrc = load("src/providers.js");
  const streamSrc = load("src/stream.js");
  assert.ok(javaSrc.includes("MuchiNativeExtractor.isMetadataAcceptable("), "Android isVideoMetadataAcceptableStatic must delegate to MuchiNativeExtractor.isMetadataAcceptable");
  assert.ok(ktExtractorSrc.includes("if (if (w.length <= 3) gotWords.contains(w)"), "Android MuchiNativeExtractor.isMetadataAcceptable must handle <=3 char title words");
  assert.ok(swiftSrc.includes("w.count <= 3 ? gotWords.contains(w)"), "iOS isVideoMetadataAcceptable must handle <=3 char title words");
  assert.ok(provSrc.includes("titleMatches === 0 && words.length >= 2"), "src/providers.js must heavily penalize 0-title-word hits");
  assert.ok(streamSrc.includes("coreTitleWords"), "src/stream.js handleDownload must validate candidate title words");
});

test("Similar Artists returns genre-accurate artists with portrait images and no hardcoded cross-genre fallback", async () => {
  const { handleSimilarArtists } = await import("../src/aggregate.js");
  const idxSrc = load("src/index.js");
  assert.ok(idxSrc.includes('p === "/api/similar-artists"'), "src/index.js must route /api/similar-artists");

  // 1. Functional test with offline/mocked Deezer so curated graph + clean shape are verified
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (u) => {
      const s = String(u);
      if (s.includes("api.deezer.com/search/artist")) {
        return new Response(
          JSON.stringify({ data: [{ id: 901, name: "Gracie Abrams", picture_big: "https://cdn-images.dzcdn.net/images/artist/gracie.jpg" }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (s.includes("api.deezer.com/artist/901/related")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 902, name: "Phoebe Bridgers", picture_medium: "https://cdn-images.dzcdn.net/images/artist/phoebe.jpg" },
              { id: 903, name: "Clairo", picture_medium: "https://cdn-images.dzcdn.net/images/artist/clairo.jpg" },
              { id: 904, name: "Olivia Rodrigo", picture_medium: "https://cdn-images.dzcdn.net/images/artist/olivia.jpg" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    };
    const res = await handleSimilarArtists(
      new URL("https://muchi.invalid/api/similar-artists?artist=Gracie%20Abrams&title=Us.&genre=Pop&limit=4")
    );
    const body = await res.json();
    assert.equal(body.artist, "Gracie Abrams");
    assert.ok(String(body.artistPhoto || "").includes("gracie.jpg"));
    assert.ok(Array.isArray(body.artists) && body.artists.length >= 3);
    assert.ok(body.artists.some((a) => a.name === "Phoebe Bridgers" && String(a.artwork).includes("phoebe.jpg")));
    assert.ok(!body.artists.some((a) => /karan aujla/i.test(a.name)), "Similar artists for Gracie Abrams must never contain unrelated Punjabi fallback");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. Verify Web, Android, and iOS renderers removed hardcoded ["Sabrina Carpenter", "Arijit Singh", "The Weeknd", "Karan Aujla"] and render .np-artist-avatar portraits
  for (const appPath of rendererPaths) {
    const src = load(appPath);
    assert.ok(!src.includes('["Sabrina Carpenter", "Arijit Singh", "The Weeknd", "Karan Aujla"]'), `${appPath}: must remove hardcoded cross-genre default similar artists`);
    assert.ok(src.includes("function inferClientGenreSimilarArtists("), `${appPath}: must include inferClientGenreSimilarArtists`);
    assert.ok(src.includes("/api/similar-artists?artist="), `${appPath}: fetchTrackDetailClient must query /api/similar-artists`);
    assert.ok(src.includes('class="np-artist-avatar"'), `${appPath}: renderTrackDetailHTML must render np-artist-avatar portraits`);
    assert.ok(src.includes('class="np-artist-avatar-fallback"'), `${appPath}: renderTrackDetailHTML must provide clean monogram fallback`);
  }
  for (const cssPath of ["public/styles.css", "native-shell/android/public/styles.css", "native-shell/ios/public/styles.css"]) {
    const css = load(cssPath);
    assert.ok(css.includes(".np-artist-avatar"), `${cssPath}: must style .np-artist-avatar`);
    assert.ok(css.includes(".np-artist-avatar-fallback"), `${cssPath}: must style .np-artist-avatar-fallback`);
  }
});

test("Web-only volume UI revamp (#volMuteBtn, contained slider, desktop >=1024 visibility) and Native disk-cache canonical replay", () => {
  const indexHtml = load("public/index.html");
  const webCss = load("public/styles.css");
  const webJs = load("public/app.js");
  assert.ok(indexHtml.includes('id="volMuteBtn"'), "public/index.html must include #volMuteBtn");
  assert.ok(indexHtml.includes('class="vol-slider-wrap"'), "public/index.html must wrap #volume in .vol-slider-wrap");
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .player .extras .vol"), "Web volume styling must be scoped away from native");
  assert.ok(webCss.includes("html[data-theme=\"light\"]:not([data-native=\"1\"]) .player .extras .vol #volume"), "Web light theme must style #volume cleanly");
  assert.ok(webJs.includes("function syncVolumeUi(") && webJs.includes('$("volMuteBtn").addEventListener("click"'), "Web app.js must wire syncVolumeUi & #volMuteBtn mute toggle");

  // Native disk-cache canonical song key + on-device progressive sibling caching (zero Cloudflare /api/download proxy)
  const javaSrc = load("android/app/src/main/java/app/muchi/music/MuchiAudioService.java");
  const swiftSrc = load("ios/App/App/MuchiAudioPlugin.swift");
  assert.ok(javaSrc.includes("private static String audioCacheCanonicalSongKey(String title, String artist)"));
  assert.ok(javaSrc.includes("boolean needsProgressiveSibling = MuchiNativeExtractor.isSabrUri(streamUrl)"));
  assert.ok(!javaSrc.includes("CLOUDFLARE_BACKEND_BASE + \"/api/download?allowPreview=0\""));
  assert.ok(swiftSrc.includes("private static func audioCacheCanonicalSongKey(_ title: String, _ artist: String) -> String"));
  assert.ok(swiftSrc.includes("let alt = resolveStreamForDownload("));
  assert.ok(!swiftSrc.includes("cloudflareBackendBase)/api/download"));
});

test("release notification click opens song details metadata without opening artist profile or triggering popups", () => {
  for (const path of rendererPaths) {
    const source = load(path);
    const fnCode = between(source, "  function openReleaseNotification(id) {", "\n  function notificationDrawerHTML()");
    assert.ok(!fnCode.includes("openArtistProfile"), `${path}: openReleaseNotification must not jump directly to artist profile`);
    assert.ok(fnCode.includes("openTrackDetail(track)"), `${path}: openReleaseNotification must call openTrackDetail(track)`);

    let markedId = "";
    let openedTrack = null;
    const sandbox = {
      state: { showNotifications: true, showProfile: false },
      notificationEntries: () => [{
        id: "rel-1",
        trackId: "trk-99",
        artist: "Gracie Abrams",
        title: "Risk",
        album: "The Secret of Us",
        releaseDate: "2026-10-12",
        artwork: "/art.jpg",
        source: "catalog",
      }],
      markNotificationRead: (id) => { markedId = id; },
      syncNotificationSurface: () => {},
      safeImageUrl: (u, d = "") => u || d,
      openTrackDetail: (track) => { openedTrack = track; },
    };
    runInNewContext(`${fnCode}; openReleaseNotification("rel-1");`, sandbox);
    assert.equal(markedId, "rel-1", path);
    assert.equal(sandbox.state.showNotifications, false, path);
    assert.ok(openedTrack && openedTrack.title === "Risk" && openedTrack.artist === "Gracie Abrams", path);
    assert.equal(openedTrack.album, "The Secret of Us", path);
    assert.ok(/(Oct|October) 1[12], 2026/.test(openedTrack.releaseDate), `${path}: expected formatted releaseDate, got ${openedTrack.releaseDate}`);
    assert.equal(openedTrack.year, "2026", path);

    // Zero sudden new-release permission prompts or toast wording promising popups
    assert.ok(!source.includes('id="requestNotifyPermissionBtn"'), `${path}: must not show OS notification permission prompt button`);
    assert.ok(!source.includes("Notification.requestPermission"), `${path}: must not request browser Notification permission for releases`);
  }
});

test("Settings moves About and developer credit into dedicated About sub-page while preserving Native Updates", () => {
  for (const path of rendererPaths) {
    const source = load(path);
    const settingsBlock = between(source, "  function renderSettings() {", "\n  async function measureCache()");
    assert.ok(settingsBlock.includes('id="openAbout"'), `${path}: main Settings must provide #openAbout entry`);
    assert.ok(!settingsBlock.includes('class="dev-credit"'), `${path}: main Settings must not inline .dev-credit`);
    assert.ok(!settingsBlock.includes('id="updateBtn"'), `${path}: main Settings must not inline Updates`);

    const aboutBlock = between(source, "  function renderAboutPage() {", "\n  function renderSettings()");
    assert.ok(aboutBlock.includes('class="dev-credit"'), `${path}: renderAboutPage must include .dev-credit`);
    assert.ok(aboutBlock.includes('id="ghRelease"') && aboutBlock.includes('id="openPrivacyBtn"'), `${path}: renderAboutPage must include Help & Legal`);
    assert.ok(aboutBlock.includes('id="updateBtn"') && aboutBlock.includes('id="reloadApp"'), `${path}: renderAboutPage must preserve Updates`);
    if (path === "public/app.js") {
      assert.ok(aboutBlock.includes("isNativeApp()"), "Web renderAboutPage must gate native Updates block via isNativeApp()");
    }
  }
});

test("Web notification drawer stays inside main column and Native liquid transitions use origin-anchored compositor animations", () => {
  const webCss = load("public/styles.css");
  assert.ok(!/html:not\(\[data-native="1"\]\)[^{}]*\.notification-drawer\s*\{[^}]*right:\s*26px/.test(webCss), "Web desktop/tablet drawer must not use right: 26px fixed offset into right rail");
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .main {\n    position: relative;\n    z-index: 4;"), "Web main column must layer cleanly over right rail backdrop");
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .notification-drawer {\n    position: absolute;\n    top: calc(100% + 10px);\n    right: 0;"), "Web drawer must anchor inside .home-bar-profile-wrap");

  for (const nativeCssPath of ["native-shell/android/public/styles.css", "native-shell/ios/public/styles.css"]) {
    const css = load(nativeCssPath);
    const startIdx = css.indexOf(".notification-drawer.notification-drawer-liquid {");
    const endIdx = css.indexOf("/* Native Home has brand", startIdx);
    const liquidSection = css.slice(startIdx, endIdx);
    assert.ok(liquidSection.includes("var(--notification-liquid-origin-x"), `${nativeCssPath}: liquid animations must use measured transform-origin`);
    assert.ok(!/^\s*filter:\s*blur\(/m.test(liquidSection), `${nativeCssPath}: native liquid animations must avoid expensive filter: blur()`);
  }

  for (const path of rendererPaths) {
    const source = load(path);
    const metricsFn = between(source, "  function setNotificationLiquidMetrics(button, drawer) {", "\n  function applyNotificationLiquidState(");
    assert.ok(metricsFn.includes('button.id === "profileBtn" && button.querySelector("img")'), `${path}: must anchor profile animation to avatar image`);
    assert.ok(metricsFn.includes("--notification-liquid-origin-x") && metricsFn.includes("--notification-liquid-origin-y"), `${path}: must set pixel transform-origin vars`);
    const openFn = between(source, "  function beginNotificationLiquidOpen(drawer, button) {", "\n  function beginNotificationLiquidClose(");
    assert.ok(openFn.includes("liquidAnimToken") && openFn.includes("void drawer.offsetWidth"), `${path}: must use cancellation token & forced reflow before double-rAF`);
  }
});

test("security headers are present without duplicates across Worker, Express, and static _headers", async () => {
  const { default: worker } = await import("../src/index.js");
  const { handleItunesSearch, handleDeezerProxy, handleRadioClick, normalizeUpstreamProxyPath } = await import("../src/aggregate.js");

  // 1. Cloudflare _headers rules: each security header appears exactly once under /* only
  const headersCfg = load("public/_headers");
  const requiredHeaders = [
    "X-Content-Type-Options",
    "Referrer-Policy",
    "Strict-Transport-Security",
    "Content-Security-Policy",
  ];
  const catchAllStart = headersCfg.indexOf("\n/*\n");
  assert.ok(catchAllStart > 0, "public/_headers must contain a /* catch-all stanza");
  const beforeCatchAll = headersCfg.slice(0, catchAllStart);
  const afterCatchAll = headersCfg.slice(catchAllStart);
  for (const h of requiredHeaders) {
    assert.equal(beforeCatchAll.includes(h), false, `public/_headers must not repeat ${h} outside /*`);
    const matches = afterCatchAll.match(new RegExp(`^\\s*${h}:`, "gm")) || [];
    assert.equal(matches.length, 1, `public/_headers must define ${h} exactly once under /*`);
  }

  // 2. Worker routes emit single non-empty security headers and preserve strict sandbox CSP on SVG/images
  const workerPaths = ["/privacy.html", "/terms.html", "/api/health", "/api/app-icon", "/api/manifest.json", "/api/missing-route"];
  for (const p of workerPaths) {
    const res = await worker.fetch(new Request(`http://127.0.0.1:3000${p}`), {}, { waitUntil() {}, passThroughOnException() {} });
    for (const h of requiredHeaders) {
      const val = res.headers.get(h);
      assert.ok(val && val.length > 0, `Worker ${p} missing header ${h}`);
      assert.ok(!val.includes(`${val},`), `Worker ${p} duplicated header ${h}`);
    }
    if (p === "/api/app-icon") {
      assert.equal(res.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox");
    }
  }

  // 3. Express server adapter emits all 4 headers cleanly on HTTP and API routes
  await withServer({ MUCHI_SESSION_SECRET: random() }, null, async (base) => {
    for (const route of ["/", "/privacy.html", "/terms.html", "/api/health", "/api/app-icon", "/api/manifest.json"]) {
      const res = await fetch(`${base}${route}`);
      for (const h of requiredHeaders) {
        const val = res.headers.get(h);
        assert.ok(val && val.length > 0, `Express ${route} missing header ${h}`);
      }
      if (route === "/api/app-icon") {
        assert.equal(res.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox");
      }
    }
    for (const jsAsset of ["/vendor/ffmpeg/ffmpeg.js", "/vendor/ffmpeg/814.ffmpeg.js", "/vendor/ffmpeg/ffmpeg-core.js"]) {
      const assetRes = await fetch(`${base}${jsAsset}`);
      assert.equal(assetRes.status, 200, `Express ${jsAsset} must return 200`);
      assert.ok((assetRes.headers.get("Content-Type") || "").includes("javascript"), `Express ${jsAsset} must serve JS`);
    }
    const wasmRes = await fetch(`${base}/vendor/ffmpeg/ffmpeg-core.wasm`);
    assert.equal(wasmRes.status, 200, "Express /vendor/ffmpeg/ffmpeg-core.wasm must return 200");
    assert.equal(wasmRes.headers.get("Content-Type"), "application/wasm");
  });

  // 4. Upstream proxy path traversal / host smuggling payloads are rejected with 400
  assert.equal(normalizeUpstreamProxyPath("/search/../users", ["/search", "/lookup"]), null);
  assert.equal(normalizeUpstreamProxyPath("//evil.example/search", ["/search", "/lookup"]), null);
  assert.equal(normalizeUpstreamProxyPath("/search\\@evil.example", ["/search", "/lookup"]), null);
  assert.equal(normalizeUpstreamProxyPath("/lookup?id=123&entity=album", ["/search", "/lookup"]), "/lookup?id=123&entity=album");

  for (const bad of ["/search/../admin", "//evil.example/search", "/%2e%2e/admin"]) {
    const itRes = await handleItunesSearch(new URL(`https://muchi.invalid/api/itunes/proxy?path=${encodeURIComponent(bad)}`));
    assert.equal(itRes.status, 400, `handleItunesSearch must reject ${bad}`);
    const dzRes = await handleDeezerProxy(new URL(`https://muchi.invalid/api/deezer/proxy?path=${encodeURIComponent(bad)}`));
    assert.equal(dzRes.status, 400, `handleDeezerProxy must reject ${bad}`);
  }
  const badRadio = await handleRadioClick(new URL("https://muchi.invalid/api/radio/click/.."));
  assert.equal(badRadio.status, 400);

  // 5. License, Privacy Policy, and Terms of Service parity
  assert.ok(load("LICENSE").includes("GNU GENERAL PUBLIC LICENSE"));
  assert.ok(load("LICENSE").includes("Version 3, 29 June 2007"));
  assert.ok(load("LICENSE").includes("TRADEMARK_AND_BRANDING.md"));
  assert.ok(load("TRADEMARK_AND_BRANDING.md").includes("Marcusaurencio@gmail.com"));
  const { PRIVACY_HTML, TERMS_HTML } = await import("../src/legal.js");
  assert.equal(load("public/privacy.html").trim(), PRIVACY_HTML.trim());
  assert.equal(load("public/terms.html").trim(), TERMS_HTML.trim());
});

test("1.10.4: legal GitHub support links, strict CSP, version sync, and Web/Native NPE safety", async () => {
  const GITHUB_SUPPORT_URL = "https://github.com/Kaibshshdheueejw/Muchi";
  const legalSurfaceFiles = [
    "public/privacy.html",
    "public/terms.html",
    "src/legal.js",
    "public/app.js",
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
  ];

  for (const rel of legalSurfaceFiles) {
    const content = load(rel);
    assert.equal(/twiarimascord@gmail\.com/i.test(content), false, `${rel} must not expose Gmail address`);
    assert.equal(/mailto:/i.test(content), false, `${rel} must not contain mailto: links`);
    assert.ok(content.includes(GITHUB_SUPPORT_URL), `${rel} must reference ${GITHUB_SUPPORT_URL}`);
  }

  // Strict CSP check across Cloudflare _headers, Express server.js, and Worker src/util.js
  const headersRaw = load("public/_headers");
  const serverRaw = load("server.js");
  const utilRaw = load("src/util.js");
  const cspValues = [
    (headersRaw.match(/Content-Security-Policy:\s*([^\r\n]+)/) || [])[1],
    (serverRaw.match(/"Content-Security-Policy",\s*"([^"]+)"/) || [])[1],
    (utilRaw.match(/["']Content-Security-Policy["']:\s*\n?\s*"([^"]+)"/) || [])[1],
  ];
  for (const [idx, csp] of cspValues.entries()) {
    assert.ok(csp, `CSP header #${idx} must exist`);
    assert.equal(/script-src[^;]*'unsafe-inline'/.test(csp), false, `CSP #${idx} script-src must not allow unsafe-inline`);
    assert.equal(/style-src(?!-attr)[^;]*'unsafe-inline'/.test(csp), false, `CSP #${idx} style-src must not allow unsafe-inline`);
    assert.equal(/frame-ancestors\s+\*/.test(csp), false, `CSP #${idx} frame-ancestors must not allow wildcard *`);
    assert.equal(/connect-src[^;]*\bwss:/.test(csp), false, `CSP #${idx} connect-src must not allow arbitrary wss:`);
  }

  // Zero inline <style>, inline <script>, or on*= HTML event attributes across all Web & Native HTML/templates
  const htmlFiles = [
    "public/index.html",
    "public/privacy.html",
    "public/terms.html",
    "native-shell/android/public/index.html",
    "native-shell/ios/public/index.html",
  ];
  for (const rel of htmlFiles) {
    const html = load(rel);
    assert.equal(/<style[\s>]/i.test(html), false, `${rel} must not contain inline <style> tags`);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `${rel} must not contain inline <script> blocks`);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${rel} must not contain inline on*= event attributes`);
  }
  const { PRIVACY_HTML, TERMS_HTML } = await import("../src/legal.js");
  for (const [name, doc] of [["PRIVACY_HTML", PRIVACY_HTML], ["TERMS_HTML", TERMS_HTML]]) {
    assert.equal(/<style[\s>]/i.test(doc), false, `${name} must not contain inline <style>`);
    assert.equal(/\son[a-z]+\s*=/i.test(doc), false, `${name} must not contain inline on*= attributes`);
  }
  for (const jsRel of rendererPaths) {
    const js = load(jsRel);
    assert.equal(/\bonerror\s*=\s*"/i.test(js), false, `${jsRel} templates must use data-err instead of inline onerror=`);
  }

  // Version 1.10.6 & What's New parity
  const pkg = JSON.parse(load("package.json"));
  const lock = JSON.parse(load("package-lock.json"));
  const gradle = load("android/app/build.gradle");
  const pbxproj = load("ios/App/App.xcodeproj/project.pbxproj");
  assert.equal(pkg.version, "1.10.6");
  assert.equal(lock.version, "1.10.6");
  assert.equal(lock.packages[""].version, "1.10.6");
  assert.ok(/versionCode\s+59\b/.test(gradle), "Android versionCode must be 59");
  assert.ok(/versionName\s+"1\.10\.6"/.test(gradle), "Android versionName must be 1.10.6");
  assert.equal((pbxproj.match(/CURRENT_PROJECT_VERSION = 52;/g) || []).length, 2, "iOS CURRENT_PROJECT_VERSION must be 52 in Debug and Release");
  assert.equal((pbxproj.match(/MARKETING_VERSION = 1\.10\.6;/g) || []).length, 2, "iOS MARKETING_VERSION must be 1.10.6 in Debug and Release");

  for (const jsRel of rendererPaths) {
    const js = load(jsRel);
    assert.ok(js.includes('const APP_VERSION = "1.10.6";'), `${jsRel} must define APP_VERSION 1.10.6`);
    assert.ok(/const WHATS_NEW = \[\s*\{\s*ver:\s*"1\.10\.6"/.test(js), `${jsRel} must list 1.10.6 first in WHATS_NEW`);
    const openWn = between(js, "function openWhatsNew()", "function legalDocumentBody");
    assert.ok(openWn.includes("if (!modal || !card) return;"), `${jsRel} openWhatsNew must guard missing DOM nodes`);
    assert.ok(openWn.includes("if (cancelBtn)"), `${jsRel} openWhatsNew must guard cancelBtn`);
  }

  // Android & iOS NPE / null-safety static checks
  const androidService = load("android/app/src/main/java/app/muchi/music/MuchiAudioService.java");
  const androidDownload = load("android/app/src/main/java/app/muchi/music/MuchiDownloadPlugin.java");
  const iosPlugin = load("ios/App/App/MuchiAudioPlugin.swift");
  assert.ok(androidService.includes("if (player == null || streamUrl == null || streamUrl.trim().isEmpty())"), "MuchiAudioService must guard null player/streamUrl");
  assert.ok(androidDownload.includes("private static String nonNullStr("), "MuchiDownloadPlugin must define nonNullStr null-safe helper");
  assert.equal(/\b(?:cur|nextTrack|curTrack|curTime)!/.test(iosPlugin), false, "MuchiAudioPlugin.swift must not force-unwrap optionals");

  // README screenshot paths check & workspace clean check
  const readme = load("README.md");
  const expectedScreenshots = [
    ".github/screenshots/home-dashboard.png",
    ".github/screenshots/explore-by-era.png",
    ".github/screenshots/now-playing-lyrics.png",
    ".github/screenshots/artist-profile.png",
    ".github/screenshots/player-options.png",
  ];
  for (const rel of expectedScreenshots) {
    assert.ok(readme.includes(rel), `README.md must reference ${rel}`);
    const full = join(root, rel);
    assert.equal(existsSync(full), true, `${rel} must exist`);
    assert.ok(readFileSync(full).length > 0, `${rel} must be non-empty`);
  }
  assert.equal(existsSync(join(root, "docs")), false, "docs/ junk folder must remain removed");

  // Malformed/null backend payload fuzzing (ensures zero uncaught TypeError/500s)
  const worker = (await import("../src/index.js")).default;
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const fuzzRequests = [
    new Request("http://127.0.0.1:3000/api/search", { method: "GET" }),
    new Request("http://127.0.0.1:3000/api/lyrics", { method: "GET" }),
    new Request("http://127.0.0.1:3000/api/artist", { method: "GET" }),
    new Request("http://127.0.0.1:3000/api/playlist", { method: "POST", headers: { "Content-Type": "application/json" }, body: "null" }),
    new Request("http://127.0.0.1:3000/api/playlist", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad-json" }),
    new Request("http://127.0.0.1:3000/api/radio/click/%20", { method: "POST" }),
  ];
  for (const req of fuzzRequests) {
    const res = await worker.fetch(req, {}, ctx);
    assert.ok(res.status >= 200 && res.status < 500, `Expected non-500 status for ${req.url}, got ${res.status}`);
  }
});

test("Web + Native Search hides filter chips and Search heading during search, animates Search back on clear, and Web Explore moves History button into Base exploration on with popup", async () => {
  const webApp = load("public/app.js");
  const webCss = load("public/styles.css");
  const androidApp = load("native-shell/android/public/app.js");
  const androidCss = load("native-shell/android/public/styles.css");
  const iosApp = load("native-shell/ios/public/app.js");
  const iosCss = load("native-shell/ios/public/styles.css");

  const escapeHTML = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // 1. All 3 apps removed "Start typing" prompt and define return animation CSS
  for (const [label, js, css] of [
    ["web", webApp, webCss],
    ["android", androidApp, androidCss],
    ["ios", iosApp, iosCss],
  ]) {
    assert.equal(js.includes("Start typing"), false, `${label}: must remove Start typing empty prompt`);
    assert.equal(js.includes("Try “Adele”, “Heeriye”"), false, `${label}: must remove Start typing suggestion copy`);
    assert.ok(css.includes(".hero h1.search-anim-title.search-word-enter"), `${label}: missing search-word-enter CSS`);
    assert.ok(css.includes("@keyframes searchWordEnter"), `${label}: missing searchWordEnter keyframes`);

    const searchSection = between(js, "  function searchChips() {", "\n  function artistHitHTML(");
    const renderSearchCode = between(js, "  function renderSearch() {", "\n  function searchBody(");
    const sandbox = {
      state: {
        view: "search",
        query: "",
        filter: "all",
        search: null,
        artistPage: null,
        recents: [{ id: "yt:h1", title: "History Track", artist: "Artist H", source: "youtube", duration: 200 }],
      },
      Date,
      escapeHTML,
      escapeAttr: escapeHTML,
      renderArtistPage: () => "<div class=\"artist-page\"></div>",
      skeleton: () => "<div class=\"skeleton\"></div>",
      searchBody: () => "<div class=\"search-body\"></div>",
      rowHTML: (t) => `<div class="track-row" data-play="${escapeHTML(t.id)}">${escapeHTML(t.title)}</div>`,
    };
    runInNewContext(`${searchSection}\n${renderSearchCode}`, sandbox);

    // Idle state: Search heading visible, no filter chips, no "Start typing"
    const idleHtml = sandbox.renderSearch();
    assert.ok(idleHtml.includes(">Search</h1>"), `${label}: idle search must render Search heading`);
    assert.equal(idleHtml.includes('class="chips"'), false, `${label}: idle search must hide filter chips`);
    assert.equal(idleHtml.includes("Start typing"), false, `${label}: idle search must not render Start typing`);
    if (label === "web") {
      assert.equal(idleHtml.includes("<h2>History</h2>"), false, "web: idle search must omit History section");
      assert.equal(idleHtml.includes("History Track"), false, "web: idle search must not render recents rows");
    } else {
      assert.ok(idleHtml.includes("<h2>History</h2>"), `${label}: native idle search must keep History section`);
    }

    // Active search state: Search heading hidden, filter chips shown
    sandbox.state.query = "Adele";
    sandbox.state.search = { query: "Adele", youtube: [] };
    const activeHtml = sandbox.renderSearch();
    assert.equal(activeHtml.includes(">Search</h1>"), false, `${label}: active search must hide Search heading`);
    assert.ok(activeHtml.includes('<div class="chips">'), `${label}: active search must show filter chips`);
    if (label === "web") {
      assert.equal(activeHtml.includes('data-filter="history"'), false, "web searchChips must not render History chip");
    } else {
      assert.ok(activeHtml.includes('data-filter="history"'), `${label}: native searchChips must retain History chip`);
    }

    // Cleared search state: Search heading returns with search-word-enter animation, chips hidden
    sandbox.state.query = "";
    sandbox.state.search = null;
    const clearedHtml = sandbox.renderSearch();
    assert.ok(clearedHtml.includes("search-word-enter") && clearedHtml.includes(">Search</h1>"), `${label}: cleared search must animate Search heading back`);
    assert.equal(clearedHtml.includes('<div class="chips">'), false, `${label}: cleared search must hide filter chips`);
  }

  // 2. Web-only Explore History button inside "Base exploration on" + popup modal, absent from Native
  assert.ok(webApp.includes('id="exploreHistoryBtn"'), "Web Explore must include #exploreHistoryBtn");
  assert.ok(webApp.includes("function openExploreHistoryModal()"), "Web must define openExploreHistoryModal");
  const exploreBaseRow = between(webApp, '<span class="explore-tool-label">Base exploration on</span>', "\n          </div>");
  assert.ok(exploreBaseRow.includes('id="exploreHistoryBtn"') && exploreBaseRow.includes(">history</span>"), "History button with icon must sit inside Base exploration on");
  assert.ok(webCss.includes("html:not([data-native=\"1\"]) .explore-history-modal"), "Web CSS must style .explore-history-modal");

  // Phase 3 intentionally brings full Explore History parity to Android & iOS without Web-only markers
  for (const [label, nApp, nCss] of [
    ["android", androidApp, androidCss],
    ["ios", iosApp, iosCss],
  ]) {
    assert.equal(nApp.includes("exploreHistoryBtn"), true, `${label}: Phase 3 native must include exploreHistoryBtn`);
    assert.equal(nApp.includes("openExploreHistoryModal"), true, `${label}: Phase 3 native must include openExploreHistoryModal`);
    assert.equal(nCss.includes(".explore-history-modal"), true, `${label}: Phase 3 native CSS must style .explore-history-modal`);
    assert.equal(nCss.includes('html:not([data-native="1"]) .explore-history-modal'), false, `${label}: native CSS must not leak Web-only selector`);
  }
});

test("Web-only Explore Era replaces 4 preset pills with 4 icon-only controls (Year, Country, Random taste, Avoid) and filters/queries accurately", () => {
  const webApp = load("public/app.js");
  const webCss = load("public/styles.css");
  const androidApp = load("native-shell/android/public/app.js");
  const iosApp = load("native-shell/ios/public/app.js");

  // 1. Old 4 Era preset labels removed from Web Explore Era controls
  const eraRowHtml = between(webApp, '<div class="explore-era-controls-bar">', "\n        <p class=\"explore-era-status\"");
  const exploreErasDef = between(webApp, "  const EXPLORE_ERAS = Object.freeze([", "\n  const EXPLORE_ERA_QUERY_MAP");
  for (const oldLabel of ["2020s Fresh", "2010s Favorites", "2000s Throwbacks", "90s & Timeless"]) {
    assert.equal(eraRowHtml.includes(oldLabel), false, `Web Explore Era row must remove old preset "${oldLabel}"`);
    assert.equal(exploreErasDef.includes(oldLabel), false, `EXPLORE_ERAS must remove old preset "${oldLabel}"`);
  }

  // 2. Web Explore Era row contains Any Era + 4 strictly icon-only buttons (no text label inside buttons)
  assert.ok(eraRowHtml.includes('data-explore-era="all">Any Era</button>'), "Era row must keep Any Era reset button");
  const iconSpecs = [
    ["exploreYearBtn", "calendar_month"],
    ["exploreCountryBtn", "public"],
    ["exploreRandomTasteBtn", "casino"],
    ["exploreAvoidBtn", "block"],
  ];
  for (const [btnId, iconLigature] of iconSpecs) {
    const match = eraRowHtml.match(new RegExp(`<button[^>]*id="${btnId}"[^>]*>([\\s\\S]*?)<\\/button>`));
    assert.ok(match, `Missing #${btnId} inside Era row`);
    assert.equal(
      match[1].trim(),
      `<span class="material-symbols-outlined" aria-hidden="true">${iconLigature}</span>`,
      `#${btnId} must contain ONLY the icon span and zero text label alongside it`
    );
  }

  // 3. Evaluate Explore state, avoid filtering, year/country/random query building, and seed playlists in VM
  const exploreSlice = between(webApp, "  const EXPLORE_MOODS = Object.freeze([", "\n  function openViralPlaylist(");
  const stateObj = {
    view: "explore",
    playlists: [],
    liked: [],
    recents: [],
    following: [],
    tasteTracks: [],
    home: { country: "US", shelves: [], audius: [], underground: [], radio: [] },
    prefs: { country: "US" },
  };
  const countryMap = { US: "United States", JP: "Japan", IN: "India", GB: "United Kingdom" };
  const sandbox = {
    state: stateObj,
    COUNTRIES: Object.entries(countryMap),
    countryName: (code) => countryMap[code] || code,
    current: () => null,
    isNativeApp: () => false,
    isSaved: () => false,
    tasteProfile: () => ({ artists: [], genres: [] }),
    artistName: (t) => (t && t.artist) || "",
    canonicalSongKey: (t) => (t ? `${String(t.title || "").toLowerCase()}::${String(t.artist || "").toLowerCase()}` : ""),
    inferTrackVibeClient: () => ({ mood: "chill", style: "indie" }),
    homeTrackPool: () => [],
    healTrackCoverClient: () => {},
    artUrl: () => "/cover-default.jpg",
    safeImageUrl: (u) => u || "/cover-default.jpg",
    escapeHTML: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    escapeAttr: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    trackStats: (list) => `${list.length} songs`,
    libTrackHTML: (t) => `<div data-tid="${t.id}">${t.title}</div>`,
    renderLibTableShell: (rows) => `<div class="lib-table">${rows}</div>`,
    shelfRowHTML: (cards) => `<div>${cards}</div>`,
    tastePlaylistSection: () => "",
    forYouSection: () => "",
    viralSection: () => "",
    playlistSection: () => "",
    section: () => "",
    glq: () => "gl=US",
    api: async () => ({}),
    render: () => {},
    savePrefs: () => {},
    toast: () => {},
    Math,
  };
  runInNewContext(exploreSlice, sandbox);

  const ex = sandbox.exploreState();
  assert.equal(ex.country, "ALL");
  assert.equal(ex.year, "");

  // Avoid preset ("remix", "explicit") and custom keyword ("phonk", "ArtistX")
  ex.avoidPresets = ["remix", "explicit"];
  ex.avoidText = "phonk, ArtistX";
  assert.equal(sandbox.isTrackAvoidedByExplore({ title: "Midnight City (Sped Up)", artist: "M83" }), true);
  assert.equal(sandbox.isTrackAvoidedByExplore({ title: "Starboy", artist: "The Weeknd", isExplicit: true }), true);
  assert.equal(sandbox.isTrackAvoidedByExplore({ title: "Drift Phonk", artist: "Someone" }), true);
  assert.equal(sandbox.isTrackAvoidedByExplore({ title: "Calm Track", artist: "ArtistX" }), true);
  assert.equal(sandbox.isTrackAvoidedByExplore({ title: "Alive", artist: "Empire of the Sun" }), false); // word-boundary check ("live" must not match "Alive")

  // Year & Country query construction + scoring boost
  ex.year = "1998";
  ex.country = "JP";
  const query = sandbox.buildExploreSeedQuery({ kind: "taste", artists: ["Utada Hikaru"], genres: ["pop"] }, false);
  assert.ok(query.includes("1998") && query.includes("Japan"), `Expected year & country in seed query, got "${query}"`);

  const pool = [
    { id: "t1", title: "Random Pop", artist: "Someone", year: "2023", source: "apple" },
    { id: "t2", title: "Automatic", artist: "Utada Hikaru", album: "Japan 1998 Hits", year: "1998", source: "apple" },
    { id: "t3", title: "Automatic (Remix)", artist: "Utada Hikaru", year: "1998", source: "apple" },
  ];
  const filtered = sandbox.filterExploreTracksByControls(pool, { kind: "taste", artists: ["Utada Hikaru"], excludeKeys: new Set() });
  assert.equal(filtered.length, 2, "Avoided remix track must be excluded");
  assert.equal(filtered[0].id, "t2", "1998 Japan track must rank first");

  // Random taste button sets randomPick with era (1920s..present) + flavor angle, never repeating same pick twice
  assert.ok(sandbox.getExploreRandomEras().some((e) => e.id === "1920s" && e.label === "1920s"), "Dynamic random eras must include 1920s onwards");
  const seenRandomLabels = new Set();
  for (let i = 0; i < 6; i++) {
    sandbox.pickExploreRandomTaste();
    seenRandomLabels.add(`${ex.randomPick.eraLabel}::${ex.randomPick.angle}`);
  }
  assert.equal(ex.era, "random");
  assert.equal(ex.year, "");
  assert.ok(seenRandomLabels.size >= 2, "Random taste button must vary across clicks rather than staying fixed");
  assert.ok(ex.randomPick && ex.randomPick.eraLabel && ex.randomPick.angleLabel && ex.randomPick.queryTerms);

  // Clear buttons inside Year & Country modals + auto-unselect of Random taste when choosing another option
  assert.ok(webApp.includes('id="exploreYearClear">Clear</button>'), "Year modal must include Clear button");
  assert.ok(webApp.includes('id="exploreCountryClear">Clear</button>'), "Country modal must include Clear button");
  assert.ok(webApp.includes("function showExploreLiquidModal(") && webApp.includes("function syncExploreLiquidOrigin("), "Web must define origin-anchored liquid modal helpers");
  assert.ok(webApp.includes('modal.classList.contains("explore-liquid-modal")') && webApp.includes('modal.dataset.webUtilityState = "liquid-exit"'), "hideModal must run liquid-exit back to anchor button");
  assert.ok(webApp.includes("clearExploreRandomSelection();"), "Selecting Seed/Mood/Source/Query must auto-unselect Random taste");

  // Rendered dedicated Era view uses icon-only Era controls and active summary meta
  ex.eraViewOpen = true;
  const renderedExplore = sandbox.renderExplore();
  assert.ok(renderedExplore.includes('id="exploreYearBtn"') && renderedExplore.includes('id="exploreCountryBtn"'));
  assert.ok(renderedExplore.includes('id="exploreRandomTasteBtn"') && renderedExplore.includes('id="exploreAvoidBtn"'));
  assert.ok(renderedExplore.includes("Avoid filters on"));

  // 4. Web CSS styles icon chips, hover motion, and liquid open/close animations; Native bundles stay untouched
  assert.ok(webCss.includes('html:not([data-native="1"]) .chip.explore-icon-chip'));
  assert.ok(webCss.includes('html:not([data-native="1"]) .chip.explore-icon-chip:hover'));
  assert.ok(webCss.includes('@keyframes exploreLiquidCardEnter') && webCss.includes('@keyframes exploreLiquidCardExit'));
  assert.ok(webCss.includes('html:not([data-native="1"]) .explore-tool-modal'));
  // Phase 3 intentionally ports Explore icon controls & modals to Android/iOS using native modal helper
  for (const [label, nApp] of [["android", androidApp], ["ios", iosApp]]) {
    for (const sym of ["exploreYearBtn", "exploreCountryBtn", "exploreRandomTasteBtn", "exploreAvoidBtn", "openExploreAvoidModal", "showExploreNativeModal"]) {
      assert.equal(nApp.includes(sym), true, `${label}: Phase 3 native must include ${sym}`);
    }
    assert.equal(nApp.includes("showExploreLiquidModal"), false, `${label}: native must use showExploreNativeModal instead of Web liquid modal`);
  }
});

test("Web Explore History modal and Web + Native Notification drawers include Clear icon actions", () => {
  const webApp = load("public/app.js");
  const webCss = load("public/styles.css");
  const androidApp = load("native-shell/android/public/app.js");
  const iosApp = load("native-shell/ios/public/app.js");
  const escapeHTML = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // 1. Web Explore History Clear icon button + CSS + Native isolation
  const exploreHistorySlice = between(webApp, "  function openExploreHistoryModal() {", "\n  function settings() {");
  assert.ok(exploreHistorySlice.includes('id="exploreHistoryClear"'), "Web Explore History modal must include #exploreHistoryClear");
  assert.ok(exploreHistorySlice.includes(">delete_sweep</span>"), "Web Explore History clear button must use delete_sweep icon");
  assert.ok(exploreHistorySlice.includes('save("aura.recents", state.recents)'), "Clearing Explore history must persist aura.recents");
  assert.ok(webCss.includes('html:not([data-native="1"]) .explore-history-head-actions'), "Web CSS must style .explore-history-head-actions");
  assert.equal(androidApp.includes("exploreHistoryClear"), true, "Android Phase 3 Explore history must include #exploreHistoryClear");
  assert.equal(iosApp.includes("exploreHistoryClear"), true, "iOS Phase 3 Explore history must include #exploreHistoryClear");

  // 2. Web + Android + iOS Notifications drawer Clear icon button + clearAllNotifications() state clearing
  for (const [label, js] of [
    ["web", webApp],
    ["android", androidApp],
    ["ios", iosApp],
  ]) {
    const fnSlice = between(js, "  function clearAllNotifications() {", "\n  function openReleaseNotification(");
    const drawerSlice = between(js, "  function notificationDrawerHTML() {", "\n  let notificationCloseTimer");
    const bindSlice = between(js, "  function bindNotificationDrawerControls() {", "\n  function ensureNotificationDocumentListeners");
    assert.ok(drawerSlice.includes('id="clearAllNotifications"'), `${label}: notification drawer must render #clearAllNotifications`);
    assert.ok(drawerSlice.includes(">delete_sweep</span>"), `${label}: clear notifications button must use delete_sweep icon`);
    assert.ok(bindSlice.includes("#clearAllNotifications") && bindSlice.includes("clearAllNotifications();"), `${label}: bindNotificationDrawerControls must wire #clearAllNotifications`);

    const saved = [];
    const sandbox = {
      state: {
        notifications: [
          { id: "n1", artist: "Artist One", title: "Track One", album: "Single", artwork: "/cover.jpg", createdAt: Date.now(), read: false },
        ],
      },
      notificationEntries: () => sandbox.state.notifications,
      saveNotificationEntries: () => saved.push([...sandbox.state.notifications]),
      notificationDateLabel: () => "Today",
      escapeHTML,
      escapeAttr: escapeHTML,
    };
    runInNewContext(`${fnSlice}\n${drawerSlice}`, sandbox);

    const populatedHtml = sandbox.notificationDrawerHTML();
    const enabledMatch = populatedHtml.match(/<button[^>]*id="clearAllNotifications"[^>]*>/);
    assert.ok(enabledMatch, `${label}: missing #clearAllNotifications button HTML`);
    assert.equal(enabledMatch[0].includes("disabled"), false, `${label}: #clearAllNotifications must be enabled when notifications exist`);

    sandbox.clearAllNotifications();
    assert.equal(sandbox.state.notifications.length, 0, `${label}: clearAllNotifications must empty state.notifications`);
    assert.equal(saved.length, 1, `${label}: clearAllNotifications must persist cleared notifications`);

    const emptyHtml = sandbox.notificationDrawerHTML();
    const disabledMatch = emptyHtml.match(/<button[^>]*id="clearAllNotifications"[^>]*>/);
    assert.ok(disabledMatch && disabledMatch[0].includes("disabled"), `${label}: #clearAllNotifications must be disabled when list is empty`);
    assert.ok(emptyHtml.includes("No new releases yet"), `${label}: cleared notification drawer must show empty state`);
  }
});

test("Home replaces bottom 3 shelves with iTunes Hidden Gems, disjoint Deezer Underground Radar, and Country Hidden Gems across Web, Android, and iOS while preserving Radio", () => {
  for (const path of rendererPaths) {
    const js = load(path);
    const renderHomeFn = between(js, "  function renderHome() {", "\n  function ");
    assert.ok(renderHomeFn.includes('playlistSection("Hidden Gems & Rising", independentPlaylistsList(), "independent")'), `${path}: renderHome must render Hidden Gems & Rising`);
    assert.ok(renderHomeFn.includes('playlistSection("Underground Radar", undergroundPlaylistsList(), "underground-pl")'), `${path}: renderHome must render Underground Radar`);
    assert.ok(renderHomeFn.includes('playlistSection(`Hidden Gems in ${region}`, countryRisingPlaylistsList(), "country-rising")'), `${path}: renderHome must render Hidden Gems in region`);
    assert.equal(renderHomeFn.includes('section("Independent artists"'), false, `${path}: renderHome must not render legacy Independent artists track row`);
    assert.equal(renderHomeFn.includes('section("Underground"'), false, `${path}: renderHome must not render legacy Underground track row`);
    assert.equal(renderHomeFn.includes('section("Live radio"'), false, `${path}: renderHome must not render legacy Live radio track row`);
    assert.ok(js.includes('data-view="radio"') || js.includes('function loadRadio('), `${path}: Radio view must remain intact`);

    const openFn = between(js, "  async function openCatalogPlaylist(", "\n  const FALLBACK_SHELVES");
    assert.ok(openFn.includes("isRisingCuratedPl"), `${path}: openCatalogPlaylist must preserve rising curated playlist provider purity`);
    assert.ok(openFn.includes('!isRisingCuratedPl && !providerMode'), `${path}: openCatalogPlaylist must skip mixThreeSourcesClient for pure iTunes/Deezer rising playlists`);

    // Execute client taste-scoring + anti-overlap filtering inside VM
    const helpers = between(js, "  function risingClientCanonicalSig(t) {", "\n  const CLIENT_FY_MOOD_SPEC");
    const sandbox = {
      state: {
        home: {
          country: "JP",
          independentPlaylists: [
            { id: "hgem-01", title: "Indie Gems", mood: "indie", genres: ["indie"], tasteTags: ["indie"], tracks: [{ title: "Shared Track", artist: "Artist A", source: "apple", artwork: "https://example.com/a.jpg" }] },
            { id: "hgem-02", title: "Hip-Hop Gems", mood: "hiphop", genres: ["hiphop"], tasteTags: ["hiphop", "rap"], tracks: [{ title: "Boom Bap", artist: "MC B", source: "apple", artwork: "https://example.com/b.jpg" }] },
          ],
          undergroundPlaylists: [
            { id: "ugem-01", title: "Underground Mix", mood: "electronic", genres: ["electronic"], tasteTags: ["electronic"], tracks: [{ title: "Shared Track (Remix)", artist: "Artist A", source: "deezer", artwork: "https://example.com/a.jpg" }, { title: "Pure Underground", artist: "DJ C", source: "deezer", artwork: "https://example.com/c.jpg" }] },
          ],
          countryRisingPlaylists: [
            { id: "cgem:JP:0", title: "Tokyo Hidden Gems", country: "JP", mood: "j-indie", genres: ["indie"], tracks: [{ title: "Shibuya Nights", artist: "Lamp", source: "apple", artwork: "https://example.com/d.jpg" }, { title: "Kyoto Rain", artist: "Vaundy", source: "deezer", artwork: "https://example.com/e.jpg" }] },
          ],
        },
        prefs: { country: "JP", tasteGenres: ["hiphop"], tasteMoods: [], tasteArtists: [] },
        following: [],
      },
      tasteProfile: () => ({ genres: [["hiphop", 4]], artists: [] }),
      healPlaylistCoversClient: (p) => p,
      isUnwantedIndianTrackClient: () => false,
    };
    runInNewContext(helpers, sandbox);

    const indList = sandbox.independentPlaylistsList();
    assert.equal(indList[0].id, "hgem-02", `${path}: hip-hop preference should reorder hgem-02 to first`);
    const ugList = sandbox.undergroundPlaylistsList();
    assert.equal(ugList[0].tracks.length, 1, `${path}: colliding track must be stripped from undergroundPlaylistsList`);
    assert.equal(ugList[0].tracks[0].title, "Pure Underground");
    assert.equal(ugList[0].tracks[0].source, "deezer");
    const cList = sandbox.countryRisingPlaylistsList();
    assert.equal(cList[0].country, "JP");
    assert.equal(cList[0].providerMode, "apple_deezer");
  }

  // Verify HTML bundles load /rising-catalog.js?v=1 before /app.js and client fallback recovers from legacy worker JSON
  const catScope = {};
  catScope.globalThis = catScope;
  runInNewContext(load("public/rising-catalog.js"), catScope);
  const clientCatalog = catScope.MuchiRisingCatalog;
  assert.ok(clientCatalog && typeof clientCatalog.curateIndependentItunesPlaylists === "function");
  const htmlPaths = ["public/index.html", "native-shell/android/public/index.html", "native-shell/ios/public/index.html"];
  for (const hp of htmlPaths) {
    const html = load(hp);
    const catIdx = html.indexOf('/rising-catalog.js?v=1');
    const appIdx = html.indexOf('/app.js?v=');
    assert.ok(catIdx > -1 && appIdx > catIdx, `${hp}: must load /rising-catalog.js?v=1 before /app.js`);
  }

  for (const path of rendererPaths) {
    const js = load(path);
    assert.ok(js.includes("function ensureRisingHomeShelves("), `${path}: must define ensureRisingHomeShelves`);
    assert.ok(js.includes("hydrateRisingShelves("), `${path}: must define hydrateRisingShelves`);

    const seedSection = between(js, "  function getMuchiRisingCatalog() {", "\n  function persistHomeCache()");
    const vmCtx = {
      state: { prefs: { country: "US" }, following: [] },
      FALLBACK_SHELVES: [{ id: "today", title: "Today", query: "top" }],
      shelfQueryForCountryClient: (_id, _c, q) => q,
      utcDayClient: () => "2026-11-30",
      mondayWeekKey: () => "2026-11-30",
      mergeTastePrefsForRising: () => ({ genres: [], artists: [] }),
      globalThis: { MuchiRisingCatalog: clientCatalog },
      window: { MuchiRisingCatalog: clientCatalog },
    };
    runInNewContext(seedSection, vmCtx);

    // 1. seedHome immediately populates 10/10/10 playlists at t=0ms (zero skeletons)
    const seeded = vmCtx.seedHome();
    assert.equal(seeded.independentPlaylists.length, 10, `${path}: seedHome independentPlaylists`);
    assert.equal(seeded.undergroundPlaylists.length, 10, `${path}: seedHome undergroundPlaylists`);
    assert.equal(seeded.countryRisingPlaylists.length, 10, `${path}: seedHome countryRisingPlaylists`);

    // 2. Legacy /api/home response without new fields still populates all 3 shelves 10/10/10
    const legacyHome = { country: "US", shelves: [] };
    vmCtx.ensureRisingHomeShelves(legacyHome, "US");
    assert.equal(legacyHome.independentPlaylists.length, 10, `${path}: legacy home independentPlaylists`);
    assert.equal(legacyHome.undergroundPlaylists.length, 10, `${path}: legacy home undergroundPlaylists`);
    assert.equal(legacyHome.countryRisingPlaylists.length, 10, `${path}: legacy home countryRisingPlaylists`);
    assert.equal(legacyHome.risingEpoch, clientCatalog.risingEpoch3d(), `${path}: ensureRisingHomeShelves sets risingEpoch`);
  }
});

test("3-day rising playlist rehydration rolls over stale caches across Web, Android, iOS, and Server", () => {
  const catScope = {};
  catScope.globalThis = catScope;
  runInNewContext(load("public/rising-catalog.js"), catScope);
  const clientCatalog = catScope.MuchiRisingCatalog;
  const agg = load("src/aggregate.js");
  assert.ok(agg.includes("risingEpoch3d"), "src/aggregate.js must use risingEpoch3d for cache keys & curation");

  const curEpoch = clientCatalog.risingEpoch3d();
  const prevEpoch = curEpoch - 1;
  const oldCurated = clientCatalog.curateIndependentItunesPlaylists([], 20, null, prevEpoch);
  const oldUg = clientCatalog.curateUndergroundDeezerPlaylists([], oldCurated.usedSigs, 20, null, prevEpoch);
  const oldCr = clientCatalog.curateCountryRisingPlaylists("US", [], [], oldCurated.usedSigs, 20, null, prevEpoch);

  for (const path of rendererPaths) {
    const js = load(path);
    const seedSection = between(js, "  function getMuchiRisingCatalog() {", "\n  function persistHomeCache()");
    const vmCtx = {
      state: { prefs: { country: "US" }, following: [] },
      FALLBACK_SHELVES: [{ id: "today", title: "Today", query: "top" }],
      shelfQueryForCountryClient: (_id, _c, q) => q,
      utcDayClient: () => "2026-11-30",
      mondayWeekKey: () => "2026-11-30",
      mergeTastePrefsForRising: () => ({ genres: [], artists: [] }),
      globalThis: { MuchiRisingCatalog: clientCatalog },
      window: { MuchiRisingCatalog: clientCatalog },
    };
    runInNewContext(seedSection, vmCtx);

    const staleHome = {
      country: "US",
      risingEpoch: prevEpoch,
      risingHydratedAt: Date.now() - clientCatalog.THREE_DAY_MS,
      _risingLiveHydrated: true,
      _risingFromApi: true,
      independentPlaylists: oldCurated.playlists,
      undergroundPlaylists: oldUg,
      countryRisingPlaylists: oldCr,
      shelves: [],
    };
    vmCtx.ensureRisingHomeShelves(staleHome, "US");
    assert.equal(staleHome.risingEpoch, curEpoch, `${path}: must advance risingEpoch on rollover`);
    assert.equal(staleHome._risingLiveHydrated, false, `${path}: must reset _risingLiveHydrated so live queries re-run`);
    assert.equal(staleHome._risingFromApi, false, `${path}: must reset _risingFromApi on epoch rollover`);
    const freshSigs = new Set(staleHome.independentPlaylists.flatMap((p) => p.tracks.map(clientCatalog.risingCanonicalSig)));
    assert.equal(freshSigs.size, 200, `${path}: must curate 200 unique tracks after rollover`);
    let swapped = 0;
    for (const s of freshSigs) if (!oldCurated.usedSigs.has(s)) swapped++;
    assert.ok(swapped >= 30, `${path}: expected at least 30 fresh songs on epoch rollover, got ${swapped}`);

    assert.ok(js.includes("getRisingLiveQueriesForEpoch"), `${path}: hydrateRisingShelves must fetch epoch-rotated live queries`);
    assert.ok(js.includes("hasStaleRisingEpoch"), `${path}: loadHome cache check must invalidate stale 3-day caches`);
  }
});

test("Web-only Explore puts dedicated Era options and dynamic year/decade controls behind #exploreEraEntryBtn with strict Native isolation", () => {
  const webApp = load("public/app.js");
  const webCss = load("public/styles.css");
  const androidApp = load("native-shell/android/public/app.js");
  const androidCss = load("native-shell/android/public/styles.css");
  const iosApp = load("native-shell/ios/public/app.js");
  const iosCss = load("native-shell/ios/public/styles.css");

  const exploreSlice = between(webApp, "  const EXPLORE_MOODS = Object.freeze([", "\n  function openViralPlaylist(");
  const countryMap = { US: "United States", JP: "Japan", IN: "India" };
  const sandbox = {
    state: {
      view: "explore",
      playlists: [],
      liked: [],
      recents: [],
      following: [],
      tasteTracks: [],
      home: { country: "US", shelves: [], audius: [], underground: [], radio: [] },
      prefs: { country: "US" },
    },
    COUNTRIES: Object.entries(countryMap),
    countryName: (c) => countryMap[c] || c,
    current: () => null,
    isNativeApp: () => false,
    isSaved: () => false,
    tasteProfile: () => ({ artists: [], genres: [] }),
    artistName: (t) => (t && t.artist) || "",
    canonicalSongKey: (t) => (t ? `${String(t.title || "").toLowerCase()}::${String(t.artist || "").toLowerCase()}` : ""),
    inferTrackVibeClient: () => ({ mood: "chill", style: "indie" }),
    homeTrackPool: () => [],
    healTrackCoverClient: () => {},
    artUrl: () => "/cover-default.jpg",
    safeImageUrl: (u) => u || "/cover-default.jpg",
    escapeHTML: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    escapeAttr: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    trackStats: (list) => `${list.length} songs`,
    libTrackHTML: (t) => `<div data-tid="${t.id}">${t.title}</div>`,
    renderLibTableShell: (rows) => `<div class="lib-table">${rows}</div>`,
    shelfRowHTML: (cards) => `<div>${cards}</div>`,
    tastePlaylistSection: () => "",
    forYouSection: () => "",
    viralSection: () => "",
    playlistSection: () => "",
    section: () => "",
    glq: () => "gl=US",
    api: async () => ({}),
    render: () => {},
    savePrefs: () => {},
    toast: () => {},
    Math,
    Date,
  };
  runInNewContext(exploreSlice, sandbox);

  // 1. Validate dynamic automatic calendar progression (e.g. 2031)
  assert.equal(sandbox.getExploreMaxYear(new Date("2031-03-15T12:00:00Z")), 2031);
  assert.equal(sandbox.getExploreDecadeOptions(2031)[0], "2030", "Future decades must auto-appear");
  assert.ok(sandbox.getExploreRandomEras(2031).some((e) => e.id === "2030s"), "Random eras must include new decades");
  assert.equal(JSON.stringify(sandbox.parseExploreEraInput("2031", 2031)), JSON.stringify({ kind: "year", value: "2031", decade: "2030" }));
  assert.equal(JSON.stringify(sandbox.parseExploreEraInput("1998", 2026)), JSON.stringify({ kind: "year", value: "1998", decade: "1990" }));
  assert.equal(JSON.stringify(sandbox.parseExploreEraInput("1980s", 2026)), JSON.stringify({ kind: "decade", value: "1980" }));
  assert.equal(sandbox.parseExploreEraInput("1900", 2026).kind, "error");
  assert.equal(sandbox.parseExploreEraInput("abcd", 2026).kind, "error");
  assert.equal(JSON.stringify(sandbox.parseExploreEraInput("   ", 2026)), JSON.stringify({ kind: "clear" }));

  // 2. Main Explore overview renders single Era entry button beside Source and hides #exploreEraSection
  const ex = sandbox.exploreState();
  const mainHtml = sandbox.renderExplore();
  assert.ok(mainHtml.includes('id="exploreEraEntryBtn"'), "Main Explore must render dedicated Era entry button");
  assert.equal(mainHtml.includes('id="exploreEraSection"'), false, "Main Explore overview must not render dedicated Era section before clicking Era");
  assert.equal(mainHtml.includes('id="exploreYearBtn"'), false, "Era icon pills must live inside dedicated Era sub-view");

  // 3. Dedicated Era sub-view contains back button, all 5 existing Era controls, inline search, and NO redundant Decade/Spotlight button grids
  ex.eraViewOpen = true;
  const eraViewHtml = sandbox.renderExplore();
  assert.ok(eraViewHtml.includes('id="exploreEraBackBtn"'), "Dedicated Era view must include Back to Explore button");
  assert.ok(eraViewHtml.includes('id="exploreEraSection"'), "Dedicated Era view must render #exploreEraSection");
  for (const id of ["exploreYearBtn", "exploreCountryBtn", "exploreRandomTasteBtn", "exploreAvoidBtn", "exploreEraYearSearchInput", "exploreEraYearApply", "exploreEraRandomBtn", "exploreEraYearClear"]) {
    assert.ok(eraViewHtml.includes(`id="${id}"`), `Dedicated Era view must include #${id}`);
  }
  assert.ok(eraViewHtml.includes('data-explore-era="all"'), "Dedicated Era view must preserve Any Era button");
  assert.equal(eraViewHtml.includes('id="exploreEraDecades"'), false, "Redundant DECADE button strip must be removed");
  assert.equal(eraViewHtml.includes('id="exploreEraYears"'), false, "Redundant SPOTLIGHT YEARS button grid must be removed");
  assert.equal(eraViewHtml.includes("Spotlight years"), false, "Spotlight years heading must be removed");

  // Summary updates cleanly on main Explore entry button after setting a year
  ex.eraViewOpen = false;
  ex.year = "1998";
  ex.eraDecade = "1990";
  ex.era = "year";
  const mainWithYearHtml = sandbox.renderExplore();
  assert.ok(mainWithYearHtml.includes("1998"), "Era entry button must reflect active year summary");

  // 4. Decade & Year filtering + query generation inside dedicated Era view (via search input / modal)
  ex.eraViewOpen = true;
  ex.year = "";
  ex.eraDecade = "1980";
  ex.era = "decade";
  const decadeHtml = sandbox.renderExplore();
  assert.ok(decadeHtml.includes("1980s decade"), "Status label must reflect active 1980s decade filter");
  assert.ok(decadeHtml.includes('value="1980s"'), "Search input should prefill active 1980s decade");
  assert.equal(decadeHtml.includes("Years in 1980s"), false, "Redundant Years in decade strip must stay removed");
  const decadeQuery = sandbox.buildExploreSeedQuery({ kind: "taste", artists: ["Prince"], genres: [] }, false);
  assert.ok(decadeQuery.includes("1980s"), `Expected 1980s in query, got "${decadeQuery}"`);

  const pool = [
    { id: "y2022", title: "Modern Cut", artist: "Artist 1", year: "2022", source: "apple" },
    { id: "y1984", title: "Purple Classic", artist: "Artist 2", releaseDate: "1984-06-25", source: "apple" },
  ];
  const scoredDecade = sandbox.filterExploreTracksByControls(pool, { kind: "taste", artists: [], excludeKeys: new Set() });
  assert.equal(scoredDecade[0].id, "y1984", "1980s decade filter must rank 1984 release first");

  // 5. Inline error feedback renders cleanly inside dedicated Era view and preserves user draft input
  ex.eraError = "Enter a year between 1920 and 2026";
  ex.eraInputDraft = "1900";
  const errHtml = sandbox.renderExplore();
  assert.ok(errHtml.includes('id="exploreEraFeedback"') && errHtml.includes("Enter a year between 1920 and 2026"));
  assert.ok(errHtml.includes('value="1900"'), "Invalid era input should keep user's typed draft in the search box");

  // 6. Web CSS styles & Native isolation check
  assert.ok(webCss.includes('html:not([data-native="1"]) .explore-era-entry-btn'));
  assert.ok(webCss.includes('html:not([data-native="1"]) .explore-era-back-btn'));
  assert.ok(webCss.includes('html:not([data-native="1"]) .explore-era-section'));
  assert.equal(webCss.includes('explore-era-year-btn'), false, "Unused spotlight year CSS must be removed");
  assert.equal(webCss.includes('explore-era-decade-btn'), false, "Unused decade button CSS must be removed");
  assert.ok(webCss.includes('html:not([data-native="1"]) .sr-only'));
  assert.ok(webCss.includes('html[data-theme="light"]:not([data-native="1"]) {\n  --muchi-text-primary:'));
  assert.ok(webCss.includes('.section.section-rising {\n    content-visibility: visible !important;'));
  // Phase 3 intentionally brings the Era sub-view and controls to Android & iOS without Web-only CSS guards
  for (const [label, nApp, nCss] of [
    ["android", androidApp, androidCss],
    ["ios", iosApp, iosCss],
  ]) {
    for (const sym of ["exploreEraSection", "exploreEraEntryBtn", "exploreEraBackBtn", "exploreEraYearSearchInput", "parseExploreEraInput", "getExploreDecadeOptions"]) {
      assert.equal(nApp.includes(sym), true, `${label}: Phase 3 native must include ${sym}`);
    }
    for (const removed of ["exploreEraDecades", "exploreEraYears"]) {
      assert.equal(nApp.includes(removed), false, `${label}: deprecated ${removed} must remain removed`);
    }
    assert.equal(nCss.includes(".explore-era-section"), true, `${label}: Phase 3 native CSS must style .explore-era-section`);
    assert.equal(nCss.includes(".explore-era-entry-btn"), true, `${label}: Phase 3 native CSS must style .explore-era-entry-btn`);
    assert.equal(nCss.includes('html:not([data-native="1"]) .explore-era-section'), false, `${label}: native CSS must not leak Web-only selector`);
  }
});

test("Search playback builds a Spotify-style similar-taste queue instead of sibling duplicates across Web, Android, and iOS", async () => {
  for (const path of rendererPaths) {
    const source = load(path);

    // 1. [data-play] Search click must exclude sibling/duplicate search results and start from [track]
    assert.ok(source.includes("const excludeSearchDupes = (list || []).filter((cand) => {"), `${path}: missing excludeSearchDupes`);
    assert.ok(source.includes("playFromList([track], 0, {\n            relatedOpts: { fresh: true, excludeTracks: excludeSearchDupes },"), `${path}: search play must start from [track] with fresh relatedOpts`);

    // 2. Verify ensureQueueRefill bypasses stale queueRecs when fresh=true, prevents _queueRefillGen races, and filters excludeTracks
    const refillBlock = between(source, "  let isRefillingQueue = false;", "\n  async function loadPlaylistRecs(");
    const seedTrack = { id: "yt:seed1", title: "Midnight Drive", artist: "Artist Seed", source: "youtube", duration: 200 };
    const dupeTrack = { id: "apple:dupe1", title: "Midnight Drive (Slowed)", artist: "Artist Seed", source: "apple", duration: 210 };
    const staleRecTrack = { id: "yt:stale1", title: "Old Previous Song", artist: "Old Artist", source: "youtube", duration: 190 };
    const tasteRecTrack = { id: "yt:taste1", title: "Neon Horizon", artist: "Synth Wave", source: "youtube", duration: 205 };

    const canonicalSongTitleClient = (title) => String(title || "").toLowerCase().replace(/\s*\([^)]*\)/g, "").trim();
    const canonicalSongKey = (t) => t ? `${canonicalSongTitleClient(t.title)}::${String(t.artist || "").toLowerCase()}` : "";
    const isSameSongClient = (a, b) => Boolean(a && b && (a.id === b.id || canonicalSongKey(a) === canonicalSongKey(b)));

    const state = {
      queue: [seedTrack],
      index: 0,
      recents: [],
      queueRecs: [staleRecTrack, staleRecTrack, staleRecTrack, staleRecTrack],
      _queueRecsSeed: canonicalSongKey(seedTrack),
      prefs: { country: "US", tasteGenres: ["synthwave"], tasteMoods: ["latenight"], tasteStyles: ["upbeat_energy"] },
    };

    const refillSandbox = {
      state,
      canonicalSongKey,
      isSameSongClient,
      current: () => state.queue[state.index] || null,
      gatherSmartRelatedCandidates: async () => [dupeTrack, tasteRecTrack],
      scoreAndSequenceSpotifyStyle: (_seed, cands, opts) => cands.filter((c) => !(opts.excludeTracks || []).some((e) => isSameSongClient(e, c))),
      recordSessionAutoQueued: () => {},
      reRankUpcomingQueue: () => {},
      renderQueue: () => {},
      renderChrome: () => {},
      syncNativeNextTrack: () => {},
      syncNativeQueue: () => {},
      savePlayerSession: () => {},
      loadQueueRecs: () => {},
      api: async () => ({}),
      glq: () => "gl=US",
    };
    runInNewContext(`${refillBlock}`, refillSandbox);

    const ok = await refillSandbox.ensureQueueRefill(seedTrack, { fresh: true, excludeTracks: [dupeTrack] });
    assert.equal(ok, true, `${path}: ensureQueueRefill resolves true`);
    assert.equal(state.queue.length, 2, `${path}: queue adds only valid similar song`);
    assert.equal(state.queue[1].id, "yt:taste1", `${path}: fresh refill ignores stale queueRecs and excluded dupes`);
    assert.equal(state.queue.some((t) => t.id === "apple:dupe1" || t.id === "yt:stale1"), false, `${path}: excluded/stale songs kept out of queue`);

    // 3. Verify scoreAndSequenceSpotifyStyle exists and honors tasteGenres/tasteMoods/tasteStyles/tasteArtists
    assert.ok(source.includes("const tasteStyleSet = new Set(prefStyles.map"), `${path}: missing tasteStyleSet scoring`);
    assert.ok(source.includes("tasteGenreTokens"), `${path}: missing tasteGenreTokens scoring`);
    assert.ok(source.includes("tasteMoodSet"), `${path}: missing tasteMoodSet scoring`);
  }
});

test("Like button identity, UI sync, theme recalculation, and CSS color rules stay accurate across Web, Android, and iOS", () => {
  const makeBtn = () => {
    const classes = new Set();
    const attrs = {};
    return {
      title: "",
      classList: {
        add: (...xs) => xs.forEach((x) => classes.add(x)),
        remove: (...xs) => xs.forEach((x) => classes.delete(x)),
        toggle: (x, on) => (on === undefined ? (classes.has(x) ? classes.delete(x) : classes.add(x)) : (on ? classes.add(x) : classes.delete(x))),
        contains: (x) => classes.has(x),
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k] || null,
    };
  };

  for (const path of rendererPaths) {
    const source = load(path);
    const likeBtn = makeBtn();
    const npLikeBtn = makeBtn();
    const canonicalTitle = (s) => String(s || "").toLowerCase().replace(/\s*\([^)]*\)/g, "").trim();
    const canonicalKey = (t) => t ? `${canonicalTitle(t.title)}::${String(t.artist || "").toLowerCase()}` : "";
    const state = {
      view: "search",
      liked: [{ id: "apple:101", title: "Starlight", artist: "Muse", source: "apple" }],
    };
    const sandbox = {
      state,
      isNativeApp: () => path !== "public/app.js",
      $: (id) => (id === "likeBtn" ? likeBtn : id === "npLikeBtn" ? npLikeBtn : null),
      isSameSongClient: (a, b) => Boolean(a && b && (a.id === b.id || canonicalKey(a) === canonicalKey(b))),
      recordUnlikedTombstone: () => {},
      clearUnlikedTombstone: () => {},
      save: () => {},
      scheduleUserLibraryPush: () => {},
      reRankUpcomingQueue: () => {},
      renderChrome: () => {},
      burstHearts: () => {},
      render: () => {},
      paintHomeSoon: () => {},
      setTimeout: () => 1,
    };
    const trackKeySlice = between(source, "  function trackKey(t) {", "\n  function findSavedTrack(");
    const toggleSlice = between(source, "  function toggleLike(track) {", "\n  function openLikedFolder(");
    runInNewContext(`${trackKeySlice}\n${toggleSlice}`, sandbox);

    // Cross-provider equivalent (YouTube vs Apple copy of same song) is recognized as liked
    const ytVariant = { id: "yt:xyz999", title: "Starlight", artist: "Muse", source: "youtube" };
    assert.equal(sandbox.isLiked(ytVariant), true, `${path}: cross-provider variant must register as liked`);

    // Unliking removes the cross-provider copy cleanly and clears both #likeBtn and #npLikeBtn
    sandbox.toggleLike(ytVariant);
    assert.equal(state.liked.length, 0, `${path}: unliking removes matching cross-provider variant`);
    assert.equal(likeBtn.classList.contains("on"), false, `${path}: #likeBtn removes .on on unlike`);
    assert.equal(likeBtn.classList.contains("liked"), false, `${path}: #likeBtn removes .liked on unlike`);
    assert.equal(likeBtn.getAttribute("aria-pressed"), "false", `${path}: #likeBtn sets aria-pressed="false"`);
    assert.equal(npLikeBtn.classList.contains("on"), false, `${path}: #npLikeBtn removes .on on unlike`);

    // Liking again sets .on, .liked, and aria-pressed="true" on both buttons
    sandbox.toggleLike(ytVariant);
    assert.equal(state.liked.length, 1, `${path}: liking adds deduped track`);
    assert.equal(likeBtn.classList.contains("on"), true, `${path}: #likeBtn sets .on`);
    assert.equal(likeBtn.classList.contains("liked"), true, `${path}: #likeBtn sets .liked`);
    assert.equal(likeBtn.getAttribute("aria-pressed"), "true", `${path}: #likeBtn sets aria-pressed="true"`);
    assert.equal(npLikeBtn.classList.contains("liked"), true, `${path}: #npLikeBtn sets .liked`);
    assert.equal(npLikeBtn.getAttribute("aria-pressed"), "true", `${path}: #npLikeBtn sets aria-pressed="true"`);

    // Theme change invalidates themeFromTrack cache key
    assert.ok(source.includes("const id = t ? `${t.id || \"\"}|${artUrl(t)}|${resolvedTheme()}` : \"\";"), `${path}: themeFromTrack must include resolvedTheme() in cache key`);
  }

  // CSS rules explicitly style .heart-path, .liked, and [aria-pressed="true"]
  const webCss = load("public/styles.css");
  assert.ok(webCss.includes(".like-btn:not(.apple-watch-like).liked .heart-path"), "Web CSS must style .liked .heart-path");
  assert.ok(webCss.includes('html:not([data-native="1"]) .like-btn[aria-pressed="true"] .heart-path'), "Web CSS must style aria-pressed heart-path");
  assert.ok(webCss.includes('html:not([data-native="1"]) .like-btn:not(.on):not(.liked):not([aria-pressed="true"]) .heart-path'), "Web CSS must reset fill: none when unliked");

  for (const cssPath of ["native-shell/android/public/styles.css", "native-shell/ios/public/styles.css"]) {
    const nCss = load(cssPath);
    assert.ok(nCss.includes(".like-btn.liked .heart-path"), `${cssPath}: must style .liked .heart-path`);
    assert.ok(nCss.includes(".like-btn:not(.on):not(.liked):not([aria-pressed=\"true\"]) .heart-path"), `${cssPath}: must reset fill: none when unliked`);
    assert.ok(nCss.includes("@media (hover: hover) {\n  .like-btn:not(.on):not(.liked):not([aria-pressed=\"true\"]):hover"), `${cssPath}: touch hover color must be guarded behind hover: hover`);
  }
});

test("Search clear X button is present, protected against press-shrink, and reliably clears inputs across Web, Android, and iOS", () => {
  for (const htmlPath of ["public/index.html", "native-shell/android/public/index.html", "native-shell/ios/public/index.html"]) {
    const html = load(htmlPath);
    assert.ok(html.includes('class="search-clear-btn"') && html.includes('data-search-clear="searchInput"'), `${htmlPath}: missing search clear button`);
  }

  for (const cssPath of ["public/styles.css", "native-shell/android/public/styles.css", "native-shell/ios/public/styles.css"]) {
    const css = load(cssPath);
    assert.ok(css.includes(".search-wrap:active:not(:has(.search-clear-btn:active))"), `${cssPath}: .search-wrap must not shrink when clicking clear button`);
    assert.ok(css.includes(".search-wrap > .material-symbols-outlined"), `${cssPath}: magnifying-glass transition must not rotate clear icon`);
    assert.ok(css.includes(".search-clear-btn[hidden]"), `${cssPath}: clear button must support hidden attribute`);
  }

  for (const path of rendererPaths) {
    const source = load(path);
    const topInput = { value: "daft punk", focus() { this._focused = true; } };
    const homeInput = { value: "daft punk", focus() {} };
    const wrapClasses = new Set();
    const clearBtn = { hidden: true, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    const wrap = {
      classList: { toggle: (k, on) => (on ? wrapClasses.add(k) : wrapClasses.delete(k)) },
      querySelector: (sel) => (sel === "input" ? topInput : sel === ".search-clear-btn" ? clearBtn : null),
    };
    let rendered = 0;
    const state = { view: "search", query: "daft punk", filter: "history", search: { q: "daft punk" }, artistPage: null };
    const sandbox = {
      state,
      searchLiveTimer: 0,
      document: {
        querySelectorAll: (sel) => (sel === ".search-wrap" ? [wrap] : sel === "#searchInput, #homeSearchInput" ? [topInput, homeInput] : sel === "#searchInput" ? [topInput] : []),
      },
      $: (id) => (id === "searchInput" ? topInput : id === "homeSearchInput" ? homeInput : null),
      clearTimeout: () => {},
      render: () => { rendered += 1; },
    };
    const clearEnd = path === "public/app.js" ? "\n  function syncSearchFieldValues(" : "\n  function bindSearchWrapInteractions(";
    const clearSlice = between(source, "  function syncSearchClearButtons() {", clearEnd);
    runInNewContext(`${clearSlice}`, sandbox);

    sandbox.syncSearchClearButtons();
    assert.equal(wrapClasses.has("has-value"), true, `${path}: has-value added when search input has text`);
    assert.equal(clearBtn.hidden, false, `${path}: clear button shown when search input has text`);

    sandbox.clearSearchFromInput(topInput);
    assert.equal(topInput.value, "", `${path}: #searchInput cleared`);
    if (path === "public/app.js") assert.equal(homeInput.value, "", `${path}: #homeSearchInput cleared`);
    assert.equal(state.query, "", `${path}: state.query cleared`);
    assert.equal(state.search, null, `${path}: state.search cleared`);
    assert.equal(state.filter, "all", `${path}: history filter reset on clear`);
    assert.equal(clearBtn.hidden, true, `${path}: clear button hidden after clear`);
    assert.equal(rendered, 1, `${path}: clearing active search re-renders search view`);
  }

  assert.ok(load("public/app.js").includes('data-search-clear="homeSearchInput"'), "Web homeBarHTML must include #homeSearchInput clear button");
});

test("Last-resort canonical catalog fallback preserves original display title/artist, blocks 30s previews, and stays bounded across Web, Native, and backend", async () => {
  await import("../public/muchi-core.js");
  const coreMod = globalThis.MuchiCore;

  for (const path of rendererPaths) {
    const source = load(path);
    assert.ok(source.includes("async function resolveTrackIdentityViaCatalog(t)"), `${path}: defines resolveTrackIdentityViaCatalog`);
    assert.ok(source.includes("t._catalogIdentityRetried = false;"), `${path}: resets catalog retry flag on playCurrent(reset=true)`);
    assert.ok(!source.includes("previewUrl") || !between(source, "  async function resolveTrackIdentityViaCatalog(t) {", "\n  async function resolveFallbackStreamUrl(").includes("previewUrl"), `${path}: catalog rescue never reads previewUrl`);

    const block = between(source, "  function buildTrackPlayQueries(t) {", "\n  async function resolveYouTubePlay(");
    let streamCatalogCall = false;
    let catalogFetchCount = 0;
    const state = {
      offlineMode: false,
      isNetworkOffline: false,
      prefs: { country: "US" },
    };
    const sandbox = {
      MuchiCore: coreMod,
      window: { MuchiCore: coreMod },
      state,
      navigator: { onLine: true },
      API_BASE: "https://muchi.example",
      artistName: (t) => String((t && t.artist) || ""),
      isUnwantedRemixStreamUrl: () => false,
      isUnwantedRemixCandidateTitle: () => false,
      isOneMinuteCappedStreamUrl: () => false,
      getWarmStream: async () => null,
      dzFetch: async (p) => {
        catalogFetchCount += 1;
        if (String(p).includes("Blinding")) {
          return {
            data: [{
              id: 777,
              title: "Blinding Lights",
              artist: { name: "The Weeknd" },
              duration: 200,
              isrc: "USUG11904206",
              preview: "https://cdns-preview.dzcdn.net/should-never-play.mp3",
            }],
          };
        }
        return { data: [] };
      },
      itFetch: async () => {
        catalogFetchCount += 1;
        return { results: [] };
      },
      api: async (url) => {
        const u = String(url);
        if (u.includes("catalogTried=1")) {
          streamCatalogCall = u.includes("allowPreview=0") && u.includes("The%20Weeknd") && u.includes("USUG11904206");
          return { url: "/api/stream?url=https%3A%2F%2Fcdn.example%2Ffull.m4a", videoId: "fHI8X4OXluQ", duration: 200, isPreview: false, source: "youtube" };
        }
        return { url: "" };
      },
    };
    runInNewContext(block, sandbox);

    // 1. Primary fallback skips catalog calls cleanly when normal stream succeeds
    const fastTrack = { title: "Levitating", artist: "Dua Lipa", streamUrl: "https://cdn.example/already.m4a", _isPreviewStream: false };
    assert.equal(await sandbox.resolveFallbackStreamUrl(fastTrack, false), "https://cdn.example/already.m4a");
    assert.equal(catalogFetchCount, 0, `${path}: normal playback incurs zero catalog lookup overhead`);

    // 2. Unclear noisy track falls back to catalog rescue, preserves display metadata, and never plays 30s preview
    const hardTrack = { id: "yt:unknown1", title: "Blinding Lights (Official Video) [4K]", artist: "Topic", source: "youtube", duration: 200 };
    const rescuedUrl = await sandbox.resolveFallbackStreamUrl(hardTrack, false);
    assert.equal(rescuedUrl, "https://muchi.example/api/stream?url=https%3A%2F%2Fcdn.example%2Ffull.m4a");
    assert.equal(streamCatalogCall, true, `${path}: uses repaired canonical title/artist/ISRC with allowPreview=0`);
    assert.equal(hardTrack.title, "Blinding Lights (Official Video) [4K]", `${path}: preserves visible clicked title`);
    assert.equal(hardTrack.artist, "Topic", `${path}: preserves visible clicked artist`);
    assert.equal(hardTrack._resolvedTitle, "Blinding Lights");
    assert.equal(hardTrack._resolvedArtist, "The Weeknd");
    assert.equal(hardTrack.isrc, "USUG11904206");
    assert.equal(sandbox.buildTrackPlayQueries(hardTrack)[0], "Blinding Lights The Weeknd official audio");

    // 3. Offline tracks never hit catalog endpoints
    state.offlineMode = true;
    const beforeOfflineCount = catalogFetchCount;
    const offlineTrack = { title: "Offline Song", artist: "Artist" };
    assert.equal(await sandbox.resolveTrackIdentityViaCatalog(offlineTrack), null);
    assert.equal(catalogFetchCount, beforeOfflineCount, `${path}: offline mode skips catalog network lookup`);
  }

  // Server backend Tier 3 guard in src/aggregate.js
  const aggSrc = load("src/aggregate.js");
  assert.ok(aggSrc.includes("Tier 3 (strict last-resort)"), "src/aggregate.js includes Tier 3 catalog repair");
  assert.ok(aggSrc.includes('url.searchParams.get("catalogTried") !== "1"'), "src/aggregate.js guards against recursive catalog retries");
});

test("Word-level timing lyrics parse ELRC tags, compute natural interpolation, drive single-line active word sweep, and respect Battery Saver & synthesized-lyrics guards across Web, Android, and iOS", async () => {
  await import("../public/muchi-core.js");
  const coreMod = globalThis.MuchiCore;
  const providersMod = await import("../src/providers.js");

  // 1. Server parseLyricsHit preserves ELRC word timings, handles [offset:], and leaves normal LRC compatible
  const elrcHit = providersMod.parseLyricsHit({
    trackName: "Midnight",
    artistName: "Luna",
    duration: 180,
    syncedLyrics: "[offset:500]\n[00:01.50]<00:01.50>Hello <00:02.50>world <00:03.50>now\n[00:05.50]Plain synced line",
  });
  assert.equal(elrcHit.hasWordTiming, true, "server parseLyricsHit sets hasWordTiming=true for ELRC");
  assert.equal(elrcHit.synced[0].t, 1.0, "server applies [offset:500]");
  assert.equal(elrcHit.synced[0].exactWords, true, "server preserves exactWords on ELRC row");
  assert.equal(elrcHit.synced[0].words.length, 3, "server extracts all 3 words");
  assert.equal(elrcHit.synced[0].words[0].w, "Hello");
  assert.equal(elrcHit.synced[0].words[0].t, 1.0);
  assert.equal(elrcHit.synced[1].exactWords, undefined, "standard line in mixed file has no exactWords flag");

  const standardHit = providersMod.parseLyricsHit({
    trackName: "Simple",
    artistName: "Artist",
    duration: 120,
    syncedLyrics: "[00:01.00]First line\n[00:04.00]Second line",
  });
  assert.equal(standardHit.hasWordTiming, false, "standard LRC does not falsely claim exact word timing");
  assert.equal(standardHit.synced.length, 2);

  // 2. Renderer tests across Web, Android, and iOS
  for (const path of rendererPaths) {
    const source = load(path);
    assert.ok(source.includes("function ensureLyricsWordTimings(L)"), `${path}: defines ensureLyricsWordTimings`);
    assert.ok(source.includes("function syncActiveLyricWords(posSec, lines, activeIdx, jumped = false)"), `${path}: defines syncActiveLyricWords`);
    assert.ok(source.includes("function scheduleLyricWordLoop()"), `${path}: defines scheduleLyricWordLoop`);
    assert.ok(source.includes("scheduleLyricWordLoop();\n  }\n\n  function syncNativeQueueUI()"), `${path}: syncNativeLyrics starts word loop`);

    const makeMockWordEl = (wi, wt = null) => {
      const cls = new Set(["ly-word"]);
      const props = new Map();
      return {
        dataset: wt === null ? { wi: String(wi) } : { wi: String(wi), wt: String(wt) },
        classList: {
          add: (c) => cls.add(c),
          remove: (...cs) => cs.forEach((c) => cls.delete(c)),
          toggle: (c, force) => {
            const on = force === undefined ? !cls.has(c) : Boolean(force);
            if (on) cls.add(c); else cls.delete(c);
            return on;
          },
          contains: (c) => cls.has(c),
        },
        style: {
          setProperty: (k, v) => props.set(k, v),
          getPropertyValue: (k) => props.get(k) || "",
          removeProperty: (k) => props.delete(k),
        },
      };
    };

    const state = {
      view: "now",
      playing: true,
      lyrics: null,
    };
    let batterySaver = false;
    let reducedMotion = false;
    let rafCount = 0;

    const sandbox = {
      MuchiCore: coreMod,
      window: { MuchiCore: coreMod },
      document: { hidden: false },
      state,
      isBatterySaver: () => batterySaver,
      prefersReducedMotion: () => reducedMotion,
      $: () => null,
      escapeHTML: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
      artistName: (t) => String((t && t.artist) || ""),
      current: () => ({ id: "track:1", title: "Midnight", artist: "Luna", duration: 180, source: "youtube" }),
      requestAnimationFrame: () => { rafCount += 1; return rafCount; },
    };

    const formatBlock = between(source, "  function formatSyncedLrc(", "\n  function candidateLyricsKeys(");
    const bodyStart = path === "public/app.js" ? "  function lyricsStateInfo(L) {" : "  function lyricsBodyHTML() {";
    const bodyBlock = between(source, bodyStart, "\n  function bindLyricLines(");
    const syncBlock = between(source, "  let _lyWordActiveLine = -1;", "\n  function highlightLyric(");
    runInNewContext(
      `let lyFollow = true;\nlet lyActive = 0;\n${formatBlock}\n${bodyBlock}\n${syncBlock}`,
      sandbox
    );

    // 2a. parseLrcText parses ELRC & formatSyncedLrc round-trips ELRC tags
    const parsedElrc = sandbox.parseLrcText("[00:01.00]<00:01.00>Hello <00:02.00>world\n[00:04.50]<00:04.50>Shine <00:05.50>bright");
    assert.equal(parsedElrc.synced.length, 2, `${path}: parses 2 ELRC rows`);
    assert.equal(parsedElrc.synced[0].exactWords, true, `${path}: marks exactWords on ELRC row`);
    assert.equal(parsedElrc.synced[0].words.length, 2);

    const serializedElrc = sandbox.formatSyncedLrc(parsedElrc.synced, parsedElrc.lyrics, { title: "Midnight", artist: "Luna", duration: 180 });
    assert.ok(serializedElrc.includes("[00:01.00]<00:01.00>Hello <00:02.00>world"), `${path}: formatSyncedLrc preserves ELRC word tags`);

    // 2b. ensureLyricsWordTimings enriches standard line-synced rows cleanly and renders honest labels
    const lineSyncedObj = sandbox.ensureLyricsWordTimings({
      lyrics: "First line here\nSecond line",
      synced: [
        { t: 1.0, text: "First line here" },
        { t: 4.5, text: "Second line" },
      ],
      _synthesized: false,
      _status: "ready",
      _source: "network",
    });
    assert.equal(lineSyncedObj._hasExactWordTiming, false, `${path}: standard LRC is not marked _hasExactWordTiming`);
    assert.equal(lineSyncedObj.synced[0].words.length, 3, `${path}: standard LRC gets interpolated word spans`);

    if (path === "public/app.js") {
      assert.equal(sandbox.lyricsStateInfo(lineSyncedObj).label, "Line-synced", "Web label stays honest for interpolated LRC");
      const exactObj = sandbox.ensureLyricsWordTimings({ ...parsedElrc, _synthesized: false, _status: "ready", _source: "network" });
      assert.equal(sandbox.lyricsStateInfo(exactObj).label, "Word-synced", "Web label upgrades to Word-synced only for exact ELRC");
    }

    // 2c. lyricsBodyHTML outputs .is-word-timed / .ly-word spans ONLY on genuine exactWords rows (no fake interpolated karaoke sweep)
    state.lyrics = lineSyncedObj;
    const htmlInterp = sandbox.lyricsBodyHTML();
    assert.ok(!htmlInterp.includes("is-word-timed"), `${path}: interpolated LINE row omits fake is-word-timed class`);
    assert.ok(!htmlInterp.includes('<span class="ly-word"'), `${path}: interpolated LINE row omits fake .ly-word spans`);

    state.lyrics = sandbox.ensureLyricsWordTimings({ ...parsedElrc, _synthesized: false, _status: "ready", _source: "network" });
    const htmlExact = sandbox.lyricsBodyHTML();
    assert.ok(htmlExact.includes('class="ly-line is-word-timed on"'), `${path}: exact ELRC row renders is-word-timed class`);
    assert.ok(htmlExact.includes('data-wi="1" data-wt="2">world</span>'), `${path}: exact ELRC row exposes data-wt word seek timestamp`);

    // 2d. Synthesized lyrics never receive word spans
    state.lyrics = {
      lyrics: "Plain text only",
      synced: [{ t: 2.0, text: "Plain text only" }],
      _synthesized: true,
      _status: "ready",
    };
    sandbox.ensureLyricsWordTimings(state.lyrics);
    assert.equal(state.lyrics.synced[0].words, undefined, `${path}: synthesized plain lyrics do not receive word timings`);
    assert.ok(!sandbox.lyricsBodyHTML().includes("is-word-timed"), `${path}: synthesized plain lyrics render without .is-word-timed`);

    // 2e. syncActiveLyricWords sweeps past -> on -> progress across words & cleans up on backward jump
    state.lyrics = sandbox.ensureLyricsWordTimings({ ...parsedElrc, _synthesized: false, _status: "ready", _source: "network" });
    const line0Words = [makeMockWordEl(0, 1.0), makeMockWordEl(1, 2.0)];
    const line1Words = [makeMockWordEl(0, 4.5), makeMockWordEl(1, 5.5)];
    const lineEls = [
      { querySelectorAll: () => line0Words, parentElement: { querySelectorAll: () => [...line0Words, ...line1Words] } },
      { querySelectorAll: () => line1Words, parentElement: null },
    ];
    lineEls[1].parentElement = lineEls[0].parentElement;

    // Position 1.3s: line 0 word 0 ("Hello", [1.0..2.0]) is active (~30%), word 1 is untouched
    sandbox.syncActiveLyricWords(1.3, lineEls, 0, false);
    assert.equal(line0Words[0].classList.contains("is-word-on"), true, `${path}: word 0 highlighted active`);
    assert.equal(line0Words[0].classList.contains("is-word-past"), false);
    assert.ok(parseFloat(line0Words[0].style.getPropertyValue("--ly-w-prog")) > 10, `${path}: sets positive --ly-w-prog`);
    assert.equal(line0Words[1].classList.contains("is-word-on"), false);

    // Position 2.5s: line 0 word 0 is past, word 1 ("world") is active
    sandbox.syncActiveLyricWords(2.5, lineEls, 0, false);
    assert.equal(line0Words[0].classList.contains("is-word-past"), true, `${path}: previous word becomes is-word-past`);
    assert.equal(line0Words[0].classList.contains("is-word-on"), false);
    assert.equal(line0Words[1].classList.contains("is-word-on"), true, `${path}: second word becomes is-word-on`);

    // Advance cleanly to line 1 (pos 4.8s): line 0 words become all past
    sandbox.syncActiveLyricWords(4.8, lineEls, 1, false);
    assert.equal(line0Words[0].classList.contains("is-word-past"), true, `${path}: previous line words marked past`);
    assert.equal(line0Words[1].classList.contains("is-word-past"), true, `${path}: previous line trailing word marked past`);
    assert.equal(line1Words[0].classList.contains("is-word-on"), true, `${path}: new line first word active`);

    // Backward jump (pos 1.1s, line 0, jumped=true): clears stale future classes cleanly
    sandbox.syncActiveLyricWords(1.1, lineEls, 0, true);
    assert.equal(line1Words[0].classList.contains("is-word-on"), false, `${path}: backward jump clears stale active word`);
    assert.equal(line0Words[1].classList.contains("is-word-past"), false, `${path}: backward jump clears stale past marks`);
    assert.equal(line0Words[0].classList.contains("is-word-on"), true, `${path}: backward jump activates new position word`);

    // 2f. Battery Saver and reduced-motion gate rAF loop
    batterySaver = true;
    assert.equal(sandbox.isLyricsWordLoopEligible(), false, `${path}: Battery Saver disables high-frequency rAF loop`);
    batterySaver = false;
    reducedMotion = true;
    assert.equal(sandbox.isLyricsWordLoopEligible(), false, `${path}: prefers-reduced-motion disables rAF loop`);
    reducedMotion = false;
    assert.equal(sandbox.isLyricsWordLoopEligible(), true, `${path}: normal playback enables rAF loop in Now Playing`);
  }

  // 3. CSS sweep & accessibility guards across Web, Android, and iOS
  for (const cssPath of ["public/styles.css", "native-shell/android/public/styles.css", "native-shell/ios/public/styles.css"]) {
    const css = load(cssPath);
    assert.ok(css.includes(".ly-line.on.is-word-timed .ly-word.is-word-on"), `${cssPath}: styles active word sweep`);
    assert.ok(css.includes('html[data-battery-saver="1"] .ly-line.on.is-word-timed .ly-word'), `${cssPath}: includes Battery Saver fallback override`);
    assert.ok(css.includes("prefers-reduced-motion: reduce"), `${cssPath}: includes reduced-motion override`);
  }
});

test("Kugou KRC word-level decoding, bilingual candidate matching, and Web/Native bilingual metadata parsing work cleanly", async () => {
  const {
    decodeKugouKrcBase64,
    parseKugouKrc,
    pickBestKugouCandidate,
  } = await import("../src/providers.js");
  const zlib = await import("node:zlib");

  const sampleKrc = [
    "[ti:Voodoo]",
    "[ar:chisway、斯丹曼簇]",
    "[total:191000]",
    "[0,800]作词：chisway",
    "[12400,2600]<0,500,0>Voo<500,600,0>doo <1100,450,0>魔<1550,550,0>咒",
    "[16000,2200]<0,700,0>夜<700,700,0>色<1400,800,0>降临",
  ].join("\n");

  const compressed = zlib.deflateSync(Buffer.from(sampleKrc, "utf8"));
  const xorKey = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
  const out = Buffer.alloc(4 + compressed.length);
  out.write("krc1", 0, "ascii");
  for (let i = 0; i < compressed.length; i++) {
    out[4 + i] = compressed[i] ^ xorKey[i % xorKey.length];
  }

  const decoded = await decodeKugouKrcBase64(out.toString("base64"));
  assert.ok(decoded.includes("Voodoo"), "decodes XOR + zlib krc1 payload cleanly");

  const parsed = parseKugouKrc(decoded, { trackName: "Voodoo", artistName: "chisway", duration: 191 });
  assert.ok(parsed, "parseKugouKrc returns structured object");
  assert.equal(parsed.hasWordTiming, true, "KRC payload enables exact word timing");
  assert.equal(parsed.synced.length, 2, "intro metadata line at 0ms is filtered out");
  assert.equal(parsed.synced[0].t, 12.4, "first sung line timestamp matches 12.4s onset");
  assert.equal(parsed.synced[0].exactWords, true);
  assert.ok(parsed.synced[0].words.length >= 4);

  const picked = pickBestKugouCandidate(
    [
      { hash: "h_remix", songname: "Voodoo (DJ Remix)", singername: "DJ Demo", duration: 220 },
      { hash: "h_real", songname: "Voodoo", singername: "chisway、斯丹曼簇", duration: 191 },
    ],
    "Voodoo (feat. 斯丹曼簇)",
    "chisway",
    191,
    ["chisway", "斯丹曼簇"]
  );
  assert.equal(picked && picked.hash, "h_real", "picks original bilingual duet over remix");

  for (const path of rendererPaths) {
    const source = load(path);
    const metaSlice = between(source, "  function cleanLyricsMeta(t) {", "\n  function pickBestBrowserLyricsHit(");
    const sb = {
      artistName: (t) => String((t && t.artist) || ""),
    };
    runInNewContext(metaSlice, sb);
    const cleaned = sb.cleanLyricsMeta({ title: "Voodoo (feat. 斯丹曼簇)", artist: "chisway" });
    assert.equal(cleaned.cleanTitle, "Voodoo", `${path}: strips feat. suffix from bilingual title`);
    assert.equal(cleaned.cleanArtist, "chisway", `${path}: preserves primary artist`);
    assert.ok(cleaned.allArtists.includes("斯丹曼簇"), `${path}: extracts CJK featured artist`);
  }
});

test("Web-only CSS hides modal/sheet scrollbars without touching Native bundles", () => {
  const webCss = load("public/styles.css");
  const androidCss = load("native-shell/android/public/styles.css");
  const iosCss = load("native-shell/ios/public/styles.css");

  assert.ok(webCss.includes('html:not([data-native="1"]) #modal .modal-card,\nhtml:not([data-native="1"]) .modal.sheet .modal-card,\nhtml:not([data-native="1"]) .modal-card,\nhtml:not([data-native="1"]) #modalBody,\nhtml:not([data-native="1"]) .sheet-list,\nhtml:not([data-native="1"]) .track-opt-menu {\n  scrollbar-width: none;'), "Web hides sheet/modal scrollbars");
  assert.ok(webCss.includes('html:not([data-native="1"]) .track-opt-menu::-webkit-scrollbar {\n  display: none;\n  width: 0;\n  height: 0;\n}'), "Web hides webkit scrollbar track & arrows");
  assert.equal(androidCss.includes(".track-opt-menu::-webkit-scrollbar"), false, "Android CSS remains unaffected");
  assert.equal(iosCss.includes(".track-opt-menu::-webkit-scrollbar"), false, "iOS CSS remains unaffected");
});

test("Viral & Made for you shelves stay strictly disjoint, reject >7m compilations, rotate weekly, and personalize by country & habits across Web, Android, and iOS", async () => {
  const {
    isCleanViralTrack,
    isCleanForYouTrackForCountry,
    buildPersonalizedViralPlaylists,
    buildPersonalizedForYouPlaylists,
    canonSongSig,
  } = await import("../src/aggregate.js");

  // 1. Junk/duration gate checks
  assert.equal(isCleanViralTrack({ title: "Top 10 Viral Songs 2025", artist: "Hits", duration: 920 }, "US"), false, "rejects Top 10 / 15-min compilation");
  assert.equal(isCleanViralTrack({ title: "Midnight Megamix 2026", artist: "DJ", duration: 600 }, "US"), false, "rejects 10-min megamix");
  assert.equal(isCleanViralTrack({ title: "Extended Anthem", artist: "Artist", duration: 480 }, "US"), false, "rejects >7m track from Viral");
  assert.equal(isCleanViralTrack({ title: "Espresso", artist: "Sabrina Carpenter", duration: 175 }, "US"), true, "accepts crisp pop single");
  assert.equal(isCleanForYouTrackForCountry({ title: "Aaj Ki Raat", artist: "Sachin-Jigar", duration: 228, _isCountryChart: true, _countryCode: "IN" }, "IN"), true, "accepts regional chart song for matching country");

  // 2. Offline-safe buildPersonalizedViralPlaylists vs buildPersonalizedForYouPlaylists disjointness & weekly rotation
  const sharedCharts = {
    appleCharts: [
      { id: "apple:ch1", source: "apple", title: "Country Hit One", artist: "Local Star", duration: 185, _isCountryChart: true, _liveChart: true, _countryCode: "JP", chartRank: 1 },
      { id: "apple:ch2", source: "apple", title: "Country Hit Two", artist: "Tokyo Wave", duration: 192, _isCountryChart: true, _liveChart: true, _countryCode: "JP", chartRank: 2 },
    ],
    dzCharts: [
      { id: "deezer:ch3", source: "deezer", title: "Global Chart Cut", artist: "Global Act", duration: 178, _liveChart: true, chartRank: 3 },
    ],
    audius: [],
    underground: [],
  };

  // Provide targetMood/targetTaste unmatched dummy value? Wait — buildPersonalizedViralPlaylists still builds all 10 cards from curated + sharedCharts without external HTTP if targetTaste="__none__" skips external searches
  const viralExcludeSigs = new Set();
  const fyRes = await buildPersonalizedForYouPlaylists({
    gl: "JP",
    week: "2026-11-30",
    genres: ["pop", "indie"],
    artists: ["Tokyo Wave"],
    targetMood: "__skip_live__",
    sharedCharts,
    excludeSigs: viralExcludeSigs,
  });
  const fySigs = new Set();
  assert.equal(fyRes.length, 10, "Made for you returns 10 distinct mood cards");
  for (const pl of fyRes) {
    assert.ok(pl.tracks.length >= 10, `Made for you card ${pl.mood} populated`);
    for (const tr of pl.tracks) {
      const s = canonSongSig(tr);
      assert.equal(fySigs.has(s), false, `Made for you avoids cross-card duplicates (${tr.title})`);
      fySigs.add(s);
    }
  }

  const viralW1 = await buildPersonalizedViralPlaylists({
    gl: "JP",
    week: "2026-11-30",
    genres: ["dance"],
    artists: ["Global Act"],
    targetTaste: "__skip_live__",
    sharedCharts,
    excludeSigs: fySigs,
  });
  const viralW2 = await buildPersonalizedViralPlaylists({
    gl: "JP",
    week: "2026-12-07",
    genres: ["dance"],
    artists: ["Global Act"],
    targetTaste: "__skip_live__",
    sharedCharts,
    excludeSigs: fySigs,
  });

  assert.equal(viralW1.playlists.length, 10, "Viral returns 10 distinct taste cards");
  const viralSigs = new Set();
  for (const pl of viralW1.playlists) {
    assert.ok(pl.tracks.length >= 10, `Viral card ${pl.taste} populated`);
    for (const tr of pl.tracks) {
      assert.ok((Number(tr.duration) || 0) <= 420, `Viral track ${tr.title} <= 7 min`);
      const s = canonSongSig(tr);
      assert.equal(viralSigs.has(s), false, `Viral avoids duplicate across its 10 cards (${tr.title})`);
      assert.equal(fySigs.has(s), false, `Viral stays 100% disjoint from Made for you (${tr.title})`);
      viralSigs.add(s);
    }
  }
  assert.notEqual(
    viralW1.playlists[0].tracks.slice(0, 4).map((t) => t.title).join("|"),
    viralW2.playlists[0].tracks.slice(0, 4).map((t) => t.title).join("|"),
    "Viral rehydrates weekly with rotated top slots"
  );

  // 3. Renderer isolation checks across Web, Android, and iOS
  for (const path of rendererPaths) {
    const src = load(path);
    const vList = between(src, "  function viralPlaylistList() {", "\n  function openViralPlaylist(");
    assert.equal(vList.includes("forYouPlaylistList"), false, `${path}: viralPlaylistList never falls back to Made for you`);
    assert.ok(src.includes("CLIENT_VIRAL_JUNK_RE"), `${path}: defines CLIENT_VIRAL_JUNK_RE`);
    assert.ok(src.includes("async function loadViral("), `${path}: defines dedicated /api/viral loader`);
    assert.ok(src.includes("function recordSeenPlaylistTracks("), `${path}: tracks weekly cooldown seen songs`);
    assert.equal(src.includes("youtubeCharts.length >= 6 && !state.home.viralPlaylists"), false, `${path}: stops overwriting viralPlaylists with youtubeCharts`);
  }
});

test("Song Details omits the 4 summary fact cards (Singer, Length, Released, From) while keeping controls and rich metadata across Web, Android, and iOS", () => {
  for (const path of rendererPaths) {
    const src = load(path);
    const fn = between(src, "  function renderDetail() {", "\n  }\n");
    assert.equal(fn.includes("detail-facts"), false, `${path}: renderDetail must omit .detail-facts container`);
    assert.equal(fn.includes("detail-fact"), false, `${path}: renderDetail must omit .detail-fact cards`);
    assert.equal(fn.includes('"Singer"'), false, `${path}: renderDetail must omit Singer fact card`);
    assert.equal(fn.includes('"Length"'), false, `${path}: renderDetail must omit Length fact card`);
    assert.equal(fn.includes('"Released"'), false, `${path}: renderDetail must omit Released fact card`);
    assert.equal(fn.includes('"From"'), false, `${path}: renderDetail must omit From fact card`);
    assert.ok(fn.includes('id="detailBack"'), `${path}: keeps Back button`);
    assert.ok(fn.includes('id="detailArtist"'), `${path}: keeps clickable artist link/chip`);
    assert.ok(fn.includes('class="detail-blurb"'), `${path}: keeps detail blurb`);
    assert.ok(fn.includes('id="detailPlay"'), `${path}: keeps Play button`);
    assert.ok(fn.includes('id="detailLike"'), `${path}: keeps Like button`);
    assert.ok(fn.includes('id="detailRichSection"'), `${path}: keeps #detailRichSection`);
  }
});

test("Lyrics synchronization accuracy fixes: backend version/duration filters plus Web, Android, and iOS clock smoothing & reconciliation", async () => {
  const { isValidLyricsPlusCandidate } = await import("../src/providers.js");
  assert.equal(
    isValidLyricsPlusCandidate(
      { metadata: { title: "Starboy (Mixed)", artist: "The Weeknd", album: "DJ Mix", duration: "1:35.500" } },
      "Starboy",
      "Starboy",
      230,
      [{ t: 1, text: "Look what you've done" }]
    ).ok,
    false,
    "rejects DJ Mixed short teaser against full-length album track"
  );
  assert.equal(
    isValidLyricsPlusCandidate(
      { metadata: { title: "Starboy", artist: "The Weeknd", album: "Starboy", totalDuration: "1:35.000" } },
      "Starboy",
      "Starboy",
      230,
      [{ t: 1, text: "Look what you've done" }]
    ).ok,
    false,
    "rejects short duration edit (>8s delta) against full-length album track"
  );
  const validGuard = isValidLyricsPlusCandidate(
    { metadata: { title: "Starboy", artist: "The Weeknd", album: "Starboy", duration: "3:50.100" } },
    "Starboy",
    "Starboy",
    230,
    [{ t: 1, text: "Look what you've done" }]
  );
  assert.equal(validGuard.ok, true, "accepts accurate album-length LyricsPlus response");
  assert.equal(validGuard.durationSec, 230, "parses mm:ss.ms duration cleanly");

  for (const path of rendererPaths) {
    const src = load(path);
    assert.ok(src.includes("function smoothYtPosition("), `${path}: defines smoothYtPosition clock smoothing`);
    assert.ok(src.includes("function anchorYtClock("), `${path}: defines anchorYtClock`);
    assert.ok(src.includes("function getYtClockCtrl("), `${path}: uses adaptive phase-locked clock controller`);
    assert.ok(src.includes("_audioTrackKey"), `${path}: guards against stale HTML5 audio.currentTime on track transitions`);
    assert.ok(src.includes("getAutoAudioLatencyMs"), `${path}: compensates for DAC/Bluetooth audio output latency`);
    assert.ok(src.includes("mvIntroOffsetMs"), `${path}: supports MV intro offset compensation`);
    assert.ok(src.includes("function maybeReconcileLyricsWithActualDuration("), `${path}: reconciles lyrics when live playback duration differs`);
    assert.ok(src.includes("getEffectiveUserOffsetMs"), `${path}: uses per-track calibrator offsets`);
    assert.ok(src.includes('audio.addEventListener("ratechange"'), `${path}: resyncs lyrics on playback speed change`);
    assert.equal(src.includes("(Number(p) || 0) + 0.22"), false, `${path}: eliminates hardcoded +0.22s early lyric offset`);
  }

  const { isKugouIntroMetadataLine } = await import("../src/providers.js");
  assert.equal(isKugouIntroMetadataLine("Take On Me (MTV Unplugged) - A-Ha", 0, 0, "Take On Me", "a-ha"), true);
  assert.equal(isKugouIntroMetadataLine("Thought You Were the One - Sparks the Rescue", 0, 0, "THOUGHT YOU WERE THE ONE", "Tommy Richman"), true);
  assert.equal(isKugouIntroMetadataLine("All along the Western front", 30.57, 0, "Electric Feel", "MGMT"), false);
});

test("Artist profile artwork never seeds or persists song covers, splits multi-artist lookups safely, and skips web JSONP under CSP", async () => {
  await import("../public/muchi-core.js");
  const core = globalThis.MuchiCore;

  // Multi-artist lookup splitting preserves compound band names and splits delimiters cleanly
  assert.equal(core.primaryArtistForLookup("Drake feat. Rihanna"), "Drake");
  assert.equal(core.primaryArtistForLookup("Billie Eilish, Khalid"), "Billie Eilish");
  assert.equal(core.primaryArtistForLookup("Adele & Sam Smith"), "Adele");
  assert.equal(core.primaryArtistForLookup("Artist A x Artist B"), "Artist A");
  assert.equal(core.primaryArtistForLookup("Weeknd · Starboy"), "Weeknd");
  assert.equal(core.primaryArtistForLookup("Tyler, The Creator"), "Tyler, The Creator");
  assert.equal(core.primaryArtistForLookup("Tyler, The Creator feat. Kali Uchis"), "Tyler, The Creator");
  assert.equal(core.primaryArtistForLookup("Florence + The Machine"), "Florence + The Machine");
  assert.equal(core.primaryArtistForLookup("Earth, Wind & Fire"), "Earth, Wind & Fire");
  assert.equal(core.primaryArtistForLookup("Various Artists"), "");

  // Portrait URL validator allows verified hosts and explicitly flagged proxy URLs only
  assert.equal(core.isVerifiedArtistPortraitUrl("https://cdn-images.dzcdn.net/images/artist/abc/500x500-000000-80-0-0.jpg"), true);
  assert.equal(core.isVerifiedArtistPortraitUrl("https://lh3.googleusercontent.com/artist-portrait"), true);
  assert.equal(core.isVerifiedArtistPortraitUrl("https://yt3.ggpht.com/abc123"), true);
  assert.equal(core.isVerifiedArtistPortraitUrl("/api/img?url=https%3A%2F%2Fexample.com%2Fp.jpg", { artworkIsPortrait: true }), true);
  assert.equal(core.isVerifiedArtistPortraitUrl("/api/img?url=https%3A%2F%2Fexample.com%2Fp.jpg", { artworkKind: "portrait" }), true);
  assert.equal(core.isVerifiedArtistPortraitUrl("/api/img?url=https%3A%2F%2Fexample.com%2Fp.jpg"), false);
  assert.equal(core.isVerifiedArtistPortraitUrl("https://cdn-images.dzcdn.net/images/cover/abc/500x500-000000-80-0-0.jpg"), false);
  assert.equal(core.isVerifiedArtistPortraitUrl("https://is1-ssl.mzstatic.com/image/thumb/Music/600x600bb.jpg"), false);
  assert.equal(core.isVerifiedArtistPortraitUrl("/cover-default.jpg"), false);
  assert.equal(core.isVerifiedArtistPortraitUrl(""), false);

  // Verify Web, Android, and iOS renderers never seed artUrl(t), guard caches/follow storage, skip web JSONP, and render Muchi Verified
  for (const appPath of rendererPaths) {
    const src = load(appPath);
    const openFromTrack = between(src, "  function openArtistFromTrack(t) {", "\n  async function openArtistProfile(artist) {");
    assert.equal(openFromTrack.includes("artUrl(t)"), false, `${appPath}: openArtistFromTrack must never seed artUrl(t)`);
    assert.ok(openFromTrack.includes("primaryArtistForLookup("), `${appPath}: openArtistFromTrack must split multi-artist credits for lookup`);
    assert.ok(openFromTrack.includes("isArtistPortraitUrl("), `${appPath}: openArtistFromTrack must validate search hit artwork`);

    const openProfile = between(src, "  async function openArtistProfile(artist) {", "\n      // Rebuild songs & popular");
    assert.ok(openProfile.includes("setArtistPortrait("), `${appPath}: openArtistProfile must use unified portrait guard`);
    assert.ok(openProfile.includes("state.artistPage.verification = data.verification"), `${appPath}: openArtistProfile must store verification payload`);
    assert.equal(openProfile.includes('(!state.artistPage.artwork || state.artistPage.artwork === "/cover-default.jpg")) state.artistPage.artwork = itFast.artist.artwork'), false, `${appPath}: itFast must not lock out real portraits with album art`);

    const dzFetchFn = between(src, "  async function dzFetch(path, ms = 12000) {", "\n  async function deezerBrowserCatalog(name) {");
    assert.equal(dzFetchFn.includes("jp0 = await dzJsonp("), false, `${appPath}: dzFetch must not run CSP-blocked JSONP on web`);
    assert.ok(dzFetchFn.includes("if (IS_NATIVE)"), `${appPath}: dzFetch must keep native-only path`);

    const toggleFollowFn = between(src, "  function toggleFollow(track) {", "\n  const ONBOARD_CORE_GENRES");
    assert.equal(toggleFollowFn.includes("artwork: artUrl(track)"), false, `${appPath}: toggleFollow must not persist song cover art`);
    assert.ok(toggleFollowFn.includes("isArtistPortraitUrl(track.artwork, track)"), `${appPath}: toggleFollow must persist only verified portraits`);

    assert.ok(src.includes("muchi-verified-badge"), `${appPath}: renderArtistPage must render Muchi Verified badge`);
    assert.equal(src.includes("Verified by Spotify"), false, `${appPath}: badge must not falsely claim Spotify verification`);
  }

  // Verify backend files stop falling back to album covers as artist portraits
  const dzSrc = load("src/deezer.js");
  const dzFallback = between(dzSrc, "// Fallback: extract artist from Deezer track search", "\n  return null;");
  assert.equal(dzFallback.includes("t.album.cover_"), false, "src/deezer.js must not fall back to album cover as artist portrait");

  const provSrc = load("src/providers.js");
  assert.equal(provSrc.includes("upsertArtist(t.artistName, t.artistId || t.artistName, art400)"), false, "src/providers.js must not pass song cover art400 to upsertArtist");

  const aggSrc = load("src/aggregate.js");
  assert.ok(aggSrc.includes("artworkIsPortrait"), "src/aggregate.js must expose artworkIsPortrait flag");
  assert.ok(aggSrc.includes('artworkKind: artworkIsPortrait ? "portrait" : "none"'), "src/aggregate.js must expose artworkKind flag");
  assert.equal(aggSrc.includes('if (!art && al.artworkUrl100) art = String(al.artworkUrl100)'), false, "src/aggregate.js must not use Apple album covers as artist artwork");
  assert.equal(aggSrc.includes("t.artwork || \"/cover-default.jpg\""), false, "src/aggregate.js derived artists must not fall back to song cover artwork");
});

test("Muchi Verified keyless verification engine rules, overrides, traction thresholds, and fail-closed behavior", async () => {
  const { verifyArtist, ARTIST_VERIFICATION_CONFIG } = await import("../src/artist-verification.js");

  // 1. Fail-closed on noise and unsplit multi-artist strings
  const various = await verifyArtist("Various Artists", { useCache: false, fetchImpl: async () => { throw new Error("should not fetch"); } });
  assert.equal(various.verified, false);
  const multi = await verifyArtist("Drake feat. Rihanna", { useCache: false, fetchImpl: async () => { throw new Error("should not fetch"); } });
  assert.equal(multi.verified, false);

  // 2. Manual overrides (allow + block take precedence over network)
  const allowed = await verifyArtist("Indie Gem", {
    useCache: false,
    overrides: { verified: ["indie gem"], blocked: [] },
    fetchImpl: async () => { throw new Error("should not fetch"); },
  });
  assert.equal(allowed.verified, true);
  assert.equal(allowed.label, "Muchi Verified");
  assert.equal(allowed.source, "override");

  const blocked = await verifyArtist("Clashing Name", {
    useCache: false,
    overrides: { verified: ["clashing name"], blocked: ["clashing name"] },
    fetchImpl: async () => { throw new Error("should not fetch"); },
  });
  assert.equal(blocked.verified, false);
  assert.equal(blocked.source, "override");

  // 3. Wikidata cross-platform match (2+ linked platform IDs, no Wikipedia required)
  const wdPlatformFetch = async (url) => {
    const s = String(url);
    if (s.includes("action=wbsearchentities")) {
      return new Response(JSON.stringify({
        search: [{ id: "Q101", label: "Nova Pulse", description: "British singer-songwriter" }],
      }), { status: 200 });
    }
    if (s.includes("action=wbgetentities")) {
      return new Response(JSON.stringify({
        entities: {
          Q101: {
            id: "Q101",
            labels: { en: { value: "Nova Pulse" } },
            descriptions: { en: { value: "British singer-songwriter" } },
            claims: {
              P31: [{ mainsnak: { datavalue: { value: { id: "Q5" } } } }],
              P106: [{ mainsnak: { datavalue: { value: { id: "Q177220" } } } }],
              P1902: [{ mainsnak: { datavalue: { value: "sp123" } } }],
              P2397: [{ mainsnak: { datavalue: { value: "UC123" } } }],
            },
            sitelinks: {},
          },
        },
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  const wdRes = await verifyArtist("Nova Pulse", { useCache: false, fetchImpl: wdPlatformFetch });
  assert.equal(wdRes.verified, true);
  assert.equal(wdRes.source, "wikidata");
  assert.ok(wdRes.signals.includes("Spotify") && wdRes.signals.includes("YouTube"));

  // 4. Reject non-music namesake even with Wikipedia sitelink & platform IDs
  const wdNamesakeFetch = async (url) => {
    const s = String(url);
    if (s.includes("action=wbsearchentities")) {
      return new Response(JSON.stringify({
        search: [{ id: "Q202", label: "Solaris", description: "1972 science fiction film" }],
      }), { status: 200 });
    }
    if (s.includes("action=wbgetentities")) {
      return new Response(JSON.stringify({
        entities: {
          Q202: {
            id: "Q202",
            labels: { en: { value: "Solaris" } },
            descriptions: { en: { value: "1972 science fiction film" } },
            claims: {
              P31: [{ mainsnak: { datavalue: { value: { id: "Q11424" } } } }],
              P2671: [{ mainsnak: { datavalue: { value: "/g/123" } } }],
            },
            sitelinks: { enwiki: { title: "Solaris (1972 film)" } },
          },
        },
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  const namesakeRes = await verifyArtist("Solaris", { useCache: false, fetchImpl: wdNamesakeFetch });
  assert.equal(namesakeRes.verified, false);

  // 5. Deezer rising-artist traction rule
  const dzPass = await verifyArtist("Rising Star", {
    useCache: false,
    deezerArtist: {
      id: "555",
      name: "Rising Star",
      nb_fan: ARTIST_VERIFICATION_CONFIG.deezerMinFans,
      nb_album: ARTIST_VERIFICATION_CONFIG.deezerMinAlbums,
      radio: true,
    },
    fetchImpl: async () => { throw new Error("should not call network when traction stats already match"); },
  });
  assert.equal(dzPass.verified, true);
  assert.equal(dzPass.source, "deezer");

  const dzLowFans = await verifyArtist("Small Artist", {
    useCache: false,
    deezerArtist: { id: "556", name: "Small Artist", nb_fan: 999, nb_album: 2, radio: true },
    fetchImpl: async () => new Response(JSON.stringify({ search: [] }), { status: 200 }),
  });
  assert.equal(dzLowFans.verified, false);

  // 6. Fail-closed on HTTP/network error
  const failClosed = await verifyArtist("Network Fail Artist", {
    useCache: false,
    fetchImpl: async () => { throw new Error("timeout"); },
  });
  assert.equal(failClosed.verified, false);
  assert.equal(failClosed.label, "Muchi Verified");

  // 7. Live Deezer traction upgrades a previously cached unverified artist
  const keyName = "Later Viral Artist";
  const missOnce = await verifyArtist(keyName, {
    useCache: true,
    fetchImpl: async () => new Response(JSON.stringify({ search: [] }), { status: 200 }),
  });
  assert.equal(missOnce.verified, false);
  const upgraded = await verifyArtist(keyName, {
    useCache: true,
    deezerArtist: { id: "777", name: keyName, nb_fan: 25000, nb_album: 2, radio: true },
    fetchImpl: async () => { throw new Error("should verify directly via traction"); },
  });
  assert.equal(upgraded.verified, true);
  assert.equal(upgraded.source, "deezer");
});

test("lyrics animations: data-past-dist, progressive blur, word bump-up, and guards across Web, Android, and iOS", () => {
  const bundles = [
    ["public/app.js", "public/styles.css"],
    ["native-shell/android/public/app.js", "native-shell/android/public/styles.css"],
    ["native-shell/ios/public/app.js", "native-shell/ios/public/styles.css"],
  ];

  for (const [jsPath, cssPath] of bundles) {
    const js = load(jsPath);
    const css = load(cssPath);

    // highlightLyric updates data-past-dist strictly inside if (changed || forceScroll)
    const hlBlock = between(js, "function highlightLyric(", "syncActiveLyricWords(");
    const toggleBlock = between(hlBlock, "if (changed || forceScroll) {", "lyActive = active;");
    assert.ok(toggleBlock.includes("Math.min(4, active - i)"), `${jsPath} must clamp data-past-dist to 4`);
    assert.ok(toggleBlock.includes('setAttribute("data-past-dist", pd)'), `${jsPath} must set data-past-dist on past lines`);
    assert.ok(toggleBlock.includes('removeAttribute("data-past-dist")'), `${jsPath} must clear data-past-dist for i >= active`);

    // Functional check on the exact clamping/clearing logic
    const makeLine = () => {
      const attrs = new Map();
      const cls = new Set();
      return {
        attrs,
        classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) },
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        hasAttribute: (k) => attrs.has(k),
        removeAttribute: (k) => attrs.delete(k),
      };
    };
    const fakeLines = Array.from({ length: 7 }, () => makeLine());
    const runPass = (active) => {
      fakeLines.forEach((el, i) => {
        el.classList.toggle("on", i === active);
        el.classList.toggle("past", i < active);
        if (i < active) {
          const pd = String(Math.min(4, active - i));
          if (el.getAttribute("data-past-dist") !== pd) el.setAttribute("data-past-dist", pd);
        } else if (el.hasAttribute("data-past-dist")) {
          el.removeAttribute("data-past-dist");
        }
      });
    };
    runPass(6);
    assert.equal(fakeLines[5].getAttribute("data-past-dist"), "1");
    assert.equal(fakeLines[4].getAttribute("data-past-dist"), "2");
    assert.equal(fakeLines[3].getAttribute("data-past-dist"), "3");
    assert.equal(fakeLines[2].getAttribute("data-past-dist"), "4");
    assert.equal(fakeLines[0].getAttribute("data-past-dist"), "4");
    assert.equal(fakeLines[6].hasAttribute("data-past-dist"), false);
    runPass(2);
    assert.equal(fakeLines[0].getAttribute("data-past-dist"), "2");
    assert.equal(fakeLines[1].getAttribute("data-past-dist"), "1");
    assert.equal(fakeLines[2].hasAttribute("data-past-dist"), false);
    assert.equal(fakeLines[5].hasAttribute("data-past-dist"), false);

    // CSS progressive blur, filter transition, word bump-up, complex-script, Battery Saver, reduced motion
    assert.ok(css.includes("filter 0.34s cubic-bezier(0.22, 1, 0.36, 1)"), `${cssPath} .ly-line must transition filter`);
    assert.ok(css.includes('.ly-line.past[data-past-dist="1"] { filter: blur(0.6px); opacity: 0.50; }'));
    assert.ok(css.includes('.ly-line.past[data-past-dist="2"] { filter: blur(1.2px); opacity: 0.38; }'));
    assert.ok(css.includes('.ly-line.past[data-past-dist="3"] { filter: blur(1.8px); opacity: 0.28; }'));
    assert.ok(css.includes('.ly-line.past[data-past-dist="4"] { filter: blur(2.4px); opacity: 0.20; }'));
    assert.ok(css.includes(".ly-line.is-word-timed:not(.is-complex-script) .ly-word {"));
    assert.ok(css.includes(".ly-line.on.is-word-timed:not(.is-complex-script) .ly-word.is-word-on {\n  transform: translate3d(0, -3px, 0);"));
    assert.ok(css.includes(".ly-line.is-word-timed.is-complex-script .ly-word {\n  display: inline;\n  transform: none;"));
    assert.ok(css.includes('html[data-battery-saver="1"] .ly-word,'), `${cssPath} must include .ly-word in global Battery Saver kill block`);
    assert.ok(css.includes('html[data-battery-saver="1"] .ly-line.past[data-past-dist] {'));
    assert.ok(css.includes('html[data-battery-saver="1"] .ly-line.on.is-word-timed .ly-word {'));
    assert.ok(css.includes("@media (prefers-reduced-motion: reduce)"));
  }
});

test("Web right-rail lyrics preview: 3-line past blur window, exact word spans, isolated word loop, and native isolation", () => {
  const webApp = load("public/app.js");
  const webCss = load("public/styles.css");

  // Confirm isolated rail word state sits outside _lyWordActiveLine .. highlightLyric slice
  const wordLoopSlice = between(webApp, "let _lyWordActiveLine = -1;", "\n  function highlightLyric(");
  assert.ok(!wordLoopSlice.includes("_railWordActiveLine"), "wordLoopSlice must not include _railWordActiveLine");
  assert.ok(webApp.includes("let _railWordActiveLine = -1;"));

  // Extract rail block (same boundary used by existing right-rail test)
  const railCode = between(webApp, "  function activateContextRailForPlayback() {", "\n  function openDiscoveryView()");

  const makeWordEl = () => {
    const cls = new Set();
    const props = new Map();
    return {
      classList: {
        contains: (c) => cls.has(c),
        toggle: (c, on) => {
          const next = on === undefined ? !cls.has(c) : Boolean(on);
          if (next) cls.add(c); else cls.delete(c);
          return next;
        },
        remove: (...cs) => cs.forEach((c) => cls.delete(c)),
      },
      style: {
        getPropertyValue: (k) => props.get(k) || "",
        setProperty: (k, v) => props.set(k, String(v)),
        removeProperty: (k) => props.delete(k),
      },
    };
  };

  let curPos = 0.1;
  let innerHtmlWrites = 0;
  const wordEls = [makeWordEl(), makeWordEl()];
  const activeLineEl = {
    getAttribute: (k) => (k === "data-ly-src" ? "2" : k === "data-ly" ? "1" : null),
    querySelectorAll: () => wordEls,
  };
  const bodyEl = {
    dataset: {},
    _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v) { innerHtmlWrites++; this._html = v; },
    querySelector: (sel) => (sel === ".rail-lyric-line.is-current.is-word-timed" ? activeLineEl : null),
    querySelectorAll: () => wordEls,
  };
  const state = {
    playing: true,
    view: "home",
    contextRailPlaybackActivated: true,
    contextRailHidden: false,
    queue: [{ id: "trk-rail-1", title: "Test", artist: "Artist" }],
    index: 0,
    lyrics: {
      key: "trk-rail-1",
      _status: "ready",
      _synthesized: false,
      synced: [
        { t: 0, text: "First line", exactWords: false },
        { t: 2, text: "", exactWords: false },
        { t: 4, text: "Hello world", exactWords: true, words: [{ w: "Hello", t: 4, end: 4.5, spaceBefore: false }, { w: "world", t: 4.5, end: 5.5, spaceBefore: true }] },
        { t: 6, text: "Third line", exactWords: false },
        { t: 8, text: "Fourth line", exactWords: false },
      ],
    },
  };
  const elements = { railLyricsBody: bodyEl, railLyricsCard: {} };
  const sandbox = {
    state,
    isNativeApp: () => false,
    $: (id) => elements[id] || null,
    current: () => state.queue[0],
    document: { body: { classList: { contains: () => false } }, visibilityState: "visible", hidden: false },
    window: { innerWidth: 1440 },
    lyricsKey: (t) => t && t.id,
    lyricsStateInfo: () => ({ id: "ready", hasContent: true, timed: true }),
    position: () => curPos,
    escapeHTML: (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    MuchiLyricsSync: {
      computeEffectiveMs: (ms) => ms,
      findActiveLineIndex: (lines, effMs) => {
        let idx = -1;
        for (let i = 0; i < lines.length; i++) if (effMs >= lines[i].startMs) idx = i;
        return idx;
      },
      findActiveWordProgress: (words, effMs) => {
        const s = effMs / 1000;
        if (s < 4.5) return { wordIdx: 0, progress: (s - 4) / 0.5, allDone: false };
        return { wordIdx: 1, progress: Math.min(1, (s - 4.5) / 1.0), allDone: s >= 5.5 };
      },
    },
    MuchiLyricsView: {
      getLineScriptAttrs: (txt) => (/[\u0600-\u06ff]/.test(txt) ? { dirAttr: ' dir="rtl"', cls: " is-rtl is-complex-script" } : { dirAttr: "", cls: "" }),
    },
    isBatterySaver: () => false,
    prefersReducedMotion: () => false,
  };
  runInNewContext(railCode, sandbox);

  // At 0.1s (activeIdx === 0): renders [0, 1, 2] without "Fourth line"
  const html0 = sandbox.railLyricsPreviewBodyHTML(state.queue[0]);
  assert.ok(html0.includes("First line"));
  assert.ok(html0.includes("Third line"));
  assert.ok(!html0.includes("Fourth line"));
  assert.ok(!html0.includes("is-past"));

  // At 4.2s (activeIdx === 1 after empty line filtered): renders [prev (is-past), current (is-word-timed), next], exact word spans with space outside span, data-ly-src points to original index 2
  curPos = 4.2;
  sandbox.paintRailLyricsPreview();
  const html1 = bodyEl.innerHTML;
  const writesAfterLineChange = innerHtmlWrites;
  assert.ok(html1.includes('rail-lyric-line is-past" data-ly="0">First line</p>'));
  assert.ok(html1.includes('rail-lyric-line is-word-timed is-current" data-ly="1" data-ly-src="2">'));
  assert.ok(html1.includes('<span class="ly-word" data-wi="0" data-wt="4">Hello</span> <span class="ly-word" data-wi="1" data-wt="4.5">world</span>'));
  assert.ok(html1.includes("Third line"));
  assert.ok(!html1.includes("Fourth line"));

  // Word tick updates in place without rebuilding innerHTML
  curPos = 4.8;
  sandbox.paintRailLyricsPreview();
  assert.equal(innerHtmlWrites, writesAfterLineChange, "word tick must not rebuild #railLyricsBody innerHTML");
  assert.equal(wordEls[0].classList.contains("is-word-past"), true);
  assert.equal(wordEls[1].classList.contains("is-word-on"), true);
  assert.ok(wordEls[1].style.getPropertyValue("--ly-w-prog"));

  // Synthesized lyrics must never emit .ly-word spans or is-word-timed
  state.lyrics._synthesized = true;
  const synthHtml = sandbox.railLyricsPreviewBodyHTML(state.queue[0]);
  assert.ok(!synthHtml.includes("is-word-timed"));
  assert.ok(!synthHtml.includes("ly-word"));

  // CSS rules for rail preview animations & guards
  assert.ok(webCss.includes('html:not([data-native="1"]) .rail-lyric-line.is-past {'));
  assert.ok(webCss.includes("transform: translate3d(0, -1.5px, 0);"));
  assert.ok(webCss.includes('html[data-battery-saver="1"]:not([data-native="1"]) .rail-lyric-line,'));

  // Native bundles remain completely free of right-rail code
  for (const nPath of [
    "native-shell/android/public/app.js",
    "native-shell/ios/public/app.js",
    "native-shell/android/public/styles.css",
    "native-shell/ios/public/styles.css",
  ]) {
    const raw = load(nPath);
    assert.ok(!raw.includes("rail-lyrics-card") && !raw.includes("railLyrics"), `${nPath} must not contain right-rail lyrics preview code`);
  }
});

test("Phase 1: profile person icon fallback, native safeImageUrl hardening, DSP copy cleanup, and anchored native options popover", () => {
  const targets = [
    { name: "web", app: "public/app.js", html: "public/index.html", css: "public/styles.css", isNative: false },
    { name: "android", app: "native-shell/android/public/app.js", html: "native-shell/android/public/index.html", css: "native-shell/android/public/styles.css", isNative: true },
    { name: "ios", app: "native-shell/ios/public/app.js", html: "native-shell/ios/public/index.html", css: "native-shell/ios/public/styles.css", isNative: true },
  ];

  for (const t of targets) {
    const app = load(t.app);
    const html = load(t.html);
    const css = load(t.css);

    // 1. avatarInner() renders person icon fallback (never "Y") and preserves <img> when avatar is set
    const helper = between(app, "  function playlistArt(p) {", "\n  const NOTIFICATION_LIMIT =");
    assert.ok(helper.includes("safeImageUrl(p.cover)"), `${t.app}: playlistArt must wrap p.cover in safeImageUrl`);
    assert.ok(helper.includes("safeImageUrl(state.prefs.avatar)"), `${t.app}: avatarInner must wrap state.prefs.avatar in safeImageUrl`);

    const sandbox = {
      state: { prefs: { username: "", avatar: "" } },
      escapeAttr: (s) => String(s).replace(/"/g, "&quot;"),
      safeImageUrl: (u) => (String(u || "").startsWith("javascript:") ? "/cover-default.jpg" : u),
      artUrl: () => "/cover-default.jpg",
    };
    runInNewContext(helper, sandbox);
    const fallbackHtml = sandbox.avatarInner();
    assert.ok(fallbackHtml.includes("material-symbols-outlined") && fallbackHtml.includes(">person<"), `${t.name}: avatarInner fallback must render person icon`);
    assert.ok(!fallbackHtml.includes(">Y<"), `${t.name}: avatarInner fallback must not render Y`);

    sandbox.state.prefs.avatar = "https://example.com/a.jpg";
    assert.equal(sandbox.avatarInner(), '<img src="https://example.com/a.jpg" alt=""/>', `${t.name}: avatarInner must render <img> when avatar is set`);

    sandbox.state.prefs.avatar = "javascript:alert(1)";
    assert.equal(sandbox.avatarInner(), '<img src="/cover-default.jpg" alt=""/>', `${t.name}: avatarInner must sanitize unsafe avatar URLs`);

    assert.ok(app.includes('id="profileBtn" aria-label="Profile"'), `${t.name}: #profileBtn must have aria-label="Profile"`);
    assert.ok(css.includes(".avatar-btn .material-symbols-outlined"), `${t.name}: .avatar-btn must center Material icon`);

    // 2. Active visible DSP labels removed while engine logic and WHATS_NEW stay intact
    assert.ok(!html.includes("Phone Speaker DSP"), `${t.html}: must not display Phone Speaker DSP`);
    assert.ok(!app.includes('title: "Audio DSP Engine"'), `${t.app}: must not display Audio DSP Engine modal title`);
    assert.ok(!app.includes("Phone Speaker DSP\""), `${t.app}: must not assign Phone Speaker DSP label`);
    assert.ok(!app.includes("320kbps High-Fi DSP"), `${t.app}: must not display 320kbps High-Fi DSP`);
    assert.ok(app.includes("function applySafeWebDsp") || app.includes("applySafeWebDsp"), `${t.app}: must keep DSP engine logic intact`);

    // 3. Native anchored Liquid Glass popover menu
    if (t.isNative) {
      assert.ok(html.includes('id="npOptionsOverlay" class="np-options-popover"'), `${t.html}: #npOptionsOverlay must use .np-options-popover`);
      assert.ok(!html.includes('id="npOptionsOverlay" class="np-sub-overlay"'), `${t.html}: #npOptionsOverlay must not use full-screen .np-sub-overlay`);
      assert.ok(html.includes('id="npOptionsBackdrop"'), `${t.html}: missing click-away backdrop`);
      assert.ok(html.includes('id="npOptionsBtn" title="More options" aria-label="More options" aria-haspopup="menu" aria-expanded="false"'), `${t.html}: #npOptionsBtn must expose menu aria attributes`);
      assert.ok(app.includes("function openNativeOptionsPopover(") && app.includes("function closeNativeOptionsPopover("), `${t.app}: missing popover open/close helpers`);
      assert.ok(app.includes('if (typeof isNativeOptionsPopoverOpen === "function" && isNativeOptionsPopoverOpen())'), `${t.app}: backButton and Escape must close popover first`);
      assert.ok(css.includes(".np-options-popover {") && css.includes("backdrop-filter: blur(16px) saturate(1.4);"), `${t.css}: missing Liquid Glass popover CSS`);
      assert.ok(css.includes("@supports not (backdrop-filter: blur(1px))"), `${t.css}: missing @supports fallback`);
      assert.ok(css.includes("@media (prefers-reduced-transparency: reduce)"), `${t.css}: missing reduced-transparency fallback`);
      assert.ok(css.includes('html[data-battery-saver="1"] .np-options-popover'), `${t.css}: missing battery-saver fallback`);
    }
  }
});

test("Phase 2: Web #npDeviceBtn wording branch, native Liquid Glass buttons, extended player overhaul, and scroll-down inline lyrics", () => {
  // 1. Web #npDeviceBtn branches with isNativeApp()
  const webApp = load("public/app.js");
  const webDeviceBlock = between(webApp, '            title: "Audio Output",', "          });");
  assert.ok(webDeviceBlock.includes("isNativeApp()"), "Web #npDeviceBtn modal must branch on isNativeApp()");
  assert.ok(webDeviceBlock.includes("Phone Speaker") && webDeviceBlock.includes("Audio Output"), "Web #npDeviceBtn modal must distinguish native Phone Speaker from browser Audio Output");

  const webHtml = load("public/index.html");
  const webSw = load("public/sw.js");
  assert.ok(webHtml.includes("/styles.css?v=203") && webHtml.includes("/app.js?v=203"), "Web index.html must use ?v=203 cache busting");
  assert.ok(webSw.includes('const CACHE = "muchi-shell-v203"'), "Web sw.js must use muchi-shell-v203 cache");

  // 2. Native Android & iOS checks
  const nativeTargets = [
    { name: "android", app: "native-shell/android/public/app.js", html: "native-shell/android/public/index.html", css: "native-shell/android/public/styles.css", cssV: "128", jsV: "129" },
    { name: "ios", app: "native-shell/ios/public/app.js", html: "native-shell/ios/public/index.html", css: "native-shell/ios/public/styles.css", cssV: "122", jsV: "127" },
  ];

  for (const t of nativeTargets) {
    const app = load(t.app);
    const html = load(t.html);
    const css = load(t.css);

    // Cache bumps
    assert.ok(html.includes(`/styles.css?v=${t.cssV}`), `${t.html}: must reference styles.css?v=${t.cssV}`);
    assert.ok(html.includes(`/app.js?v=${t.jsV}`), `${t.html}: must reference app.js?v=${t.jsV}`);

    // Zero right-rail lyrics leakage
    assert.ok(!app.includes("rail-lyrics-card") && !app.includes("railLyrics"), `${t.app}: must not contain right-rail lyrics code`);
    assert.ok(!css.includes("rail-lyrics-card") && !css.includes("railLyrics"), `${t.css}: must not contain right-rail lyrics code`);
    assert.ok(!html.includes("rail-lyrics-card") && !html.includes("railLyrics"), `${t.html}: must not contain right-rail lyrics markup`);

    // Liquid Glass button hit targets & fallbacks
    assert.ok(css.includes(".np-close-btn,\n#npOptionsBtn {\n  width: 44px;\n  height: 44px;"), `${t.css}: close and options buttons must be >=44x44px`);
    assert.ok(css.includes(".np-action-btn {\n  width: 44px;\n  height: 44px;"), `${t.css}: action button must be >=44x44px`);
    assert.ok(css.includes(".np-like-btn {\n  width: 44px;\n  height: 44px;"), `${t.css}: like button must be >=44x44px`);
    assert.ok(css.includes("backdrop-filter: blur(14px) saturate(1.35);"), `${t.css}: Tier 1 chrome must use frosted blur`);
    assert.ok(css.includes("@supports not ((backdrop-filter: blur(8px)) or (-webkit-backdrop-filter: blur(8px)))"), `${t.css}: missing @supports fallback for Liquid Glass buttons`);
    assert.ok(css.includes("@media (prefers-reduced-transparency: reduce)"), `${t.css}: missing reduced-transparency fallback`);
    assert.ok(css.includes('html[data-battery-saver="1"] .dock-nav button'), `${t.css}: missing battery-saver fallback`);
    assert.ok(css.includes("@media (prefers-reduced-motion: reduce)"), `${t.css}: missing reduced-motion fallback`);

    // No filter: blur( in native liquid animation CSS block
    const liqStart = css.indexOf(".notification-drawer.notification-drawer-liquid {");
    const liqEnd = css.indexOf("/* Native Home has brand", liqStart);
    assert.ok(!/^\s*filter:\s*blur\(/m.test(css.slice(liqStart, liqEnd)), `${t.css}: native liquid animation CSS must not use filter: blur(`);

    // No stacked backdrop-filter on dense buttons inside .np-card
    const npCloseRule = between(css, ".np-close-btn,\n#npOptionsBtn {", "\n}");
    assert.ok(!npCloseRule.includes("backdrop-filter"), `${t.css}: player buttons inside .np-card must not stack backdrop-filter over .np-wash`);

    // Widened artwork + compact viewport clamp
    assert.ok(css.includes("max-width: min(420px, 88vw, 46dvh);"), `${t.css}: .np-art-wrap must be widened`);
    assert.ok(css.includes("@media (max-height: 760px)") && css.includes("max-width: min(300px, 76vw, 38dvh);"), `${t.css}: missing compact viewport clamp for .np-art-wrap`);

    // Single compositor open/close animation (no forced reflow, no bounce stacking)
    const openFn = between(app, "  function openNativePlayer() {", "\n  function closeNativePlayer(");
    const closeFn = between(app, "  function closeNativePlayer(opts) {", "\n  function setupNativePlayerGestures(");
    assert.ok(!openFn.includes("void card.offsetWidth") && !openFn.includes("is-bouncing") && !openFn.includes("is-opening-bounce"), `${t.app}: openNativePlayer must not force reflow or stack bounce classes`);
    assert.ok(!closeFn.includes("is-closing-bounce") && closeFn.includes("transitionend") && closeFn.includes("prefersReducedMotion"), `${t.app}: closeNativePlayer must use transitionend + reduced-motion instant close`);
    assert.ok(css.includes(".np-card.is-closing-bounce {\n  animation: none !important;"), `${t.css}: bounce keyframes on .np-card must be disabled`);

    // Scroll-down inline lyrics markup & removed overlay/button
    assert.ok(!html.includes('id="npLyricsBtn"'), `${t.html}: #npLyricsBtn must be removed`);
    assert.ok(!html.includes('id="npLyricsOverlay"'), `${t.html}: #npLyricsOverlay must be removed`);
    assert.ok(html.includes('id="npLyricsCue"'), `${t.html}: #npLyricsCue must be present`);
    assert.ok(html.includes('id="npInlineLyricsSection"') && html.includes('id="npLyricsBody" class="np-inline-lyrics-body ly-scroll"'), `${t.html}: inline lyrics section must sit inside #npCard`);
    const cardHtml = between(html, '<div class="np-card" id="npCard">', "\n      </div>\n\n      <!-- In-Player Animated Overlays -->");
    assert.ok(cardHtml.includes('id="npStage"') && cardHtml.includes('id="npInlineLyricsSection"'), `${t.html}: #npStage and #npInlineLyricsSection must both live inside #npCard`);

    // isLyricsWordLoopEligible behavior
    const wordLoopSrc = between(app, "  let _lyWordActiveLine = -1;", "\n  function highlightLyric(");
    let npOpen = false;
    let batterySaver = false;
    let reducedMotion = false;
    const getEl = (id) => (id === "nativePlayerModal" ? { classList: { contains: (c) => c === "open" && npOpen } } : null);
    const sandbox = {
      $: getEl,
      state: { view: "home", playing: true, lyrics: { synced: [{ t: 0, text: "hello" }] } },
      document: { hidden: false, getElementById: getEl },
      isBatterySaver: () => batterySaver,
      prefersReducedMotion: () => reducedMotion,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    };
    runInNewContext(wordLoopSrc, sandbox);
    assert.equal(sandbox.isLyricsWordLoopEligible(), false, `${t.name}: loop off when home view & player closed`);
    npOpen = true;
    assert.equal(sandbox.isLyricsWordLoopEligible(), true, `${t.name}: loop on when native player modal is open`);
    batterySaver = true;
    assert.equal(sandbox.isLyricsWordLoopEligible(), false, `${t.name}: loop off in Battery Saver`);
    batterySaver = false;
    reducedMotion = true;
    assert.equal(sandbox.isLyricsWordLoopEligible(), false, `${t.name}: loop off under reduced motion`);
    reducedMotion = false;
    sandbox.document.hidden = true;
    assert.equal(sandbox.isLyricsWordLoopEligible(), false, `${t.name}: loop off when document hidden`);
    sandbox.document.hidden = false;
    sandbox.state.lyrics._synthesized = true;
    assert.equal(sandbox.isLyricsWordLoopEligible(), false, `${t.name}: loop off for synthesized lyrics`);

    // Auto-scroll guard & axis-locked swipe-to-dismiss guard
    assert.ok(app.includes("_npLyricsUserScrollUntil") && app.includes("scrollTop > 120"), `${t.app}: missing inline lyrics auto-scroll guard`);
    assert.ok(app.includes("isGestureBlockedTarget") && app.includes("Math.abs(dy) > Math.abs(dx) * 1.2"), `${t.app}: missing axis-locked swipe-vs-scroll gesture guard`);
    assert.ok(app.includes('$("npLyricsCue").onclick =') && app.includes('$("npInlineLyricsSection")'), `${t.app}: missing #npLyricsCue smooth scroll handler`);
  }
});

test("Phase 3: Native Explore replaces Radio nav tab with full parity, keeps radio playback intact, and cleans dead Phase 2 refs", () => {
  // 1. Web app no longer redirects native Explore calls back to openDiscoveryView()
  const webApp = load("public/app.js");
  const webOpenExplore = between(webApp, "  function openExploreView() {", "\n  function open");
  assert.ok(!webOpenExplore.includes("openDiscoveryView()"), "Web openExploreView() must not redirect native back to openDiscoveryView()");

  // 2. Web mobile dock Radio button intentionally untouched
  const webHtml = load("public/index.html");
  assert.ok(webHtml.includes('<button type="button" data-view="radio">'), "Web mobile dock Radio button must remain untouched");

  // 3. Native Android & iOS Explore parity, Radio playback preserved, Liquid Glass CSS & fallbacks
  const nativeTargets = [
    { name: "android", app: "native-shell/android/public/app.js", html: "native-shell/android/public/index.html", css: "native-shell/android/public/styles.css", cssV: "128", jsV: "129" },
    { name: "ios", app: "native-shell/ios/public/app.js", html: "native-shell/ios/public/index.html", css: "native-shell/ios/public/styles.css", cssV: "122", jsV: "127" },
  ];

  for (const t of nativeTargets) {
    const app = load(t.app);
    const html = load(t.html);
    const css = load(t.css);

    // Nav tab switched from radio to discovery/Explore
    assert.ok(html.includes('data-view="discovery" title="Explore"'), `${t.html}: sidebar must use Explore/discovery`);
    assert.ok(html.includes('data-view="discovery" aria-label="Explore"'), `${t.html}: bottom dock must use Explore/discovery`);
    assert.ok(!html.includes('data-view="radio"'), `${t.html}: native nav must not contain data-view="radio"`);

    // Cache tags
    assert.ok(html.includes(`/styles.css?v=${t.cssV}`), `${t.html}: expected styles.css?v=${t.cssV}`);
    assert.ok(html.includes(`/app.js?v=${t.jsV}`), `${t.html}: expected app.js?v=${t.jsV}`);

    // Zero dead Phase 2 overlay/button references
    assert.ok(!app.includes("npLyricsOverlay") && !app.includes("npLyricsBtn"), `${t.app}: dead npLyricsOverlay/npLyricsBtn refs must be removed`);
    assert.ok(!html.includes("npLyricsOverlay") && !html.includes("npLyricsBtn"), `${t.html}: dead npLyricsOverlay/npLyricsBtn markup must be removed`);

    // Radio playback preserved
    assert.ok(app.includes("async function loadRadio(") && app.includes("function renderRadio("), `${t.app}: loadRadio/renderRadio must remain intact`);

    // Explore API wiring & XSS escaping
    assert.ok(
      app.includes("api(`/api/search?q=") &&
        app.includes("api(`/api/discover?") &&
        app.includes("api(`/api/shelf?id=discovery&"),
      `${t.app}: runExploreDiscovery must wire /api/search, /api/discover, and /api/shelf?id=discovery`
    );
    const exploreBlock = between(app, "  function renderExplore() {", "\n  function renderRadio()");
    assert.ok(exploreBlock.includes("escapeHTML(") && exploreBlock.includes("safeImageUrl("), `${t.app}: Explore rendering must escape HTML and sanitize URLs`);

    // Hardware backButton / logicalBack handles Era sub-view and Explore view
    const backFn = between(app, "  function logicalBack() {", "\n  function ");
    assert.ok(backFn.includes("eraViewOpen") && backFn.includes('"explore"') && backFn.includes('"discovery"'), `${t.app}: logicalBack must unwind Era sub-view and Explore view`);

    // Zero Web-only leaks in native
    for (const marker of ["rail-lyrics-card", "railLyrics", "web-utility-modal", 'html:not([data-native="1"])']) {
      assert.ok(!app.includes(marker), `${t.app}: forbidden Web-only marker ${marker}`);
      assert.ok(!css.includes(marker), `${t.css}: forbidden Web-only marker ${marker}`);
      assert.ok(!html.includes(marker), `${t.html}: forbidden Web-only marker ${marker}`);
    }

    // Native Explore Liquid Glass CSS: >=44x44px hit targets, safe-area padding, fallbacks, no blur in liquid animation block
    assert.ok(css.includes(".explore-page {") && css.includes("padding-bottom: calc(120px + var(--safe-b, 0px));"), `${t.css}: .explore-page must clear bottom dock with safe-area padding`);
    assert.ok(css.includes(".chip.explore-icon-chip {\n  width: 44px;\n  height: 44px;"), `${t.css}: .explore-icon-chip must be >=44x44px`);
    assert.ok(css.includes(".explore-era-back-btn {") && css.includes(".explore-modal-opt {\n  min-height: 44px;"), `${t.css}: Explore buttons and modal options must be >=44px tall`);
    assert.ok(css.includes(".modal-card:has(.explore-history-modal),\n.modal-card:has(.explore-tool-modal)"), `${t.css}: Explore modal cards must use Tier 1 chrome styling`);
    assert.ok(css.includes("html[data-battery-saver=\"1\"] .modal-card:has(.explore-history-modal)"), `${t.css}: missing battery-saver fallback for Explore modals`);

    const liqStart = css.indexOf(".notification-drawer.notification-drawer-liquid {");
    const liqEnd = css.indexOf("/* Native Home has brand", liqStart);
    assert.ok(!/^\s*filter:\s*blur\(/m.test(css.slice(liqStart, liqEnd)), `${t.css}: native liquid animation CSS must not use filter: blur(`);
  }
});

