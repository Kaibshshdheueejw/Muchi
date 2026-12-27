// MUCHI — external providers, ported VERBATIM from server.js
// (youtubeMusicSearch/youtubeWebSearch/pipedSearch/searchYouTube lines
// 720–884, itunes 905–963, playlist browse 963–1037, audius 1037–1060 +
// 1189–1209, radio 1060–1189, lyrics 1209–1262, resolveShelfPlaylist
// 1380–1393). Response shapes are unchanged.

import { fetchJSON, cached, codecMatch, tidyTitle, tidyArtist, isEnglishTrack, normalizeIsrc } from "./util.js";
import { walkCollect, walkCatalog, isSongRow } from "./parse.js";
import { regionCode, YT_SONGS_PARAMS, RADIO_HOSTS, pickPlaylistHit } from "./data.js";
import { APP_NAME, APP_VERSION } from "./config.js";

export function normalizeQualityTier(raw) {
  const q = String(raw || "").trim().toLowerCase();
  if (!q || q === "auto") return "auto";
  if (q === "lossless" || q === "flac" || q === "wav" || q === "alac" || q === "hires" || q === "hi_res") return "lossless";
  if (q === "high" || q === "high_m4a" || q === "m4a" || q === "aac" || q === "256k") return "high_m4a";
  if (q === "standard" || q === "mp3" || q === "mp3_320" || q === "320k") return "standard";
  if (q === "data_saver" || q === "saver" || q === "low" || q === "opus" || q === "opus_160" || q === "160k") return "data_saver";
  return "auto";
}

function searchWalkOpts(extra, musicOnly) {
  return {
    musicOnly: musicOnly && !extra.loose,
    limit: extra.limit || 40,
    loose: !!extra.loose,
  };
}

export async function youtubeMusicSearch(query, gl, timeoutMs = 6500, extra = {}) {
  const payload = {
    context: { client: { clientName: "WEB_REMIX", clientVersion: "1.20240814.01.00", hl: "en", gl: regionCode(gl) } },
    query,
  };
  if (extra.params) payload.params = extra.params;
  const data = await fetchJSON("https://music.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://music.youtube.com",
      Referer: "https://music.youtube.com/",
    },
    body: JSON.stringify(payload),
  }, timeoutMs);
  const out = [];
  walkCollect(data, out, new Set(), new Set(), searchWalkOpts(extra, true));
  for (const r of out) {
    if (r && typeof r === "object") r._fromMusic = true;
  }
  const bag = { artists: [], playlists: [], seenPl: new Set(), seenArt: new Set() };
  walkCatalog(data, bag);
  return { tracks: out, artists: bag.artists, playlists: bag.playlists };
}

export async function youtubeWebSearch(query, gl, timeoutMs = 6500, extra = {}) {
  const body = JSON.stringify({
    context: { client: { clientName: "WEB", clientVersion: "2.20240815.00.00", hl: "en", gl: regionCode(gl) } },
    query,
  });
  const data = await fetchJSON("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://www.youtube.com",
      Referer: "https://www.youtube.com/",
    },
    body,
  }, timeoutMs);
  const out = [];
  walkCollect(data, out, new Set(), new Set(), searchWalkOpts(extra, false));
  for (const r of out) {
    if (r && typeof r === "object") r._fromWeb = true;
  }
  const bag = { artists: [], playlists: [], seenPl: new Set(), seenArt: new Set() };
  walkCatalog(data, bag);
  return { tracks: out, artists: bag.artists, playlists: bag.playlists };
}

export async function youtubeAndroidSearch(query, gl, timeoutMs = 3000, extra = {}) {
  const body = JSON.stringify({
    context: {
      client: {
        clientName: "ANDROID_VR",
        clientVersion: "1.61.48",
        androidSdkVersion: 32,
        osName: "Android",
        osVersion: "12L",
        deviceMake: "Oculus",
        deviceModel: "Quest 3",
        hl: "en",
        gl: regionCode(gl),
      },
    },
    query,
  });
  const data = await fetchJSON("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
      "X-YouTube-Client-Name": "28",
      "X-YouTube-Client-Version": "1.61.48",
    },
    body,
  }, timeoutMs);
  const out = [];
  walkCollect(data, out, new Set(), new Set(), searchWalkOpts(extra, false));
  for (const r of out) {
    if (r && typeof r === "object") r._fromWeb = true;
  }
  const bag = { artists: [], playlists: [], seenPl: new Set(), seenArt: new Set() };
  walkCatalog(data, bag);
  return { tracks: out, artists: bag.artists, playlists: bag.playlists };
}

const PIPED_SEARCH_BASES = [
  "https://api.piped.private.coffee",
  "https://pipedapi.ducks.party",
];

function mapPipedSearchItems(data) {
  const items = (data && (data.items || data)) || [];
  if (!Array.isArray(items)) return [];
  return items
    .filter((it) => it && (it.type === "stream" || it.url))
    .map((it) => {
      const rawUrl = String(it.url || "");
      const videoId = (rawUrl.split("v=")[1] || rawUrl.replace("/watch?v=", "")).split("&")[0].trim();
      if (!videoId || videoId.startsWith("/")) return null;
      const rawArt = String(it.thumbnail || "");
      const artwork = rawArt
        ? rawArt.replace(/^https?:\/\/[^/]+\/vi\//i, "https://i.ytimg.com/vi/").split("?")[0]
        : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      return {
        id: `yt:${videoId}`,
        source: "youtube",
        videoId,
        title: it.title || "YouTube",
        artist: String(it.uploaderName || it.uploader || "YouTube").replace(/\s*-\s*Topic$/i, "").trim() || "YouTube",
        album: "",
        duration: Number(it.duration) || 0,
        artwork: artwork || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      };
    })
    .filter(Boolean);
}

export async function pipedSearch(query, timeoutMs = 3200) {
  const enc = encodeURIComponent(query);
  const urls = [];
  for (const base of PIPED_SEARCH_BASES) {
    urls.push(`${base}/search?q=${enc}&filter=music_songs`);
    urls.push(`${base}/search?q=${enc}&filter=all`);
  }
  const probe = async (u) => {
    const data = await fetchJSON(u, {}, timeoutMs);
    const mapped = mapPipedSearchItems(data);
    if (!mapped.length) throw new Error("empty piped search");
    return mapped;
  };
  try {
    return await Promise.any(urls.map(probe));
  } catch {
    return [];
  }
}

/**
 * searchYouTube(query, gl, fast) — multi-source YouTube search with scoring.
 * IMPORTANT: the returned ARRAY carries `.artists` and `.playlists` as own
 * properties (server.js does the same — callers read them directly).
 */
export async function searchYouTube(query, gl, fast) {
  const seen = new Set();
  const out = [];
  const artists = [];
  const playlists = [];
  const seenArt = new Set();
  const seenPl = new Set();
  const add = (bundle) => {
    const rows = Array.isArray(bundle) ? bundle : (bundle && bundle.tracks) || [];
    for (const r of rows || []) {
      if (r && r.videoId && !seen.has(r.videoId)) {
        seen.add(r.videoId);
        out.push(r);
      }
    }
    for (const a of (bundle && bundle.artists) || []) {
      const k = String(a.name || "").toLowerCase();
      if (k && !seenArt.has(k)) {
        seenArt.add(k);
        artists.push(a);
      }
    }
    for (const p of (bundle && bundle.playlists) || []) {
      if (p.playlistId && !seenPl.has(p.playlistId)) {
        seenPl.add(p.playlistId);
        playlists.push(p);
      }
    }
  };
  const countValidSongs = () => out.filter(isSongRow).length;
  const errors = [];
  const extra = { limit: fast ? 24 : 60, musicOnly: true, loose: false };
  if (fast) {
    const fastJobs = [
      youtubeMusicSearch(query, gl, 2600, { ...extra, params: YT_SONGS_PARAMS }),
      youtubeMusicSearch(query, gl, 2600, { limit: 16, musicOnly: true, loose: false }),
      youtubeWebSearch(query, gl, 2600, { limit: 24, musicOnly: true, loose: false }),
    ];
    const settled = await Promise.allSettled(fastJobs);
    for (const s of settled) {
      if (s.status === "fulfilled") add(s.value);
      else errors.push(String(s.reason && s.reason.message ? s.reason.message : s.reason));
    }
  } else {
    const jobs = [
      youtubeMusicSearch(query, gl, 3200, { ...extra, params: YT_SONGS_PARAMS }),
      youtubeMusicSearch(query, gl, 2800, { limit: 24, musicOnly: true, loose: false }),
      youtubeWebSearch(query, gl, 3000, { limit: 35, musicOnly: true, loose: false }),
    ];
    const settled = await Promise.allSettled(jobs);
    for (const s of settled) {
      if (s.status === "fulfilled") add(s.value);
      else errors.push(String(s.reason && s.reason.message ? s.reason.message : s.reason));
    }
  }
  // If we have no valid songs or very few, try fallback query + ANDROID_VR + Piped search
  if (countValidSongs() < 5 && !fast) {
    const hasOfficial = /\bofficial\s+audio\b/i.test(query);
    const fallbackQ = hasOfficial
      ? query.replace(/\b(?:official\s+audio|official\s+video|official)\b/gi, "").replace(/\s*[\[(][^)\]]*[)\]]/g, "").replace(/\s+/g, " ").trim()
      : `${query} official audio`;
    const fbSettled = await Promise.allSettled([
      youtubeWebSearch(fallbackQ || query, gl, 2500, { limit: 25, musicOnly: false, loose: true }),
      youtubeAndroidSearch(query, gl, 2500, { limit: 25, musicOnly: false, loose: true }),
    ]);
    for (const s of fbSettled) {
      if (s.status === "fulfilled") add(s.value);
      else errors.push(String(s.reason && s.reason.message ? s.reason.message : s.reason));
    }
  }
  if (countValidSongs() === 0) {
    const rescueSettled = await Promise.allSettled([
      youtubeAndroidSearch(query, gl, fast ? 1800 : 2500, { limit: 24, musicOnly: false, loose: true }),
      pipedSearch(query, fast ? 2000 : 3000),
    ]);
    for (const s of rescueSettled) {
      if (s.status === "fulfilled") add(s.value);
      else errors.push(String(s.reason && s.reason.message ? s.reason.message : s.reason));
    }
  }
  if (!out.length) throw new Error(errors.join(" | ") || "YouTube search failed");
  const qn = String(query || "").toLowerCase().trim();
  const cleanQnRaw = qn
    .replace(/\b(?:official\s+audio|official\s+video|official\s+music\s+video|official|audio|video|lyrics?)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim() || qn;
  const cleanQn = cleanQnRaw
    .replace(/[^a-z0-9\u00C0-\u024F\u0400-\u04FF\u0900-\u097F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim() || cleanQnRaw;
  const rawWords = cleanQn.split(/\s+/).filter((w) => w.length >= 1 && !/^(feat|ft|with|and|the)$/.test(w));
  const multiWords = rawWords.filter((w) => w.length >= 2);
  const words = multiWords.length ? multiWords : rawWords;
  const wantCover = /\b(cover|karaoke|instrumental|tribute|remix|bootleg|flip|mashup|sped\s*up|slowed|reverb|nightcore|live|lofi|lo-fi)\b/i.test(qn);
  const cjkRuns = cleanQn.match(/[\u3040-\u30ff\u3400-\u9fff]{2,}/g) || [];
  const cjkBigrams = [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      cjkBigrams.push(run.slice(i, i + 2));
    }
  }
  const origIdx = new Map(out.map((t, i) => [t, i]));
  const normSearchText = (str) => String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u00C0-\u024F\u0400-\u04FF\u0900-\u097F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const score = (t) => {
    const titleRaw = String(t.title || "").toLowerCase();
    const artistRaw = String(t.artist || "").toLowerCase();
    const title = normSearchText(titleRaw);
    const artist = normSearchText(artistRaw);
    const strippedTitle = normSearchText(
      titleRaw
        .replace(/\s*[\[(][^)\]]*[)\]]/g, " ")
        .replace(/\b(?:feat\.?|ft\.?|featuring|with|official|audio|video|lyrics?)\b.*$/i, " ")
    );
    if (!cleanQn) return 0;
    let s = Math.max(0, 24 - (origIdx.get(t) || 0));
    if (title === cleanQn || strippedTitle === cleanQn) s += 160;
    else if (`${title} ${artist}` === cleanQn || `${strippedTitle} ${artist}` === cleanQn) s += 180;
    else if (`${title} ${artist}`.includes(cleanQn)) s += 110;
    const titleWordSet = new Set(title.split(/\s+/).filter(Boolean));
    const artistWordSet = new Set(artist.split(/\s+/).filter(Boolean));
    let titleMatches = 0;
    let artistMatches = 0;
    for (const w of words) {
      const inTitle = w.length <= 3
        ? titleWordSet.has(w)
        : (titleWordSet.has(w) || new RegExp(`(?:^|\\s)${escRe(w)}(?:$|\\s)`).test(title) || title.includes(w));
      const inArtist = w.length <= 3
        ? artistWordSet.has(w)
        : (artistWordSet.has(w) || new RegExp(`(?:^|\\s)${escRe(w)}(?:$|\\s)`).test(artist) || artist.includes(w));
      if (inTitle) {
        s += 22;
        titleMatches++;
      }
      if (inArtist) {
        s += 18;
        artistMatches++;
      }
    }
    if (titleMatches > 0 && artistMatches > 0) {
      s += 45; // Both song title and artist channel match the query
      if (t._fromWeb) s += 12; // Prefer WEB official audio/video IDs playable by both Web IFrame and Native ANDROID_VR
    } else if (titleMatches === 0 && words.length >= 2 && title !== cleanQn) {
      s -= 160; // Different song from same artist or unrelated title
    } else if (artistMatches === 0 && words.length >= 2 && titleMatches < words.length && title !== cleanQn) {
      s -= 140; // Unrelated artist / cover / re-upload that does not match the queried artist words
    }
    if (!wantCover && /\b(remix|bootleg|flip|mashup|cover|karaoke|instrumental|tribute|8d|sped\s*up|slowed|reverb|nightcore|parody|reaction|lullaby|8-bit|bardcore|medieval|symphony|orchestra|lofi|lo-fi|chill\s+fruits)\b/i.test(`${titleRaw} ${artistRaw}`)) {
      s -= 120;
    }
    for (const bg of cjkBigrams) {
      if (titleRaw.includes(bg)) s += 14;
      if (artistRaw.includes(bg)) s += 14;
    }
    return s;
  };
  out.sort((a, b) => score(b) - score(a));
  const tracks = out.slice(0, fast ? 24 : 100);
  tracks.artists = artists.slice(0, 24);
  tracks.playlists = playlists.slice(0, 24);
  return tracks;
}

// Finds the "load more" token inside a playlist browse response.
function findPlaylistToken(node) {
  const cont = (n) => {
    if (!n || typeof n !== "object") return null;
    if (n.continuationItemRenderer && n.continuationItemRenderer.continuationEndpoint) {
      const cmd = n.continuationItemRenderer.continuationEndpoint.continuationCommand;
      if (cmd && cmd.token) return cmd.token;
    }
    if (n.continuationCommand && n.continuationCommand.token) return n.continuationCommand.token;
    for (const v of Object.values(n)) {
      const t = cont(v);
      if (t) return t;
    }
    return null;
  };
  if (!node || typeof node !== "object") return null;
  if (node.playlistVideoListRenderer) {
    const t = cont(node.playlistVideoListRenderer);
    if (t) return t;
  }
  return cont(node);
}

export async function youtubePlaylistTracks(playlistId) {
  const id = String(playlistId || "").replace(/^VL/, "");
  if (!id) return [];
  async function browse(clientName, clientVersion, origin) {
    const headers = {
      "Content-Type": "application/json",
      Origin: origin,
      Referer: `${origin}/`,
    };
    const context = { client: { clientName, clientVersion, hl: "en" } };
    const out = [];
    const seen = new Set();
    let token = null;
    let guard = 0;
    const page = async (body) => {
      const data = await fetchJSON(`${origin}/youtubei/v1/browse?prettyPrint=false`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const batch = [];
      walkCollect(data, batch, seen, new Set(), { limit: 120, loose: true });
      for (const t of batch) out.push(t);
      token = findPlaylistToken(data);
    };
    await page({ context, browseId: `VL${id}` });
    while (token && out.length < 300 && guard < 4) {
      guard++;
      const t = token;
      token = null;
      try {
        await page({ context, continuation: t });
      } catch {
        break;
      }
    }
    return out;
  }
  try {
    const web = await browse("WEB", "2.20240815.00.00", "https://www.youtube.com");
    if (web.length) return web.slice(0, 300);
  } catch {}
  try {
    const remix = await browse("WEB_REMIX", "1.20240814.01.00", "https://music.youtube.com");
    return remix.slice(0, 300);
  } catch {
    return [];
  }
}

// ── YouTube → direct audio stream (background/native playback) ──────────
// Resolves a YouTube videoId to a direct audio stream URL so the song can be
// handed to the native foreground media service (background play + OS media
// notification) instead of the WebView iframe player. Tries several Piped
// instances (search only uses api.piped.private.coffee; stream endpoints are
// instance-volatile, so we try a rotated list). Returns null on any failure —
// callers fall back to the iframe player, so a Piped outage never breaks play.
// The stream endpoints are instance-volatile, so we fan out to ALL of them in
// PARALLEL and take the first that returns a usable stream. Calling them one
// at a time (each 9 s) meant a single slow/dead instance could stall the whole
// request for ~36 s — which made an iTunes tap feel like it "took so long" and
// could time out the native handoff entirely. Parallel + short timeouts means
// /api/yt/stream answers in ~2 s if any instance is up.
const PIPED_STREAM_INSTANCES = [
  "https://api.piped.private.coffee",
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://pipedapi.leptons.xyz",
  "https://pipedapi.reallyaweso.me",
  "https://pipedapi.ducks.party",
];
const PIPED_API_TIMEOUT = 3500;

export function pickPipedStream(data, qualityTier = "auto") {
  const streams = (data && data.audioStreams) || [];
  if (!streams.length) return null;
  const tier = normalizeQualityTier(qualityTier);
  const byType = (re) => streams
    .filter((s) => s && s.url && re.test(String(s.mimeType || "") + " " + String(s.format || "")))
    .sort((a, b) => streamQualityScore(b) - streamQualityScore(a));
  const flac = byType(/flac|lossless|alac|wav/i);
  const m4a = byType(/mp4|m4a|mpeg|aac/i);
  const opus = byType(/opus|webm|ogg|vorbis/i);
  const m4aTop = m4a[0] || null;
  const opusTop = opus[0] || null;
  let best = null;
  if (tier === "lossless" && flac[0]) {
    best = flac[0];
  } else if (tier === "data_saver") {
    const opusSaver = [...opus].sort((a, b) => streamQualityScore(a) - streamQualityScore(b)).find((s) => streamQualityScore(s) >= 64000) || opus[opus.length - 1] || opusTop;
    const m4aSaver = [...m4a].sort((a, b) => streamQualityScore(a) - streamQualityScore(b)).find((s) => streamQualityScore(s) >= 64000) || m4a[m4a.length - 1] || m4aTop;
    best = opusSaver || m4aSaver || streams.find((s) => s && s.url);
  } else if (tier === "standard") {
    const opusStd = [...opus].sort((a, b) => streamQualityScore(b) - streamQualityScore(a)).find((s) => streamQualityScore(s) >= 112000 && streamQualityScore(s) <= 176000)
      || [...opus].sort((a, b) => Math.abs(streamQualityScore(a) - 144000) - Math.abs(streamQualityScore(b) - 144000))[0];
    const m4aStd = [...m4a].sort((a, b) => streamQualityScore(b) - streamQualityScore(a)).find((s) => streamQualityScore(s) >= 112000 && streamQualityScore(s) <= 176000)
      || [...m4a].sort((a, b) => Math.abs(streamQualityScore(a) - 144000) - Math.abs(streamQualityScore(b) - 144000))[0];
    best = (m4aStd && streamQualityScore(m4aStd) >= 112000 ? m4aStd : (opusStd || m4aStd)) || opusTop || m4aTop || streams.find((s) => s && s.url);
  } else if (tier === "high_m4a") {
    best = m4aTop || opusTop || streams.find((s) => s && s.url);
  } else {
    const useM4a = m4aTop && (!opusTop || (streamQualityScore(m4aTop) >= 115000 && streamQualityScore(m4aTop) >= streamQualityScore(opusTop) * 0.75));
    best = (tier === "lossless" && flac[0]) || (useM4a ? m4aTop : (opusTop || m4aTop)) || streams.find((s) => s && s.url);
  }
  if (!best || !best.url) return null;
  const rawFmt = String(best.format || "").toLowerCase();
  const rawMime = String(best.mimeType || "").toLowerCase();
  const fmt = /flac/.test(rawFmt + " " + rawMime) ? "flac"
    : /wav/.test(rawFmt + " " + rawMime) ? "wav"
    : /mp3|mpeg/.test(rawFmt + " " + rawMime) ? "mp3"
    : (best === m4aTop || /mp4|m4a|aac/.test(rawFmt + " " + rawMime)) ? "m4a"
    : "opus";
  return {
    url: best.url,
    format: fmt,
    mimeType: best.mimeType || (fmt === "flac" ? "audio/flac" : fmt === "mp3" ? "audio/mpeg" : fmt === "m4a" ? "audio/mp4" : "audio/webm"),
    quality: best.quality || "",
    qualityTier: tier,
    bitrate: best.bitrate || "",
    lossless: fmt === "flac" || fmt === "wav",
    duration: (data && data.duration) || 0,
    videoTitle: String((data && data.title) || ""),
    videoAuthor: String((data && (data.uploader || data.uploaderName)) || ""),
    videoShortDesc: String((data && data.description) || ""),
  };
}

function streamQualityScore(s) {
  // Piped audioStreams may carry `bitrate` (bps or kbps) and/or `quality`
  // (itag-ish number). Higher = better. Prefer explicit bitrate, then quality.
  const b = Number(s.bitrate);
  if (isFinite(b) && b > 0) return b > 1000 ? b : b * 1000; // normalize kbps→bps
  const q = Number(s.quality);
  if (isFinite(q) && q > 0) return q * 1000;
  return 0;
}

// ── Tier 1: innerTube player endpoint (multi-client race) ───────────────
// WHY THIS TIER EXISTS (v1.5.4 audit, D+E): the public Piped instances became
// unreliable — production /api/yt/stream returned an empty url for every video
// on 2026-09-05 (live-verified), which killed native background playback
// (the Media3/AVPlayer sink never engaged) and made YouTube downloads fail.
// The public innerTube `player` endpoint answers with audio-only adaptive
// formats with DIRECT (no cipher-decipher needed) playable URLs — one request
// per client profile, no third-party dependency, profiles raced in parallel. It uses the same
// keyless innerTube pattern as the WEB_REMIX/WEB search calls in this file.
// If Google ever gates this endpoint too, this tier simply returns null and
// the existing Piped fan-out (Tier 2) + the client's iframe fallback keep
// working exactly as before — nothing regresses.
const INNERTUBE_PLAYER_TIMEOUT = 2800;
const INNERTUBE_API = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
// Multiple client profiles, raced in parallel in Tier 1 so the fastest
// uncapped profile (ANDROID_VR or ANDROID_TESTSUITE) wins in a single round-trip.
// Note: IOS and ANDROID mobile clients are excluded because googlevideo.com
// enforces a hard 983,040-byte (~60 second) limit without a browser PO token.
const INNERTUBE_PROFILES = [
  {
    tag: "ANDROID_VR-1.61",
    tier: 1,
    clientId: "28",
    ua: "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    client: { clientName: "ANDROID_VR", clientVersion: "1.61.48", androidSdkVersion: 32, osName: "Android", osVersion: "12L", deviceMake: "Oculus", deviceModel: "Quest 3", hl: "en", gl: "US" },
  },
  {
    tag: "ANDROID_TESTSUITE-1.9",
    tier: 1,
    clientId: "30",
    ua: "com.google.android.youtube/1.9 (Linux; U; Android 12; US) gzip",
    client: { clientName: "ANDROID_TESTSUITE", clientVersion: "1.9", androidSdkVersion: 31, osName: "Android", osVersion: "12", hl: "en", gl: "US" },
  },
  {
    tag: "ANDROID_VR-1.60",
    tier: 2,
    clientId: "28",
    ua: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    client: { clientName: "ANDROID_VR", clientVersion: "1.60.19", androidSdkVersion: 32, osName: "Android", osVersion: "12L", deviceMake: "Oculus", deviceModel: "Quest 3", hl: "en", gl: "US" },
  },
  {
    tag: "IOS-19.09",
    tier: 2,
    clientId: "5",
    ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)",
    client: { clientName: "IOS", clientVersion: "20.10.4", deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.2.22D82", hl: "en", gl: "US" },
  },
  {
    tag: "ANDROID-19.09",
    tier: 2,
    clientId: "3",
    ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip",
    client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 34, osName: "Android", osVersion: "14", hl: "en", gl: "US" },
  },
];

