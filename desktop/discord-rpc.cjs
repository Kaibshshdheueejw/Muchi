"use strict";

const net = require("node:net");

// Public Discord Application ID (Client ID) — NOT a secret.
// Never store a Client Secret, Bot Token, or user Discord token here.
const DISCORD_APP_ID = "1584163001504759951";
const FALLBACK_IMAGE_KEY = "muchi_logo";
const REPO_BUTTON_URL = "https://github.com/Kaibshshdheueejw/Muchi";
const REPO_BUTTON_LABEL = "Get Muchi";
const BACKOFF_MS = [5_000, 15_000, 30_000, 60_000];
const MIN_IPC_INTERVAL_MS = 1_000;
const DESTROY_CLEAR_TIMEOUT_MS = 400;

// Matches @xhayper/discord-rpc@1.5.1 StatusDisplayType & discord-api-types ActivityType.
const ACTIVITY_TYPE_LISTENING = 2;
const STATUS_DISPLAY_TYPES = Object.freeze({
  name: 0,    // StatusDisplayType.NAME ("Listening to Muchi")
  state: 1,   // StatusDisplayType.STATE (Artist)
  details: 2, // StatusDisplayType.DETAILS (Song title)
});

function loadDiscordRpcLib() {
  return require("@xhayper/discord-rpc");
}

function stripControlChars(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Clamp a string safely into Discord's 2–128 character Rich Presence range.
 * Discord trims whitespace before checking min length, so a 1-character title
 * (e.g., "X") gets a clean " ·" suffix instead of failing validation.
 */
function clampDiscordText(value, fallback = "Muchi", minLen = 2, maxLen = 128) {
  let clean = stripControlChars(value);
  if (!clean) clean = stripControlChars(fallback) || "Muchi";
  if (clean.length > maxLen) {
    clean = clean.slice(0, maxLen - 1).trimEnd() + "…";
  }
  if (clean.length < minLen) {
    clean = `${clean} ·`;
    if (clean.length < minLen) clean = stripControlChars(fallback) || "Muchi";
  }
  return clean.slice(0, maxLen);
}

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) {
    return true;
  }
  // IPv4 literal check
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b, c, d] = ipv4Match.slice(1).map((n) => Number(n));
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true;           // Link-local
    if (a === 172 && b >= 16 && b <= 31) return true;  // RFC1918
    if (a === 192 && b === 168) return true;           // RFC1918
    if (a >= 224) return true;                         // Multicast / reserved
    return false;
  }
  // IPv6 literal check (including IPv4-mapped)
  if (h.includes(":") || net.isIPv6(h)) {
    if (h === "::" || h === "::1") return true;
    if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb") || h.startsWith("ff")) {
      return true;
    }
    if (h.includes("::ffff:")) {
      const tail = h.split("::ffff:")[1];
      return isPrivateOrLocalHostname(tail);
    }
    // Reject all other raw IPv6 literals to avoid odd private forms.
    return true;
  }
  return !h.includes(".");
}

function validatePublicHttpsUrl(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s || s.length > 1024 || /[\u0000-\u001f\u007f\\\s]/.test(s)) return "";
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:") return "";
  if (parsed.username || parsed.password) return "";
  if (isPrivateOrLocalHostname(parsed.hostname)) return "";
  return parsed.toString();
}

/**
 * Only returns a valid public https:// URL or unwraps /api/img?url=<public-https>.
 * Rejects http://, 127.0.0.1, localhost, private IPs, blob:, data:, and relative paths.
 */
function sanitizeArtworkUrl(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s || s.length > 2048 || /[\u0000-\u001f\u007f]/.test(s)) return FALLBACK_IMAGE_KEY;
  if (/^(?:blob:|data:|file:|javascript:|vbscript:)/i.test(s)) return FALLBACK_IMAGE_KEY;

  // Relative /api/img?url=... proxy URL
  if (s.startsWith("/api/img?") || s.startsWith("/api/img/")) {
    try {
      const proxy = new URL(s, "https://muchi.invalid");
      const target = proxy.searchParams.get("url");
      const safeTarget = validatePublicHttpsUrl(target);
      return safeTarget || FALLBACK_IMAGE_KEY;
    } catch {
      return FALLBACK_IMAGE_KEY;
    }
  }

  // Relative non-proxy path (e.g. /cover-default.jpg)
  if (s.startsWith("/")) return FALLBACK_IMAGE_KEY;

  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return FALLBACK_IMAGE_KEY;
  }

  // Absolute local/remote /api/img?url=... proxy URL
  if (parsed.pathname === "/api/img" && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    const target = parsed.searchParams.get("url");
    const safeTarget = validatePublicHttpsUrl(target);
    return safeTarget || FALLBACK_IMAGE_KEY;
  }

  return validatePublicHttpsUrl(s) || FALLBACK_IMAGE_KEY;
}

