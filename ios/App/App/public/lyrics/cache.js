// @ts-check
(function (root) {
  "use strict";

  const AST_STORAGE_PREFIX = "muchi.lyrics.ast.v2:";
  const SYNC_OFFSET_KEY = "muchi.lyrics.syncOffsetMs";
  const TRACK_SYNC_OFFSETS_KEY = "muchi.lyrics.trackOffsets.v1";
  const MIN_SYNC_OFFSET_MS = -5000;
  const MAX_SYNC_OFFSET_MS = 5000;
  const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
  const MAX_LS_CACHE_ENTRIES = 60;
  const MAX_TRACK_OFFSETS = 120;

  /** @type {Map<string, { at: number, trackDurationSec?: number, ast: any }>} */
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

  /**
   * Read persisted global Bluetooth/user sync offset calibrator in milliseconds (`localStorage`).
   * @returns {number}
   */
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

  /**
   * Persist global Bluetooth/user sync offset calibrator in milliseconds (`localStorage`).
   * @param {number} ms
   * @returns {number}
   */
  function setSyncOffsetMs(ms) {
    const clamped = clampSyncOffset(ms);
    try {
      const ls = getStorage();
      if (ls) {
        ls.setItem(SYNC_OFFSET_KEY, String(clamped));
      }
    } catch {}
    return clamped;
  }

  /**
   * Step global calibrator offset by deltaMs (e.g. -50 or +50).
   * @param {number} deltaMs
   * @returns {number}
   */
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
        const drop = keys.length - MAX_TRACK_OFFSETS;
        for (const k of keys.slice(0, drop)) delete map[k];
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
    // Refresh insertion order cleanly for LRU eviction
    if (Object.prototype.hasOwnProperty.call(map, key)) delete map[key];
    map[key] = clamped;
    writeTrackOffsetMap(map);
    return clamped;
  }

  function stepTrackSyncOffsetMs(track, deltaMs) {
    const cur = getTrackSyncOffsetMs(track);
    return setTrackSyncOffsetMs(track, cur + (Number(deltaMs) || 0));
  }

  function getEffectiveUserOffsetMs(track) {
    return track ? getTrackSyncOffsetMs(track) : getSyncOffsetMs();
  }

  function formatSyncOffsetLabel(ms) {
    const v = Math.round(Number(ms) || 0);
    if (v === 0) return "0ms";
    return `${v > 0 ? "+" : ""}${v}ms`;
  }

  function isCachedDurationStale(recordDurSec, track, ast = null) {
    const liveDur = Math.round(Number(track && track.duration) || 0);
    const cachedDur = Math.round(Number(recordDurSec) || 0);
    if (liveDur > 30 && cachedDur > 30 && Math.abs(liveDur - cachedDur) > 6) {
      return true;
    }
    if (ast && ast.artist && track && track.artist) {
      const ca = String(ast.artist).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const ta = String(track.artist).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (ca && ta && !ca.includes(ta) && !ta.includes(ca)) {
        const toks = ta.split(" ").filter((w) => w.length >= 3);
        if (toks.length && !toks.some((w) => ca.includes(w))) return true;
      }
    }
    return false;
  }

  /**
   * Read cached TrackLyrics AST from memory / localStorage, rejecting entries whose cached
   * duration or artist disagrees with the live playing track.
   * @param {any} track
   * @returns {any | null}
   */
  function getCachedTrackLyrics(track) {
    const key = buildTrackCacheKey(track);
    if (!key) return null;

    const mem = memCache.get(key);
    if (mem && Date.now() - mem.at < DEFAULT_TTL_MS) {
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
      if (!parsed || !parsed.ast || (parsed.at && Date.now() - parsed.at > DEFAULT_TTL_MS)) {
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
        ast: parsed.ast,
      });
      return parsed.ast;
    } catch {
      return null;
    }
  }

  /**
   * Persist TrackLyrics AST to memory / localStorage cleanly (evicting oldest on quota).
   * @param {any} track
   * @param {any} ast
   */
  function setCachedTrackLyrics(track, ast) {
    const key = buildTrackCacheKey(track);
    if (!key || !ast) return;
    const trackDurationSec = Math.round(Number(track && track.duration) || 0);
    const record = { at: Date.now(), trackDurationSec, ast };
    memCache.set(key, record);
    try {
      const ls = getStorage();
      if (!ls) return;
      const serialized = JSON.stringify(record);
      try {
        ls.setItem(AST_STORAGE_PREFIX + key, serialized);
      } catch {
        // Evict existing AST entries on storage pressure
        const keysToDrop = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k && k.startsWith(AST_STORAGE_PREFIX)) keysToDrop.push(k);
        }
        for (const k of keysToDrop.slice(0, Math.max(10, Math.ceil(keysToDrop.length / 2)))) {
          ls.removeItem(k);
        }
        try {
          ls.setItem(AST_STORAGE_PREFIX + key, serialized);
        } catch {}
      }
      // Cap total stored AST entries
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

  const api = {
    SYNC_OFFSET_KEY,
    TRACK_SYNC_OFFSETS_KEY,
    buildTrackCacheKey,
    getSyncOffsetMs,
    setSyncOffsetMs,
    stepSyncOffsetMs,
    getTrackSyncOffsetMs,
    setTrackSyncOffsetMs,
    stepTrackSyncOffsetMs,
    getEffectiveUserOffsetMs,
    formatSyncOffsetLabel,
    getCachedTrackLyrics,
    setCachedTrackLyrics,
  };

  root.MuchiLyricsCache = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