// One profile probe: direct audio stream or a REJECT carrying "TAG=reason"
// (playability status, or NO_AUDIO_FORMATS when playable-but-empty).
async function innertubeProbe(spec, videoId, qualityTier = "auto") {
  const ctx = { client: spec.client };
  if (spec.thirdParty) ctx.thirdParty = spec.thirdParty;
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": spec.ua,
  };
  if (spec.clientId) {
    headers["X-YouTube-Client-Name"] = spec.clientId;
    headers["X-YouTube-Client-Version"] = spec.client.clientVersion;
  }
  if (spec.thirdParty) {
    headers.Origin = "https://www.youtube.com";
    headers.Referer = "https://www.youtube.com/";
  }
  const data = await fetchJSON(INNERTUBE_API, {
    method: "POST",
    headers,
    body: JSON.stringify({
      context: ctx,
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  }, INNERTUBE_PLAYER_TIMEOUT);
  const picked = pickInnertubeStream(data, qualityTier);
  if (picked) {
    if (picked.url && picked.url.includes("googlevideo.com") && /[?&]c=(?:IOS|ANDROID)(?:&|$)/i.test(picked.url)) {
      throw new Error(`${spec.tag}=CAPPED_1MIN`);
    }
    return { ...picked, source: `innertube:${spec.tag}` };
  }
  const status = String((data && data.playabilityStatus && data.playabilityStatus.status) || "NO_AUDIO_FORMATS");
  throw new Error(`${spec.tag}=${status}`);
}

export async function youtubeAudioStream(videoId, qualityTier = "auto", opts = {}) {
  const id = String(videoId || "").trim();
  if (!id) return null;
  const tier = normalizeQualityTier(qualityTier);
  const fast = Boolean(opts && opts.fast);
  const gates = [];
  const primarySpecs = INNERTUBE_PROFILES.filter((s) => s.tier === 1);
  const secondarySpecs = INNERTUBE_PROFILES.filter((s) => s.tier !== 1);
  try {
    return await Promise.any(
      primarySpecs.map((spec) =>
        innertubeProbe(spec, id, tier).catch((e) => {
          gates.push(String(e.message || e));
          throw e;
        })
      )
    );
  } catch {}
  const tier2 = Promise.any(
    PIPED_STREAM_INSTANCES.slice(0, 3).map((base) =>
      fetchJSON(`${base}/streams/${encodeURIComponent(id)}`, {}, fast ? 1400 : 1600).then((data) => {
        const picked = pickPipedStream(data, tier);
        if (!picked) throw new Error("empty piped stream");
        return picked;
      })
    )
  );
  tier2.catch(() => {});
  if (fast) {
    try {
      return await tier2;
    } catch {
      throw new Error(`no fast audio stream (innertube: ${gates.length ? [...new Set(gates)].join(", ") : "not attempted"}; piped failed)`);
    }
  }
  const tier1B = Promise.any(
    secondarySpecs.map((spec) =>
      innertubeProbe(spec, id, tier).catch((e) => {
        gates.push(String(e.message || e));
        throw e;
      })
    )
  );
  tier1B.catch(() => {});
  try {
    return await Promise.any([tier1B, tier2]);
  } catch {
    throw new Error(`no audio stream (innertube: ${gates.length ? [...new Set(gates)].join(", ") : "not attempted"}; all piped stream instances failed)`);
  }
}

/**
 * Direct InnerTube-only stream resolver for Worker downloads.
 * Avoids fanning out to the 6 public Piped instances per candidate videoId
 * so /api/download stays well within Cloudflare Workers' 50-subrequest limit.
 */
export async function youtubeAudioStreamDirect(videoId, qualityTier = "auto") {
  const id = String(videoId || "").trim();
  if (!id) return null;
  const tier = normalizeQualityTier(qualityTier);
  const specs = [
    INNERTUBE_PROFILES[0], // ANDROID_VR-1.61
    INNERTUBE_PROFILES[1], // IOS-19.09
    INNERTUBE_PROFILES[2], // ANDROID-19.09
  ].filter(Boolean);
  try {
    return await Promise.any(specs.map((spec) => innertubeProbe(spec, id, tier)));
  } catch {
    return null;
  }
}

/**
 * SpotiFLAC-style modular lossless ISRC/query waterfall resolver.
 * Races open HiFi / Tidal / Qobuz / DAB JSON endpoints with short timeouts,
 * strict duration + metadata verification, and zero acceptance of 30s previews.
 */
const HIFI_MIRRORS = [
  "https://tidal.kinoplus.online",
  "https://triton.squid.wtf",
  "https://hifi-one.spotisaver.net",
  "https://hifi-two.spotisaver.net",
];
const DAB_MIRRORS = [
  "https://dabmusic.xyz",
  "https://dab.yeet.su",
];

function decodeBase64Json(b64) {
  try {
    const clean = String(b64 || "").trim();
    if (!clean) return null;
    let text = "";
    if (typeof atob === "function") {
      const bin = atob(clean);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      text = new TextDecoder().decode(bytes);
    } else if (typeof Buffer !== "undefined") {
      text = Buffer.from(clean, "base64").toString("utf8");
    }
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function normLosslessText(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function losslessCandidateMatches(cand, want) {
  if (!cand) return false;
  const dur = Number(cand.duration || cand.durationSeconds || 0);
  if (dur > 0 && dur < 45) return false;
  if (want.duration > 45 && dur > 0 && Math.abs(dur - want.duration) > 5) return false;
  const candIsrc = normalizeIsrc(cand.isrc || "");
  if (want.isrc && candIsrc && candIsrc === want.isrc) return true;
  if (want.isrc && candIsrc && candIsrc !== want.isrc) return false;
  const gotT = normLosslessText(cand.title || cand.name || "");
  const gotA = normLosslessText(cand.artist || (cand.artistObj && cand.artistObj.name) || "");
  if (!gotT) return false;
  if (!want.allowRemix && /\b(remix|bootleg|mashup|karaoke|instrumental|sped\s*up|slowed|8d|nightcore)\b/i.test(gotT)) {
    return false;
  }
  const wantT = normLosslessText(tidyTitle(want.title || ""));
  const wantA = normLosslessText(tidyArtist(want.artist || "").split(/[,&/]/)[0] || "");
  const titleOk = !wantT || gotT === wantT || gotT.includes(wantT) || wantT.includes(gotT);
  const artistOk = !wantA || !gotA || gotA.includes(wantA) || wantA.includes(gotA);
  return titleOk && artistOk;
}

async function probeHifiMirror(base, want, timeoutMs, signal) {
  const q = want.isrc || `${tidyTitle(want.title)} ${tidyArtist(want.artist)}`.trim();
  if (!q) throw new Error("empty lossless query");
  const sData = await fetchJSON(`${base}/search/?s=${encodeURIComponent(q)}`, { signal }, timeoutMs);
  const items =
    (sData && sData.data && Array.isArray(sData.data.items) && sData.data.items) ||
    (sData && Array.isArray(sData.items) && sData.items) ||
    (sData && Array.isArray(sData.tracks) && sData.tracks) ||
    (Array.isArray(sData) ? sData : []);
  const mapped = items.map((it) => {
    const artistName =
      (it && it.artist && it.artist.name) ||
      (Array.isArray(it && it.artists) && it.artists[0] && it.artists[0].name) ||
      (it && it.artistName) ||
      "";
    return {
      id: it && it.id,
      title: (it && (it.title || it.name)) || "",
      artist: artistName,
      isrc: it && it.isrc,
      duration: Number((it && it.duration) || 0),
    };
  });
  const match = mapped.find((m) => m.id && losslessCandidateMatches(m, want));
  if (!match) throw new Error("no hifi match");
  // Race HI_RES_LOSSLESS and LOSSLESS simultaneously (SpotiFLAC single-shot mirror race)
  const tierPromises = ["HI_RES_LOSSLESS", "LOSSLESS"].map(async (tierQ) => {
    const tData = await fetchJSON(`${base}/track/?id=${encodeURIComponent(match.id)}&quality=${tierQ}`, { signal }, timeoutMs);
    const body = (tData && tData.data) || tData || {};
    let direct = body.OriginalTrackUrl || body.url || body.streamUrl || "";
    let mimeType = body.mimeType || "audio/flac";
    if (!direct && body.manifest) {
      const dec = decodeBase64Json(body.manifest);
      if (dec && Array.isArray(dec.urls) && dec.urls[0]) {
        direct = dec.urls[0];
        if (dec.mimeType) mimeType = dec.mimeType;
      }
    }
    if (direct && /^https:\/\//i.test(direct) && !/\.mpd(?:$|\?)/i.test(direct)) {
      const bitDepth = Number(body.bitDepth) || (tierQ === "HI_RES_LOSSLESS" ? 24 : 16);
      const sampleRate = Number(body.sampleRate) || 44100;
      return {
        url: String(direct),
        format: /mp4|m4a/i.test(mimeType) ? "m4a" : "flac",
        mimeType: mimeType || "audio/flac",
        quality: bitDepth >= 24 ? `FLAC ${bitDepth}-bit/${Math.round(sampleRate / 1000)}kHz` : "FLAC 16-bit/44.1kHz",
        qualityTier: "lossless",
        bitrate: bitDepth >= 24 ? "2304000" : "1411200",
        bitDepth,
        sampleRate,
        lossless: !/mp4|m4a/i.test(mimeType),
        duration: match.duration || want.duration || 0,
        videoTitle: match.title,
        videoAuthor: match.artist,
        source: `lossless:${new URL(base).hostname}`,
        isPreview: false,
      };
    }
    throw new Error(`no hifi track url for ${tierQ}`);
  });
  return await Promise.any(tierPromises);
}

async function probeDabMirror(base, want, timeoutMs, signal) {
  const q = want.isrc || `${tidyTitle(want.title)} ${tidyArtist(want.artist)}`.trim();
  if (!q) throw new Error("empty dab query");
  const sData = await fetchJSON(`${base}/api/search?q=${encodeURIComponent(q)}&type=track`, { signal }, timeoutMs);
  const items = (sData && (sData.tracks || sData.data || sData.items)) || (Array.isArray(sData) ? sData : []);
  const mapped = (Array.isArray(items) ? items : []).map((it) => ({
    id: it && (it.id || it.trackId),
    title: (it && (it.title || it.name)) || "",
    artist: (it && (it.artist || it.artistName || (it.performer && it.performer.name))) || "",
    isrc: it && it.isrc,
    duration: Number((it && it.duration) || 0),
    audioQuality: (it && it.audioQuality) || null,
  }));
  const match = mapped.find((m) => m.id && losslessCandidateMatches(m, want));
  if (!match) throw new Error("no dab match");
  const st = await fetchJSON(`${base}/api/stream?trackId=${encodeURIComponent(match.id)}`, { signal }, timeoutMs);
  const direct = (st && (st.url || st.streamUrl)) || "";
  if (!direct || !/^https:\/\//i.test(direct)) throw new Error("no dab stream url");
  const bitDepth = Number((match.audioQuality && match.audioQuality.maximumBitDepth) || (st && st.bitDepth) || 16);
  const sampleRate = Number((match.audioQuality && match.audioQuality.maximumSamplingRate) ? match.audioQuality.maximumSamplingRate * 1000 : (st && st.sampleRate) || 44100);
  return {
    url: String(direct),
    format: "flac",
    mimeType: "audio/flac",
    quality: bitDepth >= 24 ? `FLAC ${bitDepth}-bit` : "FLAC 16-bit/44.1kHz",
    qualityTier: "lossless",
    bitrate: bitDepth >= 24 ? "2304000" : "1411200",
    bitDepth,
    sampleRate,
    lossless: true,
    duration: match.duration || want.duration || 0,
    videoTitle: match.title,
    videoAuthor: match.artist,
    source: `lossless:${new URL(base).hostname}`,
    isPreview: false,
  };
}

function classifyMirrorError(err) {
  const msg = String((err && err.message) || err || "");
  if (/abort|timeout|timed out/i.test(msg)) return "timeout";
  if (/enotfound|nxdomain|getaddrinfo|dns/i.test(msg)) return "DNS";
  if (/ssl|tls|cert|handshake|unrecognized name/i.test(msg)) return "SSL";
  const httpM = msg.match(/\bHTTP\s+(\d{3})\b/i) || msg.match(/\bstatus\s+(\d{3})\b/i) || msg.match(/\b(403|404|429|500|502|503|504)\b/);
  if (httpM) return `HTTP ${httpM[1]}`;
  if (/no (?:hifi|dab) (?:match|track url|stream url)/i.test(msg)) return "no_match";
  return "other";
}

export async function losslessStreamByIsrcOrQuery(opts = {}) {
  const isrc = normalizeIsrc(opts.isrc || "");
  const title = String(opts.title || "").trim();
  const artist = String(opts.artist || "").trim();
  const duration = Number(opts.duration) || 0;
  const timeoutMs = Math.min(Math.max(Number(opts.timeoutMs) || 1500, 600), 1500);
  if (!isrc && !title) return null;
  const allowRemix = /\b(remix|bootleg|mashup|karaoke|instrumental|sped\s*up|slowed|8d|nightcore)\b/i.test(`${title} ${artist}`);
  const want = { isrc, title, artist, duration, allowRemix };
  const raceCtrl = new AbortController();
  const extSignal = opts.signal;
  const onExtAbort = () => raceCtrl.abort();
  if (extSignal) {
    if (extSignal.aborted) return null;
    if (typeof extSignal.addEventListener === "function") {
      extSignal.addEventListener("abort", onExtAbort, { once: true });
    }
  }
  const deadlineTimer = setTimeout(() => raceCtrl.abort(), timeoutMs);
  const runProbe = async (base, fn) => {
    try {
      return await fn(base, want, timeoutMs, raceCtrl.signal);
    } catch (err) {
      let host = base;
      try { host = new URL(base).hostname; } catch {}
      const category = classifyMirrorError(err);
      if (category !== "no_match" && !(raceCtrl.signal.aborted && category === "timeout")) {
        console.warn(`[lossless] ${host} failed (${category}): ${String((err && err.message) || err).slice(0, 140)}`);
      } else if (raceCtrl.signal.aborted) {
        console.warn(`[lossless] ${host} failed (timeout): aborted after ${timeoutMs}ms`);
      }
      throw err;
    }
  };
  const probes = [
    ...HIFI_MIRRORS.map((base) => runProbe(base, probeHifiMirror)),
    ...DAB_MIRRORS.map((base) => runProbe(base, probeDabMirror)),
  ];
  try {
    const winner = await Promise.any(probes);
    try { raceCtrl.abort(); } catch {}
    return winner && winner.url ? winner : null;
  } catch {
    return null;
  } finally {
    clearTimeout(deadlineTimer);
    if (extSignal && typeof extSignal.removeEventListener === "function") {
      try { extSignal.removeEventListener("abort", onExtAbort); } catch {}
    }
  }
}

/**
 * Pure extractor: innerTube player response → the best direct audio URL.
 * Mirrors pickPipedStream's contract exactly:
 *   { url, format, mimeType, quality, qualityTier, bitrate, duration } | null
 * Routes according to qualityTier ("high_m4a", "data_saver", "standard", "lossless", "auto").
 */
// Google's ANDROID/IOS player responses sometimes omit videoDetails.durationSeconds;
// the signed format URL always carries the canonical `dur` param — use it as fallback.
function urlDuration(u) {
  try { return Number(new URL(String(u)).searchParams.get("dur")) || 0; } catch { return 0; }
}

export function pickInnertubeStream(data, qualityTier = "auto") {
  const st = data && data.streamingData;
  if (!st) return null;
  const status = String((data.playabilityStatus && data.playabilityStatus.status) || "OK");
  if (status !== "OK") return null;
  const tier = normalizeQualityTier(qualityTier);
  const formats = [...(st.adaptiveFormats || []), ...(st.formats || [])];
  const isAudio = (f) => f && f.url && /audio/i.test(String(f.mimeType || ""));
  const score = (f) => Number(f.bitrate) || 0;
  const audio = formats.filter(isAudio);
  const m4a = audio.filter((f) => /mp4/i.test(String(f.mimeType))).sort((a, b) => score(b) - score(a));
  const opus = audio.filter((f) => /opus|webm/i.test(String(f.mimeType))).sort((a, b) => score(b) - score(a));
  const m4aTop = m4a[0] || null;
  const opusTop = opus[0] || null;
  let best = null;
  if (tier === "data_saver") {
    const opusSaver = [...opus].sort((a, b) => score(a) - score(b)).find((f) => score(f) >= 64000) || opus[opus.length - 1] || opusTop;
    const m4aSaver = [...m4a].sort((a, b) => score(a) - score(b)).find((f) => score(f) >= 64000) || m4a[m4a.length - 1] || m4aTop;
    best = opusSaver || m4aSaver;
  } else if (tier === "standard") {
    const opusStd = opus.find((f) => score(f) >= 112000 && score(f) <= 176000)
      || [...opus].sort((a, b) => Math.abs(score(a) - 144000) - Math.abs(score(b) - 144000))[0];
    const m4aStd = m4a.find((f) => score(f) >= 112000 && score(f) <= 176000)
      || [...m4a].sort((a, b) => Math.abs(score(a) - 144000) - Math.abs(score(b) - 144000))[0];
    best = (m4aStd && score(m4aStd) >= 112000 ? m4aStd : (opusStd || m4aStd)) || opusTop || m4aTop;
  } else if (tier === "high_m4a") {
    best = m4aTop || opusTop;
  } else {
    // Prefer high-bitrate AAC/m4a (>=115kbps, e.g. itag=140 128k / itag=141 256k),
    // but never let a low-bitrate 48kbps itag=139 m4a beat a 160kbps itag=251 Opus stream.
    const useM4a = m4aTop && (!opusTop || (score(m4aTop) >= 115000 && score(m4aTop) >= score(opusTop) * 0.75) || score(m4aTop) === 0);
    best = useM4a ? m4aTop : (opusTop || m4aTop);
  }
  if (!best || !best.url) return null;
  const isM4a = /mp4/i.test(String(best.mimeType || ""));
  return {
    url: String(best.url),
    format: isM4a ? "m4a" : "opus",
    mimeType: String(best.mimeType || (isM4a ? "audio/mp4" : "audio/webm")),
    quality: String(best.itag || ""),
    qualityTier: tier,
    bitrate: String(best.bitrate || ""),
    lossless: false,
    duration: Number(data.videoDetails && data.videoDetails.durationSeconds) || Number(data.videoDetails && data.videoDetails.lengthSeconds) || urlDuration(best.url),
    videoTitle: String((data.videoDetails && data.videoDetails.title) || ""),
    videoAuthor: String((data.videoDetails && data.videoDetails.author) || ""),
    videoShortDesc: String((data.videoDetails && data.videoDetails.shortDescription) || ""),
  };
}

export function mapAudiusTrack(t) {
  if (!t || !t.id) return null;
  if (t.is_delete || t.is_streamable === false || (t.access && t.access.stream === false)) return null;
  const user = t.user || {};
  const art = t.artwork || {};
  return {
    id: `audius:${t.id}`,
    source: "audius",
    trackId: t.id,
    title: t.title || "Untitled",
    artist: user.name || user.handle || (t.permalink || "").split("/")[1] || "Independent artist",
    album: t.genre || "Audius",
    duration: t.duration || 0,
    artwork: art["480x480"] || art["1000x1000"] || art["150x150"] || "/cover-default.jpg",
    genre: t.genre || "",
    mood: t.mood || "",
    plays: t.play_count || 0,
    permalink: t.permalink || "",
    streamUrl: "",
  };
}

const itunesCache = new Map();
const itunesInFlight = new Map();
const ITUNES_CACHE_TTL = 10 * 60 * 1000;
let itunesRateLimitedUntil = 0;

function parseItunesSearchIntent(rawQuery) {
  const q = String(rawQuery || "").trim();
  const foldStr = (s) =>
    String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\$/g, "s")
      .replace(/p!nk/g, "pink")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();

  let songHint = "";
  let artistHint = "";
  let hasExplicitSplit = false;

  // 1. Explicit "<song> by <artist>"
  const byMatch = q.match(/^(.+?)\s+\bby\b\s+(.+)$/i);
  if (byMatch) {
    songHint = byMatch[1].replace(/^["'\s]+|["'\s]+$/g, "").trim();
    artistHint = byMatch[2].replace(/^["'\s]+|["'\s]+$/g, "").trim();
    hasExplicitSplit = true;
  } else {
    // 2. Explicit "<artist> - <song>" or "<song> - <artist>"
    const dashMatch = q.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
    if (dashMatch) {
      songHint = dashMatch[1].trim();
      artistHint = dashMatch[2].trim();
      hasExplicitSplit = true;
    }
  }

  const cleanQuery = hasExplicitSplit
    ? `${songHint} ${artistHint}`.replace(/\s+/g, " ").trim()
    : q.replace(/\s+\bby\b\s+/gi, " ").replace(/\s+/g, " ").trim();

  const stopWords = new Set(["by", "the", "a", "an", "of", "in", "on", "to", "for", "with", "feat", "ft", "featuring", "song", "songs", "music", "official", "audio", "video", "lyrics"]);
  const allTokens = foldStr(cleanQuery).split(" ").filter((w) => w.length >= 2 && !stopWords.has(w));
  const songFold = foldStr(songHint);
  const artistFold = foldStr(artistHint);
  const songTokens = songFold ? songFold.split(" ").filter((w) => w.length >= 2 && !stopWords.has(w)) : [];
  const artistTokens = artistFold ? artistFold.split(" ").filter((w) => w.length >= 2 && !stopWords.has(w)) : [];
  const wantsInstrumental = /\b(instrumental|karaoke|backing\s*track|piano\s*version|lofi|ambient|classical|score|soundtrack)\b/i.test(q);

  return {
    raw: q,
    cleanQuery,
    foldQuery: foldStr(cleanQuery),
    songHint,
    artistHint,
    songFold,
    artistFold,
    hasExplicitSplit,
    allTokens,
    songTokens,
    artistTokens,
    wantsInstrumental,
    foldStr,
  };
}

const ITUNES_UNRELATED_INSTRUMENTAL_RE = /\b(instrumental|karaoke|backing\s+track|originally\s+performed\s+by|in\s+the\s+style\s+of|made\s+famous\s+by|tribute\s+to|ringtone|8-bit|lullaby\s+rendition|music\s+box|piano\s+rendition|piano\s+version|guitar\s+version|lower\s+key|higher\s+key|shortened|arr\.\s*by|arranged\s+by|string\s+quartet|orchestral\s+rendition|music\s+for\s+babies|sleep\s+music|white\s+noise|sound\s+effects?|remix\s+of|cover\s+of|version\s+of)\b/i;
const ITUNES_JUNK_PERFORMER_RE = /\b(sing2piano|don't\s+stop\s+piano|piano\s+nest|karaoke|tribute|hit\s+crew|party\s+tyme|ameritz|prosource|starlite|8-bit|lullaby|baby\s+einstein|vitamin\s+string|music\s+box|piano\s+guys|soundtrack\s+orchestra|various\s+artists|unknown\s+artist|former\s+fat\s+boys|soundalike|sing-along|done\s+again|cast\s+of|cast\s+recording|famous\s+by|\d{4}\s+.*hitz|iron\s+hitz)\b/i;

export async function itunesSearch(query, { includeExtra = true, country = "", limit = 75 } = {}) {
  const cleanQ = String(query || "").trim().slice(0, 80);
  const q = encodeURIComponent(cleanQ);
  if (!q) return { songs: [], artists: [], playlists: [] };

  const maxSongs = Math.max(25, Math.min(Number(limit) || 75, 100));
  const cacheKey = `v2:${cleanQ.toLowerCase()}:${country.toLowerCase()}:${includeExtra ? 1 : 0}:${maxSongs}`;
  const cached = itunesCache.get(cacheKey);
  if (cached && cached.exp > Date.now()) {
    return cached.val;
  }
  const inFlight = itunesInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }
  const promise = _itunesSearchImpl(cleanQ, q, maxSongs, cacheKey, { includeExtra, country });
  itunesInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    itunesInFlight.delete(cacheKey);
  }
}

async function _itunesSearchImpl(cleanQ, q, maxSongs, cacheKey, { includeExtra = true, country = "" } = {}) {

  const intent = parseItunesSearchIntent(cleanQ);
  const qClean = encodeURIComponent(intent.cleanQuery || cleanQ);
  const countryParam = country ? `&country=${encodeURIComponent(country)}` : "";
  const fetchItunes = async (url, timeoutMs = 2800) => {
    if (Date.now() < itunesRateLimitedUntil) return null;
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          Accept: "application/json",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
      });
      if (r.status === 403 || r.status === 429) {
        itunesRateLimitedUntil = Date.now() + 45000;
        return null;
      }
      if (!r.ok) return null;
      return await r.json();
    } catch {
      return null;
    } finally {
      clearTimeout(tm);
    }
  };

  const fetchSongsTerm = (encTerm, lim = 80) =>
    fetchItunes(`https://itunes.apple.com/search?term=${encTerm}&media=music&entity=song&limit=${lim}${countryParam}`)
      .then((res) => (!res || !res.results || !res.results.length) && countryParam ? fetchItunes(`https://itunes.apple.com/search?term=${encTerm}&media=music&entity=song&limit=${lim}`) : res);

  const calls = [
    fetchSongsTerm(qClean, 90),
  ];
  if (includeExtra) {
    calls.push(
      fetchItunes(`https://itunes.apple.com/search?term=${encodeURIComponent(intent.artistHint || intent.cleanQuery || cleanQ)}&media=music&entity=musicArtist&limit=25${countryParam}`)
        .then((res) => (!res || !res.results || !res.results.length) && countryParam ? fetchItunes(`https://itunes.apple.com/search?term=${encodeURIComponent(intent.artistHint || intent.cleanQuery || cleanQ)}&media=music&entity=musicArtist&limit=25`) : res)
    );
    calls.push(
      fetchItunes(`https://itunes.apple.com/search?term=${qClean}&media=music&entity=album&limit=25${countryParam}`)
        .then((res) => (!res || !res.results || !res.results.length) && countryParam ? fetchItunes(`https://itunes.apple.com/search?term=${qClean}&media=music&entity=album&limit=25`) : res)
    );
  }
  if (intent.hasExplicitSplit && intent.songHint && intent.artistHint) {
    calls.push(fetchSongsTerm(encodeURIComponent(intent.artistHint), 65));
  } else if (q !== qClean) {
    calls.push(fetchSongsTerm(q, 60));
  }

  const settled = await Promise.allSettled(calls);
  const songsR = settled[0];
  const artistsR = includeExtra ? settled[1] : null;
  const albumsR = includeExtra ? settled[2] : null;

  const rawSongRows = [];
  if (songsR && songsR.status === "fulfilled" && songsR.value && Array.isArray(songsR.value.results)) {
    rawSongRows.push(...songsR.value.results);
  }
  const extraStartIdx = includeExtra ? 3 : 1;
  for (let i = extraStartIdx; i < settled.length; i++) {
    const st = settled[i];
    if (st && st.status === "fulfilled" && st.value && Array.isArray(st.value.results)) {
      rawSongRows.push(...st.value.results);
    }
  }

  const foldArtist = intent.foldStr;
  const wantQ = intent.foldQuery || foldArtist(query);

  const artistMatchesHint = (candName, hintFold) => {
    const cf = foldArtist(candName);
    if (!cf || !hintFold) return false;
    if (cf === hintFold || cf.startsWith(hintFold + " ") || cf.endsWith(" " + hintFold) || cf.includes(" " + hintFold + " ")) return true;
    const hToks = hintFold.split(" ").filter((t) => t.length >= 3);
    return hToks.length > 0 && hToks.every((t) => cf.includes(t));
  };

  const extractFeaturedArtist = (titleStr) => {
    const s = String(titleStr || "");
    if (/originally\s+performed\s+by|in\s+the\s+style\s+of|tribute\s+to/i.test(s)) return "";
    const m = s.match(/(?:feat\.?|ft\.?|featuring|with)\s+([^)\]-]+)/i);
    return m ? m[1].trim() : "";
  };

  const stripDecorations = (title) =>
    String(title || "")
      .replace(/\s*[\[(][^)\]]*(?:feat\.?|ft\.?|featuring|with|official|audio|video|lyric|remaster|version|edit|mix|live|explicit|clean|from\s|spider-man|motion\s+picture|soundtrack|ost\b|prod\.?)[^)\]]*[)\]]/gi, "")
      .replace(/\s*[-–—]\s*(?:remaster(?:ed)?|single|radio\s*edit|version|live|from\s.*|spider-man.*).*$/i, "")
      .trim();

  // Detect target artist: first check songs that match the searched song title + artist hint!
  let detectedArtistName = "";
  let detectedArtistId = "";
  let detectedGenre = "";

  if (intent.artistFold && intent.songFold) {
    for (const r of rawSongRows) {
      if (!r || !r.trackId) continue;
      const tName = String(r.trackName || "");
      const aName = String(r.artistName || "");
      if (ITUNES_UNRELATED_INSTRUMENTAL_RE.test(tName) || ITUNES_JUNK_PERFORMER_RE.test(aName)) continue;
      const coreT = foldArtist(stripDecorations(tName) || tName);
      if (coreT === intent.songFold || coreT.startsWith(intent.songFold + " ")) {
        const primCredit = aName.split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)[0].trim();
        if (artistMatchesHint(primCredit, intent.artistFold)) {
          detectedArtistName = primCredit;
          if (r.artistId) detectedArtistId = String(r.artistId);
          if (r.primaryGenreName) detectedGenre = String(r.primaryGenreName);
          break;
        }
        const featCred = extractFeaturedArtist(tName);
        if (featCred && artistMatchesHint(featCred, intent.artistFold)) {
          detectedArtistName = featCred.split(/\s*(?:,|&)\s*/)[0].trim();
          if (r.primaryGenreName) detectedGenre = String(r.primaryGenreName);
          break;
        }
      }
    }
  }

  if (artistsR && artistsR.status === "fulfilled" && artistsR.value && Array.isArray(artistsR.value.results)) {
    for (const a of artistsR.value.results) {
      if (!a || !a.artistName || ITUNES_JUNK_PERFORMER_RE.test(a.artistName)) continue;
      const targetCheck = foldArtist(detectedArtistName || intent.artistHint || "");
      if (targetCheck && artistMatchesHint(a.artistName, targetCheck)) {
        detectedArtistName = a.artistName;
        if (a.artistId) detectedArtistId = String(a.artistId);
        if (a.primaryGenreName && !detectedGenre) detectedGenre = String(a.primaryGenreName);
        break;
      }
      if (!intent.hasExplicitSplit && !detectedArtistName) {
        const af = foldArtist(a.artistName);
        const top0Song = rawSongRows[0];
        const top0Title = top0Song ? foldArtist(stripDecorations(top0Song.trackName || "") || top0Song.trackName || "") : "";
        const top0Prim = top0Song ? foldArtist(String(top0Song.artistName || "").split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0]) : "";
        const top0IsOtherArtistSong = Boolean(top0Title === wantQ && top0Prim && top0Prim !== wantQ && top0Prim !== af);
        const hasSongsInTop10 = rawSongRows.slice(0, 10).some((r) => r && artistMatchesHint(r.artistName, af));
        if (af && !top0IsOtherArtistSong && hasSongsInTop10 && (wantQ === af || wantQ.includes(af) || af.includes(wantQ))) {
          detectedArtistName = a.artistName;
          if (a.artistId) detectedArtistId = String(a.artistId);
          if (a.primaryGenreName && !detectedGenre) detectedGenre = String(a.primaryGenreName);
        }
      }
    }
  }

  if (!detectedArtistName && intent.artistFold) {
    for (const r of rawSongRows) {
      if (!r || !r.trackId) continue;
      const aName = String(r.artistName || "");
      const tName = String(r.trackName || "");
      if (ITUNES_UNRELATED_INSTRUMENTAL_RE.test(tName) || ITUNES_JUNK_PERFORMER_RE.test(aName)) continue;
      const primCredit = aName.split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)[0].trim();
      if (artistMatchesHint(primCredit, intent.artistFold)) {
        detectedArtistName = primCredit;
        if (r.artistId) detectedArtistId = String(r.artistId);
        if (r.primaryGenreName && !detectedGenre) detectedGenre = String(r.primaryGenreName);
        break;
      }
      const featCred = extractFeaturedArtist(tName);
      if (featCred && artistMatchesHint(featCred, intent.artistFold)) {
        detectedArtistName = featCred.split(/\s*(?:,|&)\s*/)[0].trim();
        if (r.primaryGenreName && !detectedGenre) detectedGenre = String(r.primaryGenreName);
      }
    }
  }

  if (!detectedArtistName && rawSongRows.length > 0) {
    const top0 = rawSongRows[0];
    const top0CoreTitle = top0 ? foldArtist(stripDecorations(top0.trackName || "") || top0.trackName || "") : "";
    const top0Prim = top0 ? foldArtist(String(top0.artistName || "").split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0]) : "";
    const isTop0SongMatchByOtherArtist = Boolean(top0CoreTitle === wantQ && top0Prim && top0Prim !== wantQ);
    if (!isTop0SongMatchByOtherArtist) {
      for (const r of rawSongRows.slice(0, 12)) {
        if (!r || !r.artistName) continue;
        if (ITUNES_UNRELATED_INSTRUMENTAL_RE.test(r.trackName || "") || ITUNES_JUNK_PERFORMER_RE.test(r.artistName)) continue;
        const primCredit = String(r.artistName).split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)[0].trim();
        const pf = foldArtist(primCredit);
        if (pf && pf.length >= 3 && wantQ.includes(pf)) {
          detectedArtistName = primCredit;
          if (r.artistId) detectedArtistId = String(r.artistId);
          if (r.primaryGenreName && !detectedGenre) detectedGenre = String(r.primaryGenreName);
          break;
        }
        const featCred = extractFeaturedArtist(r.trackName || "");
        if (featCred) {
          const fc = featCred.split(/\s*(?:,|&)\s*/)[0].trim();
          const ff = foldArtist(fc);
          const ffToks = ff.split(" ").filter((w) => w.length >= 4);
          if (ff && (wantQ.includes(ff) || (ffToks.length > 0 && ffToks.some((tk) => wantQ.includes(tk))))) {
            detectedArtistName = fc;
            if (r.primaryGenreName && !detectedGenre) detectedGenre = String(r.primaryGenreName);
            break;
          }
        }
      }
    }
    if (!detectedArtistName && rawSongRows[0] && rawSongRows[0].artistName) {
      detectedArtistName = String(rawSongRows[0].artistName).split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0].trim();
      if (rawSongRows[0].artistId) detectedArtistId = String(rawSongRows[0].artistId);
      if (rawSongRows[0].primaryGenreName && !detectedGenre) detectedGenre = String(rawSongRows[0].primaryGenreName);
    }
  }

  // Stage 2: Expand with a broad selection of songs by the target artist + genuinely related vocal songs
  if (includeExtra && Date.now() >= itunesRateLimitedUntil) {
    const stage2Jobs = [];
    const targetFoldCheck = foldArtist(detectedArtistName || intent.artistHint || "");
    const haveArtistSongs = targetFoldCheck
      ? rawSongRows.filter((r) => r && (artistMatchesHint(r.artistName, targetFoldCheck) || artistMatchesHint(extractFeaturedArtist(r.trackName), targetFoldCheck))).length
      : 0;
    if (detectedArtistId && haveArtistSongs < 30) {
      stage2Jobs.push(fetchItunes(`https://itunes.apple.com/lookup?id=${encodeURIComponent(detectedArtistId)}&entity=song&limit=65${countryParam}`, 2400));
    }
    if (detectedArtistName && haveArtistSongs < 32) {
      stage2Jobs.push(fetchSongsTerm(encodeURIComponent(detectedArtistName), 65));
    }
    if (detectedGenre && detectedArtistName && !/^(music|general)$/i.test(detectedGenre) && rawSongRows.length < 70) {
      stage2Jobs.push(fetchSongsTerm(encodeURIComponent(`${detectedGenre} ${detectedArtistName}`), 40));
    }
    if (stage2Jobs.length > 0) {
      const st2 = await Promise.allSettled(stage2Jobs);
      for (const s of st2) {
        if (s && s.status === "fulfilled" && s.value && Array.isArray(s.value.results)) {
          rawSongRows.push(...s.value.results);
        }
      }
    }
  }

  const songs = [];
  const artists = [];
  const playlists = [];
  const seenArt = new Set();
  const seenAlb = new Set();

  const upsertArtist = (name, id, artwork, src = "apple") => {
    const cleanName = String(name || "").trim();
    if (!cleanName || (!intent.wantsInstrumental && ITUNES_JUNK_PERFORMER_RE.test(cleanName))) return;
    const k = foldArtist(cleanName);
    if (!k) return;
    const prov = src === "deezer" ? "deezer" : "apple";
    const fullId = String(id || cleanName).startsWith("artist:")
      ? String(id)
      : `artist:${prov}:${id || cleanName}`;
    if (!seenArt.has(k)) {
      seenArt.add(k);
      artists.push({
        id: fullId,
        kind: "artist",
        name: cleanName,
        artwork: artwork || "/cover-default.jpg",
        source: prov,
        query: cleanName,
      });
    } else {
      const existing = artists.find((x) => foldArtist(x.name) === k);
      if (existing && (!existing.artwork || existing.artwork === "/cover-default.jpg") && artwork && artwork !== "/cover-default.jpg") {
        existing.artwork = artwork;
      }
      if (existing && existing.source !== "apple" && prov === "apple" && /^\d+$/.test(String(id || ""))) {
        existing.id = `artist:apple:${id}`;
        existing.source = "apple";
      }
    }
  };

  if (artistsR && artistsR.status === "fulfilled") {
    for (const a of (artistsR.value && artistsR.value.results) || []) {
      if (!a.artistName) continue;
      upsertArtist(a.artistName, a.artistId || a.artistName, "");
    }
  }

  const targetArtistFold = foldArtist(detectedArtistName || intent.artistHint || "");
  const artistTrackCountInRaw = targetArtistFold
    ? rawSongRows.filter((r) => r && r.artistName && artistMatchesHint(r.artistName, targetArtistFold)).length
    : 0;
  const targetSongFold = intent.songFold || (() => {
    if (!targetArtistFold) return wantQ;
    const artToks = new Set(targetArtistFold.split(" ").filter(Boolean));
    const rem = wantQ.split(" ").filter((w) => !artToks.has(w) && w !== "by").join(" ").trim();
    if (rem) return rem;
    return artistTrackCountInRaw >= 2 ? "" : wantQ;
  })();

  const seenTrackIds = new Set();
  const seenCanonKey = new Set();
  const scoredCandidates = [];

  for (let rawIdx = 0; rawIdx < rawSongRows.length; rawIdx++) {
    const t = rawSongRows[rawIdx];
    if (!t || !t.trackId || t.wrapperType === "artist" || t.wrapperType === "collection") continue;
    if (seenTrackIds.has(t.trackId)) continue;
    seenTrackIds.add(t.trackId);

    const rawTitle = String(t.trackName || "Song").trim();
    const rawArtist = String(t.artistName || "Artist").trim();
    const rawAlbum = String(t.collectionName || "").trim();
    const genreName = String(t.primaryGenreName || "").trim();
    const durSec = Math.round((t.trackTimeMillis || 0) / 1000);
    if (durSec > 0 && (durSec < 45 || durSec > 720)) continue;

    // Prefer real vocal/singing songs and avoid unrelated instrumental/karaoke/tribute tracks
    if (!intent.wantsInstrumental) {
      if (ITUNES_UNRELATED_INSTRUMENTAL_RE.test(rawTitle) || ITUNES_UNRELATED_INSTRUMENTAL_RE.test(rawAlbum)) continue;
      if (ITUNES_JUNK_PERFORMER_RE.test(rawArtist) || ITUNES_JUNK_PERFORMER_RE.test(rawAlbum)) continue;
      if (/^(instrumental|classical|new age|spoken word|comedy|children's music|holiday)$/i.test(genreName) && (!targetArtistFold || !artistMatchesHint(rawArtist, targetArtistFold))) {
        continue;
      }
    }

    const art400 = String(t.artworkUrl100 || "").replace("100x100bb", "400x400bb") || "/cover-default.jpg";
    if (t.artistName) {
      upsertArtist(t.artistName, t.artistId || t.artistName, "");
    }
    if (t.collectionId && t.collectionName && !seenAlb.has(String(t.collectionId))) {
      seenAlb.add(String(t.collectionId));
      playlists.push({
        id: `album:${t.collectionId}`,
        kind: "playlist",
        title: t.collectionName,
        artist: t.artistName || "Apple Music",
        artwork: art400,
        source: "apple",
        query: `${t.collectionName} ${t.artistName || ""}`.trim(),
      });
    }

    const coreTitle = stripDecorations(rawTitle) || rawTitle;
    const titleFold = foldArtist(rawTitle);
    const coreTitleFold = foldArtist(coreTitle);
    const artistFoldVal = foldArtist(rawArtist);
    const featCredit = extractFeaturedArtist(rawTitle);
    const primCredit = rawArtist.split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)[0].trim();
    const combinedText = `${artistFoldVal} ${foldArtist(featCredit)} ${coreTitleFold}`;
    const isRemixOrLive = /\b(remix|live|acoustic|sped\s*up|slowed|reverb|karaoke|instrumental|vip|dub|club\s*mix|extended)\b/i.test(rawTitle);
    const canonKey = `${coreTitleFold}|${foldArtist(primCredit)}${isRemixOrLive ? `|${titleFold}` : ""}`;

    let score = 0;
    let bucket = "related";

    const matchesTargetArtist = Boolean(
      targetArtistFold &&
      (artistMatchesHint(rawArtist, targetArtistFold) ||
       artistMatchesHint(featCredit, targetArtistFold) ||
       (intent.artistFold && (artistMatchesHint(rawArtist, intent.artistFold) || artistMatchesHint(featCredit, intent.artistFold))))
    );
    const matchesTargetTitleExact = Boolean(
      targetSongFold &&
      (coreTitleFold === targetSongFold || titleFold === targetSongFold)
    );
    const matchesTargetTitlePrefix = Boolean(
      targetSongFold &&
      targetSongFold.length >= 3 &&
      (coreTitleFold.startsWith(targetSongFold + " ") ||
       titleFold.startsWith(targetSongFold + " ") ||
       (coreTitleFold.includes(targetSongFold) && Math.abs(coreTitleFold.length - targetSongFold.length) <= 12))
    );

    if (matchesTargetTitleExact && matchesTargetArtist) {
      bucket = "exact_song";
      score += 1000;
      if (!isRemixOrLive) score += 250;
      if (coreTitleFold === targetSongFold) score += 80;
    } else if (matchesTargetTitlePrefix && matchesTargetArtist) {
      bucket = "exact_song";
      score += 820;
      if (!isRemixOrLive) score += 160;
    } else if (matchesTargetTitleExact && !intent.hasExplicitSplit) {
      bucket = "exact_title";
      score += 620;
      if (!isRemixOrLive) score += 120;
    } else if (matchesTargetArtist) {
      bucket = "target_artist";
      score += 480;
      if (artistMatchesHint(primCredit, targetArtistFold || intent.artistFold)) score += 95;
      if (!isRemixOrLive) score += 85;
    } else if (matchesTargetTitleExact || matchesTargetTitlePrefix) {
      bucket = "exact_title";
      score += 410;
      if (!isRemixOrLive) score += 70;
    } else {
      bucket = "related";
      score += 200;
      if (!isRemixOrLive) score += 45;
    }

    for (const tok of intent.allTokens) {
      if (coreTitleFold.includes(tok)) score += 28;
      if (combinedText.includes(tok)) score += 24;
    }
    if (detectedGenre && genreName && foldArtist(genreName) === foldArtist(detectedGenre)) {
      score += 35;
    }
    if (rawIdx < 20) {
      score += Math.max(0, 20 - rawIdx) * 4;
    }
    const queryWantsRemix = /\b(remix|live|acoustic|slowed|sped\s*up)\b/i.test(cleanQ);
    if (isRemixOrLive && !queryWantsRemix) {
      score -= 180;
    }

    const isExplicit = typeof t.isExplicit === "boolean"
      ? t.isExplicit
      : (String(t.trackExplicitness || "").toLowerCase() === "explicit"
        ? true
        : (String(t.trackExplicitness || "").toLowerCase() === "notexplicit" || String(t.trackExplicitness || "").toLowerCase() === "cleaned"
          ? false
          : undefined));

    const songObj = {
      id: `apple:${t.trackId}`,
      source: "apple",
      title: rawTitle,
      artist: rawArtist,
      album: rawAlbum,
      duration: durSec,
      artwork: art400,
      genre: genreName,
      year: t.releaseDate ? String(t.releaseDate).slice(0, 4) : "",
      releaseDate: t.releaseDate || "",
      previewUrl: "",
      playQuery: `${rawTitle} ${rawArtist} official audio`.trim(),
      trackId: t.trackId,
      trackName: rawTitle,
      artistName: rawArtist,
      collectionName: rawAlbum,
      trackTimeMillis: t.trackTimeMillis || 0,
      artworkUrl100: t.artworkUrl100 || "",
      ...(typeof isExplicit === "boolean" ? { isExplicit } : {}),
      ...(t.trackNumber ? { trackNumber: Number(t.trackNumber) || t.trackNumber } : {}),
      ...(t.trackCount ? { trackTotal: Number(t.trackCount) || t.trackCount } : {}),
      ...(t.discNumber ? { discNumber: Number(t.discNumber) || t.discNumber } : {}),
      ...(t.discCount ? { discTotal: Number(t.discCount) || t.discCount } : {}),
      ...(t.collectionArtistName ? { albumArtist: String(t.collectionArtistName).trim() } : {}),
      ...(t.isrc ? { isrc: String(t.isrc).trim() } : {}),
    };

    scoredCandidates.push({ track: songObj, canonKey, bucket, score, isRemixOrLive });
  }

  scoredCandidates.sort((a, b) => b.score - a.score);
  const uniqueCandidates = [];
  for (const c of scoredCandidates) {
    if (seenCanonKey.has(c.canonKey)) continue;
    seenCanonKey.add(c.canonKey);
    uniqueCandidates.push(c);
  }

  const exactSongs = uniqueCandidates.filter((c) => c.bucket === "exact_song");
  const targetArtistSongs = uniqueCandidates.filter((c) => c.bucket === "target_artist");
  const exactTitleSongs = uniqueCandidates.filter((c) => c.bucket === "exact_title");
  const relatedSongs = uniqueCandidates.filter((c) => c.bucket === "related");

  const isArtistQueryIntent = Boolean(
    targetArtistFold &&
    targetArtistSongs.length >= 2 &&
    (targetArtistFold === wantQ || targetArtistFold === "the " + wantQ || targetArtistFold.startsWith(wantQ + " "))
  );

  const pushOrdered = (item) => {
    if (!item || songs.length >= maxSongs) return;
    if (!songs.some((x) => x.id === item.track.id)) {
      songs.push(item.track);
    }
  };

  if (exactSongs.length > 0) {
    pushOrdered(exactSongs[0]);
    if (exactSongs[1] && !exactSongs[1].isRemixOrLive) {
      pushOrdered(exactSongs[1]);
    }
  } else if (!isArtistQueryIntent && exactTitleSongs.length > 0) {
    for (const et of exactTitleSongs.slice(0, 2)) pushOrdered(et);
  }

  let ai = 0;
  let ti = exactSongs.length === 0 && !isArtistQueryIntent ? 2 : 0;
  let ri = 0;
  let exRest = exactSongs.length > 1 && !exactSongs[1].isRemixOrLive ? 2 : 1;
  while (songs.length < maxSongs && (ai < targetArtistSongs.length || ti < exactTitleSongs.length || ri < relatedSongs.length || exRest < exactSongs.length)) {
    if (ai < targetArtistSongs.length) pushOrdered(targetArtistSongs[ai++]);
    if (ai < targetArtistSongs.length) pushOrdered(targetArtistSongs[ai++]);
    if (intent.hasExplicitSplit && ai < targetArtistSongs.length) pushOrdered(targetArtistSongs[ai++]);
    if (ti < exactTitleSongs.length) pushOrdered(exactTitleSongs[ti++]);
    else if (exRest < exactSongs.length) pushOrdered(exactSongs[exRest++]);
    if (ri < relatedSongs.length) pushOrdered(relatedSongs[ri++]);
    if (!intent.hasExplicitSplit && ri < relatedSongs.length) pushOrdered(relatedSongs[ri++]);
  }
  // Secondary fallback if specific entity search returned empty
  if (!songs.length && Date.now() >= itunesRateLimitedUntil) {
    try {
      const fb = await fetchItunes(`https://itunes.apple.com/search?term=${qClean}&media=music&limit=50`);
      for (const t of (fb && fb.results) || []) {
        if (!t.trackId || !t.trackName) continue;
        const art400 = String(t.artworkUrl100 || "").replace("100x100bb", "400x400bb") || "/cover-default.jpg";
        const isExp = typeof t.isExplicit === "boolean"
          ? t.isExplicit
          : (String(t.trackExplicitness || "").toLowerCase() === "explicit"
            ? true
            : (String(t.trackExplicitness || "").toLowerCase() === "notexplicit" || String(t.trackExplicitness || "").toLowerCase() === "cleaned"
              ? false
              : undefined));
        songs.push({
          id: `apple:${t.trackId}`,
          source: "apple",
          title: t.trackName,
          artist: t.artistName || "Artist",
          album: t.collectionName || "",
          duration: Math.round((t.trackTimeMillis || 0) / 1000),
          artwork: art400,
          genre: t.primaryGenreName || "",
          year: t.releaseDate ? String(t.releaseDate).slice(0, 4) : "",
          releaseDate: t.releaseDate || "",
          previewUrl: "",
          playQuery: `${t.trackName || ""} ${t.artistName || ""} official audio`.trim(),
          trackId: t.trackId,
          trackName: t.trackName,
          artistName: t.artistName || "Artist",
          collectionName: t.collectionName || "",
          trackTimeMillis: t.trackTimeMillis || 0,
          artworkUrl100: t.artworkUrl100 || "",
          ...(typeof isExp === "boolean" ? { isExplicit: isExp } : {}),
          ...(t.trackNumber ? { trackNumber: Number(t.trackNumber) || t.trackNumber } : {}),
          ...(t.trackCount ? { trackTotal: Number(t.trackCount) || t.trackCount } : {}),
          ...(t.discNumber ? { discNumber: Number(t.discNumber) || t.discNumber } : {}),
          ...(t.discCount ? { discTotal: Number(t.discCount) || t.discCount } : {}),
          ...(t.collectionArtistName ? { albumArtist: String(t.collectionArtistName).trim() } : {}),
          ...(t.isrc ? { isrc: String(t.isrc).trim() } : {}),
        });
        if (t.artistName) {
          upsertArtist(t.artistName, t.artistId || t.artistName, "");
        }
      }
    } catch {}
  }
  // Tertiary studio catalog fallback when itunes.apple.com rate-limits the server IP
  if (!songs.length) {
    try {
      const dzFb = await fetchJSON(`https://api.deezer.com/search?q=${qClean}&limit=50`, {}, 5000);
      for (const d of (dzFb && dzFb.data) || []) {
        if (!d || !d.id || !d.title) continue;
        const aName = (d.artist && d.artist.name) || "Artist";
        const cName = (d.album && d.album.title) || "";
        const artUrl = (d.album && (d.album.cover_big || d.album.cover_medium)) || (d.artist && d.artist.picture_big) || "/cover-default.jpg";
        const durSec = Number(d.duration) || 0;
        const isExpDz = typeof d.isExplicit === "boolean"
          ? d.isExplicit
          : (d.explicit_lyrics === true || d.explicit_content_lyrics === 1
            ? true
            : ((d.explicit_lyrics === false && (d.explicit_content_lyrics === 0 || d.explicit_content_lyrics === 2 || d.explicit_content_lyrics === 3))
              ? false
              : undefined));
        songs.push({
          id: `apple:${d.id}`,
          source: "apple",
          title: d.title,
          artist: aName,
          album: cName,
          duration: durSec,
          artwork: artUrl,
          genre: "",
          year: d.release_date ? String(d.release_date).slice(0, 4) : "",
          releaseDate: d.release_date || "",
          previewUrl: "",
          playQuery: `${d.title} ${aName} official audio`.trim(),
          trackId: d.id,
          trackName: d.title,
          artistName: aName,
          collectionName: cName,
          trackTimeMillis: durSec * 1000,
          artworkUrl100: artUrl,
          _synthesized: true,
          ...(typeof isExpDz === "boolean" ? { isExplicit: isExpDz } : {}),
          ...(d.track_position ? { trackNumber: Number(d.track_position) || d.track_position } : {}),
          ...(d.disk_number ? { discNumber: Number(d.disk_number) || d.disk_number } : {}),
          ...((d.album && d.album.artist && (d.album.artist.name || d.album.artist)) ? { albumArtist: String(d.album.artist.name || d.album.artist).trim() } : {}),
          ...(d.isrc ? { isrc: String(d.isrc).trim() } : {}),
        });
        upsertArtist(aName, (d.artist && d.artist.id) || aName, (d.artist && (d.artist.picture_big || d.artist.picture_medium)) || "", "deezer");
        if (d.album && d.album.id && cName && !seenAlb.has(String(d.album.id))) {
          seenAlb.add(String(d.album.id));
          playlists.push({
            id: `deezer-album:${d.album.id}`,
            kind: "playlist",
            title: cName,
            artist: aName,
            artwork: artUrl,
            source: "deezer",
            query: `${cName} ${aName}`.trim(),
          });
        }
      }
    } catch {}
  }
  // Quaternary YouTube Music catalog fallback when both iTunes and Deezer rate-limit datacenter IPs
  if (!songs.length) {
    try {
      const ytFb = await searchYouTube(`${intent.cleanQuery || cleanQ} official audio`, country || "US", true);
      if (Array.isArray(ytFb)) {
        for (const yt of ytFb) {
          if (!yt || !yt.title) continue;
          const trackId = yt.videoId || String(yt.id || "").replace(/^yt:/, "") || cleanQ;
          const aName = yt.artist || "Artist";
          const cName = yt.album || "";
          const artUrl = yt.artwork || "/cover-default.jpg";
          const durSec = Number(yt.duration) || 0;
          songs.push({
            id: `apple:${trackId}`,
            source: "apple",
            title: yt.title,
            artist: aName,
            album: cName,
            duration: durSec,
            artwork: artUrl,
            genre: "",
            year: "",
            previewUrl: "",
            playQuery: `${yt.title} ${aName} official audio`.trim(),
            trackId,
            trackName: yt.title,
            artistName: aName,
            collectionName: cName,
            trackTimeMillis: durSec * 1000,
            artworkUrl100: artUrl,
          });
          if (aName && !/^(youtube|unknown|various artists)$/i.test(aName)) {
            upsertArtist(aName, aName, "");
          }
          if (songs.length >= 50) break;
        }
      }
    } catch {}
  }
  if (artists.length > 1 && (wantQ || targetArtistFold)) {
    artists.sort((a, b) => {
      const na = foldArtist(a.name);
      const nb = foldArtist(b.name);
      const exactA = (targetArtistFold && na === targetArtistFold) ? 2 : na === wantQ ? 1 : 0;
      const exactB = (targetArtistFold && nb === targetArtistFold) ? 2 : nb === wantQ ? 1 : 0;
      if (exactA !== exactB) return exactB - exactA;
      const prefA = na.startsWith(wantQ) ? 1 : 0;
      const prefB = nb.startsWith(wantQ) ? 1 : 0;
      if (prefA !== prefB) return prefB - prefA;
      const incA = (na.includes(wantQ) || (na.length >= 3 && wantQ.includes(na))) ? 1 : 0;
      const incB = (nb.includes(wantQ) || (nb.length >= 3 && wantQ.includes(nb))) ? 1 : 0;
      if (incA !== incB) return incB - incA;
      return na.length - nb.length;
    });
  }
  if (albumsR && albumsR.status === "fulfilled") {
    for (const al of (albumsR.value && albumsR.value.results) || []) {
      if (!al.collectionId) continue;
      const k = String(al.collectionId);
      if (!seenAlb.has(k)) {
        seenAlb.add(k);
        const art400 = String(al.artworkUrl100 || "").replace("100x100bb", "400x400bb") || "/cover-default.jpg";
        playlists.push({
          id: `album:${al.collectionId}`,
          kind: "playlist",
          title: al.collectionName || "Album",
          artist: al.artistName || "Apple Music",
          artwork: art400,
          source: "apple",
          query: `${al.collectionName || ""} ${al.artistName || ""}`.trim(),
        });
        if (al.artistName) {
          upsertArtist(al.artistName, al.artistId || al.artistName, "");
        }
      }
    }
  }
  const res = { songs, artists, playlists };
  if (songs.length || artists.length) {
    if (itunesCache.size > 500) {
      const firstKey = itunesCache.keys().next().value;
      if (firstKey) itunesCache.delete(firstKey);
    }
    itunesCache.set(cacheKey, { val: res, exp: Date.now() + ITUNES_CACHE_TTL });
  }
  return res;
}

