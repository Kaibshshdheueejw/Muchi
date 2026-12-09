// @ts-check
(function (root) {
  "use strict";

  const INSTRUMENTAL_GAP_THRESHOLD_MS = 4000;

  /**
   * Compute effective sync clock:
   * `effectiveMs = rawAudioMs + pendingLrcOffsetMs + userSyncOffsetMs - outputLatencyMs - mvIntroOffsetMs`.
   * @param {number} rawAudioMs
   * @param {number} [lrcOffsetMs=0]
   * @param {number} [userSyncOffsetMs=0]
   * @param {{ outputLatencyMs?: number, mvIntroOffsetMs?: number }} [options]
   * @returns {number}
   */
  function computeEffectiveMs(rawAudioMs, lrcOffsetMs = 0, userSyncOffsetMs = 0, options = {}) {
    const raw = Number(rawAudioMs) || 0;
    const lrc = Number(lrcOffsetMs) || 0;
    const user = Number(userSyncOffsetMs) || 0;
    const outLatRaw = Number(options && options.outputLatencyMs);
    const outLat = Number.isFinite(outLatRaw) ? Math.max(0, Math.min(350, outLatRaw)) : 0;
    const mvIntroRaw = Number(options && options.mvIntroOffsetMs);
    const mvIntro = Number.isFinite(mvIntroRaw) ? Math.max(0, Math.min(180000, mvIntroRaw)) : 0;
    return Math.max(0, raw + lrc + user - outLat - mvIntro);
  }

  /**
   * Measure hardware/WebAudio acoustic output lag in milliseconds (`0..250ms`),
   * returning `0` when AudioContext is unavailable or suspended.
   * @param {any} audioCtx
   * @returns {number}
   */
  function getAutoAudioLatencyMs(audioCtx) {
    if (!audioCtx || typeof audioCtx !== "object") return 0;
    if (audioCtx.state && audioCtx.state !== "running") return 0;
    const out = Number(audioCtx.outputLatency);
    const base = Number(audioCtx.baseLatency);
    const totalSec = (Number.isFinite(out) && out > 0 ? out : 0) + (Number.isFinite(base) && base > 0 ? base : 0);
    if (!Number.isFinite(totalSec) || totalSec <= 0) return 0;
    return Math.max(0, Math.min(250, Math.round(totalSec * 1000)));
  }

  /**
   * Phase-locked, track-scoped clock smoother that eliminates:
   * 1. Stale previous-track timestamps leaking during async track switches (`isSwitching` / `videoMismatch` freeze)
   * 2. Premature extrapolation during YouTube `UNSTARTED (-1)` or `CUED (5)` states
   * 3. Quantized ~250ms IFrame tick sawtooth backward snaps on word-progress gradients
   * 4. Unbounded extrapolation drift during quiet buffering stalls
   */
  function createAdaptivePlaybackClock() {
    const state = {
      trackKey: "",
      basePosMs: 0,
      baseAtMs: 0,
      lastRawMs: -1,
      lastEmittedMs: 0,
      playing: false,
      switching: false,
    };

    const getNow = (nowMs) => (Number.isFinite(Number(nowMs))
      ? Number(nowMs)
      : (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()));

    return {
      reset(trackKey = "", startPosMs = 0, opts = {}) {
        const start = Math.max(0, Number(startPosMs) || 0);
        state.trackKey = String(trackKey || "");
        state.basePosMs = start;
        state.baseAtMs = getNow(opts && opts.nowMs);
        state.lastRawMs = start;
        state.lastEmittedMs = start;
        state.playing = false;
        state.switching = Boolean(opts && opts.switching);
      },

      anchor(posOrKey, isPlayingOrPos = false, optsOrNow = {}, maybeOpts = {}) {
        let now;
        let pos;
        let playing;
        let opts;
        if (typeof posOrKey === "string") {
          state.trackKey = posOrKey;
          pos = Math.max(0, Number(isPlayingOrPos) || 0);
          now = getNow(typeof optsOrNow === "number" ? optsOrNow : (optsOrNow && optsOrNow.nowMs));
          opts = (typeof optsOrNow === "object" && optsOrNow) ? optsOrNow : (maybeOpts || {});
          playing = Boolean(opts && opts.playing);
        } else {
          opts = (typeof optsOrNow === "object" && optsOrNow) ? optsOrNow : {};
          now = getNow(opts && opts.nowMs);
          pos = Math.max(0, Number(posOrKey) || 0);
          playing = Boolean(isPlayingOrPos);
          if (opts && opts.trackKey !== undefined) {
            state.trackKey = String(opts.trackKey || "");
          }
        }
        state.basePosMs = pos;
        state.baseAtMs = now;
        state.lastRawMs = pos;
        state.lastEmittedMs = pos;
        state.playing = playing;
        if (opts && opts.switching !== undefined) {
          state.switching = Boolean(opts.switching);
        } else if (playing) {
          state.switching = false;
        }
      },

      sample(params = {}) {
        const now = getNow(params.nowMs);
        const trackKey = params.trackKey !== undefined ? String(params.trackKey || "") : state.trackKey;
        const rawRate = Number(params.playbackRate != null ? params.playbackRate : params.rate);
        const rate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
        const durMs = Math.max(0, Number(params.durationMs) || 0);
        const raw = Math.max(0, Number(params.rawPosMs != null ? params.rawPosMs : params.rawMs) || 0);
        const pbState = params.playbackState !== undefined ? params.playbackState : params.playerState;
        const isSwitching = Boolean(params.isSwitching) || (state.switching && trackKey === state.trackKey && pbState !== 1);
        const videoMismatch = Boolean(params.videoMismatch);

        // Hard track change guard: never bleed a previous song's position
        if (trackKey !== state.trackKey) {
          const safeInit = (isSwitching || videoMismatch || pbState === -1 || pbState === 5) ? 0 : raw;
          state.trackKey = trackKey;
          state.basePosMs = safeInit;
          state.baseAtMs = now;
          state.lastRawMs = safeInit;
          state.lastEmittedMs = safeInit;
          state.playing = false;
          state.switching = isSwitching || videoMismatch;
          return safeInit;
        }

        // Freeze clock strictly during track switch, mismatched videoId, UNSTARTED (-1), or CUED (5)
        if (isSwitching || videoMismatch || pbState === -1 || pbState === 5) {
          state.playing = false;
          state.switching = isSwitching || videoMismatch;
          state.baseAtMs = now;
          return state.basePosMs;
        }
        const wasFrozenOrStopped = state.switching || !state.playing;
        state.switching = false;

        // Only explicit playing state (pbState === 1 or pbState == null with isPlaying) advances clock
        const isActuallyPlaying = pbState != null ? (pbState === 1) : Boolean(params.isPlaying);
        state.playing = isActuallyPlaying;

        if (!isActuallyPlaying || pbState === 2 || pbState === 3) {
          state.basePosMs = raw;
          state.baseAtMs = now;
          state.lastRawMs = raw;
          state.lastEmittedMs = raw;
          return raw;
        }

        // Fresh transition from stopped/paused/switching -> playing: anchor cleanly to current tick
        if (wasFrozenOrStopped) {
          state.basePosMs = raw;
          state.baseAtMs = now;
          state.lastRawMs = raw;
          state.lastEmittedMs = raw;
          return durMs > 0 ? Math.min(durMs, raw) : raw;
        }

        // Detect genuine large forward/backward seek (> 450ms from smooth cursor)
        if (Math.abs(raw - state.lastEmittedMs) > 450) {
          state.basePosMs = raw;
          state.baseAtMs = now;
          state.lastRawMs = raw;
          state.lastEmittedMs = raw;
          return durMs > 0 ? Math.min(durMs, raw) : raw;
        }

        // Quantized clock tick updated (> 15ms change from player)
        if (Math.abs(raw - state.lastRawMs) > 15 || !state.baseAtMs) {
          // Anti-sawtooth: if player's quantized tick lags our smooth frame by < 90ms, blend smoothly forward
          const smoothAnchor = (raw < state.lastEmittedMs && (state.lastEmittedMs - raw) < 90)
            ? state.lastEmittedMs
            : raw;
          state.basePosMs = smoothAnchor;
          state.baseAtMs = now;
          state.lastRawMs = raw;
        }

        // Bounded lookahead extrapolation (360ms cap protects against quiet buffering drift)
        const elapsedMs = Math.max(0, Math.min(360, (now - state.baseAtMs) * rate));
        let est = Math.max(state.lastEmittedMs - 20, state.basePosMs + elapsedMs);
        if (durMs > 0) est = Math.min(durMs, est);
        state.lastEmittedMs = est;
        return est;
      },

      getState() {
        return { ...state };
      },
    };
  }

  /**
   * O(log n) binary search locating the active lyric line index at `effectiveMs`.
   * Returns `-1` when playback is before `lines[0].startMs` (so line 1 is never prematurely lit at 0:00).
   * @param {Array<{ startMs: number, endMs?: number }>} lines
   * @param {number} effectiveMs
   * @returns {number}
   */
  function findActiveLineIndex(lines, effectiveMs) {
    if (!Array.isArray(lines) || !lines.length) return -1;
    const ms = Number(effectiveMs) || 0;
    if (ms < (Number(lines[0].startMs) || 0)) return -1;

    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const start = Number(lines[mid].startMs) || 0;
      if (start <= ms) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /**
   * O(log n) binary search locating active word index + smooth 0..1 karaoke progress inside `words`.
   * @param {Array<{ startMs?: number, t?: number, endMs?: number, end?: number }>} words
   * @param {number} effectiveMs
   * @returns {{ wordIdx: number, progress: number, allDone: boolean }}
   */
  function findActiveWordProgress(words, effectiveMs) {
    if (!Array.isArray(words) || !words.length) {
      return { wordIdx: -1, progress: 0, allDone: false };
    }
    const ms = Number(effectiveMs);
    const getStart = (w) => (w.startMs != null ? Number(w.startMs) : Math.round((Number(w.t) || 0) * 1000));
    const getEnd = (w, s) => {
      const raw = w.endMs != null ? Number(w.endMs) : (w.end != null ? Number(w.end) * 1000 : s + 300);
      return Math.max(s + 40, raw);
    };

    const firstStart = getStart(words[0]);
    if (!Number.isFinite(ms) || ms < firstStart) {
      return { wordIdx: -1, progress: 0, allDone: false };
    }

    const lastIdx = words.length - 1;
    const lastStart = getStart(words[lastIdx]);
    const lastEnd = getEnd(words[lastIdx], lastStart);
    if (ms >= lastEnd) {
      return { wordIdx: lastIdx, progress: 1, allDone: true };
    }

    let lo = 0;
    let hi = lastIdx;
    let idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (getStart(words[mid]) <= ms) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const s = getStart(words[idx]);
    const e = getEnd(words[idx], s);
    if (ms >= e) {
      // Inter-word breath before next word starts
      return { wordIdx: idx, progress: 1, allDone: false };
    }
    const prog = Math.max(0, Math.min(1, (ms - s) / Math.max(1, e - s)));
    return { wordIdx: idx, progress: Number(prog.toFixed(4)), allDone: false };
  }

  /**
   * Detect intro wait (`effectiveMs < lines[0].startMs`) or instrumental interludes (`> 4000ms`)
   * between adjacent lyric lines so UI displays a calm musical gap indicator rather than freezing on stale text.
   * @param {Array<{ startMs: number, endMs?: number }>} lines
   * @param {number} effectiveMs
   * @param {number} [thresholdMs=4000]
   */
  function detectInstrumentalGap(lines, effectiveMs, thresholdMs = INSTRUMENTAL_GAP_THRESHOLD_MS) {
    const none = {
      isInstrumentalGap: false,
      kind: /** @type {'none'} */ ("none"),
      startMs: 0,
      endMs: 0,
      remainingMs: 0,
      progress: 0,
      nextLineIdx: -1,
    };
    if (!Array.isArray(lines) || !lines.length) return none;
    const ms = Math.max(0, Number(effectiveMs) || 0);
    const firstStart = Number(lines[0].startMs) || 0;

    // Intro before first sung line (if intro is >= 1200ms so immediate 0s vocals don't flicker)
    if (firstStart >= 1200 && ms < firstStart) {
      const span = Math.max(1, firstStart);
      return {
        isInstrumentalGap: true,
        kind: /** @type {'intro'} */ ("intro"),
        startMs: 0,
        endMs: firstStart,
        remainingMs: Math.max(0, Math.round(firstStart - ms)),
        progress: Number(Math.max(0, Math.min(1, ms / span)).toFixed(4)),
        nextLineIdx: 0,
      };
    }

    const activeIdx = findActiveLineIndex(lines, ms);
    if (activeIdx >= 0 && activeIdx + 1 < lines.length) {
      const cur = lines[activeIdx];
      const next = lines[activeIdx + 1];
      const curStart = Number(cur.startMs) || 0;
      const curEndRaw = Number(cur.endMs);
      const nextStart = Number(next.startMs) || 0;
      // Estimate line vocal end safely if explicit endMs equals nextStart (line-level LRC)
      const hasWordEnd = Array.isArray(cur.words) && cur.words.length > 0;
      const estEnd = hasWordEnd && Number.isFinite(curEndRaw)
        ? curEndRaw
        : Math.min(nextStart, curStart + Math.min(4800, Math.max(2200, (String(cur.text || "").length * 65))));
      const gapDur = nextStart - estEnd;
      if (gapDur > thresholdMs && ms >= estEnd && ms < nextStart) {
        return {
          isInstrumentalGap: true,
          kind: /** @type {'interlude'} */ ("interlude"),
          startMs: Math.round(estEnd),
          endMs: Math.round(nextStart),
          remainingMs: Math.max(0, Math.round(nextStart - ms)),
          progress: Number(Math.max(0, Math.min(1, (ms - estEnd) / Math.max(1, gapDur))).toFixed(4)),
          nextLineIdx: activeIdx + 1,
        };
      }
    }

    return none;
  }

  /**
   * Create an isolated 60fps requestAnimationFrame controller subscribed read-only to the audio clock.
   * Never causes top-level framework/DOM tree re-renders.
   */
  function createLyricsSyncController(options = {}) {
    let rafId = 0;
    let running = false;

    const tick = () => {
      rafId = 0;
      if (!running) return;
      if (typeof options.isPlaying === "function" && !options.isPlaying()) {
        running = false;
        return;
      }
      if (typeof options.onFrame === "function") {
        options.onFrame();
      }
      if (running && typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(tick);
      }
    };

    return {
      start() {
        if (running) return;
        running = true;
        if (typeof requestAnimationFrame === "function" && !rafId) {
          rafId = requestAnimationFrame(tick);
        }
      },
      stop() {
        running = false;
        if (rafId && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
        }
        rafId = 0;
      },
      snap() {
        if (typeof options.onFrame === "function") {
          options.onFrame(true);
        }
      },
      isRunning() {
        return running;
      },
    };
  }

  const api = {
    INSTRUMENTAL_GAP_THRESHOLD_MS,
    computeEffectiveMs,
    getAutoAudioLatencyMs,
    createAdaptivePlaybackClock,
    findActiveLineIndex,
    findActiveWordProgress,
    detectInstrumentalGap,
    createLyricsSyncController,
  };

  root.MuchiLyricsSync = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
