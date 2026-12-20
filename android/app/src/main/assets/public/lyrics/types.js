// @ts-check
(function (root) {
  "use strict";

  /**
   * @typedef {'SYLLABLE' | 'WORD' | 'LINE' | 'PLAIN' | 'INSTRUMENTAL'} SyncMode
   */

  /**
   * @typedef {Object} LyricWord
   * @property {string} text - Word or syllable text, preserving trailing whitespace so joining `words` reproduces `line.text`.
   * @property {number} startMs - Word start timestamp in milliseconds.
   * @property {number} endMs - Word end timestamp in milliseconds.
   */

  /**
   * @typedef {Object} LyricLine
   * @property {string} text - Full line text.
   * @property {number} startMs - Line start timestamp in milliseconds.
   * @property {number} endMs - Line end timestamp in milliseconds.
   * @property {boolean} [isBackground] - True for backing vocals (e.g. TTML ttm:role="x-bg").
   * @property {string} [agent] - Vocalist agent id (e.g. "v1", "v2") when present.
   * @property {LyricWord[] | null} words - Word timings when available, otherwise null.
   */

  /**
   * @typedef {Object} TrackLyrics
   * @property {SyncMode} mode
   * @property {LyricLine[]} lines
   * @property {string} plainText
   * @property {string} source
   * @property {string} [sourceUrl]
   * @property {string} [submitterName]
   * @property {string} [submitterUrl]
   * @property {string} [timingTier]
   * @property {string} [isrc]
   * @property {boolean} [exactWords]
   * @property {number} [upgradedCheckedAt]
   * @property {number} [engineVer]
   * @property {string} [language]
   * @property {boolean} [isRtl]
   * @property {boolean} [hasComplexScript]
   * @property {number} lrcOffsetMs
   * @property {number} [mvIntroOffsetMs]
   * @property {number} [matchedDurationSec]
   * @property {string} [artist]
   * @property {boolean} [appliedOffset]
   * @property {boolean} [instrumental]
   */

  /** @type {Record<string, SyncMode>} */
  const SYNC_MODES = Object.freeze({
    WORD: "WORD",
    LINE: "LINE",
    PLAIN: "PLAIN",
    INSTRUMENTAL: "INSTRUMENTAL",
  });

  const ENGINE_VER = 4;

  const RTL_RE = /[\u0590-\u05ff\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]/;
  const COMPLEX_SCRIPT_RE = /[\u0590-\u05ff\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\u0900-\u0d7f\ufb50-\ufdff\ufe70-\ufeff]/;

  function detectTextScriptFlags(text) {
    const s = String(text || "");
    if (!s) return { isRtl: false, hasComplexScript: false };
    return {
      isRtl: RTL_RE.test(s),
      hasComplexScript: COMPLEX_SCRIPT_RE.test(s),
    };
  }

  function isGenuineWordMode(mode) {
    return mode === "WORD" || mode === "SYLLABLE";
  }

  /**
   * Build a canonical TrackLyrics AST object with safe defaults.
   * Note: `mode` normalizes `SYLLABLE` -> `WORD` for compatibility with 4-tier consumers
   * while preserving `timingTier: 'SYLLABLE' | 'WORD' | 'LINE' | 'PLAIN' | 'INSTRUMENTAL'`.
   * @param {Partial<TrackLyrics>} [init]
   * @returns {TrackLyrics}
   */
  function createTrackLyrics(init = {}) {
    const rawMode = String(init.mode || "PLAIN").toUpperCase();
    const timingTier =
      init.timingTier === "SYLLABLE" || rawMode === "SYLLABLE"
        ? "SYLLABLE"
        : rawMode === "WORD"
        ? "WORD"
        : rawMode === "LINE"
        ? "LINE"
        : rawMode === "INSTRUMENTAL"
        ? "INSTRUMENTAL"
        : "PLAIN";

    const mode =
      timingTier === "SYLLABLE"
        ? "WORD"
        : timingTier === "WORD" ||
          timingTier === "LINE" ||
          timingTier === "PLAIN" ||
          timingTier === "INSTRUMENTAL"
        ? timingTier
        : "PLAIN";

    const lines = Array.isArray(init.lines) ? init.lines : [];
    const plainText = typeof init.plainText === "string" ? init.plainText : "";
    const mvIntroRaw = Number(init.mvIntroOffsetMs);
    const matchedDurRaw = Number(init.matchedDurationSec);
    const hasExactWords = Boolean(
      init.exactWords === true ||
      (isGenuineWordMode(mode) && lines.some((l) => Array.isArray(l && l.words) && l.words.length > 0))
    );
    const sampleText = plainText || lines.slice(0, 4).map((l) => (l && l.text) || "").join(" ");
    const scriptFlags = detectTextScriptFlags(sampleText);

    return {
      mode,
      timingTier,
      lines,
      plainText,
      source: typeof init.source === "string" && init.source ? init.source : "unknown",
      sourceUrl: typeof init.sourceUrl === "string" ? init.sourceUrl : "",
      submitterName: typeof init.submitterName === "string" ? init.submitterName : "",
      submitterUrl: typeof init.submitterUrl === "string" ? init.submitterUrl : "",
      isrc: typeof init.isrc === "string" ? init.isrc.trim().toUpperCase() : "",
      exactWords: hasExactWords,
      upgradedCheckedAt: Number.isFinite(Number(init.upgradedCheckedAt)) && Number(init.upgradedCheckedAt) > 0
        ? Math.round(Number(init.upgradedCheckedAt))
        : 0,
      engineVer: Number.isFinite(Number(init.engineVer)) && Number(init.engineVer) > 0
        ? Math.round(Number(init.engineVer))
        : ENGINE_VER,
      language: typeof init.language === "string" ? init.language : "",
      isRtl: init.isRtl !== undefined ? Boolean(init.isRtl) : scriptFlags.isRtl,
      hasComplexScript: init.hasComplexScript !== undefined ? Boolean(init.hasComplexScript) : scriptFlags.hasComplexScript,
      lrcOffsetMs: Number.isFinite(Number(init.lrcOffsetMs)) ? Math.round(Number(init.lrcOffsetMs)) : 0,
      mvIntroOffsetMs: Number.isFinite(mvIntroRaw) && mvIntroRaw > 0 ? Math.round(mvIntroRaw) : 0,
      matchedDurationSec: Number.isFinite(matchedDurRaw) && matchedDurRaw > 0 ? Math.round(matchedDurRaw) : 0,
      artist: typeof init.artist === "string" ? init.artist : "",
      appliedOffset: init.appliedOffset !== false,
      instrumental: mode === "INSTRUMENTAL" || Boolean(init.instrumental),
    };
  }

  const api = {
    SYNC_MODES,
    ENGINE_VER,
    RTL_RE,
    COMPLEX_SCRIPT_RE,
    detectTextScriptFlags,
    isGenuineWordMode,
    createTrackLyrics,
  };

  root.MuchiLyricsTypes = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