const appleRssCache = new Map();
const APPLE_RSS_TTL = 20 * 60 * 1000;

export async function appleRssMostPlayed(country = "IN", limit = 50) {
  const cc = String(country || "IN").toLowerCase().trim();
  const n = Math.max(10, Math.min(50, Number(limit) || 50));
  const cacheKey = `${cc}:${n}`;
  const hit = appleRssCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.val;

  try {
    const data = await fetchJSON(
      `https://rss.applemarketingtools.com/api/v2/${encodeURIComponent(cc)}/music/most-played/${n}/songs.json`,
      {},
      5000
    );
    const results = (data && data.feed && Array.isArray(data.feed.results)) ? data.feed.results : [];
    const songs = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || !r.name) continue;
      const trackId = String(r.id || `${cc}_${i}`);
      const title = String(r.name || "Song").trim();
      const artist = String(r.artistName || "Artist").trim();
      const art400 = String(r.artworkUrl100 || "").replace(/\d+x\d+bb/, "600x600bb") || "/cover-default.jpg";
      const genreName = (Array.isArray(r.genres) && r.genres[0] && r.genres[0].name) ? String(r.genres[0].name) : "";
      const relDate = String(r.releaseDate || "").trim();
      songs.push({
        id: `apple:${trackId}`,
        source: "apple",
        title,
        artist,
        album: "",
        duration: 210,
        artwork: art400,
        genre: genreName,
        year: relDate ? relDate.slice(0, 4) : "",
        releaseDate: relDate,
        chartRank: i + 1,
        previewUrl: "",
        playQuery: `${title} ${artist} official audio`.trim(),
        trackId,
        trackName: title,
        artistName: artist,
        collectionName: "",
        trackTimeMillis: 210000,
        artworkUrl100: art400,
      });
    }
    if (songs.length) {
      if (appleRssCache.size > 100) {
        const firstKey = appleRssCache.keys().next().value;
        if (firstKey) appleRssCache.delete(firstKey);
      }
      appleRssCache.set(cacheKey, { val: songs, exp: Date.now() + APPLE_RSS_TTL });
    }
    return songs;
  } catch {
    return [];
  }
}

