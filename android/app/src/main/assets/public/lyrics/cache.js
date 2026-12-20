// @ts-check
(function (root) {
  "use strict";

  const AST_STORAGE_PREFIX = "muchi.lyrics.ast.v2:";
  const SYNC_OFFSET_KEY = "muchi.lyrics.syncOffsetMs";
  const TRACK_SYNC_OFFSETS_KEY = "muchi.lyrics.trackOffsets.v1";
  const PROVIDER_HEALTH_KEY = "muchi.lyrics.providerHealth.v1";
  const REMOTE_CONFIG_KEY = "muchi.lyrics.remoteConfig.v1";
  const MIN_SYNC_OFFSET_MS = -5000;
  const MAX_SYNC_OFFSET_MS = 5000;
  const WORD_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for genuine WORD/SYLLABLE/INSTRUMENTAL
  const LINE_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days playback fallback for LINE
  const PLAIN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days fallback for PLAIN
  const LINE_UPGRADE_COOLDOWN_MS = 24 * 60 * 60 * 1000; // re-check LINE -> WORD every 24h
  const PLAIN_UPGRADE_COOLDOWN_MS = 6 * 60 * 60 * 1000; // re-check PLAIN -> WORD every 6h
  const EMPTY_UPGRADE_COOLDOWN_MS = 60 * 60 * 1000; // re-check EMPTY -> WORD every 1h
  const MAX_LS_CACHE_ENTRIES = 80;
  const MAX_TRACK_OFFSETS = 120;

  /** @type {Map<string, { at: number, trackDurationSec?: number, upgradedCheckedAt?: number, ast: any }>} */
  const memCache = new Map();

  function buildTrackCacheKey(track) {
    if (!track) return "";
    if (track.id) return String(track.id).toLowerCase().trim();
    const t = String(track.title || "").toLowerCase().trim();
    const a = String(track.artist || "").toLowerCase().trim();
    return t ? `${t}|${a}` : "";
  }

  function getStorage() {
    try {
      if (root && root.localStorage) return root.localStorage;
      if (typeof localStorage !== "undefined") return localStorage;
    } catch {}
    return null;
  }

  function clampSyncOffset(ms) {
    return Number.isFinite(Number(ms))
      ? Math.max(MIN_SYNC_OFFSET_MS, Math.min(MAX_SYNC_OFFSET_MS, Math.round(Number(ms))))
      : 0;
  }

  function getSyncOffsetMs() {
    try {
      const ls = getStorage();
      if (!ls) return 0;
      const raw = Number(ls.getItem(SYNC_OFFSET_KEY));
      if (!Number.isFinite(raw)) return 0;
      return clampSyncOffset(raw);
    } catch {
      return 0;
    }
  }

  function setSyncOffsetMs(ms) {
    const clamped = clampSyncOffset(ms);
    try {
      const ls = getStorage();
      if (ls) ls.setItem(SYNC_OFFSET_KEY, String(clamped));
    } catch {}
    return clamped;
  }

  function stepSyncOffsetMs(deltaMs) {
    return setSyncOffsetMs(getSyncOffsetMs() + (Number(deltaMs) || 0));
  }

  function readTrackOffsetMap() {
    try {
      const ls = getStorage();
      if (!ls) return {};
      const raw = ls.getItem(TRACK_SYNC_OFFSETS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeTrackOffsetMap(map) {
    try {
      const ls = getStorage();
      if (!ls) return;
      const keys = Object.keys(map);
      if (keys.length > MAX_TRACK_OFFSETS) {
        for (const k of keys.slice(0, keys.length - MAX_TRACK_OFFSETS)) delete map[k];
      }
      ls.setItem(TRACK_SYNC_OFFSETS_KEY, JSON.stringify(map));
    } catch {}
  }

  function getTrackSyncOffsetMs(track) {
    const key = buildTrackCacheKey(track);
    if (!key) return getSyncOffsetMs();
    const map = readTrackOffsetMap();
    if (Object.prototype.hasOwnProperty.call(map, key) && Number.isFinite(Number(map[key]))) {
      return clampSyncOffset(map[key]);
    }
    return getSyncOffsetMs();
  }

  function setTrackSyncOffsetMs(track, ms) {
    const key = buildTrackCacheKey(track);
    if (!key) return setSyncOffsetMs(ms);
    const clamped = clampSyncOffset(ms);
    const map = readTrackOffsetMap();
    if (Object.prototype.hasOwnProperty.call(map, key)) delete map[key];
    map[key] = clamped;
    writeTrackOffsetMap(map);
    return clamped;
  }

  function stepTrackSyncOffsetMs(track, deltaMs) {
    return setTrackSyncOffsetMs(track, getTrackSyncOffsetMs(track) + (Number(deltaMs) || 0));
  }

  function getEffectiveUserOffsetMs(track) {
    return track ? getTrackSyncOffsetMs(track) : getSyncOffsetMs();
  }

  function formatSyncOffsetLabel(ms) {
    const v = Math.round(Number(ms) || 0);
    if (v === 0) return "0ms";
    return `${v > 0 ? "+" : ""}${v}ms`;
  }

  function getTtlForMode(mode) {
    if (mode === "WORD" || mode === "SYLLABLE" || mode === "INSTRUMENTAL") return WORD_TTL_MS;
    if (mode === "LINE") return LINE_TTL_MS;
    return PLAIN_TTL_MS;
  }

  function getUpgradeCooldownForMode(mode) {
    if (mode === "WORD" || mode === "SYLLABLE" || mode === "INSTRUMENTAL") return WORD_TTL_MS;
    if (mode === "LINE") return LINE_UPGRADE_COOLDOWN_MS;
    if (mode === "PLAIN") return PLAIN_UPGRADE_COOLDOWN_MS;
    return EMPTY_UPGRADE_COOLDOWN_MS;
  }

  /**
   * Decide whether a cached entry still merits a quiet background re-check for genuine WORD/SYLLABLE lyrics.
   * Never locks out LINE/PLAIN/pre-v4 entries permanently.
   * @param {any} ast
   * @param {number} [nowMs]
   */
  function shouldAttemptWordUpgrade(ast, nowMs = Date.now()) {
    if (!ast) return true;
    const mode = String(ast.mode || "").toUpperCase();
    if (ast.instrumental || mode === "INSTRUMENTAL") return false;
    const hasGenuineWords = Boolean(
      (mode === "WORD" || mode === "SYLLABLE") &&
      ast.exactWords !== false &&
      Array.isArray(ast.lines) &&
      ast.lines.some((l) => Array.isArray(l && l.words) && l.words.length > 0)
    );
    if (hasGenuineWords) return false;
    // Any entry from pre-v4 engine upgrades immediately on next play
    if (Number(ast.engineVer || 0) < 4) return true;
    const checkedAt = Number(ast.upgradedCheckedAt) || 0;
    if (checkedAt <= 0) return true;
    return (nowMs - checkedAt) >= getUpgradeCooldownForMode(mode);
  }

  function isCachedDurationStale(recordDurSec, track, ast = null) {
    const liveDur = Math.round(Number(track && track.duration) || 0);
    const cachedDur = Math.round(Number(recordDurSec) || 0);
    if (liveDur > 30 && cachedDur > 30 && Math.abs(liveDur - cachedDur) > 6) {
      return true;
    }
    if (ast && ast.artist && track && track.artist) {
      const ca = String(ast.artist).toLowerCase().replace(/[^a-z0-9\u0600-\u06ff\u0900-\u0dff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, " ").trim();
      const ta = String(track.artist).toLowerCase().replace(/[^a-z0-9\u0600-\u06ff\u0900-\u0dff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, " ").trim();
      if (ca && ta && !ca.includes(ta) && !ta.includes(ca)) {
        const toks = ta.split(" ").filter((w) => w.length >= 3);
        if (toks.length && !toks.some((w) => ca.includes(w))) return true;
      }
    }
    return false;
  }

  function getCachedTrackLyrics(track) {
    const key = buildTrackCacheKey(track);
    if (!key) return null;

    const mem = memCache.get(key);
    if (mem && mem.ast && Date.now() - mem.at < getTtlForMode(mem.ast.mode)) {
      if (isCachedDurationStale(mem.trackDurationSec, track, mem.ast)) {
        memCache.delete(key);
      } else {
        return mem.ast;
      }
    }

    try {
      const ls = getStorage();
      if (!ls) return null;
      const raw = ls.getItem(AST_STORAGE_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const ttl = getTtlForMode(parsed && parsed.ast && parsed.ast.mode);
      if (!parsed || !parsed.ast || (parsed.at && Date.now() - parsed.at > ttl)) {
        ls.removeItem(AST_STORAGE_PREFIX + key);
        return null;
      }
      if (isCachedDurationStale(parsed.trackDurationSec, track, parsed.ast)) {
        ls.removeItem(AST_STORAGE_PREFIX + key);
        return null;
      }
      memCache.set(key, {
        at: parsed.at || Date.now(),
        trackDurationSec: Number(parsed.trackDurationSec) || 0,
        upgradedCheckedAt: Number(parsed.upgradedCheckedAt || (parsed.ast && parsed.ast.upgradedCheckedAt)) || 0,
        ast: parsed.ast,
      });
      return parsed.ast;
    } catch {
      return null;
    }
  }

  function setCachedTrackLyrics(track, ast) {
    const key = buildTrackCacheKey(track);
    if (!key || !ast) return;
    const trackDurationSec = Math.round(Number(track && track.duration) || 0);
    const now = Date.now();
    const record = {
      at: now,
      trackDurationSec,
      upgradedCheckedAt: Number(ast.upgradedCheckedAt) || now,
      ast,
    };
    memCache.set(key, record);
    try {
      const ls = getStorage();
      if (!ls) return;
      const serialized = JSON.stringify(record);
      try {
        ls.setItem(AST_STORAGE_PREFIX + key, serialized);
      } catch {
        const keysToDrop = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k && k.startsWith(AST_STORAGE_PREFIX)) keysToDrop.push(k);
        }
        for (const k of keysToDrop.slice(0, Math.max(10, Math.ceil(keysToDrop.length / 2)))) {
          ls.removeItem(k);
        }
        try { ls.setItem(AST_STORAGE_PREFIX + key, serialized); } catch {}
      }
      const astKeys = [];
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k && k.startsWith(AST_STORAGE_PREFIX)) astKeys.push(k);
      }
      if (astKeys.length > MAX_LS_CACHE_ENTRIES) {
        for (const k of astKeys.slice(0, astKeys.length - MAX_LS_CACHE_ENTRIES)) {
          ls.removeItem(k);
        }
      }
    } catch {}
  }

  function clearCachedTrackLyrics(track) {
    const key = buildTrackCacheKey(track);
    if (!key) return;
    memCache.delete(key);
    try {
      const ls = getStorage();
      if (ls) ls.removeItem(AST_STORAGE_PREFIX + key);
    } catch {}
  }

  function readJsonKey(k) {
    try {
      const ls = getStorage();
      if (!ls) return null;
      const raw = ls.getItem(k);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeJsonKey(k, val) {
    try {
      const ls = getStorage();
      if (ls) ls.setItem(k, JSON.stringify(val));
    } catch {}
  }

  const api = {
    SYNC_OFFSET_KEY,
    TRACK_SYNC_OFFSETS_KEY,
    PROVIDER_HEALTH_KEY,
    REMOTE_CONFIG_KEY,
    WORD_TTL_MS,
    LINE_TTL_MS,
    PLAIN_TTL_MS,
    LINE_UPGRADE_COOLDOWN_MS,
    PLAIN_UPGRADE_COOLDOWN_MS,
    EMPTY_UPGRADE_COOLDOWN_MS,
    buildTrackCacheKey,
    getSyncOffsetMs,
    setSyncOffsetMs,
    stepSyncOffsetMs,
    getTrackSyncOffsetMs,
    setTrackSyncOffsetMs,
    stepTrackSyncOffsetMs,
    getEffectiveUserOffsetMs,
    formatSyncOffsetLabel,
    getTtlForMode,
    getUpgradeCooldownForMode,
    shouldAttemptWordUpgrade,
    getCachedTrackLyrics,
    setCachedTrackLyrics,
    clearCachedTrackLyrics,
    readJsonKey,
    writeJsonKey,
  };

  root.MuchiLyricsCache = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
