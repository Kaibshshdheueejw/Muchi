// @ts-check
(function (root) {
  "use strict";

  const PROVIDER_TIMEOUT_MS = 5000;
  const BACKEND_TIMEOUT_MS = 12000;
  const BACKEND_DURATION_TOLERANCE_MS = 45000;
  const SPONSORBLOCK_TIMEOUT_MS = 1400;
  const LYRICSPLUS_BASES = [
    "https://lyricsplus.binimum.org/v2/lyrics/get",
    "https://lyricsplus-seven.vercel.app/v2/lyrics/get",
  ];
  const sponsorBlockMemCache = new Map();

  function getDeps(injected) {
    return {
      fetchImpl: (injected && injected.fetch) || (typeof fetch === "function" ? fetch.bind(globalThis) : null),
      Parsers: (injected && injected.Parsers) || root.MuchiLyricsParsers || null,
      Matcher: (injected && injected.Matcher) || root.MuchiLyricsMatcher || null,
      Cache: (injected && injected.Cache) || root.MuchiLyricsCache || null,
      Types: (injected && injected.Types) || root.MuchiLyricsTypes || null,
      apiBase: (injected && injected.apiBase != null) ? String(injected.apiBase) : "",
    };
  }

  /**
   * Race an external AbortSignal against a strict 5-second per-provider timeout.
   * @param {AbortSignal | undefined} outerSignal
   * @param {number} [timeoutMs]
   */
  function createTimeoutSignal(outerSignal, timeoutMs = PROVIDER_TIMEOUT_MS) {
    const controller = new AbortController();
    let abortedByOuter = false;
    const onOuterAbort = () => {
      abortedByOuter = true;
      try { controller.abort(); } catch {}
    };
    if (outerSignal) {
      if (outerSignal.aborted) {
        onOuterAbort();
      } else {
        outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      try { controller.abort(); } catch {}
    }, timeoutMs);

    return {
      signal: controller.signal,
      wasAbortedByCaller: () => abortedByOuter || Boolean(outerSignal && outerSignal.aborted),
      cleanup() {
        clearTimeout(timer);
        if (outerSignal) {
          try { outerSignal.removeEventListener("abort", onOuterAbort); } catch {}
        }
      },
    };
  }

  async function fetchJsonWithTimeout(fetchImpl, url, opts, outerSignal, timeoutMs = PROVIDER_TIMEOUT_MS) {
    if (!fetchImpl || !url) return null;
    if (outerSignal && outerSignal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const guard = createTimeoutSignal(outerSignal, timeoutMs);
    try {
      const res = await fetchImpl(url, Object.assign({}, opts || {}, { signal: guard.signal }));
      if (!res || !res.ok) return null;
      return await res.json();
    } catch (err) {
      if (guard.wasAbortedByCaller()) throw err;
      return null;
    } finally {
      guard.cleanup();
    }
  }

  async function querySponsorBlockMvInfo(videoId, trackDurSec, fetchImpl, outerSignal) {
    const vid = String(videoId || "").trim();
    if (!vid || !fetchImpl || !/^[a-zA-Z0-9_-]{8,16}$/.test(vid)) {
      return { mvIntroOffsetMs: 0, nonMusicTotalSec: 0 };
    }
    const cached = sponsorBlockMemCache.get(vid);
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) {
      return cached.val;
    }
    const cats = encodeURIComponent(JSON.stringify(["music_offtopic", "intro", "outro"]));
    const data = await fetchJsonWithTimeout(
      fetchImpl,
      `https://sponsor.ajay.app/api/skipSegments?videoID=${encodeURIComponent(vid)}&categories=${cats}`,
      { headers: { Accept: "application/json" } },
      outerSignal,
      SPONSORBLOCK_TIMEOUT_MS
    ).catch(() => null);
    let introEndSec = 0;
    let totalPadSec = 0;
    if (Array.isArray(data)) {
      const maxDur = Math.max(Number(trackDurSec) || 0, Number(data[0] && data[0].videoDuration) || 0);
      for (const seg of data) {
        if (!seg || !Array.isArray(seg.segment) || seg.segment.length < 2) continue;
        const s0 = Number(seg.segment[0]);
        const s1 = Number(seg.segment[1]);
        if (!Number.isFinite(s0) || !Number.isFinite(s1) || s1 <= s0) continue;
        const span = s1 - s0;
        if (s0 <= 5.0 && s1 > 1.2 && (!maxDur || s1 < maxDur * 0.45)) {
          introEndSec = Math.max(introEndSec, s1);
        }
        totalPadSec += span;
      }
    }
    const val = {
      mvIntroOffsetMs: Math.round(introEndSec * 1000),
      nonMusicTotalSec: Math.round(totalPadSec),
    };
    sponsorBlockMemCache.set(vid, { at: Date.now(), val });
    return val;
  }

  function isLyricsPlusAstCompatible(data, ast, Matcher, meta, mvInfo = null) {
    if (!ast || !Array.isArray(ast.lines) || !ast.lines.length) return false;
    if (!Matcher || !meta) return true;
    const lpMeta = (data && data.metadata && typeof data.metadata === "object") ? data.metadata : {};
    const lpTitle = String(lpMeta.title || lpMeta.trackName || "").trim();
    const lpArtist = String(lpMeta.artist || lpMeta.artistName || "").trim();
    const lpAlbum = String(lpMeta.album || lpMeta.albumName || "").trim();
    if (lpArtist && typeof Matcher.isArtistMatch === "function") {
      const check = Matcher.isArtistMatch(meta.artists || [meta.artist], lpArtist, lpTitle);
      if (!check.matched) return false;
    }
    if (lpTitle || lpAlbum) {
      const candQuals = Matcher.extractVersionQualifiers(lpTitle, lpAlbum);
      if (!Matcher.areVersionQualifiersCompatible(meta.qualifiers || [], candQuals)) {
        return false;
      }
    }
    const rawDur = lpMeta.totalDuration || lpMeta.durationMs || lpMeta.duration || (data && data.duration) || 0;
    const candDurSec = typeof Matcher.parseDurationStringSec === "function"
      ? Matcher.parseDurationStringSec(rawDur)
      : Math.round(Number(rawDur) || 0);
    const candDurMs = candDurSec * 1000;
    const lastLineStartMs = Number(ast.lines[ast.lines.length - 1].startMs) || 0;
    const mvPadMs = ((mvInfo && Number(mvInfo.nonMusicTotalSec)) || 0) * 1000;
    const isMvAllowedShorter = Boolean(meta.isMusicVideo || mvPadMs > 0);
    if (meta.durationMs > 30000) {
      if (candDurMs > 0) {
        const diff = Math.abs(candDurMs - meta.durationMs);
        const mvStudioTol = isMvAllowedShorter && candDurMs < meta.durationMs
          ? Math.max(12000, mvPadMs > 0 ? Math.min(180000, mvPadMs + 12000) : 40000)
          : 8000;
        if (diff > mvStudioTol) return false;
      }
      if (lastLineStartMs > meta.durationMs + 6000) {
        return false;
      }
      if (candDurMs <= 0 && meta.durationMs > 90000 && ast.lines.length >= 6 && lastLineStartMs > 0 && lastLineStartMs < meta.durationMs * 0.42 && !isMvAllowedShorter) {
        return false;
      }
    }
    return true;
  }

  function resolveMvIntroOffsetMs(ast, candDurSec, meta, mvInfo) {
    const mvIntroMs = Math.max(0, Math.round((mvInfo && Number(mvInfo.mvIntroOffsetMs)) || 0));
    if (!mvIntroMs || !ast || !Array.isArray(ast.lines) || !ast.lines.length) return 0;
    const trackDurSec = Number(meta && meta.durationSec) || 0;
    const firstMs = Number(ast.lines[0].startMs) || 0;
    if (trackDurSec > 45 && candDurSec > 0 && Math.abs(candDurSec - trackDurSec) <= 10 && firstMs >= mvIntroMs - 8000) {
      return 0;
    }
    return mvIntroMs;
  }

  function normalizeLyricsPlusPayload(data, Parsers, Matcher = null, meta = null, mvInfo = null) {
    if (!data || typeof data !== "object") return null;
    const lpMeta = (data && data.metadata && typeof data.metadata === "object") ? data.metadata : {};
    const lpDurSec = Matcher && typeof Matcher.parseDurationStringSec === "function"
      ? Matcher.parseDurationStringSec(lpMeta.totalDuration || lpMeta.durationMs || lpMeta.duration || data.duration || 0)
      : 0;
    const lpArtist = String(lpMeta.artist || lpMeta.artistName || "").trim();

    if (typeof data.ttml === "string" && data.ttml.trim() && Parsers) {
      const ttmlAst = Parsers.parseTtmlLyrics(data.ttml, { source: "lyricsplus-ttml" });
      if (ttmlAst) {
        ttmlAst.mvIntroOffsetMs = resolveMvIntroOffsetMs(ttmlAst, lpDurSec, meta, mvInfo);
        ttmlAst.matchedDurationSec = lpDurSec;
        ttmlAst.artist = lpArtist;
        return isLyricsPlusAstCompatible(data, ttmlAst, Matcher, meta, mvInfo) ? ttmlAst : null;
      }
    }
    const rawLyrics = Array.isArray(data.lyrics) ? data.lyrics : null;
    if (!rawLyrics || !rawLyrics.length) return null;

    const lines = [];
    let hasWords = false;

    for (const item of rawLyrics) {
      if (!item || typeof item !== "object") continue;
      const lineStartMs = Math.max(0, Math.round(Number(item.time != null ? item.time : item.startTime || 0)));
      const lineDurMs = Math.max(0, Math.round(Number(item.duration || 0)));
      const isBackground = Boolean(item.isBackground || item.background || (item.element && item.element.isBackground));
      const syllabus = Array.isArray(item.syllabus) ? item.syllabus : null;

      if (syllabus && syllabus.length > 0) {
        const rawWords = [];
        for (const syl of syllabus) {
          if (!syl || typeof syl.text !== "string") continue;
          const ws = Math.max(0, Math.round(Number(syl.time != null ? syl.time : lineStartMs)));
          const wd = Number(syl.duration);
          const we = Number.isFinite(wd) && wd > 0 ? ws + Math.round(wd) : null;
          rawWords.push({ text: syl.text, startMs: ws, endMs: we });
        }
        const words = Parsers
          ? Parsers.normalizeWordsWithTrailingSpaces(rawWords, lineDurMs > 0 ? lineStartMs + lineDurMs : undefined)
          : null;
        if (words && words.length > 0) {
          hasWords = true;
          const text = words.map((w) => w.text).join("").trim();
          lines.push({
            text: text || String(item.text || "").trim(),
            startMs: words[0].startMs,
            endMs: words[words.length - 1].endMs,
            isBackground,
            words,
          });
          continue;
        }
      }

      const txt = String(item.text || "").trim();
      if (!txt) continue;
      lines.push({
        text: txt,
        startMs: lineStartMs,
        endMs: lineDurMs > 0 ? lineStartMs + lineDurMs : lineStartMs + 3000,
        isBackground,
        words: null,
      });
    }

    if (!lines.length) return null;
    lines.sort((a, b) => a.startMs - b.startMs);
    const resultAst = {
      mode: hasWords ? "WORD" : "LINE",
      lines,
      plainText: lines.map((l) => l.text).join("\n"),
      source: String(data.type || "lyricsplus"),
      lrcOffsetMs: 0,
      mvIntroOffsetMs: resolveMvIntroOffsetMs({ lines }, lpDurSec, meta, mvInfo),
      matchedDurationSec: lpDurSec,
      artist: lpArtist,
      appliedOffset: true,
    };
    return isLyricsPlusAstCompatible(data, resultAst, Matcher, meta, mvInfo) ? resultAst : null;
  }

  /**
   * Waterfall Priority 1: Word-level primary (Muchi backend KRC/LyricsPlus + LyricsPlus JSON/TTML + SponsorBlock MV info).
   */
  async function queryWordLevelPrimary(meta, track, deps, signal, mvInfo) {
    const { fetchImpl, Parsers, Matcher, apiBase } = deps;
    if (!fetchImpl || !Parsers || !Matcher) return null;

    let lineFallback = null;

    // 1A. Backend /api/lyrics (LyricsPlus + LRCLIB + iTunes canonicalization + SponsorBlock + Kugou KRC)
    if (meta.title) {
      const params = new URLSearchParams({
        title: meta.title,
        artist: meta.artist || "",
      });
      if (meta.album) params.set("album", meta.album);
      if (meta.durationSec > 0) params.set("duration", String(meta.durationSec));
      if (meta.videoId) params.set("videoId", meta.videoId);
      const backendData = await fetchJsonWithTimeout(
        fetchImpl,
        `${apiBase}/api/lyrics?${params.toString()}`,
        { headers: { Accept: "application/json" } },
        signal,
        BACKEND_TIMEOUT_MS
      );
      if (backendData) {
        if (backendData.instrumental === true || backendData.mode === "INSTRUMENTAL") {
          return Parsers.normalizeAstFromLegacy({ instrumental: true, source: backendData.source || "lrclib" });
        }
        const candArtist = String(backendData.artist || "").trim();
        const artistOk = !candArtist || !meta.artists || !meta.artists.length || typeof Matcher.isArtistMatch !== "function"
          ? true
          : Matcher.isArtistMatch(meta.artists, candArtist, backendData.title || meta.title).matched;
        const candDurMs = Number(backendData.duration) > 0 ? Math.round(Number(backendData.duration) * 1000) : 0;
        const mvBackendTol = Math.max(BACKEND_DURATION_TOLERANCE_MS, ((mvInfo && mvInfo.nonMusicTotalSec) || 0) * 1000 + 15000);
        if (artistOk && (!meta.durationMs || !candDurMs || Matcher.isDurationWithinTolerance(candDurMs, meta.durationMs, mvBackendTol))) {
          const ast = Parsers.normalizeAstFromLegacy(backendData, backendData.hasWordTiming ? "word-synced" : "muchi-api");
          if (ast) {
            if (backendData.mvIntroOffsetMs == null && mvInfo && mvInfo.mvIntroOffsetMs > 0) {
              ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, Number(backendData.duration) || 0, meta, mvInfo);
            }
            if (ast.mode === "WORD") return ast;
            if (ast.mode === "LINE") lineFallback = ast;
          }
        }
      }
    }

    // 1B. Direct LyricsPlus / YouLyPlus compatible JSON/TTML lookup when title + artist exist
    if (meta.title && meta.artist) {
      const musicDurSec = mvInfo && mvInfo.nonMusicTotalSec > 0 && meta.durationSec > mvInfo.nonMusicTotalSec + 30
        ? Math.round(meta.durationSec - mvInfo.nonMusicTotalSec)
        : meta.durationSec;
      for (const base of LYRICSPLUS_BASES) {
        if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
        const lpParams = new URLSearchParams({
          title: meta.coreTitle || meta.title,
          artist: meta.artist,
          source: "apple,lyricsplus,musixmatch,spotify",
        });
        if (meta.album) lpParams.set("album", meta.album);
        if (musicDurSec > 0) lpParams.set("duration", String(musicDurSec));
        const lpData = await fetchJsonWithTimeout(
          fetchImpl,
          `${base}?${lpParams.toString()}`,
          { headers: { Accept: "application/json" } },
          signal,
          PROVIDER_TIMEOUT_MS
        );
        const lpAst = normalizeLyricsPlusPayload(lpData, Parsers, Matcher, meta, mvInfo);
        if (lpAst && lpAst.mode === "WORD") {
          return lpAst;
        }
        if (!lineFallback && lpAst && lpAst.mode === "LINE") {
          lineFallback = lpAst;
        }
      }
    }

    return lineFallback ? { _lineFallbackCandidate: lineFallback } : null;
  }

  /**
   * Waterfall Priority 2 & 3: LRCLIB (`/api/get` with duration, then `/api/search`) -> eLRC (WORD) / LRC (LINE) / INSTRUMENTAL / PLAIN.
   */
  async function queryLrclibWaterfall(meta, deps, signal, mvInfo) {
    const { fetchImpl, Parsers, Matcher } = deps;
    if (!fetchImpl || !Parsers || !Matcher || !meta.title) return null;

    const mvIntroMs = Math.max(0, Math.round((mvInfo && Number(mvInfo.mvIntroOffsetMs)) || 0));
    const mvPadMs = Math.max(0, Math.round(((mvInfo && Number(mvInfo.nonMusicTotalSec)) || 0) * 1000));
    const allowMvShorter = Boolean(meta.isMusicVideo || mvPadMs > 0);

    let plainCandidate = null;
    const inspectCandidate = (item) => {
      if (!item || typeof item !== "object") return null;
      if (meta.artists && meta.artists.length && item.artistName && typeof Matcher.isArtistMatch === "function") {
        if (!Matcher.isArtistMatch(meta.artists, item.artistName, item.trackName || "").matched) {
          return null;
        }
      }
      if (item.instrumental === true) {
        const candDurMs = Math.round((Number(item.duration) || 0) * 1000);
        if (meta.durationMs > 0 && candDurMs > 0 && !Matcher.isDurationWithinTolerance(candDurMs, meta.durationMs)) {
          return null;
        }
        return Parsers.normalizeAstFromLegacy({ instrumental: true, source: "lrclib" });
      }
      const candDurMs = Math.round((Number(item.duration) || 0) * 1000);
      const durOk = !meta.durationMs || !candDurMs ||
        Matcher.isDurationWithinTolerance(candDurMs, meta.durationMs) ||
        (allowMvShorter && candDurMs < meta.durationMs && (meta.durationMs - candDurMs) <= Math.max(40000, Math.min(180000, mvPadMs + 12000)));
      if (item.syncedLyrics && durOk) {
        const candQuals = Matcher.extractVersionQualifiers(item.trackName || "", item.albumName || "");
        if (Matcher.areVersionQualifiersCompatible(meta.qualifiers, candQuals)) {
          const ast = Parsers.parseEnhancedLrc(item.syncedLyrics, { source: "lrclib" });
          if (ast && (ast.mode === "WORD" || ast.mode === "LINE")) {
            const matchedDurSec = Math.round(candDurMs / 1000);
            ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, matchedDurSec, meta, mvInfo);
            ast.matchedDurationSec = matchedDurSec;
            ast.artist = String(item.artistName || "");
            return ast;
          }
        }
      }
      if (!plainCandidate && item.plainLyrics && String(item.plainLyrics).trim()) {
        const candQuals = Matcher.extractVersionQualifiers(item.trackName || "", item.albumName || "");
        if (Matcher.areVersionQualifiersCompatible(meta.qualifiers, candQuals)) {
          plainCandidate = Parsers.normalizeAstFromLegacy({ plainLyrics: item.plainLyrics, source: "lrclib", artist: String(item.artistName || "") });
        }
      }
      return null;
    };

    // 2A. LRCLIB /api/get exact metadata endpoint (only before /api/search when durationSec is known)
    if (meta.artist && meta.durationSec > 0) {
      const getParams = new URLSearchParams({
        track_name: meta.coreTitle || meta.title,
        artist_name: meta.artist,
        duration: String(meta.durationSec),
      });
      if (meta.album) getParams.set("album_name", meta.album);
      const getData = await fetchJsonWithTimeout(
        fetchImpl,
        `https://lrclib.net/api/get?${getParams.toString()}`,
        { headers: { Accept: "application/json" } },
        signal,
        PROVIDER_TIMEOUT_MS
      );
      const exactHit = inspectCandidate(getData);
      if (exactHit) return exactHit;
    }

    // 2B. LRCLIB /api/search structured query with strict ±3000ms + artist + version-qualifier matcher
    const searchParams = new URLSearchParams({
      track_name: meta.coreTitle || meta.title,
    });
    if (meta.artist) searchParams.set("artist_name", meta.artist);
    if (meta.album) searchParams.set("album_name", meta.album);

    const searchRows = await fetchJsonWithTimeout(
      fetchImpl,
      `https://lrclib.net/api/search?${searchParams.toString()}`,
      { headers: { Accept: "application/json" } },
      signal,
      PROVIDER_TIMEOUT_MS
    );
    if (Array.isArray(searchRows) && searchRows.length) {
      const picked = Matcher.pickBestCandidate(searchRows, meta, { allowShorterStudioInMv: allowMvShorter });
      if (picked) {
        const parsedPick = inspectCandidate(picked);
        if (parsedPick) return parsedPick;
      }
    }

    // 2C. Duration-less /api/get only after /api/search yields nothing
    if (meta.artist && !meta.durationSec) {
      const getParamsNoDur = new URLSearchParams({
        track_name: meta.coreTitle || meta.title,
        artist_name: meta.artist,
      });
      if (meta.album) getParamsNoDur.set("album_name", meta.album);
      const getDataNoDur = await fetchJsonWithTimeout(
        fetchImpl,
        `https://lrclib.net/api/get?${getParamsNoDur.toString()}`,
        { headers: { Accept: "application/json" } },
        signal,
        PROVIDER_TIMEOUT_MS
      );
      const noDurHit = inspectCandidate(getDataNoDur);
      if (noDurHit) return noDurHit;
    }

    return plainCandidate;
  }

  /**
   * Fetch TrackLyrics AST through the 4-tier waterfall + cache + AbortController cancellation.
   * Never throws unhandled errors on offline/network failures.
   * @param {{ id?: string, videoId?: string, title?: string, artist?: string, album?: string, duration?: number }} track
   * @param {{ signal?: AbortSignal, skipCache?: boolean, fetch?: Function, apiBase?: string, Parsers?: any, Matcher?: any, Cache?: any, Types?: any }} [opts]
   */
  async function fetchTrackLyricsWaterfall(track, opts = {}) {
    const deps = getDeps(opts);
    const { fetchImpl, Parsers, Matcher, Cache, Types } = deps;
    if (!track || !Parsers || !Matcher || !Types) return null;

    const signal = opts.signal;
    if (signal && signal.aborted) return null;

    let cachedFallback = null;
    if (!opts.skipCache && Cache) {
      const cached = Cache.getCachedTrackLyrics(track);
      if (cached && cached.mode) {
        if (cached.mode === "WORD" || cached.mode === "INSTRUMENTAL" || opts.offlineOnly) {
          return Types.createTrackLyrics(cached);
        }
        cachedFallback = cached;
      }
    }

    const meta = Matcher.cleanTrackMetadata(track);
    if (!meta.title) {
      return Types.createTrackLyrics({ mode: "PLAIN", plainText: "", lines: [], source: "none" });
    }

    try {
      const mvInfo = meta.videoId && (meta.isMusicVideo || meta.durationSec > 0)
        ? await querySponsorBlockMvInfo(meta.videoId, meta.durationSec, fetchImpl, signal).catch(() => ({ mvIntroOffsetMs: 0, nonMusicTotalSec: 0 }))
        : { mvIntroOffsetMs: 0, nonMusicTotalSec: 0 };

      const primary = await queryWordLevelPrimary(meta, track, deps, signal, mvInfo);
      if (signal && signal.aborted) return null;

      if (primary && !primary._lineFallbackCandidate) {
        const ast = Types.createTrackLyrics(primary);
        if (Cache) Cache.setCachedTrackLyrics(track, ast);
        return ast;
      }

      const lrcHit = await queryLrclibWaterfall(meta, deps, signal, mvInfo);
      if (signal && signal.aborted) return null;

      if (lrcHit && (lrcHit.mode === "WORD" || lrcHit.mode === "INSTRUMENTAL")) {
        const ast = Types.createTrackLyrics(lrcHit);
        if (Cache) Cache.setCachedTrackLyrics(track, ast);
        return ast;
      }

      const bestLineOrPlain = (primary && primary._lineFallbackCandidate) || lrcHit || cachedFallback;
      if (bestLineOrPlain) {
        const ast = Types.createTrackLyrics(bestLineOrPlain);
        if (Cache) Cache.setCachedTrackLyrics(track, ast);
        return ast;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return null;
      if (cachedFallback) return Types.createTrackLyrics(cachedFallback);
    }

    return cachedFallback ? Types.createTrackLyrics(cachedFallback) : null;
  }

  const api = {
    PROVIDER_TIMEOUT_MS,
    BACKEND_TIMEOUT_MS,
    BACKEND_DURATION_TOLERANCE_MS,
    normalizeLyricsPlusPayload,
    fetchTrackLyricsWaterfall,
  };

  root.MuchiLyricsProviders = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