export async function audiusSearch(query) {
  const q = encodeURIComponent(query);
  const endpoints = [
    `https://discoveryprovider.audius.co/v1/tracks/search?query=${q}&app_name=${APP_NAME}&limit=30`,
    `https://api.audius.co/v1/tracks/search?query=${q}&app_name=${APP_NAME}&limit=30`,
  ];
  try {
    const data = await Promise.any(endpoints.map((ep) => fetchJSON(ep, {}, 4000)));
    return ((data && data.data) || []).map(mapAudiusTrack).filter(Boolean);
  } catch {
    return [];
  }
}

export async function audiusTrending(genre) {
  const qs = new URLSearchParams({ app_name: APP_NAME, limit: "24" });
  if (genre) qs.set("genre", genre);
  const data = await fetchJSON(`https://api.audius.co/v1/tracks/trending?${qs}`);
  return (data.data || []).map(mapAudiusTrack).filter(Boolean);
}

export async function audiusUnderground() {
  const data = await fetchJSON(
    `https://api.audius.co/v1/tracks/trending/underground?app_name=${APP_NAME}&limit=18`
  );
  return (data.data || []).map(mapAudiusTrack).filter(Boolean);
}

export async function radioBrowser(path, extraHeaders = {}) {
  const attempts = RADIO_HOSTS.map((host) =>
    fetchJSON(`${host}${path}`, {
      headers: { "User-Agent": `${APP_NAME}/${APP_VERSION}`, ...extraHeaders },
    }, 3500)
  );
  try {
    return await Promise.any(attempts);
  } catch {
    throw new Error("radio directory failed");
  }
}

export async function audiusStreamUrl(trackId) {
  const id = encodeURIComponent(String(trackId || "").replace(/[^\w-]/g, ""));
  if (!id) throw new Error("bad track");

  // Fast path: resolve 302 redirect directly from healthy Audius discovery/stream endpoints.
  // Audius stream endpoint redirects (302) to an active, load-balanced validator node in ~150ms.
  const endpoints = [
    `https://api.audius.co/v1/tracks/${id}/stream?app_name=${APP_NAME}`,
    `https://discoveryprovider.audius.co/v1/tracks/${id}/stream?app_name=${APP_NAME}`,
  ];

  for (const ep of endpoints) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(ep, {
        redirect: "manual",
        headers: { "User-Agent": `${APP_NAME}/${APP_VERSION}` },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (loc) return loc;
      }
      if (res.status === 200) return ep;
      // If primary gateway explicitly reports 404/410 (deleted or non-existent track), fail fast
      if (res.status === 404 || res.status === 410) break;
    } catch {}
  }

  // Fallback: check track metadata if stream redirect wasn't returned directly
  try {
    const data = await fetchJSON(`https://api.audius.co/v1/tracks/${id}?app_name=${APP_NAME}`, {}, 2500);
    const t = (data && data.data) || {};
    if (t.is_delete || t.is_streamable === false) return "";
    if (t.stream && t.stream.url) return t.stream.url;
  } catch {}

  return `https://api.audius.co/v1/tracks/${id}/stream?app_name=${APP_NAME}`;
}

let cachedScClientId = "so5r9Dsxv6jJRgHa5fGXfevkxr4VgNJf";
let cachedScClientIdExp = 0;

async function getSoundCloudClientId() {
  if (cachedScClientId && Date.now() < cachedScClientIdExp) return cachedScClientId;
  try {
    const home = await fetchText("https://soundcloud.com", {}, 3000);
    const scripts = [...home.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
    for (const s of scripts.slice(-3)) {
      const js = await fetchText(s, {}, 3000);
      const m = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{32})"/);
      if (m && m[1]) {
        cachedScClientId = m[1];
        cachedScClientIdExp = Date.now() + 60 * 60 * 1000;
        return cachedScClientId;
      }
    }
  } catch {}
  return cachedScClientId;
}

