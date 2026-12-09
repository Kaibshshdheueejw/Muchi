// @ts-check
(function (root) {
  "use strict";

  /**
   * @typedef {'WORD' | 'LINE' | 'PLAIN' | 'INSTRUMENTAL'} SyncMode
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
   * @property {LyricWord[] | null} words - Word timings when available, otherwise null.
   */

  /**
   * @typedef {Object} TrackLyrics
   * @property {SyncMode} mode
   * @property {LyricLine[]} lines
   * @property {string} plainText
   * @property {string} source
   * @property {number} lrcOffsetMs
   * @property {number} [mvIntroOffsetMs]
   * @property {number} [matchedDurationSec]
   * @property {string} [artist]
   * @property {boolean} [appliedOffset]
   * @property {boolean} [instrumental]
   */

  /**
   * @typedef {Object} InstrumentalGapState
   * @property {boolean} isInstrumentalGap
   * @property {'intro' | 'interlude' | 'none'} kind
   * @property {number} startMs
   * @property {number} endMs
   * @property {number} remainingMs
   * @property {number} progress
   * @property {number} nextLineIdx
   */

  /** @type {Record<string, SyncMode>} */
  const SYNC_MODES = Object.freeze({
    WORD: "WORD",
    LINE: "LINE",
    PLAIN: "PLAIN",
    INSTRUMENTAL: "INSTRUMENTAL",
  });

  /**
   * Build a canonical TrackLyrics AST object with safe defaults.
   * @param {Partial<TrackLyrics>} [init]
   * @returns {TrackLyrics}
   */
  function createTrackLyrics(init = {}) {
    const mode =
      init.mode === "WORD" ||
      init.mode === "LINE" ||
      init.mode === "PLAIN" ||
      init.mode === "INSTRUMENTAL"
        ? init.mode
        : "PLAIN";
    const mvIntroRaw = Number(init.mvIntroOffsetMs);
    const matchedDurRaw = Number(init.matchedDurationSec);
    return {
      mode,
      lines: Array.isArray(init.lines) ? init.lines : [],
      plainText: typeof init.plainText === "string" ? init.plainText : "",
      source: typeof init.source === "string" && init.source ? init.source : "unknown",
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
    createTrackLyrics,
  };

  root.MuchiLyricsTypes = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
