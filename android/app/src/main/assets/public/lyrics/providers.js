// @ts-check
(function (root) {
  "use strict";

  const APP_VERSION = "1.10.5";
  const MUCHI_USER_AGENT = `Muchi/${APP_VERSION} (https://github.com/Kaibshshdheueejw/Muchi)`;
  const PROVIDER_TIMEOUT_MS = 3500;
  const STAGE0_TIMEOUT_MS = 950;
  const STAGE1_BUDGET_MS = 2500;
  const STAGE2_BUDGET_MS = 3200;
  const STAGE3_BUDGET_MS = 2500;
  const BACKEND_TIMEOUT_MS = 5000;
  const BACKEND_DURATION_TOLERANCE_MS = 45000;
  const SPONSORBLOCK_TIMEOUT_MS = 1400;
  const REMOTE_CONFIG_TTL_MS = 24 * 60 * 60 * 1000;
  const KUGOU_KRC_XOR_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

  const DEFAULT_PROVIDER_REGISTRY = Object.freeze([
    { id: "muchi-api", stage: 1, enabled: true, baseUrl: "", requiresIsrc: false, timeoutMs: BACKEND_TIMEOUT_MS },
    { id: "lrcred", stage: 1, enabled: true, baseUrl: "https://lrc.red", requiresIsrc: false, timeoutMs: 2200 },
    { id: "unison", stage: 1, enabled: true, baseUrl: "https://unison.betterlyrics.org", requiresIsrc: false, timeoutMs: 2200 },
    { id: "betterlyrics", stage: 1, enabled: true, baseUrl: "https://api.betterlyrics.org", mirrorUrls: ["https://lyrics-api.boidu.dev"], requiresIsrc: false, timeoutMs: 2200 },
    { id: "lyricsplus", stage: 1, enabled: true, baseUrl: "https://lyricsplus.binimum.org", requiresIsrc: false, timeoutMs: 2500 },
    { id: "kugou", stage: 2, enabled: true, baseUrl: "https://mobileservice.kugou.com", requiresIsrc: false, timeoutMs: 3000 },
    { id: "lrclib-v2", stage: 2, enabled: true, baseUrl: "https://lrclib.net", requiresIsrc: false, timeoutMs: 3000 },
    { id: "lrclib", stage: 3, enabled: true, baseUrl: "https://lrclib.net", requiresIsrc: false, timeoutMs: 2500 },
    { id: "binimum", stage: 3, enabled: true, baseUrl: "https://lyrics-api.binimum.org", requiresIsrc: false, timeoutMs: 2200 },
    { id: "lyricsovh", stage: 3, enabled: true, baseUrl: "https://api.lyrics.ovh", requiresIsrc: false, timeoutMs: 2200 },
  ]);

  const sponsorBlockMemCache = new Map();
  const isrcMemCache = new Map();
  /** @type {Map<string, { failCount: number, lastStatus: number | string, cooldownUntil: number }>} */
  const healthMem = new Map();
  let healthLoadedFromStorage = false;
  let remoteConfigState = { loadedAt: 0, disabledIds: new Set(), overrides: {}, extraProviders: [], fetching: false };
  let remoteConfigLoadedFromStorage = false;

  function getDeps(injected) {
    return {
      fetchImpl: (injected && injected.fetch) || (typeof fetch === "function" ? fetch.bind(globalThis) : null),
      Parsers: (injected && injected.Parsers) || root.MuchiLyricsParsers || null,
      Matcher: (injected && injected.Matcher) || root.MuchiLyricsMatcher || null,
      Cache: (injected && injected.Cache) || root.MuchiLyricsCache || null,
      Types: (injected && injected.Types) || root.MuchiLyricsTypes || null,
      apiBase: (injected && injected.apiBase != null) ? String(injected.apiBase).replace(/\/+$/, "") : "",
    };
  }

  function safeHeaders(extra) {
    return Object.assign({
      Accept: "application/json",
      "User-Agent": MUCHI_USER_AGENT,
    }, extra || {});
  }

  // ── Health Circuit Breaker ────────────────────────────────────────────────
  function ensureHealthLoaded(Cache) {
    if (healthLoadedFromStorage || !Cache || typeof Cache.readJsonKey !== "function") return;
    healthLoadedFromStorage = true;
    const saved = Cache.readJsonKey(Cache.PROVIDER_HEALTH_KEY || "muchi.lyrics.providerHealth.v1");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      const now = Date.now();
      for (const [id, entry] of Object.entries(saved)) {
        if (!entry || typeof entry !== "object") continue;
        if (Number(entry.cooldownUntil) > now) {
          healthMem.set(id, {
            failCount: Math.max(0, Number(entry.failCount) || 0),
            lastStatus: entry.lastStatus || 0,
            cooldownUntil: Number(entry.cooldownUntil) || 0,
          });
        }
      }
    }
  }

  function persistHealth(Cache) {
    if (!Cache || typeof Cache.writeJsonKey !== "function") return;
    const out = {};
    const now = Date.now();
    for (const [id, entry] of healthMem.entries()) {
      if (entry.cooldownUntil > now || entry.failCount > 0) out[id] = entry;
    }
    Cache.writeJsonKey(Cache.PROVIDER_HEALTH_KEY || "muchi.lyrics.providerHealth.v1", out);
  }

  function isProviderHealthy(providerId, Cache) {
    ensureHealthLoaded(Cache);
    const entry = healthMem.get(providerId);
    if (!entry) return true;
    return Date.now() >= (entry.cooldownUntil || 0);
  }

  function recordProviderSuccess(providerId, Cache) {
    if (healthMem.has(providerId)) {
      healthMem.delete(providerId);
      persistHealth(Cache);
    }
  }

  function recordProviderFailure(providerId, status, retryAfterHeader, Cache) {
    ensureHealthLoaded(Cache);
    // 401 on Better Lyrics uncached endpoint is normal (cached hits still succeed fast) — never trip global breaker
    if (providerId === "betterlyrics" && Number(status) === 401) {
      return;
    }
    const prev = healthMem.get(providerId) || { failCount: 0, lastStatus: 0, cooldownUntil: 0 };
    const failCount = prev.failCount + 1;
    let cooldownMs = 0;
    const code = Number(status) || 0;
    if (code === 402) {
      // Payment required -> long cooldown (6h -> 24h)
      cooldownMs = failCount >= 2 ? 24 * 60 * 60 * 1000 : 6 * 60 * 60 * 1000;
    } else if (code === 429) {
      const raSec = Number(retryAfterHeader);
      cooldownMs = Number.isFinite(raSec) && raSec > 0
        ? Math.min(60 * 60 * 1000, raSec * 1000)
        : (failCount === 1 ? 2 * 60 * 1000 : failCount === 2 ? 15 * 60 * 1000 : 60 * 60 * 1000);
    } else if (code === 404 && failCount >= 3) {
      cooldownMs = 6 * 60 * 60 * 1000;
    } else if (code >= 500 || status === "TIMEOUT" || status === "DNS") {
      cooldownMs = failCount === 1 ? 60 * 1000 : failCount === 2 ? 5 * 60 * 1000 : 30 * 60 * 1000;
    } else if (code === 0 && failCount >= 2) {
      cooldownMs = failCount === 2 ? 60 * 1000 : failCount === 3 ? 5 * 60 * 1000 : 30 * 60 * 1000;
    } else {
      cooldownMs = failCount >= 2 ? 2 * 60 * 1000 : 0;
    }

    healthMem.set(providerId, {
      failCount,
      lastStatus: status || 0,
      cooldownUntil: cooldownMs > 0 ? Date.now() + cooldownMs : 0,
    });
    persistHealth(Cache);
  }

  function getCircuitBreakerState() {
    const out = {};
    for (const [k, v] of healthMem.entries()) out[k] = Object.assign({}, v);
    return out;
  }

  function resetCircuitBreaker(providerId) {
    if (providerId) healthMem.delete(providerId);
    else healthMem.clear();
  }

  // ── Remote Config Override / Kill-Switch ──────────────────────────────────
  function applyRemoteConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    const disabledIds = new Set(Array.isArray(cfg.disabledIds) ? cfg.disabledIds.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean) : []);
    const overrides = (cfg.overrides && typeof cfg.overrides === "object" && !Array.isArray(cfg.overrides)) ? cfg.overrides : {};
    const extraProviders = Array.isArray(cfg.providers) ? cfg.providers : [];
    remoteConfigState = {
      loadedAt: Date.now(),
      disabledIds,
      overrides,
      extraProviders,
      fetching: false,
    };
  }

  function loadCachedRemoteConfig(Cache) {
    if (remoteConfigLoadedFromStorage || !Cache || typeof Cache.readJsonKey !== "function") return;
    remoteConfigLoadedFromStorage = true;
    const saved = Cache.readJsonKey(Cache.REMOTE_CONFIG_KEY || "muchi.lyrics.remoteConfig.v1");
    if (saved && saved.cfg && saved.at && (Date.now() - saved.at < REMOTE_CONFIG_TTL_MS)) {
      applyRemoteConfig(saved.cfg);
    }
  }

  function refreshRemoteLyricsConfigAsync(apiBase, fetchImpl, Cache) {
    if (!fetchImpl || remoteConfigState.fetching) return;
    loadCachedRemoteConfig(Cache);
    if (remoteConfigState.loadedAt && (Date.now() - remoteConfigState.loadedAt < REMOTE_CONFIG_TTL_MS)) return;
    // Lazy non-blocking background refresh; never block playback or lyrics start
    remoteConfigState.fetching = true;
    const url = `${apiBase || ""}/api/lyrics/config`;
    const guard = createTimeoutSignal(undefined, 2500);
    fetchImpl(url, { headers: { Accept: "application/json" }, signal: guard.signal })
      .then((res) => (res && res.ok ? res.json() : null))
      .then((cfg) => {
        if (cfg && typeof cfg === "object") {
          applyRemoteConfig(cfg);
          if (Cache && typeof Cache.writeJsonKey === "function") {
            Cache.writeJsonKey(Cache.REMOTE_CONFIG_KEY || "muchi.lyrics.remoteConfig.v1", { at: Date.now(), cfg });
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        guard.cleanup();
        remoteConfigState.fetching = false;
      });
  }

  function getEffectiveRegistry(Cache) {
    loadCachedRemoteConfig(Cache);
    const out = [];
    const seen = new Set();
    for (const def of DEFAULT_PROVIDER_REGISTRY) {
      const ov = remoteConfigState.overrides[def.id];
      const merged = ov && typeof ov === "object" ? Object.assign({}, def, ov) : Object.assign({}, def);
      if (remoteConfigState.disabledIds.has(merged.id)) merged.enabled = false;
      seen.add(merged.id);
      out.push(merged);
    }
    for (const extra of remoteConfigState.extraProviders) {
      if (!extra || !extra.id || seen.has(extra.id)) continue;
      if (remoteConfigState.disabledIds.has(String(extra.id).toLowerCase())) continue;
      out.push(Object.assign({ enabled: true, stage: 2, timeoutMs: 2500 }, extra));
    }
    return out;
  }

  // ── Timeout / Fetch Helpers ───────────────────────────────────────────────
  function createTimeoutSignal(outerSignal, timeoutMs = PROVIDER_TIMEOUT_MS) {
    const controller = new AbortController();
    let abortedByOuter = false;
    const onOuterAbort = () => {
      abortedByOuter = true;
      try { controller.abort(); } catch {}
    };
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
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

  async function fetchRawWithMeta(fetchImpl, url, opts, outerSignal, timeoutMs = PROVIDER_TIMEOUT_MS) {
    if (!fetchImpl || !url) return { ok: false, status: 0, text: "", retryAfter: null };
    if (outerSignal && outerSignal.aborted) throw new DOMException("Aborted", "AbortError");
    const guard = createTimeoutSignal(outerSignal, timeoutMs);
    try {
      const res = await fetchImpl(url, Object.assign({}, opts || {}, { signal: guard.signal }));
      if (!res) return { ok: false, status: 0, text: "", retryAfter: null };
      const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
      if (!res.ok) {
        return { ok: false, status: res.status || 0, text: "", retryAfter };
      }
      if (opts && opts.asText) {
        const text = typeof res.text === "function" ? await res.text() : "";
        return { ok: true, status: res.status || 200, text, json: null, retryAfter };
      }
      let json = null;
      if (typeof res.json === "function") json = await res.json();
      else if (typeof res.text === "function") {
        const txt = await res.text();
        json = txt ? JSON.parse(txt) : null;
      }
      return { ok: true, status: res.status || 200, json, text: "", retryAfter };
    } catch (err) {
      if (guard.wasAbortedByCaller()) throw err;
      const isTimeout = err && (err.name === "AbortError" || err.name === "TimeoutError");
      return { ok: false, status: isTimeout ? "TIMEOUT" : 0, text: "", retryAfter: null };
    } finally {
      guard.cleanup();
    }
  }

  async function fetchJsonWithTimeout(fetchImpl, url, opts, outerSignal, timeoutMs = PROVIDER_TIMEOUT_MS) {
    const r = await fetchRawWithMeta(fetchImpl, url, opts, outerSignal, timeoutMs);
    return r.ok ? r.json : null;
  }

  // ── Stage 0: Parallel SponsorBlock & Deezer/iTunes ISRC Bridge ────────────
  async function querySponsorBlockMvInfo(videoId, trackDurSec, fetchImpl, outerSignal) {
    const vid = String(videoId || "").trim();
    if (!vid || !fetchImpl || !/^[a-zA-Z0-9_-]{8,16}$/.test(vid)) {
      return { mvIntroOffsetMs: 0, nonMusicTotalSec: 0 };
    }
    const cached = sponsorBlockMemCache.get(vid);
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.val;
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
        if (s0 <= 5.0 && s1 > 1.2 && (!maxDur || s1 < maxDur * 0.45)) introEndSec = Math.max(introEndSec, s1);
        totalPadSec += (s1 - s0);
      }
    }
    const val = { mvIntroOffsetMs: Math.round(introEndSec * 1000), nonMusicTotalSec: Math.round(totalPadSec) };
    sponsorBlockMemCache.set(vid, { at: Date.now(), val });
    return val;
  }

  function isSameScript(a, b) {
    const hasNonLatin = (s) => /[\u0400-\u1fff\u3000-\ud7af\ufb50-\ufdff\ufe70-\ufeff]/.test(String(s || ""));
    return hasNonLatin(a) === hasNonLatin(b);
  }

  function normTitleKey(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/\s*\([^)]*(?:from|feat|ft\.|official|video|audio|lyrics?|remaster|version)[^)]*\)/gi, "")
      .replace(/\s*\[[^\]]*\]/g, "")
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function titlesRoughlyMatch(wantTitle, candTitle) {
    const w = normTitleKey(wantTitle);
    const c = normTitleKey(candTitle);
    if (!w || !c) return false;
    if (w === c || c.startsWith(w) || w.startsWith(c)) return true;
    const wt = w.split(" ").filter((t) => t.length >= 2);
    const ct = new Set(c.split(" ").filter((t) => t.length >= 2));
    if (!wt.length || !ct.size) return false;
    const hits = wt.filter((t) => ct.has(t)).length;
    return hits / wt.length >= 0.6;
  }

  async function resolveDeezerIsrc(query, meta, Matcher, fetchImpl, outerSignal, timeoutMs, overrideMeta = null) {
    if (!query || !fetchImpl) return null;
    const search = await fetchJsonWithTimeout(
      fetchImpl,
      `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=5`,
      { headers: safeHeaders() },
      outerSignal,
      timeoutMs
    ).catch(() => null);
    const rows = search && Array.isArray(search.data) ? search.data : [];
    if (!rows.length) return null;

    const matchTitle = (overrideMeta && overrideMeta.title) || meta.coreTitle || meta.title;
    const matchArtists = (overrideMeta && Array.isArray(overrideMeta.artists) && overrideMeta.artists.length)
      ? overrideMeta.artists
      : (meta.artists || [meta.artist]);

    let best = null;
    let bestScore = -1;
    for (const row of rows) {
      if (!row || !row.id) continue;
      const rTitle = String(row.title || "").trim();
      const rArtist = String((row.artist && row.artist.name) || "").trim();
      const rDur = Number(row.duration) || 0;
      const quals = Matcher ? Matcher.extractVersionQualifiers(rTitle, (row.album && row.album.title) || "") : [];
      if (Matcher && !Matcher.areVersionQualifiersCompatible(meta.qualifiers || [], quals)) continue;
      const titleOk = titlesRoughlyMatch(matchTitle, rTitle);
      if (!titleOk) continue;
      let score = 40;
      if (Matcher && typeof Matcher.isArtistMatch === "function") {
        const am = Matcher.isArtistMatch(matchArtists, rArtist, rTitle);
        if (matchArtists && matchArtists.length && rArtist && !am.matched) continue;
        score += am.exact ? 50 : (am.matched ? 25 : 0);
      }
      if (meta.durationSec > 30 && rDur > 0) {
        const diff = Math.abs(rDur - meta.durationSec);
        if (diff <= 4) score += 40;
        else if (meta.isMusicVideo && rDur < meta.durationSec && (meta.durationSec - rDur) <= 90) score += 25;
        else if (diff <= 15) score += 10;
        else continue;
      }
      if (score > bestScore) { bestScore = score; best = row; }
    }
    if (!best || !best.id) return null;

    const full = await fetchJsonWithTimeout(
      fetchImpl,
      `https://api.deezer.com/track/${encodeURIComponent(best.id)}`,
      { headers: safeHeaders() },
      outerSignal,
      timeoutMs
    ).catch(() => null);
    if (!full || !full.isrc) return null;
    return {
      isrc: String(full.isrc).trim().toUpperCase(),
      title: String(full.title || best.title || "").trim(),
      artist: String((full.artist && full.artist.name) || (best.artist && best.artist.name) || "").trim(),
      album: String((full.album && full.album.title) || (best.album && best.album.title) || "").trim(),
      durationSec: Math.round(Number(full.duration || best.duration) || 0),
    };
  }

  async function resolveItunesCanonical(query, meta, Matcher, fetchImpl, outerSignal, timeoutMs) {
    if (!query || !fetchImpl) return null;
    const data = await fetchJsonWithTimeout(
      fetchImpl,
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=5`,
      { headers: safeHeaders() },
      outerSignal,
      timeoutMs
    ).catch(() => null);
    const rows = data && Array.isArray(data.results) ? data.results : [];
    if (!rows.length) return null;
    const wantTitle = meta.coreTitle || meta.title;
    for (const row of rows) {
      if (!row || !row.trackName) continue;
      const quals = Matcher ? Matcher.extractVersionQualifiers(row.trackName, row.collectionName || "") : [];
      if (Matcher && !Matcher.areVersionQualifiersCompatible(meta.qualifiers || [], quals)) continue;
      const rDur = Math.round((Number(row.trackTimeMillis) || 0) / 1000);
      if (meta.durationSec > 30 && rDur > 0) {
        const diff = Math.abs(rDur - meta.durationSec);
        const okDur = diff <= 15 || (meta.isMusicVideo && rDur < meta.durationSec && (meta.durationSec - rDur) <= 90);
        if (!okDur) continue;
      }
      if (Matcher && typeof Matcher.isArtistMatch === "function" && meta.artists && meta.artists.length && row.artistName) {
        if (!Matcher.isArtistMatch(meta.artists, row.artistName, row.trackName).matched) continue;
      }
      if (isSameScript(wantTitle, row.trackName) && !titlesRoughlyMatch(wantTitle, row.trackName)) continue;
      return {
        title: String(row.trackName || "").trim(),
        artist: String(row.artistName || "").trim(),
        album: String(row.collectionName || "").trim(),
        durationSec: rDur,
      };
    }
    return null;
  }

  async function bridgeTrackIsrc(meta, Matcher, fetchImpl, outerSignal) {
    if (meta.isrc && /^[A-Z0-9]{12}$/.test(meta.isrc)) {
      return { isrc: meta.isrc, title: meta.coreTitle || meta.title, artist: meta.artist, album: meta.album, durationSec: meta.durationSec };
    }
    const cacheKey = `${(meta.coreTitle || meta.title).toLowerCase()}|${(meta.artist || "").toLowerCase()}|${meta.durationSec || 0}`;
    const hit = isrcMemCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.val;

    const cleanQ = `${meta.coreTitle || meta.title} ${meta.artist || ""}`.trim();
    if (!cleanQ) return null;

    const [dzRes, itRes] = await Promise.all([
      resolveDeezerIsrc(cleanQ, meta, Matcher, fetchImpl, outerSignal, STAGE0_TIMEOUT_MS).catch(() => null),
      resolveItunesCanonical(cleanQ, meta, Matcher, fetchImpl, outerSignal, STAGE0_TIMEOUT_MS).catch(() => null),
    ]);

    let chosen = dzRes;
    // Romanization retry: if Deezer missed ISRC (e.g. Hindi "केसरिया"), retry with iTunes romanized title & credits
    if ((!chosen || !chosen.isrc) && itRes && itRes.title) {
      const itCoreTitle = String(itRes.title)
        .replace(/\s*\([^)]*(?:from|feat|ft\.|official|video|audio|lyrics?|remaster|version)[^)]*\)/gi, "")
        .replace(/\s*\[[^\]]*\]/g, "")
        .trim() || itRes.title;
      const itArtists = String(itRes.artist || "")
        .split(/,|&|\band\b|\bfeat\.?\b|\bft\.?\b/i)
        .map((s) => Matcher && typeof Matcher.fold === "function" ? Matcher.fold(s) : s.trim().toLowerCase())
        .filter(Boolean);
      const mergedArtists = Array.from(new Set([...(meta.artists || []), ...itArtists]));
      const romanQ = `${itCoreTitle} ${meta.artist || itArtists[0] || ""}`.trim();
      if (romanQ && romanQ.toLowerCase() !== cleanQ.toLowerCase()) {
        const dzRetry = await resolveDeezerIsrc(
          romanQ,
          meta,
          Matcher,
          fetchImpl,
          outerSignal,
          STAGE0_TIMEOUT_MS,
          { title: itCoreTitle, artists: mergedArtists }
        ).catch(() => null);
        if (dzRetry && dzRetry.isrc) chosen = dzRetry;
      }
    }
    const val = chosen || (itRes ? { isrc: "", title: itRes.title, artist: itRes.artist, album: itRes.album, durationSec: itRes.durationSec } : null);
    isrcMemCache.set(cacheKey, { at: Date.now(), val });
    return val;
  }

  // ── Shared Helpers & Validation ───────────────────────────────────────────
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

  function isAstMetaCompatible(candTitle, candArtist, candAlbum, candDurSec, ast, Matcher, meta, mvInfo) {
    if (!ast || !Array.isArray(ast.lines) || !ast.lines.length) return false;
    if (!Matcher || !meta) return true;
    if (candArtist && typeof Matcher.isArtistMatch === "function") {
      if (!Matcher.isArtistMatch(meta.artists || [meta.artist], candArtist, candTitle || "").matched) {
        return false;
      }
    }
    if (candTitle || candAlbum) {
      const candQuals = Matcher.extractVersionQualifiers(candTitle || "", candAlbum || "");
      if (!Matcher.areVersionQualifiersCompatible(meta.qualifiers || [], candQuals)) {
        return false;
      }
    }
    const candDurMs = (Number(candDurSec) || 0) * 1000;
    const lastLineStartMs = Number(ast.lines[ast.lines.length - 1].startMs) || 0;
    const mvPadMs = ((mvInfo && Number(mvInfo.nonMusicTotalSec)) || 0) * 1000;
    const isMvAllowedShorter = Boolean(meta.isMusicVideo || mvPadMs > 0);
    if (meta.durationMs > 30000) {
      if (candDurMs > 0) {
        const diff = Math.abs(candDurMs - meta.durationMs);
        const mvStudioTol = isMvAllowedShorter && candDurMs < meta.durationMs
          ? Math.max(12000, mvPadMs > 0 ? Math.min(180000, mvPadMs + 12000) : 90000)
          : 8000;
        if (diff > mvStudioTol) return false;
      }
      if (lastLineStartMs > meta.durationMs + 6000) return false;
      if (candDurMs <= 0 && meta.durationMs > 90000 && ast.lines.length >= 6 && lastLineStartMs > 0 && lastLineStartMs < meta.durationMs * 0.42 && !isMvAllowedShorter) {
        return false;
      }
    }
    return true;
  }

  function isLyricsPlusAstCompatible(data, ast, Matcher, meta, mvInfo = null) {
    const lpMeta = (data && data.metadata && typeof data.metadata === "object") ? data.metadata : {};
    const lpTitle = String(lpMeta.title || lpMeta.trackName || "").trim();
    const lpArtist = String(lpMeta.artist || lpMeta.artistName || "").trim();
    const lpAlbum = String(lpMeta.album || lpMeta.albumName || "").trim();
    const rawDur = lpMeta.totalDuration || lpMeta.durationMs || lpMeta.duration || (data && data.duration) || 0;
    const candDurSec = Matcher && typeof Matcher.parseDurationStringSec === "function"
      ? Matcher.parseDurationStringSec(rawDur)
      : Math.round(Number(rawDur) || 0);
    return isAstMetaCompatible(lpTitle, lpArtist, lpAlbum, candDurSec, ast, Matcher, meta, mvInfo);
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
        ttmlAst.matchedDurationSec = lpDurSec || ttmlAst.matchedDurationSec || 0;
        ttmlAst.artist = lpArtist;
        ttmlAst.sourceUrl = "https://lyricsplus.binimum.org";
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
          lines.push({ text: text || String(item.text || "").trim(), startMs: words[0].startMs, endMs: words[words.length - 1].endMs, isBackground, words });
          continue;
        }
      }

      const txt = String(item.text || "").trim();
      if (!txt) continue;
      lines.push({ text: txt, startMs: lineStartMs, endMs: lineDurMs > 0 ? lineStartMs + lineDurMs : lineStartMs + 3000, isBackground, words: null });
    }

    if (!lines.length) return null;
    lines.sort((a, b) => a.startMs - b.startMs);
    const resultAst = {
      mode: hasWords ? "WORD" : "LINE",
      timingTier: hasWords ? "SYLLABLE" : "LINE",
      exactWords: hasWords,
      lines,
      plainText: lines.map((l) => l.text).join("\n"),
      source: String(data.type || "lyricsplus"),
      sourceUrl: "https://lyricsplus.binimum.org",
      lrcOffsetMs: 0,
      mvIntroOffsetMs: resolveMvIntroOffsetMs({ lines }, lpDurSec, meta, mvInfo),
      matchedDurationSec: lpDurSec,
      artist: lpArtist,
      appliedOffset: true,
    };
    return isLyricsPlusAstCompatible(data, resultAst, Matcher, meta, mvInfo) ? resultAst : null;
  }

  function rankScore(ast) {
    if (!ast) return -1;
    if (ast.mode === "INSTRUMENTAL") return 400;
    if (ast.timingTier === "SYLLABLE" && ast.exactWords !== false) return 350;
    if (ast.mode === "WORD" && ast.exactWords !== false) return 300;
    if (ast.mode === "LINE") return 150;
    if (ast.mode === "PLAIN") return 50;
    return 0;
  }

  // ── Provider Runners ──────────────────────────────────────────────────────
  async function queryMuchiBackend(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache, apiBase } = deps;
    if (!meta.title || !isProviderHealthy(prov.id, Cache)) return null;
    if (!apiBase && ((typeof location !== "undefined" && location.protocol && !/^https?:/.test(location.protocol)) || (typeof location === "undefined" && fetchImpl === (typeof globalThis !== "undefined" ? globalThis.fetch : null)))) {
      return null;
    }
    const params = new URLSearchParams({ title: meta.title, artist: meta.artist || "" });
    if (meta.album) params.set("album", meta.album);
    if (meta.durationSec > 0) params.set("duration", String(meta.durationSec));
    if (meta.videoId) params.set("videoId", meta.videoId);
    if (bridge && bridge.isrc) params.set("isrc", bridge.isrc);
    const res = await fetchRawWithMeta(fetchImpl, `${apiBase}/api/lyrics?${params.toString()}`, { headers: { Accept: "application/json" } }, signal, prov.timeoutMs || BACKEND_TIMEOUT_MS);
    if (!res.ok) {
      recordProviderFailure(prov.id, res.status, res.retryAfter, Cache);
      return null;
    }
    recordProviderSuccess(prov.id, Cache);
    const backendData = res.json;
    if (!backendData) return null;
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
        if (bridge && bridge.isrc && !ast.isrc) ast.isrc = bridge.isrc;
        return ast;
      }
    }
    return null;
  }

  async function queryLrcRed(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!isProviderHealthy(prov.id, Cache)) return null;
    const base = String(prov.baseUrl || "https://lrc.red").replace(/\/+$/, "");
    let isrc = (bridge && bridge.isrc) || meta.isrc || "";
    let hitTitle = (bridge && bridge.title) || meta.coreTitle || meta.title;
    let hitArtist = (bridge && bridge.artist) || meta.artist;
    let hitDurSec = (bridge && bridge.durationSec) || meta.durationSec;

    if (!isrc) {
      const q = `${hitTitle} ${hitArtist || ""}`.trim();
      if (!q) return null;
      const sr = await fetchRawWithMeta(fetchImpl, `${base}/search.json?q=${encodeURIComponent(q)}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2200);
      if (!sr.ok) {
        recordProviderFailure(prov.id, sr.status, sr.retryAfter, Cache);
        return null;
      }
      const hits = (sr.json && (sr.json.hits || sr.json.results || (Array.isArray(sr.json) ? sr.json : []))) || [];
      if (!hits.length) return null;
      let picked = null;
      let bestSc = -1;
      for (const h of hits) {
        if (!h || !h.isrc) continue;
        const quals = Matcher.extractVersionQualifiers(h.title || "", h.album || "");
        if (!Matcher.areVersionQualifiersCompatible(meta.qualifiers || [], quals)) continue;
        const am = Matcher.isArtistMatch(meta.artists || [meta.artist], h.artist || "", h.title || "");
        if (meta.artists && meta.artists.length && h.artist && !am.matched) continue;
        const hDur = Number(h.duration) || 0;
        if (meta.durationSec > 30 && hDur > 0 && Math.abs(hDur - meta.durationSec) > (meta.isMusicVideo ? 90 : 8)) continue;
        const sc = (am.exact ? 50 : 20) + (meta.durationSec > 30 && hDur > 0 ? Math.max(0, 20 - Math.abs(hDur - meta.durationSec)) : 0);
        if (sc > bestSc) { bestSc = sc; picked = h; }
      }
      if (!picked || !picked.isrc) return null;
      isrc = String(picked.isrc).trim().toUpperCase();
      hitTitle = String(picked.title || hitTitle);
      hitArtist = String(picked.artist || hitArtist);
      hitDurSec = Math.round(Number(picked.duration) || hitDurSec || 0);
    }

    if (!/^[A-Z0-9]{12}$/.test(isrc)) return null;
    const tr = await fetchRawWithMeta(
      fetchImpl,
      `${base}/s/${encodeURIComponent(isrc)}.ttml`,
      { asText: true, headers: safeHeaders({ Accept: "application/ttml+xml,application/xml,text/plain" }) },
      signal,
      prov.timeoutMs || 2200
    );
    if (!tr.ok || !tr.text) {
      if (tr.status !== 404) recordProviderFailure(prov.id, tr.status, tr.retryAfter, Cache);
      return null;
    }
    recordProviderSuccess(prov.id, Cache);
    const ast = Parsers.parseTtmlLyrics(tr.text, { source: "lrc.red" });
    if (!ast) return null;
    if (!isAstMetaCompatible(hitTitle, hitArtist, "", hitDurSec || ast.matchedDurationSec, ast, Matcher, meta, mvInfo)) {
      return null;
    }
    ast.source = "lrc.red";
    ast.sourceUrl = `${base}/s/${encodeURIComponent(isrc)}`;
    ast.isrc = isrc;
    ast.artist = hitArtist || "";
    ast.matchedDurationSec = hitDurSec || ast.matchedDurationSec || 0;
    ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, ast.matchedDurationSec, meta, mvInfo);
    return ast;
  }

  async function queryUnison(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!isProviderHealthy(prov.id, Cache)) return null;
    const base = String(prov.baseUrl || "https://unison.betterlyrics.org").replace(/\/+$/, "");

    const parseEntry = (entry) => {
      if (!entry || typeof entry !== "object") return null;
      if (entry.variant && entry.variant !== "primary") return null;
      const body = String(entry.lyrics || "").trim();
      if (!body) return null;
      const ast = /<p\b/i.test(body)
        ? Parsers.parseTtmlLyrics(body, { source: "unison" })
        : Parsers.parseEnhancedLrc(body, { source: "unison" });
      if (!ast) return null;
      if (!isAstMetaCompatible(entry.song || "", entry.artist || "", entry.album || "", ast.matchedDurationSec || 0, ast, Matcher, meta, mvInfo)) {
        return null;
      }
      ast.source = "unison";
      ast.sourceUrl = entry.videoId ? `${base}/lyrics/${encodeURIComponent(entry.videoId)}` : base;
      ast.submitterName = entry.submitter && entry.submitter.displayName ? String(entry.submitter.displayName) : "";
      ast.artist = String(entry.artist || "");
      if (bridge && bridge.isrc) ast.isrc = bridge.isrc;
      ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, ast.matchedDurationSec || 0, meta, mvInfo);
      return ast;
    };

    if (meta.videoId && /^[A-Za-z0-9_-]{11}$/.test(meta.videoId)) {
      const rVid = await fetchRawWithMeta(fetchImpl, `${base}/lyrics?v=${encodeURIComponent(meta.videoId)}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2200);
      if (rVid.ok && rVid.json && rVid.json.data) {
        recordProviderSuccess(prov.id, Cache);
        const parsed = parseEntry(rVid.json.data);
        if (parsed && rankScore(parsed) >= 300) return parsed;
      } else if (rVid.status === 503) {
        // LOOKUP_PENDING -> skip gracefully without poisoning breaker
        return null;
      }
    }

    const qTitle = (bridge && bridge.title) || meta.coreTitle || meta.title;
    const qArtist = (bridge && bridge.artist) || meta.artist;
    if (!qTitle || !qArtist) return null;
    const sp = new URLSearchParams({ song: qTitle, artist: qArtist, limit: "4" });
    if (bridge && bridge.durationSec > 0) sp.set("duration", String(bridge.durationSec));
    else if (meta.durationSec > 0) sp.set("duration", String(meta.durationSec));
    const rSearch = await fetchRawWithMeta(fetchImpl, `${base}/lyrics/search?${sp.toString()}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2200);
    if (!rSearch.ok) {
      if (rSearch.status !== 404 && rSearch.status !== 503) recordProviderFailure(prov.id, rSearch.status, rSearch.retryAfter, Cache);
      return null;
    }
    recordProviderSuccess(prov.id, Cache);
    const list = (rSearch.json && Array.isArray(rSearch.json.data)) ? rSearch.json.data : [];
    let best = null;
    for (const item of list) {
      const ast = parseEntry(item);
      if (ast && (!best || rankScore(ast) > rankScore(best))) best = ast;
    }
    return best;
  }

  async function queryBetterLyricsCached(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!isProviderHealthy(prov.id, Cache)) return null;
    const qTitle = (bridge && bridge.title) || meta.coreTitle || meta.title;
    const qArtist = (bridge && bridge.artist) || meta.artist;
    if (!qTitle || !qArtist) return null;
    const p = new URLSearchParams({ s: qTitle, a: qArtist });
    const dur = (bridge && bridge.durationSec) || meta.durationSec;
    if (dur > 0) p.set("d", String(dur));
    if ((bridge && bridge.album) || meta.album) p.set("al", (bridge && bridge.album) || meta.album);

    const bases = [prov.baseUrl || "https://api.betterlyrics.org"].concat(Array.isArray(prov.mirrorUrls) ? prov.mirrorUrls : []);
    for (const base of bases) {
      const cleanBase = String(base || "").replace(/\/+$/, "");
      if (!cleanBase) continue;
      const res = await fetchRawWithMeta(fetchImpl, `${cleanBase}/getLyrics?${p.toString()}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2200);
      if (res.status === 401) {
        // Uncached track requires API key — silent instant miss, never trip breaker
        return null;
      }
      if (!res.ok) {
        if (res.status !== 404) recordProviderFailure(prov.id, res.status, res.retryAfter, Cache);
        continue;
      }
      recordProviderSuccess(prov.id, Cache);
      const ttml = res.json && typeof res.json.ttml === "string" ? res.json.ttml : "";
      if (!ttml) continue;
      const ast = Parsers.parseTtmlLyrics(ttml, { source: "betterlyrics" });
      if (!ast) continue;
      if (!isAstMetaCompatible(qTitle, qArtist, "", ast.matchedDurationSec || dur, ast, Matcher, meta, mvInfo)) {
        continue;
      }
      ast.source = "betterlyrics";
      ast.sourceUrl = "https://betterlyrics.org";
      ast.artist = qArtist;
      if (bridge && bridge.isrc) ast.isrc = bridge.isrc;
      ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, ast.matchedDurationSec || 0, meta, mvInfo);
      return ast;
    }
    return null;
  }

  async function queryLyricsPlusBinimum(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!meta.title || !meta.artist || !isProviderHealthy(prov.id, Cache)) return null;
    const isrc = (bridge && bridge.isrc) || meta.isrc || "";
    const base = String(prov.baseUrl || "https://lyricsplus.binimum.org").replace(/\/+$/, "");
    const musicDurSec = mvInfo && mvInfo.nonMusicTotalSec > 0 && meta.durationSec > mvInfo.nonMusicTotalSec + 30
      ? Math.round(meta.durationSec - mvInfo.nonMusicTotalSec)
      : ((bridge && bridge.durationSec) || meta.durationSec);
    const lpParams = new URLSearchParams({
      title: (bridge && bridge.title) || meta.coreTitle || meta.title,
      artist: (bridge && bridge.artist) || meta.artist,
      source: "apple,lyricsplus,musixmatch,spotify",
    });
    if ((bridge && bridge.album) || meta.album) lpParams.set("album", (bridge && bridge.album) || meta.album);
    if (musicDurSec > 0) lpParams.set("duration", String(musicDurSec));
    if (isrc) lpParams.set("isrc", isrc);

    const res = await fetchRawWithMeta(fetchImpl, `${base}/v2/lyrics/get?${lpParams.toString()}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2500);
    if (!res.ok) {
      if (res.status !== 404) recordProviderFailure(prov.id, res.status, res.retryAfter, Cache);
      return null;
    }
    recordProviderSuccess(prov.id, Cache);
    const ast = normalizeLyricsPlusPayload(res.json, Parsers, Matcher, meta, mvInfo);
    if (ast && isrc) ast.isrc = isrc;
    return ast;
  }

  // Browser + Node compatible KuGou KRC base64 XOR+zlib decoder
  function decodeB64(b64) {
    const clean = String(b64 || "").replace(/\s+/g, "");
    if (!clean) return new Uint8Array(0);
    if (typeof atob === "function") {
      const bin = atob(clean);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
      return out;
    }
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(clean, "base64"));
    return new Uint8Array(0);
  }

  async function decodeKugouKrc(b64) {
    const raw = decodeB64(b64);
    if (raw.length <= 4) return "";
    if (raw[0] !== 107 || raw[1] !== 114 || raw[2] !== 99 || raw[3] !== 49) return "";
    const payload = new Uint8Array(raw.length - 4);
    for (let i = 0; i < payload.length; i++) payload[i] = raw[i + 4] ^ KUGOU_KRC_XOR_KEY[i % KUGOU_KRC_XOR_KEY.length];
    if (typeof DecompressionStream === "function" && typeof Blob === "function" && typeof Response === "function") {
      const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream("deflate"));
      return await new Response(stream).text();
    }
    return "";
  }

  function parseKugouKrcClient(krcText, Parsers, fallbackArtist) {
    const raw = String(krcText || "").trim();
    if (!raw) return null;
    const offM = raw.match(/\[offset:\s*([+-]?\d+)\s*\]/i);
    const offsetMs = offM ? (Number(offM[1]) || 0) : 0;
    const lines = [];
    for (const rl of raw.split(/\r?\n/)) {
      const line = rl.trim().replace(/^(?:\[[a-zA-Z]+:[^\]]*\]\s*)+/, "").trim();
      const lm = line.match(/^\[(\d+),(\d+)\](.*)$/);
      if (!lm) continue;
      const lineStartMs = Math.max(0, Number(lm[1]) - offsetMs);
      const body = lm[3] || "";
      const tokenRe = /<(-?\d+),(\d+)(?:,-?\d+)?>([^<]*)/g;
      const matches = [...body.matchAll(tokenRe)];
      if (!matches.length) continue;
      const rawWords = [];
      for (const m of matches) {
        const ws = Math.max(0, lineStartMs + (Number(m[1]) || 0));
        const wd = Math.max(40, Number(m[2]) || 120);
        const txt = String(m[3] || "");
        if (!txt.trim()) {
          if (rawWords.length && txt.length) rawWords[rawWords.length - 1].text += " ";
          continue;
        }
        rawWords.push({ text: txt.replace(/^\s+/, ""), startMs: ws, endMs: ws + wd });
      }
      const words = Parsers ? Parsers.normalizeWordsWithTrailingSpaces(rawWords) : null;
      if (!words || !words.length) continue;
      const text = words.map((w) => w.text).join("").trim();
      if (!text || (lineStartMs < 15000 && /^(?:lyrics|composed|written|produced|作词|作曲|编曲|制作)\s*[:：]/i.test(text))) continue;
      lines.push({ text, startMs: words[0].startMs, endMs: words[words.length - 1].endMs, isBackground: false, words });
    }
    if (lines.length < 3) return null;
    return {
      mode: "WORD",
      timingTier: "WORD",
      exactWords: true,
      lines,
      plainText: lines.map((l) => l.text).join("\n"),
      source: "kugou-krc",
      sourceUrl: "https://www.kugou.com",
      artist: fallbackArtist || "",
      lrcOffsetMs: offsetMs,
      appliedOffset: true,
    };
  }

  async function queryKugouKrc(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!isProviderHealthy(prov.id, Cache)) return null;
    const kw = `${(bridge && bridge.title) || meta.coreTitle || meta.title} ${(bridge && bridge.artist) || meta.artist || ""}`.trim();
    if (!kw) return null;
    const sr = await fetchRawWithMeta(
      fetchImpl,
      `https://mobileservice.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(kw)}&page=1&pagesize=5`,
      { headers: safeHeaders() },
      signal,
      prov.timeoutMs || 3000
    );
    if (!sr.ok) {
      recordProviderFailure(prov.id, sr.status, sr.retryAfter, Cache);
      return null;
    }
    const list = (sr.json && sr.json.data && Array.isArray(sr.json.data.info)) ? sr.json.data.info : [];
    const targetDur = (bridge && bridge.durationSec) || meta.durationSec;
    const songHit = list.find((s) => {
      if (!s || !s.hash) return false;
      const quals = Matcher.extractVersionQualifiers(s.songname || "", s.album_name || "");
      if (!Matcher.areVersionQualifiersCompatible(meta.qualifiers || [], quals)) return false;
      const am = Matcher.isArtistMatch(meta.artists || [meta.artist], String(s.singername || "").replace(/[、/]/g, " "), s.songname || "");
      if (meta.artists && meta.artists.length && s.singername && !am.matched) return false;
      if (targetDur > 35 && s.duration > 0 && Math.abs(Number(s.duration) - targetDur) > 12) return false;
      return true;
    });
    if (!songHit) return null;
    const kr = await fetchRawWithMeta(
      fetchImpl,
      `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=${encodeURIComponent(`${songHit.singername || ""} - ${songHit.songname || ""}`)}&duration=${Math.round((Number(songHit.duration) || targetDur || 0) * 1000)}&hash=${encodeURIComponent(songHit.hash)}`,
      { headers: safeHeaders() },
      signal,
      2500
    );
    if (!kr.ok) return null;
    const cands = (kr.json && Array.isArray(kr.json.candidates)) ? kr.json.candidates.slice().sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0)) : [];
    if (!cands.length || !cands[0].id || !cands[0].accesskey) return null;
    const dl = await fetchRawWithMeta(
      fetchImpl,
      `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(cands[0].id)}&accesskey=${encodeURIComponent(cands[0].accesskey)}&fmt=krc&charset=utf8`,
      { headers: safeHeaders() },
      signal,
      2500
    );
    if (!dl.ok || !dl.json || !dl.json.content) return null;
    const decoded = await decodeKugouKrc(dl.json.content).catch(() => "");
    const ast = parseKugouKrcClient(decoded, Parsers, String(songHit.singername || ""));
    if (!ast) return null;
    recordProviderSuccess(prov.id, Cache);
    ast.matchedDurationSec = Math.round(Number(songHit.duration) || 0);
    ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, ast.matchedDurationSec, meta, mvInfo);
    return ast;
  }

  async function queryLrclibV2Lyricsfile(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!isProviderHealthy(prov.id, Cache) || !Parsers || typeof Parsers.parseLyricsfileYaml !== "function") return null;
    const qTitle = (bridge && bridge.title) || meta.coreTitle || meta.title;
    const qArtist = (bridge && bridge.artist) || meta.artist;
    const q = `${qTitle} ${qArtist || ""}`.trim();
    if (!q) return null;
    const base = String(prov.baseUrl || "https://lrclib.net").replace(/\/+$/, "");
    const sr = await fetchRawWithMeta(fetchImpl, `${base}/api/v2/search?q=${encodeURIComponent(q)}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 3000);
    if (!sr.ok) {
      if (sr.status !== 404) recordProviderFailure(prov.id, sr.status, sr.retryAfter, Cache);
      return null;
    }
    const rows = Array.isArray(sr.json) ? sr.json : [];
    const wordRows = rows.filter((r) => r && r.id && (r.hasWordSync === true || r.hasLyricsfile === true));
    if (!wordRows.length) return null;
    const picked = Matcher.pickBestCandidate(
      wordRows.map((r) => Object.assign({}, r, { hasWordTiming: r.hasWordSync === true })),
      meta,
      { allowShorterStudioInMv: Boolean(meta.isMusicVideo || (mvInfo && mvInfo.nonMusicTotalSec > 0)) }
    );
    if (!picked || !picked.id) return null;
    const gr = await fetchRawWithMeta(fetchImpl, `${base}/api/get/${encodeURIComponent(picked.id)}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2800);
    if (!gr.ok || !gr.json) return null;
    recordProviderSuccess(prov.id, Cache);
    if (typeof gr.json.lyricsfile === "string" && gr.json.lyricsfile.trim()) {
      const ast = Parsers.parseLyricsfileYaml(gr.json.lyricsfile, { source: "lrclib" });
      if (ast && ast.mode === "WORD") {
        ast.sourceUrl = `${base}`;
        ast.artist = String(gr.json.artistName || picked.artistName || "");
        ast.matchedDurationSec = Math.round(Number(gr.json.duration || picked.duration) || 0);
        ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, ast.matchedDurationSec, meta, mvInfo);
        return ast;
      }
    }
    if (gr.json.syncedLyrics) {
      const ast = Parsers.parseEnhancedLrc(gr.json.syncedLyrics, { source: "lrclib" });
      if (ast) {
        ast.sourceUrl = `${base}`;
        ast.artist = String(gr.json.artistName || picked.artistName || "");
        ast.matchedDurationSec = Math.round(Number(gr.json.duration || picked.duration) || 0);
        return ast;
      }
    }
    return null;
  }

  async function queryLrclibWaterfall(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!fetchImpl || !Parsers || !Matcher || !meta.title || !isProviderHealthy(prov.id, Cache)) return null;

    const mvPadMs = Math.max(0, Math.round(((mvInfo && Number(mvInfo.nonMusicTotalSec)) || 0) * 1000));
    const allowMvShorter = Boolean(meta.isMusicVideo || mvPadMs > 0);
    const base = String(prov.baseUrl || "https://lrclib.net").replace(/\/+$/, "");

    let plainCandidate = null;
    const inspectCandidate = (item) => {
      if (!item || typeof item !== "object") return null;
      if (meta.artists && meta.artists.length && item.artistName && typeof Matcher.isArtistMatch === "function") {
        if (!Matcher.isArtistMatch(meta.artists, item.artistName, item.trackName || "").matched) return null;
      }
      if (item.instrumental === true) {
        const candDurMs = Math.round((Number(item.duration) || 0) * 1000);
        if (meta.durationMs > 0 && candDurMs > 0 && !Matcher.isDurationWithinTolerance(candDurMs, meta.durationMs)) return null;
        return Parsers.normalizeAstFromLegacy({ instrumental: true, source: "lrclib", sourceUrl: base });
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
            ast.mvIntroOffsetMs = resolveMvIntroOffsetMs(ast, Math.round(candDurMs / 1000), meta, mvInfo);
            ast.matchedDurationSec = Math.round(candDurMs / 1000);
            ast.artist = String(item.artistName || "");
            ast.sourceUrl = base;
            return ast;
          }
        }
      }
      if (!plainCandidate && item.plainLyrics && String(item.plainLyrics).trim()) {
        const candQuals = Matcher.extractVersionQualifiers(item.trackName || "", item.albumName || "");
        if (Matcher.areVersionQualifiersCompatible(meta.qualifiers, candQuals)) {
          plainCandidate = Parsers.normalizeAstFromLegacy({ plainLyrics: item.plainLyrics, source: "lrclib", sourceUrl: base, artist: String(item.artistName || "") });
        }
      }
      return null;
    };

    const qTitle = (bridge && bridge.title) || meta.coreTitle || meta.title;
    const qArtist = (bridge && bridge.artist) || meta.artist;
    const qDur = (bridge && bridge.durationSec) || meta.durationSec;

    if (qArtist && qDur > 0) {
      const gp = new URLSearchParams({ track_name: qTitle, artist_name: qArtist, duration: String(qDur) });
      if ((bridge && bridge.album) || meta.album) gp.set("album_name", (bridge && bridge.album) || meta.album);
      const rGet = await fetchRawWithMeta(fetchImpl, `${base}/api/get?${gp.toString()}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2500);
      if (rGet.ok) {
        recordProviderSuccess(prov.id, Cache);
        const exactHit = inspectCandidate(rGet.json);
        if (exactHit) return exactHit;
      }
    }

    const sp = new URLSearchParams({ track_name: qTitle });
    if (qArtist) sp.set("artist_name", qArtist);
    const rSearch = await fetchRawWithMeta(fetchImpl, `${base}/api/search?${sp.toString()}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2500);
    if (!rSearch.ok) {
      if (rSearch.status !== 404) recordProviderFailure(prov.id, rSearch.status, rSearch.retryAfter, Cache);
      return plainCandidate;
    }
    recordProviderSuccess(prov.id, Cache);
    if (Array.isArray(rSearch.json) && rSearch.json.length) {
      const picked = Matcher.pickBestCandidate(rSearch.json, meta, { allowShorterStudioInMv: allowMvShorter });
      if (picked) {
        const parsedPick = inspectCandidate(picked);
        if (parsedPick) return parsedPick;
      }
    }
    return plainCandidate;
  }

  async function queryBinimumLine(meta, deps, signal, mvInfo, bridge, prov) {
    const { fetchImpl, Parsers, Matcher, Cache } = deps;
    if (!isProviderHealthy(prov.id, Cache)) return null;
    const qTitle = (bridge && bridge.title) || meta.coreTitle || meta.title;
    const qArtist = (bridge && bridge.artist) || meta.artist;
    if (!qTitle || !qArtist) return null;
    const p = new URLSearchParams({ track: qTitle, artist: qArtist });
    if ((bridge && bridge.durationSec) || meta.durationSec) p.set("duration", String((bridge && bridge.durationSec) || meta.durationSec));
    const base = String(prov.baseUrl || "https://lyrics-api.binimum.org").replace(/\/+$/, "");
    const sr = await fetchRawWithMeta(fetchImpl, `${base}/?${p.toString()}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2200);
    if (!sr.ok) {
      if (sr.status !== 404) recordProviderFailure(prov.id, sr.status, sr.retryAfter, Cache);
      return null;
    }
    const rows = (sr.json && Array.isArray(sr.json.results)) ? sr.json.results : [];
    const pick = rows.find((r) => r && r.lyricsUrl && r.timingType === "word") || rows.find((r) => r && r.lyricsUrl);
    if (!pick || !pick.lyricsUrl) return null;
    const tr = await fetchRawWithMeta(fetchImpl, pick.lyricsUrl, { asText: true, headers: safeHeaders({ Accept: "application/ttml+xml,text/plain" }) }, signal, 2200);
    if (!tr.ok || !tr.text) return null;
    recordProviderSuccess(prov.id, Cache);
    const ast = /<p\b/i.test(tr.text) ? Parsers.parseTtmlLyrics(tr.text, { source: "binimum" }) : Parsers.parseEnhancedLrc(tr.text, { source: "binimum" });
    if (ast && isAstMetaCompatible(pick.track || qTitle, pick.artist || qArtist, "", Number(pick.duration) || 0, ast, Matcher, meta, mvInfo)) {
      ast.source = "binimum";
      ast.sourceUrl = base;
      return ast;
    }
    return null;
  }

  async function queryLyricsOvh(meta, deps, signal, bridge, prov) {
    const { fetchImpl, Parsers, Cache } = deps;
    if (!isProviderHealthy(prov.id, Cache)) return null;
    const qTitle = (bridge && bridge.title) || meta.coreTitle || meta.title;
    const qArtist = (bridge && bridge.artist) || meta.artist;
    if (!qTitle || !qArtist) return null;
    const base = String(prov.baseUrl || "https://api.lyrics.ovh").replace(/\/+$/, "");
    const res = await fetchRawWithMeta(fetchImpl, `${base}/v1/${encodeURIComponent(qArtist)}/${encodeURIComponent(qTitle)}`, { headers: safeHeaders() }, signal, prov.timeoutMs || 2200);
    if (!res.ok || !res.json || typeof res.json.lyrics !== "string") return null;
    const cleaned = res.json.lyrics.replace(/^Paroles de la chanson .*?\r?\n/i, "").trim();
    if (!cleaned) return null;
    recordProviderSuccess(prov.id, Cache);
    return Parsers.normalizeAstFromLegacy({ plainLyrics: cleaned, source: "lyrics.ovh", sourceUrl: base, artist: qArtist });
  }

  function runProvider(prov, meta, deps, signal, mvInfo, bridge) {
    switch (prov.id) {
      case "muchi-api": return queryMuchiBackend(meta, deps, signal, mvInfo, bridge, prov);
      case "lrcred": return queryLrcRed(meta, deps, signal, mvInfo, bridge, prov);
      case "unison": return queryUnison(meta, deps, signal, mvInfo, bridge, prov);
      case "betterlyrics": return queryBetterLyricsCached(meta, deps, signal, mvInfo, bridge, prov);
      case "lyricsplus": return queryLyricsPlusBinimum(meta, deps, signal, mvInfo, bridge, prov);
      case "kugou": return queryKugouKrc(meta, deps, signal, mvInfo, bridge, prov);
      case "lrclib-v2": return queryLrclibV2Lyricsfile(meta, deps, signal, mvInfo, bridge, prov);
      case "lrclib": return queryLrclibWaterfall(meta, deps, signal, mvInfo, bridge, prov);
      case "binimum": return queryBinimumLine(meta, deps, signal, mvInfo, bridge, prov);
      case "lyricsovh": return queryLyricsOvh(meta, deps, signal, bridge, prov);
      default: return Promise.resolve(null);
    }
  }

  /**
   * Race a stage's enabled providers in parallel under a strict budget.
   * Resolves immediately on the first genuine WORD/SYLLABLE/INSTRUMENTAL hit,
   * otherwise waits for remaining tasks up to `budgetMs` and returns the highest-ranked fallback.
   */
  async function raceStage(providers, meta, deps, outerSignal, mvInfo, bridge, budgetMs) {
    if (!providers.length) return null;
    const stageCtrl = createTimeoutSignal(outerSignal, budgetMs);
    let best = null;
    let settled = false;

    try {
      return await new Promise((resolve) => {
        let remaining = providers.length;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        const timer = setTimeout(() => finish(best), budgetMs);

        for (const prov of providers) {
          Promise.resolve()
            .then(() => runProvider(prov, meta, deps, stageCtrl.signal, mvInfo, bridge))
            .then((ast) => {
              if (settled || !ast) return;
              if (rankScore(ast) > rankScore(best)) best = ast;
              if (rankScore(ast) >= 300) {
                clearTimeout(timer);
                finish(best);
              }
            })
            .catch(() => {})
            .finally(() => {
              remaining--;
              if (remaining === 0) {
                clearTimeout(timer);
                finish(best);
              }
            });
        }
      });
    } finally {
      stageCtrl.cleanup();
    }
  }

  function finalizeAst(ast, Types, track, Cache, checkedAt) {
    const finalized = Types.createTrackLyrics(Object.assign({}, ast, {
      upgradedCheckedAt: checkedAt || Date.now(),
      engineVer: Types.ENGINE_VER || 4,
    }));
    if (Cache) Cache.setCachedTrackLyrics(track, finalized);
    return finalized;
  }

  /**
   * Fetch TrackLyrics AST through the 6-pillar self-healing parallel cascade:
   * Stage 0 (ISRC + SponsorBlock parallel) -> Stage 1 (Fast WORD/SYLLABLE race) ->
   * Stage 2 (KuGou KRC + LRCLIB v2 Lyricsfile) -> Stage 3 (LRCLIB v1 / Binimum / lyrics.ovh).
   */
  async function fetchTrackLyricsWaterfall(track, opts = {}) {
    const deps = getDeps(opts);
    const { fetchImpl, Parsers, Matcher, Cache, Types } = deps;
    if (!track || !Parsers || !Matcher || !Types) return null;

    const signal = opts.signal;
    if (signal && signal.aborted) return null;

    // Lazy background remote config refresh (never blocks startup or playback)
    if (fetchImpl && !opts.skipRemoteConfig) {
      refreshRemoteLyricsConfigAsync(deps.apiBase, fetchImpl, Cache);
    }

    let cachedFallback = null;
    if (!opts.skipCache && Cache) {
      const cached = Cache.getCachedTrackLyrics(track);
      if (cached && cached.mode) {
        const needsUpgrade = typeof Cache.shouldAttemptWordUpgrade === "function"
          ? Cache.shouldAttemptWordUpgrade(cached)
          : (cached.mode !== "WORD" && cached.mode !== "INSTRUMENTAL");
        if (!needsUpgrade || opts.offlineOnly) {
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
      const registry = getEffectiveRegistry(Cache).filter((p) => p.enabled !== false);
      const stage1 = registry.filter((p) => p.stage === 1);
      const stage2 = registry.filter((p) => p.stage === 2);
      const stage3 = registry.filter((p) => p.stage === 3);

      // Run SponsorBlock + Stage 0 ISRC bridge strictly in parallel
      const mvPromise = meta.videoId && (meta.isMusicVideo || meta.durationSec > 0)
        ? querySponsorBlockMvInfo(meta.videoId, meta.durationSec, fetchImpl, signal).catch(() => ({ mvIntroOffsetMs: 0, nonMusicTotalSec: 0 }))
        : Promise.resolve({ mvIntroOffsetMs: 0, nonMusicTotalSec: 0 });
      const bridgePromise = bridgeTrackIsrc(meta, Matcher, fetchImpl, signal).catch(() => null);

      const [mvInfo, bridge] = await Promise.all([mvPromise, bridgePromise]);
      if (signal && signal.aborted) return null;

      let bestFallback = cachedFallback;

      // Stage 1: Fast genuine WORD/SYLLABLE race
      const s1Hit = await raceStage(stage1, meta, deps, signal, mvInfo, bridge, STAGE1_BUDGET_MS);
      if (signal && signal.aborted) return null;
      if (s1Hit && rankScore(s1Hit) >= 300) {
        return finalizeAst(s1Hit, Types, track, Cache, Date.now());
      }
      if (s1Hit && rankScore(s1Hit) > rankScore(bestFallback)) bestFallback = s1Hit;

      // Stage 2: Secondary genuine WORD/SYLLABLE (KuGou KRC + LRCLIB v2 Lyricsfile)
      const s2Hit = await raceStage(stage2, meta, deps, signal, mvInfo, bridge, STAGE2_BUDGET_MS);
      if (signal && signal.aborted) return null;
      if (s2Hit && rankScore(s2Hit) >= 300) {
        return finalizeAst(s2Hit, Types, track, Cache, Date.now());
      }
      if (s2Hit && rankScore(s2Hit) > rankScore(bestFallback)) bestFallback = s2Hit;

      // Stage 3: Line / Plain fallback (never poisons cache — re-checks WORD after cooldown)
      const s3Hit = await raceStage(stage3, meta, deps, signal, mvInfo, bridge, STAGE3_BUDGET_MS);
      if (signal && signal.aborted) return null;
      if (s3Hit && rankScore(s3Hit) >= 300) {
        return finalizeAst(s3Hit, Types, track, Cache, Date.now());
      }
      if (s3Hit && rankScore(s3Hit) > rankScore(bestFallback)) bestFallback = s3Hit;

      if (bestFallback) {
        return finalizeAst(bestFallback, Types, track, Cache, Date.now());
      }
    } catch (err) {
      if (err && err.name === "AbortError") return null;
      if (cachedFallback) return Types.createTrackLyrics(cachedFallback);
    }

    return cachedFallback ? Types.createTrackLyrics(cachedFallback) : null;
  }

  const api = {
    MUCHI_USER_AGENT,
    PROVIDER_TIMEOUT_MS,
    BACKEND_TIMEOUT_MS,
    BACKEND_DURATION_TOLERANCE_MS,
    DEFAULT_PROVIDER_REGISTRY,
    applyRemoteConfig,
    getEffectiveRegistry,
    getCircuitBreakerState,
    resetCircuitBreaker,
    recordProviderFailure,
    recordProviderSuccess,
    isProviderHealthy,
    normalizeLyricsPlusPayload,
    bridgeTrackIsrc,
    fetchTrackLyricsWaterfall,
  };

  root.MuchiLyricsProviders = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