export async function soundcloudStreamForQuery(title, artist = "", allowCoverOrEdit = false) {
  const cleanTitle = String(title || "").trim();
  const cleanArtist = String(artist || "").trim();
  if (!cleanTitle) return null;
  const coreTitle = cleanTitle
    .replace(/\s*[\[(][^)\]]*(?:feat\.?|ft\.?|featuring|with|from\b|official|video|audio|lyric|remaster|version)[^)\]]*[)\]]/gi, "")
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
    .trim() || cleanTitle;
  const artistTokens = cleanArtist
    .replace(/\s*[\[(]?\s*(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
    .split(/\s*(?:,|&|\/|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)
    .map((s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim())
    .filter((s) => s.length >= 2);
  const wantCore = coreTitle.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const wantIsRemix = /\b(remix|bootleg|flip|mashup|cover|sped\s*up|slowed|reverb|nightcore|8d|edit|remake|live|acoustic|instrumental|karaoke)\b/i.test(cleanTitle);

  const cid = await getSoundCloudClientId();
  if (!cid) return null;
  const q = `${coreTitle} ${cleanArtist.split(",")[0] || ""}`.trim();
  const data = await fetchJSON(
    `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${encodeURIComponent(cid)}&limit=20`,
    {},
    3500
  ).catch(() => null);
  const collection = (data && Array.isArray(data.collection)) ? data.collection : [];
  if (!collection.length) return null;

  const candidates = [];
  for (const t of collection) {
    if (!t || !t.media || !Array.isArray(t.media.transcodings)) continue;
    const durMs = Number(t.duration) || 0;
    const fullDurMs = Number(t.full_duration) || durMs;
    // Reject 30s Go+ previews (where duration is 30000ms != full_duration) and clips < 90s or > 480s
    if (durMs < 90000 || durMs > 480000 || Math.abs(durMs - fullDurMs) > 5000) continue;
    const prog = t.media.transcodings.find((x) => x && x.format && x.format.protocol === "progressive" && x.url);
    if (!prog) continue;
    const rawTitle = String(t.title || "");
    const rawUser = String((t.user && (t.user.username || t.user.permalink)) || "");
    const normTitle = rawTitle.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const normUser = rawUser.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const combined = `${normTitle} ${normUser}`;
    if (!wantCore || !normTitle.includes(wantCore)) continue;
    const artistOk = !artistTokens.length || artistTokens.some((tok) => combined.includes(tok));
    if (!artistOk) continue;
    const isRemix = /\b(remix|bootleg|flip|mashup|cover|sped\s*up|slowed|reverb|nightcore|8d|bass\s*boosted|edit|remake|karaoke|instrumental|live|acoustic|tribute|type\s*beat|refix)\b/i.test(`${rawTitle} ${rawUser}`);
    if (!wantIsRemix && isRemix && !allowCoverOrEdit) continue;
    const durSec = Math.round(durMs / 1000);
    const userMatchesArtist = artistTokens.length > 0 && artistTokens.some((tok) => normUser.includes(tok));
    const score = (isRemix ? 0 : 100) + (userMatchesArtist ? 40 : 0) - Math.abs(durSec - 205) * 0.2;
    candidates.push({ progUrl: prog.url, duration: durSec, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates.slice(0, 2)) {
    try {
      const sRes = await fetchJSON(`${c.progUrl}?client_id=${encodeURIComponent(cid)}`, {}, 2500);
      if (sRes && sRes.url) {
        return {
          url: sRes.url,
          format: "mp3",
          mimeType: "audio/mpeg",
          quality: "128k",
          duration: c.duration,
          source: "soundcloud",
          isPreview: false,
        };
      }
    } catch {}
  }
  return null;
}

export async function radioSearch(query, limit = 24, quality, codec) {
  const params = new URLSearchParams({
    limit: String(Math.max(limit * 3, 24)),
    hidebroken: "true",
    order: query ? "votes" : "clickcount",
    reverse: "true",
    lastcheckok: "true",
  });
  if (query) params.set("name", query);
  let floor = 0;
  let ceil = 0;
  if (quality === "low") ceil = 96;
  else if (quality === "standard") floor = 128;
  else if (quality === "high") floor = 192;
  else if (quality === "highest") floor = 320;
  if (ceil) params.set("bitrateMax", String(ceil));
  if (floor) params.set("bitrateMin", String(floor));
  const data = await radioBrowser(`/json/stations/search?${params}`);
  let rows = (data || []).filter(
    (s) => s.url_resolved && Number(s.hls) !== 1 && !/\.m3u8(\?|$)/i.test(s.url_resolved)
  );
  if (ceil) rows = rows.filter((s) => !s.bitrate || Number(s.bitrate) <= ceil);
  if (floor) rows = rows.filter((s) => !s.bitrate || Number(s.bitrate) >= floor);
  rows.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
  const want = String(codec || "auto").toLowerCase();
  if (want !== "auto") rows = rows.filter((s) => codecMatch(s.codec, want));
  return rows.slice(0, limit)
    .map((s) => ({
      id: `radio:${s.stationuuid}`,
      source: "radio",
      stationId: s.stationuuid,
      title: (s.name || "Radio").trim(),
      artist: [s.country, s.tags].filter(Boolean).join(" · ") || "Live radio",
      album: s.codec || "Radio",
      duration: 0,
      artwork: s.favicon || "/cover-default.jpg",
      streamUrl: s.url_resolved,
      homepage: s.homepage || "",
      bitrate: s.bitrate || 0,
      codec: s.codec || "",
    }));
}

export async function audiusUserSearch(query) {
  const data = await fetchJSON(
    `https://api.audius.co/v1/users/search?query=${encodeURIComponent(query)}&app_name=${APP_NAME}&limit=8`
  );
  return (data.data || []).map((u) => ({
    id: u.id,
    handle: u.handle,
    name: u.name || u.handle,
    artwork: (u.profile_picture && (u.profile_picture["480x480"] || u.profile_picture["150x150"])) || "/cover-default.jpg",
    followerCount: u.follower_count || 0,
  }));
}

export async function audiusUserTracks(userId) {
  const data = await fetchJSON(
    `https://api.audius.co/v1/users/${encodeURIComponent(userId)}/tracks?app_name=${APP_NAME}&limit=12`
  );
  return (data.data || []).map(mapAudiusTrack).filter(Boolean);
}

function parseElrcLineWordsServer(rawLineBody, lineStartSec = 0, offsetSec = 0) {
  const raw = String(rawLineBody || "").replace(/\[\d+:\d+(?:\.\d+)?\]/g, "").trim();
  const tags = [...raw.matchAll(/<(\d+):(\d+(?:\.\d+)?)>/g)];
  const cleanText = raw.replace(/<\d+:\d+(?:\.\d+)?>/g, "").replace(/\s{2,}/g, " ").trim();
  if (tags.length < 2 || !cleanText) {
    return { text: cleanText, words: null, hasExactWordTiming: false };
  }
  const baseSec = Math.max(0, Number(lineStartSec) || 0);
  const segments = [];
  const firstIdx = tags[0].index || 0;
  const prefix = raw.slice(0, firstIdx);
  if (prefix.trim()) {
    segments.push({ t: baseSec, rawText: prefix, spaceBefore: false });
  }
  for (let i = 0; i < tags.length; i++) {
    const m = tags[i];
    const nextIdx = i + 1 < tags.length ? tags[i + 1].index : raw.length;
    const rawSec = Number(m[1]) * 60 + Number(m[2]) - (Number(offsetSec) || 0);
    const t = Number.isFinite(rawSec) ? Math.max(0, rawSec) : baseSec;
    const chunk = raw.slice(m.index + m[0].length, nextIdx);
    if (!chunk.trim()) continue;
    const prevTrail = segments.length > 0 && /\s$/.test(segments[segments.length - 1].rawText);
    segments.push({
      t,
      rawText: chunk,
      spaceBefore: segments.length > 0 && (/^\s/.test(chunk) || prevTrail),
    });
  }
  if (segments.length < 2) return { text: cleanText, words: null, hasExactWordTiming: false };
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].t < segments[i - 1].t) segments[i].t = segments[i - 1].t;
  }
  const words = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const nextT = i + 1 < segments.length ? segments[i + 1].t : null;
    const tokens = seg.rawText.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const minTokenDur = Math.max(0.24, Math.min(2.2, 0.2 + seg.rawText.trim().length * 0.085));
    const spanEnd = nextT !== null && nextT > seg.t
      ? Math.min(nextT, seg.t + Math.max(minTokenDur, tokens.length * 0.65))
      : seg.t + minTokenDur;
    const span = Math.max(0.12, spanEnd - seg.t);
    const weights = tokens.map((tk) => Math.max(1.5, tk.replace(/[^\p{L}\p{N}]/gu, "").length || tk.length));
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = seg.t;
    for (let ti = 0; ti < tokens.length; ti++) {
      const wDur = (weights[ti] / totalW) * span;
      const t0 = Number(cursor.toFixed(3));
      cursor += wDur;
      const t1 = Number(Math.max(t0 + 0.06, cursor).toFixed(3));
      words.push({
        w: tokens[ti],
        t: t0,
        end: t1,
        spaceBefore: ti === 0 ? (words.length > 0 && seg.spaceBefore) : true,
      });
    }
  }
  if (words.length < 2) return { text: cleanText, words: null, hasExactWordTiming: false };
  const rebuilt = words.map((item, idx) => `${idx > 0 && item.spaceBefore ? " " : ""}${item.w}`).join("").trim();
  return { text: rebuilt || cleanText, words, hasExactWordTiming: true };
}

export function parseLyricsHit(hit) {
  if (!hit || hit.instrumental) return null;
  const synced = [];
  let offsetSec = 0;
  if (hit.syncedLyrics) {
    for (const rawLine of String(hit.syncedLyrics).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const offMatch = line.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
      if (offMatch) {
        offsetSec = (Number(offMatch[1]) || 0) / 1000;
        continue;
      }
      if (/^\[(ti|ar|al|au|by|length|re|ve):/i.test(line)) continue;
      const tags = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      if (tags.length > 0) {
        const lineBody = line.replace(/\[\d+:\d+(?:\.\d+)?\]/g, "");
        const primarySec = Number(tags[0][1]) * 60 + Number(tags[0][2]) - offsetSec;
        const elrc = tags.length === 1
          ? parseElrcLineWordsServer(lineBody, Math.max(0, Number.isFinite(primarySec) ? primarySec : 0), offsetSec)
          : {
              text: lineBody.replace(/<\d+:\d+(?:\.\d+)?>/g, "").replace(/\s{2,}/g, " ").trim(),
              words: null,
              hasExactWordTiming: false,
            };
        for (const m of tags) {
          const rawSec = Number(m[1]) * 60 + Number(m[2]) - offsetSec;
          if (Number.isFinite(rawSec)) {
            const clampedSec = Math.max(0, rawSec);
            const entry = { t: Number(clampedSec.toFixed(2)), text: elrc.text };
            if (elrc.hasExactWordTiming && elrc.words) {
              entry.words = elrc.words;
              entry.exactWords = true;
            }
            synced.push(entry);
          }
        }
      }
    }
    synced.sort((a, b) => a.t - b.t);
    for (let i = 0; i < synced.length - 1; i++) {
      const row = synced[i];
      const nextT = synced[i + 1].t;
      if (row && Array.isArray(row.words) && row.words.length && nextT > row.t) {
        const lastW = row.words[row.words.length - 1];
        if (lastW.end > nextT) lastW.end = Number(Math.max(lastW.t + 0.04, nextT).toFixed(3));
      }
    }
  }
  const plainFallback = synced.length ? synced.map((r) => r.text).filter(Boolean).join("\n") : "";
  const lyrics = String(hit.plainLyrics || plainFallback || "").trim();
  if (!lyrics && !synced.length) return null;
  const hasWordTiming = synced.some((r) => Boolean(r && r.exactWords));
  return {
    lyrics,
    synced,
    hasWordTiming,
    lrcOffsetMs: Math.round(offsetSec * 1000),
    title: hit.trackName,
    artist: hit.artistName,
    duration: Number(hit.duration) || 0,
  };
}

function normLyricToken(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\u00c0-\u024f\u0400-\u04ff\u0600-\u06ff\u0900-\u0dff\u0e00-\u0e7f\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const LYRIC_ALT_VERSION_RE = /\b(slowed(?:\s*\+\s*reverb)?|sped\s*up|nightcore|remix|live|karaoke|cover|mtv\s*unplugged|unplugged|acoustic|instrumental|symphonic|orchestral|stripped|piano\s*version|tribute|mixed|dj\s*mix|mashup|8d|reverb)\b/i;
const MUSIC_VIDEO_SIGNAL_RE = /\b(official\s+(?:music\s+)?video|music\s+video|official\s+hd\s+video|official\s+4k\s+video|lyric\s+video|lyrics?\s+video|visuali[sz]er|m\/v|\bmv\b|short\s+film|director'?s?\s+cut|extended\s+video)\b/i;

function hasMusicVideoSignals(title, album = "") {
  return MUSIC_VIDEO_SIGNAL_RE.test(`${String(title || "")} ${String(album || "")}`);
}

function parseDurationStringSec(val) {
  if (val == null) return 0;
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1000 ? Math.round(val / 1000) : Math.round(val);
  }
  const s = String(val || "").trim();
  if (!s) return 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 1000 ? Math.round(n / 1000) : Math.round(n);
  }
  const parts = s.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
  if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return 0;
}

function extractVersionSet(text) {
  const out = new Set();
  const matches = String(text || "").match(/\b(slowed(?:\s*\+\s*reverb)?|sped\s*up|nightcore|remix|live|karaoke|cover|mtv\s*unplugged|unplugged|acoustic|instrumental|symphonic|orchestral|stripped|piano\s*version|tribute|mixed|dj\s*mix|mashup|8d)\b/gi) || [];
  for (const m of matches) {
    let norm = m.toLowerCase().replace(/\s+/g, " ").trim();
    if (norm === "mtv unplugged") norm = "unplugged";
    out.add(norm);
  }
  return out;
}

function areVersionSetsCompatible(wantTitleAndAlbum, candTitleAndAlbum) {
  const want = extractVersionSet(wantTitleAndAlbum);
  const cand = extractVersionSet(candTitleAndAlbum);
  for (const q of want) {
    if (!cand.has(q)) return false;
  }
  for (const q of cand) {
    if (!want.has(q)) return false;
  }
  return true;
}

const KUGOU_KRC_XOR_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

function decodeBase64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  if (!clean) return new Uint8Array(0);
  if (typeof atob === "function") {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  }
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(clean, "base64"));
  }
  return new Uint8Array(0);
}

export async function decodeKugouKrcBase64(b64) {
  const raw = decodeBase64ToBytes(b64);
  if (raw.length <= 4) return "";
  // Must start with "krc1" header
  if (raw[0] !== 107 || raw[1] !== 114 || raw[2] !== 99 || raw[3] !== 49) return "";
  const payload = new Uint8Array(raw.length - 4);
  for (let i = 0; i < payload.length; i++) {
    payload[i] = raw[i + 4] ^ KUGOU_KRC_XOR_KEY[i % KUGOU_KRC_XOR_KEY.length];
  }
  if (typeof DecompressionStream === "function") {
    const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream("deflate"));
    return await new Response(stream).text();
  }
  return "";
}

export function isKugouIntroMetadataLine(text, sec, idx, metaTitle = "", metaArtist = "") {
  const s = String(text || "").trim();
  if (!s) return true;
  if (sec < 20 && /^(?:lyrics|composed|written|produced|arranged|mixed|mastered|recorded|vocal|music|words|mixing|mastering)\s*(?:by)?\s*[:：]|^(?:作词|作曲|编曲|制作人?|混音|母带|监制|和声|吉他|贝斯|鼓|录音|统筹|出品|词曲|演唱)\s*[:：]/i.test(s)) {
    return true;
  }
  if (sec < 15 && (/^(?:℗|©|tme\b|版权|未经|腾讯音乐)/i.test(s) || /\ball rights reserved\b/i.test(s))) {
    return true;
  }
  if (idx <= 1 && sec < 12 && /^.{1,80}\s+[-–—]\s+.{1,80}$/.test(s)) {
    return true;
  }
  if (idx <= 1 && sec < 10 && metaTitle && metaArtist) {
    const ns = normLyricToken(s);
    const nt = normLyricToken(metaTitle);
    const na = normLyricToken(metaArtist);
    if (ns && nt && na && ns.includes(nt) && ns.includes(na) && ns.length <= nt.length + na.length + 14) {
      return true;
    }
  }
  return false;
}

export function parseKugouKrc(krcText, fallbackMeta = {}) {
  const rawStr = String(krcText || "").trim();
  if (!rawStr) return null;
  let offsetSec = 0;
  let metaTi = String(fallbackMeta.trackName || fallbackMeta.title || "").trim();
  let metaAr = String(fallbackMeta.artistName || fallbackMeta.artist || "").trim();
  let metaTotalMs = Number(fallbackMeta.duration) ? Number(fallbackMeta.duration) * 1000 : 0;

  const offM = rawStr.match(/\[offset:\s*([+-]?\d+)\s*\]/i);
  if (offM) offsetSec = (Number(offM[1]) || 0) / 1000;
  const tiM = rawStr.match(/\[ti:([^\]]*)\]/i);
  if (tiM && tiM[1].trim()) metaTi = tiM[1].trim();
  const arM = rawStr.match(/\[ar:([^\]]*)\]/i);
  if (arM && arM[1].trim()) metaAr = arM[1].trim();
  const totM = rawStr.match(/\[total:(\d+)\]/i);
  if (totM && Number(totM[1]) > 0) metaTotalMs = Number(totM[1]);

  const synced = [];
  const rawLines = rawStr.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    let line = rawLines[lineIdx].trim();
    if (!line) continue;
    // Strip leading metadata tags if multiple tags share line 0 (e.g. [ti:...][language:...][702,1121]...)
    line = line.replace(/^(?:\[[a-zA-Z]+:[^\]]*\]\s*)+/, "").trim();
    if (!line) continue;
    const lm = line.match(/^\[(\d+),(\d+)\](.*)$/);
    if (!lm) continue;

    const lineStartMs = Number(lm[1]) || 0;
    const lineDurMs = Number(lm[2]) || 0;
    const body = lm[3] || "";
    const lineSec = Math.max(0, lineStartMs / 1000 - offsetSec);

    const tokenRe = /<(-?\d+),(\d+)(?:,-?\d+)?>([^<]*)/g;
    const matches = [...body.matchAll(tokenRe)];
    if (!matches.length) {
      const plainLine = body.replace(/<[^>]+>/g, "").replace(/\s{2,}/g, " ").trim();
      if (!plainLine || isKugouIntroMetadataLine(plainLine, lineSec, synced.length, metaTi, metaAr)) continue;
      synced.push({ t: Number(lineSec.toFixed(2)), text: plainLine });
      continue;
    }

    const words = [];
    let prevEndedSpace = false;
    for (let mi = 0; mi < matches.length; mi++) {
      const m = matches[mi];
      const offMs = Number(m[1]) || 0;
      const durMs = Math.max(35, Number(m[2]) || 120);
      const rawTok = m[3] || "";
      const hasLeadingSpace = /^\s/.test(rawTok);
      const hasTrailingSpace = /\s$/.test(rawTok);
      const trimmedTok = rawTok.trim();
      if (!trimmedTok) {
        if (rawTok.length > 0) prevEndedSpace = true;
        continue;
      }

      // Split if a single KRC word span encloses whitespace-delimited words
      const subWords = trimmedTok.split(/\s+/).filter(Boolean);
      const wt = Math.max(lineSec, (lineStartMs + offMs) / 1000 - offsetSec);
      const spanDur = durMs / 1000;
      const totalChars = subWords.reduce((acc, sw) => acc + Math.max(1, sw.length), 0) || 1;
      let cursor = wt;
      for (let si = 0; si < subWords.length; si++) {
        const sw = subWords[si];
        const subDur = subWords.length === 1 ? spanDur : Math.max(0.05, (Math.max(1, sw.length) / totalChars) * spanDur);
        let t0 = cursor;
        if (words.length > 0 && t0 < words[words.length - 1].t) {
          t0 = words[words.length - 1].t;
        }
        cursor = t0 + subDur;
        const t1 = Math.max(t0 + 0.04, cursor);
        words.push({
          w: sw,
          t: Number(t0.toFixed(3)),
          end: Number(t1.toFixed(3)),
          spaceBefore: words.length > 0 && (si > 0 || prevEndedSpace || hasLeadingSpace),
        });
      }
      prevEndedSpace = hasTrailingSpace;
    }

    if (!words.length) continue;
    const text = words.map((w, wi) => `${wi > 0 && w.spaceBefore ? " " : ""}${w.w}`).join("").trim();
    if (!text || isKugouIntroMetadataLine(text, lineSec, synced.length, metaTi, metaAr)) continue;

    // Preserve actual word onset as line timing if later than metadata bracket, keeping lineSec as lower bound
    const firstWordT = Number(words[0].t);
    const effectiveLineT = Number.isFinite(firstWordT) && firstWordT >= lineSec ? Number(firstWordT.toFixed(2)) : Number(lineSec.toFixed(2));
    synced.push({
      t: effectiveLineT,
      text,
      exactWords: true,
      words,
      _endBound: Number(((lineStartMs + lineDurMs) / 1000 - offsetSec).toFixed(3)),
    });
  }

  if (!synced.length) return null;
  synced.sort((a, b) => a.t - b.t);

  for (let i = 0; i < synced.length; i++) {
    const row = synced[i];
    const nextT = i + 1 < synced.length ? synced[i + 1].t : null;
    if (Array.isArray(row.words) && row.words.length && nextT !== null && nextT > row.t) {
      const lastW = row.words[row.words.length - 1];
      if (lastW.end > nextT) lastW.end = Number(Math.max(lastW.t + 0.04, nextT).toFixed(3));
    }
    delete row._endBound;
  }

  const lyrics = synced.map((r) => r.text).filter(Boolean).join("\n").trim();
  const hasWordTiming = synced.some((r) => Boolean(r && r.exactWords && Array.isArray(r.words) && r.words.length));
  return {
    lyrics,
    synced,
    hasWordTiming,
    lrcOffsetMs: Math.round(offsetSec * 1000),
    source: "kugou-krc",
    title: metaTi,
    artist: metaAr,
    duration: metaTotalMs > 0 ? Math.round(metaTotalMs / 1000) : 0,
  };
}