function normalizeDisplayStyle(style) {
  const key = String(style || "name").toLowerCase();
  if (key === "details" || key === "song") return "details";
  if (key === "state" || key === "artist") return "state";
  return "name";
}

function normalizePayloadInput(input) {
  if (!input || typeof input !== "object") return null;
  const title = stripControlChars(input.title);
  if (!title) return null;
  const artist = stripControlChars(input.artist);
  const album = stripControlChars(input.album);
  const playing = Boolean(input.playing);
  const isRadio = Boolean(input.isRadio);
  const showProgress = Boolean(input.showProgress !== false);
  const hideWhenPaused = Boolean(input.hideWhenPaused !== false);
  const displayStyle = normalizeDisplayStyle(input.displayStyle);
  const durationMs = Number.isFinite(Number(input.durationMs)) ? Math.max(0, Math.floor(Number(input.durationMs))) : 0;
  const positionMs = Number.isFinite(Number(input.positionMs)) ? Math.max(0, Math.floor(Number(input.positionMs))) : 0;
  const artKey = sanitizeArtworkUrl(input.artUrl);
  const includeButton = input.showButton !== false;

  return {
    title,
    artist,
    album,
    playing,
    isRadio,
    showProgress,
    hideWhenPaused,
    displayStyle,
    durationMs: isRadio ? 0 : Math.min(durationMs, 24 * 60 * 60 * 1000),
    positionMs: isRadio ? 0 : Math.min(positionMs, 24 * 60 * 60 * 1000),
    artKey,
    includeButton,
    seekBucket: Number.isFinite(Number(input.seekBucket)) ? Math.floor(Number(input.seekBucket)) : Math.floor(positionMs / 5000),
  };
}

/**
 * Builds an exact @xhayper/discord-rpc@1.5.1 SetActivity payload.
 * Returns null if the presence should be cleared (e.g., paused + hideWhenPaused).
 */
function buildActivityPayload(input, nowMs = Date.now()) {
  const n = normalizePayloadInput(input);
  if (!n) return null;
  if (!n.playing && n.hideWhenPaused) return null;

  const statusDisplayType = STATUS_DISPLAY_TYPES[n.displayStyle] ?? STATUS_DISPLAY_TYPES.name;
  const activity = {
    name: "Muchi",
    type: ACTIVITY_TYPE_LISTENING,
    statusDisplayType,
    details: clampDiscordText(n.title, "Muchi"),
    state: clampDiscordText(n.artist, "Muchi"),
    largeImageKey: n.artKey || FALLBACK_IMAGE_KEY,
    largeImageText: clampDiscordText(n.album || (n.isRadio ? "Live Radio" : "Muchi"), "Muchi"),
    instance: false,
  };

  if (n.playing && n.showProgress && n.durationMs > 0) {
    const safePos = Math.min(n.positionMs, n.durationMs);
    const startMs = Math.max(0, Math.floor(nowMs - safePos));
    const endMs = startMs + n.durationMs;
    activity.startTimestamp = startMs;
    activity.endTimestamp = endMs;
  } else if (!n.playing) {
    // Only set text — do not reference an unuploaded smallImageKey asset.
    activity.smallImageText = "Paused";
  }

  if (n.includeButton) {
    activity.buttons = [{ label: REPO_BUTTON_LABEL, url: REPO_BUTTON_URL }];
  }

  return activity;
}

function buildSignature(n) {
  if (!n) return "";
  if (!n.playing && n.hideWhenPaused) return "CLEAR";
  return [
    n.title,
    n.artist,
    n.album,
    n.artKey,
    n.playing ? "1" : "0",
    n.isRadio ? "1" : "0",
    n.showProgress ? "1" : "0",
    n.hideWhenPaused ? "1" : "0",
    n.displayStyle,
    n.includeButton ? "1" : "0",
    n.playing && n.showProgress && n.durationMs > 0 ? String(n.durationMs) : "0",
    n.playing && n.showProgress && n.durationMs > 0 ? String(n.seekBucket) : "0",
  ].join("\u001f");
}