export function pickBestKugouCandidate(songs, wantTitle, wantArtist, wantDur = 0, allKnownArtists = []) {
  if (!Array.isArray(songs) || !songs.length) return null;
  const stripParensLocal = (s) => String(s || "").replace(/\s*[\[(][^)\]]*[)\]]/g, " ").replace(/\s+/g, " ").trim();
  const wt = normLyricToken(wantTitle);
  const wtCore = normLyricToken(stripParensLocal(wantTitle)) || wt;
  const wa = normLyricToken(wantArtist);
  const knownArtTokens = Array.from(new Set([wa, ...(allKnownArtists || []).map(normLyricToken)].filter(Boolean)));
  const wantIsAlt = LYRIC_ALT_VERSION_RE.test(wantTitle);

  let best = null;
  let bestScore = -1;
  for (const s of songs) {
    if (!s || !s.hash) continue;
    const rawName = String(s.songname || s.filename || "").trim();
    const rawSinger = String(s.singername || "").replace(/[、/]/g, " ").trim();
    const st = normLyricToken(rawName);
    const stCore = normLyricToken(stripParensLocal(rawName)) || st;
    const sa = normLyricToken(rawSinger);
    if (!stCore) continue;

    const itemIsAlt = /\b(slowed|sped\s*up|nightcore|remix|live|karaoke|cover|mtv\s*unplugged|unplugged|acoustic|symphonic|orchestral|stripped|piano\s*version|tribute|dj\s*版|伴奏|翻唱|mixed|dj\s*mix)\b/i.test(`${rawName} ${s.album_name || ""}`);
    if (itemIsAlt && !wantIsAlt) continue;

    const itemDur = Number(s.duration) || 0;
    if (wantDur > 45 && itemDur > 0 && Math.abs(itemDur - wantDur) > 18) {
      // Never sync a wildly different duration cut (e.g., MV intro / remix) from Kugou
      continue;
    }

    let score = 0;
    if (wtCore) {
      if (stCore === wtCore || st === wt) score += 70;
      else if (stCore.startsWith(wtCore) || wtCore.startsWith(stCore)) score += 48;
      else if (st.includes(wtCore) || wtCore.includes(stCore)) score += 28;
      else continue;
    }

    if (knownArtTokens.length && sa) {
      const singerParts = sa.split(" ").filter(Boolean);
      const exactArt = knownArtTokens.some((ka) => sa === ka || sa.includes(ka) || ka.includes(sa));
      if (exactArt) {
        score += 65;
      } else {
        const partHit = knownArtTokens.some((ka) => singerParts.some((sp) => sp.length >= 2 && (ka.includes(sp) || sp.includes(ka))));
        if (partHit) score += 35;
        else continue;
      }
    }

    if (wantDur > 45 && itemDur > 0) {
      const diff = Math.abs(itemDur - wantDur);
      if (diff <= 3) score += 45;
      else if (diff <= 7) score += 26;
      else if (diff <= 12) score += 8;
      else score -= 45;
    }

    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return bestScore >= 70 ? best : null;
}

async function kugouLyricsFor(pairs, wantTitle, wantArtist, wantDur, allKnownArtists = []) {
  const kwList = [];
  const seenKw = new Set();
  const pushKw = (k) => {
    const clean = String(k || "").replace(/\s+/g, " ").trim();
    if (!clean || seenKw.has(clean.toLowerCase())) return;
    seenKw.add(clean.toLowerCase());
    kwList.push(clean);
  };
  for (const p of (pairs || []).slice(0, 3)) {
    if (p.track && p.artist) pushKw(`${p.track} ${p.artist}`);
  }
  if (wantTitle && wantArtist) pushKw(`${wantTitle} ${wantArtist}`);
  if (wantTitle) pushKw(wantTitle);

  for (const kw of kwList.slice(0, 3)) {
    try {
      const searchUrl = `https://mobileservice.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(kw)}&page=1&pagesize=8`;
      const searchJson = await fetchJSON(searchUrl, { headers: { Accept: "application/json" } }, 4500);
      const list = searchJson && searchJson.data && Array.isArray(searchJson.data.info) ? searchJson.data.info : [];
      if (!list.length) continue;
      const songHit = pickBestKugouCandidate(list, wantTitle, wantArtist, wantDur, allKnownArtists);
      if (!songHit || !songHit.hash) continue;

      const durMs = Math.max(0, Math.round((Number(songHit.duration) || wantDur || 0) * 1000));
      const krcSearchUrl = `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=${encodeURIComponent(`${songHit.singername || ""} - ${songHit.songname || ""}`)}&duration=${durMs}&hash=${encodeURIComponent(songHit.hash)}`;
      const candJson = await fetchJSON(krcSearchUrl, { headers: { Accept: "application/json" } }, 4500);
      const cands = (candJson && Array.isArray(candJson.candidates)) ? candJson.candidates.slice() : [];
      if (!cands.length) continue;
      cands.sort((a, b) => (Number(b && b.score) || 0) - (Number(a && a.score) || 0));

      for (const cand of cands.slice(0, 2)) {
        if (!cand || !cand.id || !cand.accesskey) continue;
        try {
          const dlUrl = `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(cand.id)}&accesskey=${encodeURIComponent(cand.accesskey)}&fmt=krc&charset=utf8`;
          const dlJson = await fetchJSON(dlUrl, { headers: { Accept: "application/json" } }, 4500);
          if (dlJson && dlJson.content) {
            const krcRaw = await decodeKugouKrcBase64(dlJson.content);
            const parsedKrc = parseKugouKrc(krcRaw, {
              title: songHit.songname || wantTitle,
              artist: songHit.singername || wantArtist,
              duration: Number(songHit.duration) || wantDur || 0,
            });
            if (parsedKrc && Array.isArray(parsedKrc.synced) && parsedKrc.synced.length >= 3) {
              return parsedKrc;
            }
          }
        } catch {}
        try {
          const lrcDlUrl = `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(cand.id)}&accesskey=${encodeURIComponent(cand.accesskey)}&fmt=lrc&charset=utf8`;
          const lrcJson = await fetchJSON(lrcDlUrl, { headers: { Accept: "application/json" } }, 4500);
          if (lrcJson && lrcJson.content) {
            const bytes = decodeBase64ToBytes(lrcJson.content);
            const lrcStr = new TextDecoder("utf-8").decode(bytes);
            const parsedLrc = parseLyricsHit({
              syncedLyrics: lrcStr,
              trackName: songHit.songname || wantTitle,
              artistName: songHit.singername || wantArtist,
              duration: Number(songHit.duration) || wantDur || 0,
            });
            if (parsedLrc && Array.isArray(parsedLrc.synced) && parsedLrc.synced.length >= 3) {
              return parsedLrc;
            }
          }
        } catch {}
      }
    } catch {}
  }
  return null;
}

const MUCHI_LYRICS_UA = `${APP_NAME}/${APP_VERSION} (https://github.com/Kaibshshdheueejw/Muchi)`;

function lyricsHeaders(extra = {}) {
  return {
    Accept: "application/json",
    "User-Agent": MUCHI_LYRICS_UA,
    ...extra,
  };
}

async function fetchLyricsText(url, opts = {}, timeoutMs = 3000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: lyricsHeaders(opts.headers || {}),
    });
    if (!res.ok) return { ok: false, status: res.status, text: "" };
    return { ok: true, status: res.status, text: await res.text() };
  } catch {
    return { ok: false, status: 0, text: "" };
  } finally {
    clearTimeout(t);
  }
}

async function fetchLyricsJson(url, opts = {}, timeoutMs = 3000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: lyricsHeaders(opts.headers || {}),
    });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: await res.json() };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(t);
  }
}

function decodeXmlEntServer(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function readXmlAttrsServer(raw) {
  const m = {};
  const attrRe = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let x;
  while ((x = attrRe.exec(raw))) {
    m[x[1].toLowerCase()] = x[2] !== undefined ? decodeXmlEntServer(x[2]) : decodeXmlEntServer(x[3] || "");
  }
  return m;
}

function parseXmlChildrenServer(xmlFragment) {
  const nodes = [];
  const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z_][\w:.-]*)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  let cursor = 0;
  const stack = [{ children: nodes }];
  let m;
  while ((m = tagRe.exec(xmlFragment))) {
    if (m.index > cursor) {
      const text = decodeXmlEntServer(xmlFragment.slice(cursor, m.index));
      if (text) stack[stack.length - 1].children.push({ type: "text", text });
    }
    cursor = m.index + m[0].length;
    if (m[0].startsWith("<!--")) continue;
    const isClose = m[0].startsWith("</");
    const tag = String(m[1] || "").toLowerCase();
    const selfClose = Boolean(m[3]);
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = { type: "el", tag, attrs: readXmlAttrsServer(m[2] || ""), children: [] };
    stack[stack.length - 1].children.push(el);
    if (!selfClose && tag !== "br") stack.push(el);
  }
  if (cursor < xmlFragment.length) {
    const tail = decodeXmlEntServer(xmlFragment.slice(cursor));
    if (tail) stack[stack.length - 1].children.push({ type: "text", text: tail });
  }
  return nodes;
}

function parseTtmlServer(xmlText, totalDurationSec = 0) {
  const xml = String(xmlText || "").trim();
  if (!xml || !/<p\b/i.test(xml)) return null;
  const toMs = (raw) => {
    const s = String(raw || "").trim();
    if (!s) return NaN;
    if (/^\d+(?:\.\d+)?s?$/i.test(s)) return Math.max(0, Math.round(Number(s.replace(/s$/i, "")) * 1000));
    const msM = s.match(/^(\d+(?:\.\d+)?)ms$/i);
    if (msM) return Math.max(0, Math.round(Number(msM[1])));
    const p = s.split(":").map(Number);
    if (p.some((n) => !Number.isFinite(n))) return NaN;
    if (p.length === 2) return Math.max(0, Math.round((p[0] * 60 + p[1]) * 1000));
    if (p.length === 3) return Math.max(0, Math.round((p[0] * 3600 + p[1] * 60 + p[2]) * 1000));
    return NaN;
  };
  const roleOf = (el) => String((el && el.attrs && (el.attrs["ttm:role"] || el.attrs.role)) || "").toLowerCase();
  const isSkipRole = (r) => r === "x-translation" || r === "x-roman" || r === "x-transliteration";
  const isSyllableDoc = /itunes:timing\s*=\s*["']word["']|composer:timing\s*=\s*["']syllable["']|lrc:timing\s*=\s*["']syllable["']/i.test(xml);

  const synced = [];
  const docRoot = parseXmlChildrenServer(xml);
  const pNodes = [];
  const walkFindP = (list) => {
    for (const n of list) {
      if (n.type !== "el") continue;
      if (n.tag === "p") pNodes.push(n);
      else if (n.children && n.children.length) walkFindP(n.children);
    }
  };
  walkFindP(docRoot);

  const collectPlain = (nodes) => {
    let out = "";
    for (const n of nodes) {
      if (n.type === "text") out += n.text;
      else if (n.type === "el") {
        if (isSkipRole(roleOf(n))) continue;
        if (n.tag === "br") out += " ";
        else out += collectPlain(n.children);
      }
    }
    return out;
  };

  for (const pEl of pNodes) {
    const pStart = toMs(pEl.attrs.begin || "");
    const agent = String(pEl.attrs["ttm:agent"] || "").trim();
    const pRole = roleOf(pEl);
    if (isSkipRole(pRole)) continue;
    const pIsBg = pRole === "x-bg";

    const mainWords = [];
    const bgGroups = [];

    const visit = (nodes, targetWords, inBg) => {
      for (const n of nodes) {
        if (n.type === "text") {
          if (/^\s+$/.test(n.text) && targetWords.length > 0 && !/\s$/.test(targetWords[targetWords.length - 1]._raw)) {
            targetWords[targetWords.length - 1]._raw += " ";
          }
          continue;
        }
        if (n.type !== "el" || n.tag !== "span") continue;
        const r = roleOf(n);
        if (isSkipRole(r)) continue;
        if (r === "x-bg" && !inBg) {
          const bgWords = [];
          visit(n.children, bgWords, true);
          const bgStart = bgWords.length ? bgWords[0].ws : toMs(n.attrs.begin || "");
          const bgPlain = bgWords.length
            ? ""
            : collectPlain(n.children).replace(/\s+/g, " ").trim();
          if (bgWords.length || (bgPlain && Number.isFinite(bgStart))) {
            bgGroups.push({ words: bgWords, startMs: bgStart, text: bgPlain });
          }
          continue;
        }
        const ws = toMs(n.attrs.begin || "");
        const we = toMs(n.attrs.end || "");
        const hasTimedChild = n.children.some((c) => c.type === "el" && c.tag === "span" && (c.attrs.begin || roleOf(c) === "x-bg"));
        if (hasTimedChild) {
          visit(n.children, targetWords, inBg);
          continue;
        }
        const rawTxt = collectPlain(n.children);
        const trimmed = rawTxt.trim();
        if (!trimmed) {
          if (/\s/.test(rawTxt) && targetWords.length > 0 && !/\s$/.test(targetWords[targetWords.length - 1]._raw)) {
            targetWords[targetWords.length - 1]._raw += " ";
          }
          continue;
        }
        if (!Number.isFinite(ws)) continue;
        const trail = /\s$/.test(rawTxt) ? " " : "";
        targetWords.push({ w: trimmed, ws, we, _raw: trimmed + trail });
      }
    };
    visit(pEl.children, mainWords, pIsBg);

    const finalizeWords = (rawList) => {
      if (!rawList.length) return null;
      const out = rawList.map((w, i) => {
        const nextWs = i + 1 < rawList.length ? rawList[i + 1].ws : NaN;
        const rawEnd = Number.isFinite(w.we) && w.we > w.ws ? Math.min(w.we, w.ws + 3500) : (Number.isFinite(nextWs) && nextWs > w.ws ? Math.min(nextWs, w.ws + 3500) : w.ws + 350);
        const spaceBefore = i > 0 && /\s$/.test(rawList[i - 1]._raw);
        return {
          w: w.w,
          t: Number((w.ws / 1000).toFixed(3)),
          end: Number((Math.max(w.ws + 40, rawEnd) / 1000).toFixed(3)),
          spaceBefore,
        };
      });
      const text = out.map((w, i) => `${i > 0 && w.spaceBefore ? " " : ""}${w.w}`).join("").trim();
      return { words: out, text };
    };

    const mainFin = finalizeWords(mainWords);
    if (mainFin && mainFin.words.length) {
      synced.push({
        t: Number((mainFin.words[0].t).toFixed(2)),
        text: mainFin.text,
        exactWords: true,
        words: mainFin.words,
        ...(pIsBg ? { isBackground: true } : {}),
        ...(agent ? { agent } : {}),
      });
    } else {
      const text = collectPlain(pEl.children).replace(/\s+/g, " ").trim();
      if (text && Number.isFinite(pStart)) {
        synced.push({
          t: Number((pStart / 1000).toFixed(2)),
          text,
          ...(pIsBg ? { isBackground: true } : {}),
          ...(agent ? { agent } : {}),
        });
      }
    }

    for (const bg of bgGroups) {
      const bgFin = finalizeWords(bg.words);
      if (bgFin && bgFin.words.length) {
        synced.push({
          t: Number((bgFin.words[0].t).toFixed(2)),
          text: bgFin.text,
          exactWords: true,
          words: bgFin.words,
          isBackground: true,
          ...(agent ? { agent } : {}),
        });
      } else if (bg.text && Number.isFinite(bg.startMs)) {
        synced.push({
          t: Number((bg.startMs / 1000).toFixed(2)),
          text: bg.text,
          isBackground: true,
          ...(agent ? { agent } : {}),
        });
      }
    }
  }

  if (!synced.length) return null;
  synced.sort((a, b) => a.t - b.t);
  const hasWordTiming = synced.some((r) => Boolean(r.exactWords));
  return {
    lyrics: synced.map((r) => r.text).join("\n"),
    synced,
    hasWordTiming,
    timingTier: hasWordTiming ? (isSyllableDoc ? "SYLLABLE" : "WORD") : "LINE",
    mode: hasWordTiming ? "WORD" : "LINE",
    source: "lyricsplus-ttml",
    duration: totalDurationSec > 0 ? Math.round(totalDurationSec) : 0,
  };
}

function unquoteYamlServer(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\").replace(/\\n/g, " ");
  }
  return s;
}

function parseLyricsfileYamlServer(yamlText, fallbackDurSec = 0) {
  const src = String(yamlText || "").replace(/^\uFEFF/, "");
  if (!src.trim() || !/\blines\s*:/m.test(src)) return null;
  const rows = src.split(/\r?\n/);
  let durMs = fallbackDurSec > 0 ? Math.round(fallbackDurSec * 1000) : 0;
  let inLines = false;
  let inWords = false;
  const lines = [];
  let curLine = null;
  let curWord = null;

  const flushWord = () => {
    if (curWord && curLine && curWord.rawText && Number.isFinite(curWord.startMs)) {
      curLine.rawWords.push(curWord);
    }
    curWord = null;
  };
  const flushLine = () => {
    flushWord();
    if (curLine && (curLine.text || curLine.rawWords.length) && Number.isFinite(curLine.startMs)) {
      lines.push(curLine);
    }
    curLine = null;
    inWords = false;
  };

  for (const rawLine of rows) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (!inLines) {
      if (/^duration_ms\s*:/i.test(trimmed)) {
        const n = Number(trimmed.slice(trimmed.indexOf(":") + 1).trim());
        if (Number.isFinite(n) && n > 0) durMs = Math.round(n);
      } else if (/^lines\s*:\s*$/i.test(trimmed)) {
        inLines = true;
      }
      continue;
    }

    if (indent === 0 && !trimmed.startsWith("-")) {
      flushLine();
      inLines = false;
      continue;
    }
    if (indent <= 1 && trimmed.startsWith("-")) {
      flushLine();
      curLine = { text: "", startMs: NaN, endMs: NaN, rawWords: [] };
      const rest = trimmed.slice(1).trim();
      const kv = rest.match(/^([a-z_]+)\s*:\s*(.*)$/i);
      if (kv) {
        const k = kv[1].toLowerCase();
        if (k === "text") curLine.text = unquoteYamlServer(kv[2]);
        else if (k === "start_ms") curLine.startMs = Number(kv[2]);
        else if (k === "end_ms") curLine.endMs = Number(kv[2]);
      }
      continue;
    }
    if (!curLine) continue;
    if (indent >= 2 && indent <= 3 && /^words\s*:\s*$/i.test(trimmed)) {
      inWords = true;
      continue;
    }
    if (inWords && indent >= 2 && trimmed.startsWith("-")) {
      flushWord();
      curWord = { rawText: "", startMs: NaN, endMs: NaN };
      const rest = trimmed.slice(1).trim();
      const kv = rest.match(/^([a-z_]+)\s*:\s*(.*)$/i);
      if (kv) {
        const k = kv[1].toLowerCase();
        if (k === "text") curWord.rawText = unquoteYamlServer(kv[2]);
        else if (k === "start_ms") curWord.startMs = Number(kv[2]);
        else if (k === "end_ms") curWord.endMs = Number(kv[2]);
      }
      continue;
    }
    const kv = trimmed.match(/^([a-z_]+)\s*:\s*(.*)$/i);
    if (!kv) continue;
    const k = kv[1].toLowerCase();
    if (inWords && curWord && indent >= 4) {
      if (k === "text") curWord.rawText = unquoteYamlServer(kv[2]);
      else if (k === "start_ms") curWord.startMs = Number(kv[2]);
      else if (k === "end_ms") curWord.endMs = Number(kv[2]);
    } else if (!inWords && indent >= 2) {
      if (k === "text") curLine.text = unquoteYamlServer(kv[2]);
      else if (k === "start_ms") curLine.startMs = Number(kv[2]);
      else if (k === "end_ms") curLine.endMs = Number(kv[2]);
    }
  }
  flushLine();
  if (!lines.length) return null;

  const synced = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const nextLineStart = i + 1 < lines.length ? lines[i + 1].startMs : NaN;
    if (l.rawWords.length) {
      const words = l.rawWords.map((w, wi) => {
        const nextW = wi + 1 < l.rawWords.length ? l.rawWords[wi + 1].startMs : (Number.isFinite(l.endMs) ? l.endMs : nextLineStart);
        const endMs = Number.isFinite(w.endMs) && w.endMs > w.startMs
          ? Math.min(w.endMs, w.startMs + 3500)
          : (Number.isFinite(nextW) && nextW > w.startMs ? Math.min(nextW, w.startMs + 3500) : w.startMs + 350);
        const spaceBefore = wi > 0 && (/\s$/.test(l.rawWords[wi - 1].rawText) || /^\s/.test(w.rawText));
        return {
          w: w.rawText.trim(),
          t: Number((w.startMs / 1000).toFixed(3)),
          end: Number((Math.max(w.startMs + 40, endMs) / 1000).toFixed(3)),
          spaceBefore,
        };
      }).filter((w) => w.w);
      if (words.length) {
        const text = l.text.trim() || words.map((w, wi) => `${wi > 0 && w.spaceBefore ? " " : ""}${w.w}`).join("").trim();
        synced.push({ t: Number((words[0].t).toFixed(2)), text, exactWords: true, words });
        continue;
      }
    }
    const text = String(l.text || "").trim();
    if (text) synced.push({ t: Number((l.startMs / 1000).toFixed(2)), text });
  }
  if (!synced.length) return null;
  synced.sort((a, b) => a.t - b.t);
  const hasWordTiming = synced.some((r) => Boolean(r.exactWords));
  return {
    lyrics: synced.map((r) => r.text).join("\n"),
    synced,
    hasWordTiming,
    timingTier: hasWordTiming ? "WORD" : "LINE",
    mode: hasWordTiming ? "WORD" : "LINE",
    source: "lrclib-v2",
    sourceUrl: "https://lrclib.net",
    duration: durMs > 0 ? Math.round(durMs / 1000) : 0,
  };
}

async function fetchSponsorBlockMvInfo(videoId, trackDurSec = 0) {
  const vid = String(videoId || "").trim();
  if (!vid || !/^[a-zA-Z0-9_-]{8,16}$/.test(vid)) {
    return { mvIntroOffsetMs: 0, nonMusicTotalSec: 0 };
  }
  try {
    return await cached(`sb:mv:${vid}`, 30 * 60 * 1000, async () => {
      const cats = encodeURIComponent(JSON.stringify(["music_offtopic", "intro", "outro"]));
      const data = await fetchJSON(
        `https://sponsor.ajay.app/api/skipSegments?videoID=${encodeURIComponent(vid)}&categories=${cats}`,
        { headers: { Accept: "application/json" } },
        1400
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
      return {
        mvIntroOffsetMs: Math.round(introEndSec * 1000),
        nonMusicTotalSec: Math.round(totalPadSec),
      };
    });
  } catch {
    return { mvIntroOffsetMs: 0, nonMusicTotalSec: 0 };
  }
}

export function isValidLyricsPlusCandidate(data, wantTitle = "", wantAlbum = "", wantDur = 0, parsedSynced = [], opts = {}) {
  if (!data || typeof data !== "object") return { ok: true, durationSec: Number(wantDur) || 0 };
  const meta = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
  const metaTitle = String(meta.title || meta.trackName || "").trim();
  const metaAlbum = String(meta.album || meta.albumName || "").trim();
  const metaArtist = String(meta.artist || meta.artistName || "").trim();
  if (metaArtist && Array.isArray(opts.wantArtists) && opts.wantArtists.length) {
    const kaList = opts.wantArtists.map(normLyricToken).filter(Boolean);
    const ma = normLyricToken(metaArtist);
    if (kaList.length && ma) {
      const exactArt = kaList.some((ka) => ma === ka || ma.includes(ka) || ka.includes(ma));
      const wordArt = exactArt || kaList.some((ka) => ka.split(" ").some((w) => w.length >= 2 && ma.includes(w)));
      if (!wordArt) return { ok: false, durationSec: 0 };
    }
  }
  if (metaTitle || metaAlbum) {
    if (!areVersionSetsCompatible(`${wantTitle} ${wantAlbum}`, `${metaTitle} ${metaAlbum}`)) {
      return { ok: false, durationSec: 0 };
    }
  }
  const candDurSec = parseDurationStringSec(meta.totalDuration || meta.durationMs || meta.duration || data.duration || 0);
  const lastRow = Array.isArray(parsedSynced) && parsedSynced.length ? parsedSynced[parsedSynced.length - 1] : null;
  const lastLineT = lastRow ? (Number(lastRow.t) || 0) : 0;
  const effectiveCandDur = candDurSec || (lastLineT > 0 ? Math.round(lastLineT + 6) : 0);

  const nonMusicPadSec = Math.max(0, Number(opts.nonMusicTotalSec) || 0);
  const isMvAllowed = Boolean(opts.isMusicVideo || nonMusicPadSec > 0);
  if (wantDur > 30) {
    if (candDurSec > 0) {
      const diff = Math.abs(candDurSec - wantDur);
      const studioTol = isMvAllowed && candDurSec < wantDur
        ? Math.max(12, nonMusicPadSec > 0 ? Math.min(180, nonMusicPadSec + 12) : 40)
        : 8;
      if (diff > studioTol) {
        return { ok: false, durationSec: candDurSec };
      }
    }
    if (lastLineT > wantDur + 6) {
      return { ok: false, durationSec: effectiveCandDur };
    }
    if (candDurSec <= 0 && wantDur > 90 && Array.isArray(parsedSynced) && parsedSynced.length >= 6 && lastLineT > 0 && lastLineT < wantDur * 0.42 && !isMvAllowed) {
      // Short DJ-mix / teaser snippet without totalDuration metadata
      return { ok: false, durationSec: effectiveCandDur };
    }
  }
  return { ok: true, durationSec: effectiveCandDur || Math.round(Number(wantDur) || 0) };
}

async function lyricsPlusFor(title, artist, album, dur, opts = {}) {
  if (!title || !artist) return null;
  const queryDur = (opts.studioDurHint && opts.studioDurHint > 30) ? Math.round(opts.studioDurHint) : dur;
  const params = new URLSearchParams({
    title: String(title).trim(),
    artist: String(artist).trim(),
    source: "apple,lyricsplus,musixmatch,spotify",
  });
  if (album) params.set("album", String(album).trim());
  if (queryDur > 0) params.set("duration", String(queryDur));
  if (opts.isrc) params.set("isrc", String(opts.isrc).trim().toUpperCase());
  const url = `https://lyricsplus.binimum.org/v2/lyrics/get?${params.toString()}`;
  try {
    const r = await fetchLyricsJson(url, {}, 3000);
    const data = r.ok ? r.data : null;
    if (!data || typeof data !== "object") return null;
    if (typeof data.ttml === "string" && data.ttml.trim()) {
      const metaDur = parseDurationStringSec(data.metadata && (data.metadata.totalDuration || data.metadata.durationMs || data.metadata.duration));
      const ttmlParsed = parseTtmlServer(data.ttml, metaDur);
      if (ttmlParsed && ttmlParsed.synced.length >= 2) {
        const guard = isValidLyricsPlusCandidate(data, title, album, dur, ttmlParsed.synced, opts);
        if (guard.ok) {
          ttmlParsed.duration = guard.durationSec || ttmlParsed.duration;
          ttmlParsed.sourceUrl = "https://lyricsplus.binimum.org";
          if (opts.isrc) ttmlParsed.isrc = String(opts.isrc).toUpperCase();
          if (data.metadata && (data.metadata.artist || data.metadata.artistName)) {
            ttmlParsed.artist = String(data.metadata.artist || data.metadata.artistName);
          }
          return ttmlParsed;
        }
      }
    }
    if (Array.isArray(data.lyrics) && data.lyrics.length >= 2) {
      const synced = [];
      for (const item of data.lyrics) {
        if (!item) continue;
        const lineMs = Math.max(0, Math.round(Number(item.time != null ? item.time : item.startTime || 0)));
        const syls = Array.isArray(item.syllabus) ? item.syllabus : null;
        if (syls && syls.length) {
          const words = [];
          for (let si = 0; si < syls.length; si++) {
            const s = syls[si];
            if (!s || typeof s.text !== "string") continue;
            const trimmed = s.text.trim();
            if (!trimmed) continue;
            const ws = Math.max(0, Math.round(Number(s.time != null ? s.time : lineMs)));
            const wd = Number(s.duration);
            const we = Number.isFinite(wd) && wd > 0 ? Math.min(ws + Math.round(wd), ws + 3500) : ws + 350;
            const prevSyl = si > 0 ? syls[si - 1] : null;
            const spaceBefore = words.length > 0 && Boolean((prevSyl && /\s$/.test(String(prevSyl.text || ""))) || /^\s/.test(s.text));
            words.push({ w: trimmed, t: Number((ws / 1000).toFixed(3)), end: Number((Math.max(ws + 40, we) / 1000).toFixed(3)), spaceBefore });
          }
          if (words.length) {
            const text = words.map((w, i) => `${i > 0 && w.spaceBefore ? " " : ""}${w.w}`).join("").trim();
            synced.push({ t: Number((words[0].t).toFixed(2)), text, exactWords: true, words, ...(item.isBackground ? { isBackground: true } : {}) });
            continue;
          }
        }
        const txt = String(item.text || "").trim();
        if (txt) synced.push({ t: Number((lineMs / 1000).toFixed(2)), text: txt, ...(item.isBackground ? { isBackground: true } : {}) });
      }
      if (synced.length >= 2) {
        const guard = isValidLyricsPlusCandidate(data, title, album, dur, synced, opts);
        if (!guard.ok) return null;
        const hasWordTiming = synced.some((row) => Boolean(row.exactWords));
        return {
          lyrics: synced.map((row) => row.text).join("\n"),
          synced,
          hasWordTiming,
          timingTier: hasWordTiming ? "SYLLABLE" : "LINE",
          mode: hasWordTiming ? "WORD" : "LINE",
          source: String(data.type || "lyricsplus"),
          sourceUrl: "https://lyricsplus.binimum.org",
          ...(opts.isrc ? { isrc: String(opts.isrc).toUpperCase() } : {}),
          duration: guard.durationSec || 0,
          ...(data.metadata && (data.metadata.artist || data.metadata.artistName)
            ? { artist: String(data.metadata.artist || data.metadata.artistName) }
            : {}),
        };
      }
    }
  } catch {}
  return null;
}

async function resolveDeezerIsrcServer(query, wantDur, wantArtists, wantTitleAndAlbum) {
  if (!query) return null;
  const sr = await fetchLyricsJson(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=5`, {}, 1400);
  const rows = sr.ok && sr.data && Array.isArray(sr.data.data) ? sr.data.data : [];
  if (!rows.length) return null;
  const knownArt = (wantArtists || []).map(normLyricToken).filter(Boolean);
  let best = null;
  let bestScore = -1;
  const normT = (s) => String(s || "").toLowerCase().replace(/\s*\([^)]*\)|\s*\[[^\]]*\]/g, "").replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
  const wantT = normT(wantTitleAndAlbum);
  for (const row of rows) {
    if (!row || !row.id) continue;
    const rTitle = String(row.title || "").trim();
    const rArtist = String((row.artist && row.artist.name) || "").trim();
    const rDur = Number(row.duration) || 0;
    if (!areVersionSetsCompatible(wantTitleAndAlbum, `${rTitle} ${(row.album && row.album.title) || ""}`)) continue;
    const candT = normT(rTitle);
    const wt = wantT.split(" ").filter((x) => x.length >= 2);
    const ct = new Set(candT.split(" ").filter((x) => x.length >= 2));
    if (wt.length && ct.size && candT !== wantT && !wantT.startsWith(candT) && !candT.startsWith(wantT)) {
      const hits = wt.filter((x) => ct.has(x)).length;
      if (hits === 0) continue;
    }
    let score = 0;
    if (knownArt.length && rArtist) {
      const ra = normLyricToken(rArtist);
      const exact = knownArt.some((ka) => ra === ka || ra.includes(ka) || ka.includes(ra));
      if (!exact) continue;
      score += 50;
    }
    if (wantDur > 30 && rDur > 0) {
      const diff = Math.abs(rDur - wantDur);
      if (diff <= 4) score += 40;
      else if (diff <= 15) score += 10;
      else continue;
    }
    if (score > bestScore) { bestScore = score; best = row; }
  }
  const chosen = best;
  if (!chosen || !chosen.id) return null;
  const full = await fetchLyricsJson(`https://api.deezer.com/track/${encodeURIComponent(chosen.id)}`, {}, 1200);
  if (!full.ok || !full.data || !full.data.isrc) return null;
  return {
    isrc: String(full.data.isrc).trim().toUpperCase(),
    title: String(full.data.title || chosen.title || "").trim(),
    artist: String((full.data.artist && full.data.artist.name) || (chosen.artist && chosen.artist.name) || "").trim(),
    album: String((full.data.album && full.data.album.title) || (chosen.album && chosen.album.title) || "").trim(),
    duration: Math.round(Number(full.data.duration || chosen.duration) || 0),
  };
}

async function resolveLyricsIsrcBridgeServer(title, artist, album, dur, knownArtists, providedIsrc) {
  const normProvided = normalizeIsrc ? normalizeIsrc(providedIsrc) : String(providedIsrc || "").trim().toUpperCase();
  if (normProvided && /^[A-Z0-9]{12}$/.test(normProvided)) {
    return { isrc: normProvided, title, artist, album, duration: dur };
  }
  const q = `${title} ${artist || ""}`.trim();
  if (!q) return null;
  const cacheKey = `lyr:isrc:${normLyricToken(q)}:${dur || 0}`;
  return cached(cacheKey, 6 * 60 * 60 * 1000, async () => {
    const [dzRes, itRes] = await Promise.all([
      resolveDeezerIsrcServer(q, dur, knownArtists, `${title} ${album}`).catch(() => null),
      itunesSearch(q, { includeExtra: false }).then((it) => (it && Array.isArray(it.songs) && it.songs[0]) || null).catch(() => null),
    ]);
    let chosen = dzRes;
    if ((!chosen || !chosen.isrc) && itRes && itRes.title) {
      const romanQ = `${tidyTitle(itRes.title)} ${tidyArtist(itRes.artist || "")}`.trim();
      if (romanQ && romanQ.toLowerCase() !== q.toLowerCase()) {
        const dzRetry = await resolveDeezerIsrcServer(romanQ, dur, [itRes.artist, ...(knownArtists || [])], `${title} ${album}`).catch(() => null);
        if (dzRetry && dzRetry.isrc) chosen = dzRetry;
      }
    }
    if (chosen) return chosen;
    if (itRes && itRes.title) {
      return {
        isrc: "",
        title: tidyTitle(itRes.title),
        artist: tidyArtist(itRes.artist || artist),
        album: String(itRes.album || album || ""),
        duration: Math.round(Number(itRes.duration) || 0),
      };
    }
    return null;
  });
}

async function lrcRedForServer(title, artist, album, dur, opts = {}) {
  let isrc = opts.isrc ? String(opts.isrc).trim().toUpperCase() : "";
  let candDur = Number(opts.studioDurHint || dur) || 0;
  let candTitle = title;
  let candArtist = artist;
  if (!isrc) {
    const q = `${title} ${artist || ""}`.trim();
    if (!q) return null;
    const sr = await fetchLyricsJson(`https://lrc.red/search.json?q=${encodeURIComponent(q)}`, {}, 2200);
    const hits = sr.ok && sr.data && Array.isArray(sr.data.hits) ? sr.data.hits : [];
    if (!hits.length) return null;
    const knownArt = (opts.wantArtists || [artist]).map(normLyricToken).filter(Boolean);
    let best = null;
    let bestScore = -1;
    for (const h of hits) {
      if (!h || !h.isrc) continue;
      if (!areVersionSetsCompatible(`${title} ${album}`, `${h.title || ""} ${h.album || ""}`)) continue;
      const ha = normLyricToken(h.artist || "");
      let score = 0;
      if (knownArt.length && ha) {
        if (!knownArt.some((ka) => ha === ka || ha.includes(ka) || ka.includes(ha))) continue;
        score += 50;
      }
      const hDur = Math.round(Number(h.duration) || 0);
      if (dur > 30 && hDur > 0) {
        const diff = Math.abs(hDur - dur);
        if (diff <= 5) score += 40;
        else if (opts.isMusicVideo && hDur < dur && (dur - hDur) <= 90) score += 20;
        else if (diff <= 15) score += 10;
        else continue;
      }
      if (score > bestScore) { bestScore = score; best = h; }
    }
    if (!best) return null;
    isrc = String(best.isrc).trim().toUpperCase();
    candDur = Math.round(Number(best.duration) || candDur);
    candTitle = best.title || candTitle;
    candArtist = best.artist || candArtist;
  }
  if (!isrc || !/^[A-Z0-9]{12}$/.test(isrc)) return null;
  const tr = await fetchLyricsText(`https://lrc.red/s/${encodeURIComponent(isrc)}.ttml`, { headers: { Accept: "application/xml, text/xml, */*" } }, 2200);
  if (!tr.ok || !tr.text || !/<p\b/i.test(tr.text)) return null;
  const parsed = parseTtmlServer(tr.text, candDur);
  if (!parsed || parsed.synced.length < 2) return null;
  const guard = isValidLyricsPlusCandidate({ metadata: { title: candTitle, artist: candArtist, duration: candDur } }, title, album, dur, parsed.synced, opts);
  if (!guard.ok) return null;
  parsed.source = "lrcred";
  parsed.sourceUrl = `https://lrc.red/s/${encodeURIComponent(isrc)}.ttml`;
  parsed.isrc = isrc;
  parsed.artist = candArtist;
  parsed.duration = guard.durationSec || candDur;
  return parsed;
}

async function unisonForServer(title, artist, album, dur, opts = {}) {
  const tryUrl = [];
  if (opts.videoId && /^[a-zA-Z0-9_-]{8,16}$/.test(opts.videoId)) {
    tryUrl.push(`https://unison.betterlyrics.org/lyrics?v=${encodeURIComponent(opts.videoId)}`);
  }
  if (title && artist) {
    const sp = new URLSearchParams({ song: title, artist, limit: "3" });
    const qDur = Math.round(Number(opts.studioDurHint || dur) || 0);
    if (qDur > 0) sp.set("duration", String(qDur));
    tryUrl.push(`https://unison.betterlyrics.org/lyrics/search?${sp.toString()}`);
  }
  for (const url of tryUrl) {
    const r = await fetchLyricsJson(url, {}, 2200);
    if (!r.ok || !r.data || !r.data.success) continue;
    const rows = Array.isArray(r.data.data) ? r.data.data : (r.data.data ? [r.data.data] : []);
    rows.sort((a, b) => (a && a.variant === "primary" ? 0 : 1) - (b && b.variant === "primary" ? 0 : 1));
    for (const d of rows) {
      if (!d || typeof d.lyrics !== "string" || !d.lyrics.trim()) continue;
      if (String(d.format || "").toLowerCase() !== "ttml" && !/<tt\b|<p\b/i.test(d.lyrics)) continue;
      const parsed = parseTtmlServer(d.lyrics, Math.round(Number(opts.studioDurHint || dur) || 0));
      if (!parsed || parsed.synced.length < 2) continue;
      const guard = isValidLyricsPlusCandidate({ metadata: { title: d.song || "", artist: d.artist || "", album: d.album || "" } }, title, album, dur, parsed.synced, opts);
      if (!guard.ok) continue;
      parsed.source = "unison";
      parsed.sourceUrl = "https://unison.betterlyrics.org";
      if (d.submitter && d.submitter.displayName) parsed.submitterName = String(d.submitter.displayName).trim();
      parsed.artist = d.artist || artist;
      if (opts.isrc) parsed.isrc = String(opts.isrc).toUpperCase();
      return parsed;
    }
  }
  return null;
}

async function betterLyricsForServer(title, artist, album, dur, opts = {}) {
  if (!title || !artist) return null;
  const sp = new URLSearchParams({ s: title, a: artist });
  const qDur = Math.round(Number(opts.studioDurHint || dur) || 0);
  if (qDur > 0) sp.set("d", String(qDur));
  if (album) sp.set("al", album);
  const hosts = ["https://api.betterlyrics.org", "https://lyrics-api.boidu.dev"];
  for (const host of hosts) {
    const r = await fetchLyricsJson(`${host}/getLyrics?${sp.toString()}`, {}, 2200);
    // 401 on uncached track is expected (not a broken host)
    if (!r.ok || !r.data || typeof r.data.ttml !== "string" || !r.data.ttml.trim()) continue;
    const parsed = parseTtmlServer(r.data.ttml, qDur);
    if (!parsed || parsed.synced.length < 2) continue;
    const guard = isValidLyricsPlusCandidate(r.data, title, album, dur, parsed.synced, opts);
    if (!guard.ok) continue;
    parsed.source = "betterlyrics";
    parsed.sourceUrl = "https://betterlyrics.org";
    if (opts.isrc) parsed.isrc = String(opts.isrc).toUpperCase();
    return parsed;
  }
  return null;
}

async function lrclibV2LyricsfileForServer(title, artist, album, dur, opts = {}) {
  if (!title) return null;
  const sp = new URLSearchParams({ track_name: title });
  if (artist) sp.set("artist_name", artist);
  if (album) sp.set("album_name", album);
  const sr = await fetchLyricsJson(`https://lrclib.net/api/v2/search?${sp.toString()}`, {
    headers: { "Lrclib-Client": `${APP_NAME}/${APP_VERSION}` },
  }, 2600);
  const list = sr.ok && Array.isArray(sr.data) ? sr.data : [];
  if (!list.length) return null;
  const knownArt = (opts.wantArtists || [artist]).map(normLyricToken).filter(Boolean);
  const cands = list.filter((it) => {
    if (!it || !it.id) return false;
    if (!areVersionSetsCompatible(`${title} ${album}`, `${it.trackName || ""} ${it.albumName || ""}`)) return false;
    if (knownArt.length && it.artistName) {
      const ia = normLyricToken(it.artistName);
      if (!knownArt.some((ka) => ia === ka || ia.includes(ka) || ka.includes(ia))) return false;
    }
    const iDur = Number(it.duration) || 0;
    if (dur > 30 && iDur > 0 && Math.abs(iDur - dur) > (opts.isMusicVideo ? 60 : 12)) return false;
    return true;
  });
  cands.sort((a, b) => ((b && b.hasWordSync ? 100 : 0) + (b && b.syncedLyrics ? 10 : 0)) - ((a && a.hasWordSync ? 100 : 0) + (a && a.syncedLyrics ? 10 : 0)));
  for (const hit of cands.slice(0, 2)) {
    const gr = await fetchLyricsJson(`https://lrclib.net/api/get/${encodeURIComponent(hit.id)}`, {
      headers: { "Lrclib-Client": `${APP_NAME}/${APP_VERSION}` },
    }, 2200);
    if (!gr.ok || !gr.data || typeof gr.data.lyricsfile !== "string" || !gr.data.lyricsfile.trim()) continue;
    const parsed = parseLyricsfileYamlServer(gr.data.lyricsfile, Number(gr.data.duration || hit.duration) || dur);
    if (parsed && parsed.hasWordTiming && parsed.synced.length >= 2) {
      parsed.artist = gr.data.artistName || artist;
      if (opts.isrc) parsed.isrc = String(opts.isrc).toUpperCase();
      return parsed;
    }
  }
  return null;
}

async function binimumLineForServer(title, artist, album, dur) {
  if (!title || !artist) return null;
  const sp = new URLSearchParams({ title, artist });
  if (album) sp.set("album", album);
  const r = await fetchLyricsJson(`https://lyrics-api.binimum.org/?${sp.toString()}`, {}, 2200);
  if (!r.ok || !r.data || !Array.isArray(r.data.lines) || !r.data.lines.length) return null;
  const synced = [];
  for (const ln of r.data.lines) {
    const text = String((ln && (ln.words || ln.text)) || "").trim();
    const ms = Number(ln && (ln.startTimeMs != null ? ln.startTimeMs : ln.time));
    if (text && Number.isFinite(ms)) synced.push({ t: Number((ms / 1000).toFixed(2)), text });
  }
  if (synced.length < 2) return null;
  return {
    lyrics: synced.map((row) => row.text).join("\n"),
    synced,
    hasWordTiming: false,
    timingTier: "LINE",
    mode: "LINE",
    source: "binimum",
    sourceUrl: "https://lyrics-api.binimum.org",
    duration: Math.round(Number(dur) || 0),
  };
}

function pickBestLyricsHit(list, wantTitle, wantArtist, wantDur, allKnownArtists = [], opts = {}) {
  if (!Array.isArray(list) || !list.length) return null;
  const stripParensLocal = (s) => String(s || "").replace(/\s*[\[(][^)\]]*[)\]]/g, " ").replace(/\s+/g, " ").trim();
  const wt = normLyricToken(wantTitle);
  const wtCore = normLyricToken(stripParensLocal(wantTitle)) || wt;
  const wa = normLyricToken(wantArtist);
  const knownArtTokens = Array.from(new Set([wa, ...(allKnownArtists || []).map(normLyricToken)].filter(Boolean)));
  const wantIsAlt = LYRIC_ALT_VERSION_RE.test(wantTitle);
  const maxDurDiff = Number(opts.maxDurDiffSec) > 0 ? Number(opts.maxDurDiffSec) : 12;
  const mvPadSec = Math.max(0, Number(opts.nonMusicTotalSec) || 0);
  const allowMvShorter = Boolean(opts.isMusicVideo || mvPadSec > 0);
  let best = null;
  let bestScore = -1;
  for (const item of list) {
    if (!item) continue;
    const isInst = Boolean(item.instrumental);
    const parsed = isInst
      ? { lyrics: "", synced: [], hasWordTiming: false, instrumental: true, mode: "INSTRUMENTAL", title: item.trackName, artist: item.artistName, duration: Number(item.duration) || 0 }
      : parseLyricsHit(item);
    if (!parsed) continue;
    const itemIsAlt = LYRIC_ALT_VERSION_RE.test(`${item.trackName || ""} ${item.albumName || ""}`);
    if (itemIsAlt && !wantIsAlt) {
      // Never auto-sync a Remix/Live/Acoustic/SpedUp/Slowed/Mixed lyric to original studio track
      continue;
    }
    const itemDur = Number(item.duration) || (parsed.synced.length ? parsed.synced[parsed.synced.length - 1].t + 6 : 0);
    const durDiff = (wantDur > 35 && itemDur > 0) ? Math.abs(itemDur - wantDur) : 0;
    const mvShorterTol = allowMvShorter && itemDur > 0 && itemDur < wantDur
      ? Math.max(36, Math.min(180, mvPadSec > 0 ? mvPadSec + 12 : 36))
      : maxDurDiff;
    const withinStrictDur = !(wantDur > 35 && itemDur > 0 && (parsed.synced.length || isInst) && durDiff > mvShorterTol);
    if (!withinStrictDur && !opts.allowRelaxedDuration) {
      // Skip wrong-duration version (MV intro / radio edit / DJ mix) on strict pass
      continue;
    }
    if (!withinStrictDur && wantDur > 35 && itemDur > 0) {
      // Even in relaxed pass, reject extreme mismatches (<60% or >145%)
      if (itemDur < wantDur * 0.6 || itemDur > wantDur * 1.45) continue;
    }
    let score = 0;
    const it = normLyricToken(item.trackName);
    const itCore = normLyricToken(stripParensLocal(item.trackName)) || it;
    const ia = normLyricToken(item.artistName);
    if (wtCore && itCore) {
      if (itCore === wtCore || it === wt) score += 65;
      else if (itCore.startsWith(wtCore) || wtCore.startsWith(itCore)) score += 45;
      else if (it.includes(wtCore) || wtCore.includes(itCore)) score += 28;
      else {
        const wtWords = wtCore.split(" ").filter((w) => w.length >= 3);
        const matchedWords = wtWords.filter((w) => itCore.includes(w));
        if (wtWords.length > 0 && matchedWords.length >= Math.ceil(wtWords.length * 0.65)) {
          score += 15;
        } else {
          continue;
        }
      }
    }
    if (knownArtTokens.length && ia) {
      const exactArt = knownArtTokens.some((ka) => ia === ka || ia.includes(ka) || ka.includes(ia));
      if (exactArt) {
        score += 55;
      } else {
        const iaWords = ia.split(" ").filter(Boolean);
        const anyTok = knownArtTokens.some((ka) => {
          const kaWords = ka.split(" ").filter(Boolean);
          return kaWords.some((w) => (w.length >= 2 && iaWords.includes(w)) || (w.length > 2 && (ia.includes(w) || it.includes(w))));
        });
        if (anyTok) score += 22;
        else if (opts.strictArtist !== false) continue;
        else score -= 45;
      }
    }
    if (isInst) score += 45;
    else if (parsed.synced && parsed.synced.length >= 4) score += 85;
    else if (parsed.synced && parsed.synced.length) score += 35;
    if (parsed.lyrics) score += 10;

    if (wantDur > 35 && itemDur > 0) {
      if (durDiff <= 3) score += 45;
      else if (durDiff <= 6) score += 25;
      else if (durDiff <= 12) score += 6;
      else if (allowMvShorter && itemDur < wantDur && durDiff <= mvShorterTol) score += 18;
      else score -= 60;
    }
    if (score > bestScore) {
      bestScore = score;
      best = parsed;
    }
  }
  return bestScore >= 65 ? best : null;
}