function createDiscordRpc(options = {}) {
  const clientId = String(options.clientId || DISCORD_APP_ID);
  const log = typeof options.log === "function" ? options.log : () => {};
  const rpcLibFactory = typeof options.loadLib === "function" ? options.loadLib : loadDiscordRpcLib;

  let enabled = false;
  let destroyed = false;
  let client = null;
  let connected = false;
  let connecting = false;
  let backoffIndex = 0;
  let reconnectTimer = null;
  let flushTimer = null;
  let lastLoggedState = "";
  let lastState = "off"; // "off" | "disconnected" | "connecting" | "connected"
  let lastSentAt = 0;
  let lastSentSignature = "";
  let latestInput = null;
  let pendingSend = false;

  function logTransition(stateKey, level, message, err) {
    if (lastLoggedState === stateKey) return;
    lastLoggedState = stateKey;
    try {
      log(level, message, err);
    } catch {}
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function scheduleReconnect() {
    if (destroyed || !enabled || reconnectTimer) return;
    const delay = BACKOFF_MS[Math.min(backoffIndex, BACKOFF_MS.length - 1)];
    backoffIndex = Math.min(backoffIndex + 1, BACKOFF_MS.length - 1);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!destroyed && enabled && !connected) {
        ensureConnected();
      }
    }, delay);
    if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
  }

  async function teardownClient(tryClearActivity) {
    const cur = client;
    client = null;
    connected = false;
    connecting = false;
    lastSentSignature = "";
    if (!cur) return;

    try {
      cur.removeAllListeners();
    } catch {}

    if (tryClearActivity && cur.user && typeof cur.user.clearActivity === "function") {
      try {
        await Promise.race([
          cur.user.clearActivity().catch(() => {}),
          new Promise((resolve) => {
            const t = setTimeout(resolve, DESTROY_CLEAR_TIMEOUT_MS);
            if (typeof t.unref === "function") t.unref();
          }),
        ]);
      } catch {}
    }

    try {
      if (typeof cur.destroy === "function") {
        await Promise.race([
          cur.destroy().catch(() => {}),
          new Promise((resolve) => {
            const t = setTimeout(resolve, DESTROY_CLEAR_TIMEOUT_MS);
            if (typeof t.unref === "function") t.unref();
          }),
        ]);
      }
    } catch {}
  }

  async function flushPending() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (destroyed || !enabled || !connected || !client || !client.user) return;
    const nextInput = latestInput;
    const sig = buildSignature(nextInput);
    if (!nextInput || sig === "CLEAR" || !sig) {
      if (!lastSentSignature) {
        lastSentSignature = "CLEAR";
        return;
      }
      if (lastSentSignature === "CLEAR") return;
      lastSentSignature = "CLEAR";
      lastSentAt = Date.now();
      try {
        await client.user.clearActivity();
      } catch {
        // Disconnect listener / reconnect handles recovery silently.
      }
      return;
    }

    if (sig === lastSentSignature && !pendingSend) return;
    const elapsed = Date.now() - lastSentAt;
    if (elapsed < MIN_IPC_INTERVAL_MS) {
      pendingSend = true;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushPending().catch(() => {});
      }, MIN_IPC_INTERVAL_MS - elapsed);
      if (typeof flushTimer.unref === "function") flushTimer.unref();
      return;
    }

    const payload = buildActivityPayload(nextInput, Date.now());
    pendingSend = false;
    if (!payload) {
      lastSentSignature = "CLEAR";
      lastSentAt = Date.now();
      try {
        await client.user.clearActivity();
      } catch {}
      return;
    }

    lastSentSignature = sig;
    lastSentAt = Date.now();
    try {
      await client.user.setActivity(payload);
    } catch (err) {
      // Retry cleanly without throwing into playback/UI; reset signature if buttons rejected.
      if (payload.buttons) {
        try {
          const withoutButtons = { ...payload };
          delete withoutButtons.buttons;
          await client.user.setActivity(withoutButtons);
          return;
        } catch {}
      }
      lastSentSignature = "";
      logTransition("set_error", "WARN", "Discord Rich Presence update skipped", err);
    }
  }

  function ensureConnected() {
    if (destroyed || !enabled || connected || connecting) return;
    connecting = true;
    lastState = "connecting";

    let rpcLib;
    try {
      rpcLib = rpcLibFactory();
    } catch (err) {
      connecting = false;
      lastState = "disconnected";
      logTransition("lib_missing", "WARN", "Discord RPC package unavailable; Rich Presence disabled", err);
      return;
    }

    const ClientCtor = rpcLib && rpcLib.Client;
    if (typeof ClientCtor !== "function") {
      connecting = false;
      lastState = "disconnected";
      return;
    }

    const rpcClient = new ClientCtor({ clientId });
    client = rpcClient;

    rpcClient.on("ready", () => {
      if (destroyed || client !== rpcClient || !enabled) return;
      connecting = false;
      connected = true;
      backoffIndex = 0;
      lastState = "connected";
      lastSentSignature = "";
      logTransition("connected", "INFO", "Discord Rich Presence connected");
      flushPending().catch(() => {});
    });

    rpcClient.on("disconnected", () => {
      if (client !== rpcClient) return;
      connected = false;
      connecting = false;
      lastSentSignature = "";
      if (!destroyed && enabled) {
        lastState = "disconnected";
        logTransition("disconnected", "INFO", "Discord Rich Presence disconnected; will retry quietly");
        scheduleReconnect();
      }
    });

    try {
      Promise.resolve(rpcClient.login()).catch((err) => {
        if (client !== rpcClient) return;
        connected = false;
        connecting = false;
        lastState = "disconnected";
        logTransition("not_detected", "INFO", "Discord desktop client not detected; retrying quietly");
        teardownClient(false).finally(() => scheduleReconnect());
      });
    } catch (err) {
      connected = false;
      connecting = false;
      lastState = "disconnected";
      logTransition("not_detected", "INFO", "Discord desktop client not detected; retrying quietly");
      teardownClient(false).finally(() => scheduleReconnect());
    }
  }

  function update(rawInput) {
    if (destroyed) return { ok: false, status: getStatus() };
    const normalized = normalizePayloadInput(rawInput);
    latestInput = normalized;
    if (!enabled) return { ok: true, status: getStatus() };
    if (!connected) {
      ensureConnected();
      return { ok: true, status: getStatus() };
    }
    flushPending().catch(() => {});
    return { ok: true, status: getStatus() };
  }

  function clear() {
    latestInput = null;
    pendingSend = false;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (destroyed || !enabled || !connected || !client || !client.user) {
      lastSentSignature = "CLEAR";
      return { ok: true, status: getStatus() };
    }
    lastSentSignature = "CLEAR";
    lastSentAt = Date.now();
    try {
      Promise.resolve(client.user.clearActivity()).catch(() => {});
    } catch {}
    return { ok: true, status: getStatus() };
  }

  function setEnabled(nextEnabled) {
    if (destroyed) return getStatus();
    const flag = Boolean(nextEnabled);
    if (flag === enabled) {
      if (enabled && !connected && !connecting) ensureConnected();
      return getStatus();
    }
    enabled = flag;
    if (!enabled) {
      lastState = "off";
      lastLoggedState = "off";
      clearTimers();
      teardownClient(true).catch(() => {});
    } else {
      backoffIndex = 0;
      lastState = "disconnected";
      ensureConnected();
    }
    return getStatus();
  }

  function getStatus() {
    if (!enabled) {
      return { enabled: false, connected: false, state: "off", label: "Off" };
    }
    if (connected) {
      return { enabled: true, connected: true, state: "connected", label: "Connected" };
    }
    return { enabled: true, connected: false, state: lastState === "connecting" ? "connecting" : "disconnected", label: "Discord not detected" };
  }

  async function destroy() {
    if (destroyed) return;
    destroyed = true;
    enabled = false;
    latestInput = null;
    clearTimers();
    await teardownClient(true);
  }

  return {
    update,
    clear,
    setEnabled,
    getStatus,
    destroy,
  };
}

module.exports = {
  DISCORD_APP_ID,
  FALLBACK_IMAGE_KEY,
  REPO_BUTTON_URL,
  ACTIVITY_TYPE_LISTENING,
  STATUS_DISPLAY_TYPES,
  clampDiscordText,
  sanitizeArtworkUrl,
  buildActivityPayload,
  createDiscordRpc,
};