export async function lyricsFor(title, artist, duration) {
  let album = "";
  let videoId = "";
  let providedIsrc = "";
  if (title && typeof title === "object") {
    duration = title.duration ?? artist;
    album = title.album ?? "";
    videoId = String(title.videoId || "").trim();
    providedIsrc = String(title.isrc || "").trim().toUpperCase();
    artist = title.artist ?? "";
    title = title.title ?? title.track ?? "";
  }
  const rawTitle = String(title || "").trim();
  const rawArtist = String(artist || "").trim();
  const t = tidyTitle(rawTitle);
  const a = tidyArtist(rawArtist);
  const dur = Math.max(0, Math.round(Number(duration) || 0));

  // Run SponsorBlock + Deezer/iTunes ISRC bridge strictly in parallel
  const [mvInfo, bridge] = await Promise.all([
    videoId ? fetchSponsorBlockMvInfo(videoId, dur) : Promise.resolve({ mvIntroOffsetMs: 0, nonMusicTotalSec: 0 }),
    resolveLyricsIsrcBridgeServer(t || rawTitle, a || rawArtist, album, dur, [a || rawArtist].filter(Boolean), providedIsrc).catch(() => null),
  ]);
  const isrc = (bridge && bridge.isrc) || providedIsrc || "";
  const isMusicVideo = hasMusicVideoSignals(rawTitle, album) || (mvInfo && mvInfo.nonMusicTotalSec >= 6);
  const mvIntroMs = Math.max(0, Math.round((mvInfo && Number(mvInfo.mvIntroOffsetMs)) || 0));
  const mvPadSec = Math.max(0, Math.round((mvInfo && Number(mvInfo.nonMusicTotalSec)) || 0));
  const studioDurHint = (dur > 45 && mvPadSec > 0 && dur > mvPadSec + 30) ? Math.round(dur - mvPadSec) : ((bridge && bridge.duration > 30) ? bridge.duration : dur);

  const applyMvIntroIfNeeded = (res) => {
    if (!res || !Array.isArray(res.synced) || !res.synced.length) return res;
    if (mvIntroMs <= 0) {
      if (res.mvIntroOffsetMs == null) res.mvIntroOffsetMs = 0;
      return res;
    }
    const resDur = Number(res.duration) || 0;
    const firstT = Number(res.synced[0].t) || 0;
    const mvIntroSec = mvIntroMs / 1000;
    if (dur > 45 && resDur > 0 && Math.abs(resDur - dur) <= 10 && firstT >= mvIntroSec - 8) {
      res.mvIntroOffsetMs = 0;
    } else {
      res.mvIntroOffsetMs = mvIntroMs;
    }
    return res;
  };

  // Build candidate (track, artist) pairs to handle YouTube "Artist - Title",
  // "Title - Artist", "Title | Movie", collaborations, and parenthetical suffixes.
  const stripParens = (s) =>
    String(s || "")
      .replace(/\s*[\[(][^)\]]*[)\]]/g, " ")
      .replace(/\s*["'“”‘’]/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();

  const coreTitle = stripParens(t) || t;
  const candidatePairs = [];
  const seenPairs = new Set();
  const addPair = (tr, ar, fromDash = false) => {
    const ct = tidyTitle(tr).replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
    const ca = tidyArtist(ar).trim();
    if (!ct) return;
    const k = `${ct.toLowerCase()}|${ca.toLowerCase()}`;
    if (seenPairs.has(k)) return;
    seenPairs.add(k);
    candidatePairs.push({ track: ct, artist: ca, fromDash });
  };

  // Extract individual collaborating artists (e.g. "DJ Snake, Justin Bieber" or "(feat. 斯丹曼簇)")
  const collabArtists = rawArtist
    .split(/\s*(?:,|&|\/|、|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bx\b)\s*/i)
    .map((x) => tidyArtist(x).trim())
    .filter(Boolean);
  const featMatch = rawTitle.match(/(?:feat\.?|ft\.?|featuring|with)\s+([^)\]-]+)/i);
  if (featMatch) {
    for (const part of featMatch[1].split(/\s*(?:,|&|、)\s*/)) {
      const ca = tidyArtist(part).trim();
      if (ca && !collabArtists.some((x) => x.toLowerCase() === ca.toLowerCase())) {
        collabArtists.push(ca);
      }
    }
  }

  // If title contains " - " / " – " / " — " (common in YouTube videos like "Artist - Song")
  const dashParts = t.split(/\s+[-–—]\s+/).map((x) => x.trim()).filter(Boolean);
  if (dashParts.length >= 2) {
    const left = dashParts[0];
    const right = dashParts.slice(1).join(" - ");
    if (!a || normLyricToken(left) === normLyricToken(a) || normLyricToken(a).includes(normLyricToken(left))) {
      addPair(right, a || left, true);
      addPair(stripParens(right), a || left, true);
    }
    addPair(t, a);
    addPair(right, left, true);
    addPair(left, right, true);
  }

  addPair(t, a);
  if (coreTitle && coreTitle !== t) addPair(coreTitle, a);
  for (const ca of collabArtists.slice(0, 3)) {
    addPair(coreTitle || t, ca);
  }
  if (a) {
    const escapedA = a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const strippedLead = coreTitle.replace(new RegExp(`^${escapedA}\\s*[-–—:|]\\s*`, "i"), "").trim();
    if (strippedLead && strippedLead !== coreTitle) addPair(strippedLead, a);
  }

  const UA = `${APP_NAME}/${APP_VERSION} (https://github.com/Kaibshshdheueejw/Muchi)`;
  const lrcHeaders = {
    "User-Agent": UA,
    "X-User-Agent": UA,
    "Lrclib-Client": `${APP_NAME}/${APP_VERSION}`,
    Accept: "application/json",
  };

  const tries = [];
  const seenUrls = new Set();
  const pushTry = (url, kind = "search", meta = {}) => {
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    tries.push({
      url,
      headers: lrcHeaders,
      kind,
      matchTrack: meta.matchTrack || "",
      matchArtist: meta.matchArtist || "",
    });
  };

  const primary = candidatePairs[0] || { track: coreTitle || t, artist: a };

  for (const pair of candidatePairs.slice(0, 5)) {
    if (pair.artist && pair.track) {
      const m = { matchTrack: pair.track, matchArtist: pair.artist };
      if (dur > 0) {
        const getWithDur = new URLSearchParams({
          artist_name: pair.artist,
          track_name: pair.track,
          ...(album ? { album_name: album } : {}),
          duration: String(dur),
        });
        pushTry(`https://lrclib.net/api/get?${getWithDur.toString()}`, "getWithDur", m);
      }

      // Structured /api/search BEFORE duration-less /api/get so an arbitrary default record
      // on LRCLIB never short-circuits before inspecting duration-matched search rows.
      const searchStructured = new URLSearchParams({
        track_name: pair.track,
        artist_name: pair.artist,
        ...(album ? { album_name: album } : {}),
      });
      pushTry(`https://lrclib.net/api/search?${searchStructured.toString()}`, "search", m);
      pushTry(`https://lrclib.net/api/search?q=${encodeURIComponent(`${pair.artist} ${pair.track}`)}`, "search", m);

      const getNoDur = new URLSearchParams({
        artist_name: pair.artist,
        track_name: pair.track,
        ...(album ? { album_name: album } : {}),
      });
      pushTry(`https://lrclib.net/api/get?${getNoDur.toString()}`, "getNoDur", m);
    }
  }

  if (primary.track) {
    const searchTitleOnly = new URLSearchParams({ track_name: primary.track });
    pushTry(`https://lrclib.net/api/search?${searchTitleOnly.toString()}`, "search", {
      matchTrack: primary.track,
      matchArtist: primary.artist || rawArtist,
    });
    pushTry(`https://lrclib.net/api/search?q=${encodeURIComponent(primary.track)}`, "search", {
      matchTrack: primary.track,
      matchArtist: primary.artist || rawArtist,
    });
  }

  // Stage 1 (Fast WORD/SYLLABLE race): lrc.red, Unison, Better Lyrics (+boidu mirror), LyricsPlus
  const lpOptsBase = {
    isMusicVideo,
    nonMusicTotalSec: mvPadSec,
    studioDurHint,
    isrc,
    videoId,
    wantArtists: Array.from(new Set([primary.artist || rawArtist, ...(bridge && bridge.artist ? [bridge.artist] : []), ...collabArtists].filter(Boolean))),
  };
  let bestSyncedFallback = null;
  let bestLooseSyncedFallback = null;
  let bestInstrumentalFallback = null;
  let bestPlainFallback = null;

  const s1Title = (bridge && bridge.title) || primary.track;
  const s1Artist = (bridge && bridge.artist) || primary.artist || rawArtist;
  const s1Album = (bridge && bridge.album) || album;

  try {
    const s1Results = await Promise.all([
      lrcRedForServer(s1Title, s1Artist, s1Album, dur, lpOptsBase).catch(() => null),
      unisonForServer(s1Title, s1Artist, s1Album, dur, lpOptsBase).catch(() => null),
      betterLyricsForServer(s1Title, s1Artist, s1Album, dur, lpOptsBase).catch(() => null),
      lyricsPlusFor(s1Title, s1Artist, s1Album, dur, lpOptsBase).catch(() => null),
    ]);
    const wordHit = s1Results.find((r) => r && r.hasWordTiming && Array.isArray(r.synced) && r.synced.length >= 2);
    if (wordHit) return applyMvIntroIfNeeded(wordHit);
    const lineHit = s1Results.find((r) => r && Array.isArray(r.synced) && r.synced.length >= 2);
    if (lineHit) bestSyncedFallback = lineHit;
  } catch {}

  // Stage 2 (WORD/SYLLABLE secondary): LRCLIB v2 lyricsfile + KuGou KRC in parallel
  try {
    const [lrcV2, kg] = await Promise.all([
      lrclibV2LyricsfileForServer(s1Title, s1Artist, s1Album, dur, lpOptsBase).catch(() => null),
      kugouLyricsFor(candidatePairs, s1Title, s1Artist, studioDurHint || dur, collabArtists).catch(() => null),
    ]);
    if (lrcV2 && lrcV2.hasWordTiming && lrcV2.synced.length >= 2) {
      return applyMvIntroIfNeeded(lrcV2);
    }
    if (kg && kg.hasWordTiming && Array.isArray(kg.synced) && kg.synced.length >= 3) {
      if (!bestSyncedFallback) return applyMvIntroIfNeeded(kg);
      const lrStart = Number(bestSyncedFallback.synced[0] && bestSyncedFallback.synced[0].t) || 0;
      const kgStart = Number(kg.synced[0] && kg.synced[0].t) || 0;
      if (Math.abs(kgStart - lrStart) <= 1.8) return applyMvIntroIfNeeded(kg);
    }
    if (!bestSyncedFallback && kg && Array.isArray(kg.synced) && kg.synced.length >= 3) bestSyncedFallback = kg;
  } catch {}

  // Stage 3: Existing LRCLIB v1 / Binimum line fallback / lyrics.ovh
  const hitOptsBase = {
    maxDurDiffSec: 12,
    isMusicVideo,
    nonMusicTotalSec: mvPadSec,
    strictArtist: true,
  };

  if (!bestSyncedFallback) {
    for (const { url, headers, matchTrack, matchArtist } of tries) {
      const reqTrack = matchTrack || primary.track;
      const reqArtist = matchArtist || primary.artist || rawArtist;
      const reqArtists = Array.from(new Set([reqArtist, ...collabArtists].filter(Boolean)));
      try {
        const data = await fetchJSON(url, { headers }, 3500);
        if (Array.isArray(data)) {
          const best = pickBestLyricsHit(data, reqTrack, reqArtist, dur, reqArtists, hitOptsBase);
          if (best) {
            if (best.instrumental) {
              if (!bestInstrumentalFallback) bestInstrumentalFallback = best;
            } else if (best.synced && best.synced.length) {
              if (best.hasWordTiming) return applyMvIntroIfNeeded(best);
              if (!bestSyncedFallback) bestSyncedFallback = best;
              const bDur = Number(best.duration) || 0;
              if (!dur || !bDur || Math.abs(bDur - dur) <= 4) break;
            } else if (!bestPlainFallback && best.lyrics) {
              bestPlainFallback = best;
            }
          } else if (!bestLooseSyncedFallback) {
            const loose = pickBestLyricsHit(data, reqTrack, reqArtist, dur, reqArtists, { ...hitOptsBase, allowRelaxedDuration: true });
            if (loose && loose.synced && loose.synced.length) bestLooseSyncedFallback = loose;
          }
        } else if (data && typeof data === "object") {
          if (data.instrumental === true) {
            const iDur = Number(data.duration) || 0;
            if (!dur || !iDur || Math.abs(iDur - dur) <= 8) {
              if (!bestInstrumentalFallback) {
                bestInstrumentalFallback = {
                  lyrics: "", synced: [], hasWordTiming: false, instrumental: true, mode: "INSTRUMENTAL",
                  source: "lrclib", sourceUrl: "https://lrclib.net",
                  title: data.trackName || reqTrack, artist: data.artistName || reqArtist, duration: iDur || dur || 0,
                };
              }
            }
            continue;
          }
          const strictSingle = pickBestLyricsHit([data], reqTrack, reqArtist, dur, reqArtists, hitOptsBase);
          const bestSingle = strictSingle || (!dur ? parseLyricsHit(data) : null);
          if (bestSingle) {
            if (bestSingle.instrumental) {
              if (!bestInstrumentalFallback) bestInstrumentalFallback = bestSingle;
            } else if (bestSingle.synced && bestSingle.synced.length) {
              if (bestSingle.hasWordTiming) return applyMvIntroIfNeeded(bestSingle);
              if (!bestSyncedFallback) bestSyncedFallback = bestSingle;
              const sDur = Number(bestSingle.duration) || 0;
              if (!dur || !sDur || Math.abs(sDur - dur) <= 4) break;
            } else if (!bestPlainFallback && bestSingle.lyrics) {
              bestPlainFallback = bestSingle;
            }
          } else if (!bestLooseSyncedFallback) {
            const looseSingle = pickBestLyricsHit([data], reqTrack, reqArtist, dur, reqArtists, { ...hitOptsBase, allowRelaxedDuration: true });
            if (looseSingle && looseSingle.synced && looseSingle.synced.length) bestLooseSyncedFallback = looseSingle;
          }
        }
      } catch {}
    }
  }

  if (!bestSyncedFallback && !bestInstrumentalFallback) {
    const bm = await binimumLineForServer(s1Title, s1Artist, s1Album, dur).catch(() => null);
    if (bm) bestSyncedFallback = bm;
  }

  if (bestSyncedFallback) return applyMvIntroIfNeeded({ ...bestSyncedFallback, ...(isrc && !bestSyncedFallback.isrc ? { isrc } : {}) });
  if (bestLooseSyncedFallback) return applyMvIntroIfNeeded({ ...bestLooseSyncedFallback, ...(isrc && !bestLooseSyncedFallback.isrc ? { isrc } : {}) });
  if (bestInstrumentalFallback) return bestInstrumentalFallback;
  if (bestPlainFallback) return { ...bestPlainFallback, ...(isrc && !bestPlainFallback.isrc ? { isrc } : {}) };

  // Stage 4: Fallback to lyrics.ovh for plain lyrics when synced databases don't have the song
  for (const pair of candidatePairs.slice(0, 3)) {
    if (!pair.artist || !pair.track) continue;
    try {
      const ovh = await fetchLyricsJson(
        `https://api.lyrics.ovh/v1/${encodeURIComponent(pair.artist)}/${encodeURIComponent(pair.track)}`,
        {},
        3500
      );
      if (ovh.ok && ovh.data && typeof ovh.data.lyrics === "string" && ovh.data.lyrics.trim()) {
        const cleaned = ovh.data.lyrics
          .replace(/^Paroles de la chanson .*?\r?\n/i, "")
          .trim();
        if (cleaned) {
          return { lyrics: cleaned, synced: [], timingTier: "PLAIN", source: "lyricsovh", title: pair.track, artist: pair.artist };
        }
      }
    } catch {}
  }

  return { lyrics: "", synced: [] };
}

// Resolves a real YouTube Music playlist for a query (server.js:1380).
export async function resolveShelfPlaylist(query, gl) {
  if (!query) return null;
  try {
    const r = await youtubeMusicSearch(`${query} playlist`, gl, 6000, { limit: 24 });
    const hit = pickPlaylistHit(r && r.playlists, query);
    if (!hit) return null;
    // Carry up to 20 English-only tracks so "Made for you" cards are fully
    // populated (and show the real song count) even before the user opens
    // them — and so Hindi/regional songs never sneak into the English row.
    const tracks = (r && Array.isArray(r.tracks) ? r.tracks : [])
      .filter((t) => t && t.videoId && isEnglishTrack(t))
      .slice(0, 20);
    return { playlistId: hit.playlistId, title: hit.title, artwork: hit.artwork, tracks };
  } catch {
    return null;
  }
}
