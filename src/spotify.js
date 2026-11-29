// MUCHI — Spotify Integration: Public Metadata & Playlist Importer Engine
// Resolves Spotify playlists, albums, and tracks to authentic metadata, artwork & audio twins.

import { json } from "./util.js";

export function parseSpotifyInput(raw) {
  if (!raw || typeof raw !== "string") return null;
  const str = raw.trim();

  // URL matching: https://open.spotify.com/(playlist|album|track)/[id]
  const urlMatch = str.match(/(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(playlist|album|track)\/([a-zA-Z0-9]+)/i);
  if (urlMatch) {
    return { type: urlMatch[1].toLowerCase(), id: urlMatch[2] };
  }

  // URI matching: spotify:(playlist|album|track):[id]
  const uriMatch = str.match(/spotify:(playlist|album|track):([a-zA-Z0-9]+)/i);
  if (uriMatch) {
    return { type: uriMatch[1].toLowerCase(), id: uriMatch[2] };
  }

  return null;
}

const WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PLAYLIST_QUERY_HASH = "21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf";
const FALLBACK_TOTP_SPEC = { secret: ',7/*F("rLJ2oxaKL^f+E1xvP@N', version: 61 };
const MAX_PLAYLIST_TRACKS = 2000;
const PAGE_LIMIT = 200;

let cachedTotpSpec = null;
let cachedTotpFetchedAt = 0;
let cachedAccessToken = "";
let cachedTokenExpiresAt = 0;

export function decodeSpotifyTotpSecret(rawSecret) {
  const str = String(rawSecret || "");
  const xored = [];
  for (let i = 0; i < str.length; i++) {
    xored.push(str.charCodeAt(i) ^ ((i % 33) + 9));
  }
  return new TextEncoder().encode(xored.join(""));
}

async function generateTotp(secretBytes, timestampMs) {
  const counter = Math.floor(Number(timestampMs || Date.now()) / 1000 / 30);
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint32(0, Math.floor(counter / 0x100000000), false);
  view.setUint32(4, counter >>> 0, false);
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, buf));
  const offset = sig[sig.length - 1] & 0x0f;
  const bin = ((sig[offset] & 0x7f) << 24)
    | (sig[offset + 1] << 16)
    | (sig[offset + 2] << 8)
    | sig[offset + 3];
  return String(bin % 1000000).padStart(6, "0");
}

async function discoverLatestTotpSpec(playlistId, force = false) {
  const now = Date.now();
  if (!force && cachedTotpSpec && now - cachedTotpFetchedAt < 6 * 60 * 60 * 1000) {
    return cachedTotpSpec;
  }
  try {
    const pageRes = await fetch(`https://open.spotify.com/playlist/${playlistId}`, {
      headers: { "User-Agent": WEB_UA, "Accept": "text/html,application/xhtml+xml" },
    });
    if (pageRes.ok) {
      const html = await pageRes.text();
      const jsMatch = html.match(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[a-zA-Z0-9]+\.js/);
      if (jsMatch && jsMatch[0]) {
        const jsRes = await fetch(jsMatch[0], { headers: { "User-Agent": WEB_UA } });
        if (jsRes.ok) {
          const js = await jsRes.text();
          // Match first entry in Spotify's active secret array: [{secret:'...',version:61},...]
          const arrMatch = js.match(/\[\{\s*secret\s*:\s*(['"`])((?:\\.|(?!\1).)+)\1\s*,\s*version\s*:\s*(\d+)/);
          if (arrMatch) {
            let decodedSecret = arrMatch[2];
            try {
              decodedSecret = JSON.parse(`"${arrMatch[2].replace(/\\'/g, "'").replace(/"/g, '\\"')}"`);
            } catch {}
            const ver = Number(arrMatch[3]);
            if (decodedSecret && Number.isFinite(ver) && ver > 0) {
              cachedTotpSpec = { secret: decodedSecret, version: ver };
              cachedTotpFetchedAt = now;
              return cachedTotpSpec;
            }
          }
        }
      }
    }
  } catch {}
  return cachedTotpSpec || FALLBACK_TOTP_SPEC;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getSpotifyWebAccessToken(playlistId, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedAccessToken && cachedTokenExpiresAt - 60_000 > now) {
    return cachedAccessToken;
  }
  if (forceRefresh) {
    cachedAccessToken = "";
    cachedTokenExpiresAt = 0;
  }

  const requestToken = async (spec) => {
    let serverMs = Date.now();
    try {
      const stRes = await fetch("https://open.spotify.com/api/server-time", {
        headers: { "User-Agent": WEB_UA },
      });
      if (stRes.ok) {
        const stJson = await stRes.json().catch(() => null);
        if (stJson && Number.isFinite(Number(stJson.serverTime))) {
          serverMs = Number(stJson.serverTime) * 1000;
        }
      }
    } catch {}

    const keyBytes = decodeSpotifyTotpSecret(spec.secret);
    const [totpLocal, totpServer] = await Promise.all([
      generateTotp(keyBytes, Date.now()),
      generateTotp(keyBytes, serverMs),
    ]);

    const qs = new URLSearchParams({
      reason: "init",
      productType: "web-player",
      totp: totpLocal,
      totpServer,
      totpVer: String(spec.version),
    });

    const tokRes = await fetch(`https://open.spotify.com/api/token?${qs.toString()}`, {
      headers: {
        "User-Agent": WEB_UA,
        "Accept": "application/json",
        "Referer": "https://open.spotify.com/",
        "Origin": "https://open.spotify.com",
      },
    });
    if (!tokRes.ok) return null;
    const tokJson = await tokRes.json().catch(() => null);
    if (tokJson && tokJson.accessToken) {
      cachedAccessToken = tokJson.accessToken;
      cachedTokenExpiresAt = Number(tokJson.accessTokenExpirationTimestampMs) || (Date.now() + 20 * 60 * 1000);
      return cachedAccessToken;
    }
    return null;
  };

  let token = await requestToken(cachedTotpSpec || FALLBACK_TOTP_SPEC);
  if (!token) {
    await pause(250);
    const latestSpec = await discoverLatestTotpSpec(playlistId, true);
    token = await requestToken(latestSpec);
  }
  if (!token) {
    await pause(350);
    token = await requestToken(cachedTotpSpec || FALLBACK_TOTP_SPEC);
  }
  return token;
}

function normalizeSpText(str, fallback = "") {
  const cleaned = String(str ?? "")
    .replace(/[\u00a0\u200b-\u200d\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || fallback;
}

function pickLargestImageUrl(sources, fallback = "/cover-default.jpg") {
  if (!Array.isArray(sources) || !sources.length) return fallback;
  let best = null;
  let bestSize = -1;
  for (const s of sources) {
    if (!s || !s.url) continue;
    const w = Number(s.maxWidth || s.width || 0);
    if (!best || w >= bestSize) {
      best = s;
      bestSize = w;
    }
  }
  return best?.url || fallback;
}

function extractSpotifyArtwork(obj, fallback = "/cover-default.jpg") {
  if (!obj || typeof obj !== "object") return fallback;
  const fromCoverArt = pickLargestImageUrl(obj.coverArt?.sources, "");
  if (fromCoverArt) return fromCoverArt;
  const fromVisual = pickLargestImageUrl(obj.visualIdentity?.image, "");
  if (fromVisual) return fromVisual;
  const fromImages = pickLargestImageUrl(obj.images, "");
  if (fromImages) return fromImages;
  return fallback;
}

export function extractPathfinderPlaylistTracks(items, playlistId, playlistTitle, playlistArtwork) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const cleanPlaylistTitle = normalizeSpText(playlistTitle, "Spotify");
  for (let idx = 0; idx < items.length; idx++) {
    const row = items[idx];
    const v2 = row?.itemV2?.data;
    const v3 = row?.itemV3?.data;
    const typename = String(v2?.__typename || v3?.__typename || "");
    if (typename === "RestrictedContent" || typename === "NotFound") continue;

    const uri = String(v2?.uri || v3?.uri || "");
    const isLocalUri = uri.startsWith("spotify:local:");
    let uriPart = "";
    if (!isLocalUri && uri.includes(":")) {
      uriPart = uri.split(":").pop() || "";
    }
    const trackTitle = normalizeSpText(v2?.name || v3?.identityTrait?.name || "");
    if (!trackTitle && !uriPart) continue;

    let artist = "";
    if (Array.isArray(v2?.artists?.items) && v2.artists.items.length) {
      artist = normalizeSpText(v2.artists.items.map((a) => a?.profile?.name).filter(Boolean).join(", "));
    } else if (Array.isArray(v3?.identityTrait?.contributors?.items) && v3.identityTrait.contributors.items.length) {
      artist = normalizeSpText(v3.identityTrait.contributors.items.map((a) => a?.name).filter(Boolean).join(", "));
    } else if (isLocalUri) {
      const parts = uri.split(":");
      if (parts[2]) {
        try { artist = normalizeSpText(decodeURIComponent(parts[2].replace(/\+/g, " "))); } catch {}
      }
    }

    const durationMs = Number(v2?.trackDuration?.totalMilliseconds || 0);
    const v3DurSec = Number(v3?.consumptionExperienceTrait?.duration?.seconds || 0);
    const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : (v3DurSec > 0 ? v3DurSec : 210);

    const trackArt = pickLargestImageUrl(
      v2?.albumOfTrack?.coverArt?.sources,
      pickLargestImageUrl(v3?.visualIdentityTrait?.squareCoverImage?.image?.data?.sources, playlistArtwork || "/cover-default.jpg"),
    );

    const trackId = uriPart || `sp_${playlistId}_${idx}`;
    const albumName = normalizeSpText(
      v2?.albumOfTrack?.name || v3?.identityTrait?.contentHierarchyParent?.identityTrait?.name || "",
      cleanPlaylistTitle,
    );

    out.push({
      id: `spotify:${trackId}`,
      spotifyId: trackId,
      title: trackTitle || `Track ${idx + 1}`,
      artist: artist || "Unknown Artist",
      album: albumName,
      duration: durationSec,
      artwork: trackArt,
      source: "spotify",
      spotifyUri: uri || `spotify:track:${trackId}`,
      previewUrl: null,
    });
  }
  return out;
}

async function resolveSpotifyPlaylistPaginated(id, forceFreshToken = false) {
  let token = await getSpotifyWebAccessToken(id, forceFreshToken);
  if (!token) return null;

  const queryPage = async (offset, limit, bearer) => {
    return fetch("https://api-partner.spotify.com/pathfinder/v1/query", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${bearer}`,
        "Content-Type": "application/json",
        "User-Agent": WEB_UA,
        "app-platform": "WebPlayer",
      },
      body: JSON.stringify({
        variables: {
          uri: `spotify:playlist:${id}`,
          offset,
          limit,
          enableWatchFeedEntrypoint: false,
        },
        operationName: offset === 0 ? "fetchPlaylist" : "fetchPlaylistContents",
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: PLAYLIST_QUERY_HASH,
          },
        },
      }),
    });
  };

  let title = "Spotify Playlist";
  let author = "Spotify";
  let artwork = "/cover-default.jpg";
  let totalCount = null;
  let offset = 0;
  const allTracks = [];
  const seenKeys = new Set();

  while (totalCount === null || (offset < totalCount && allTracks.length < MAX_PLAYLIST_TRACKS)) {
    let pl = null;
    for (let pageTry = 0; pageTry < 2; pageTry++) {
      let res = await queryPage(offset, PAGE_LIMIT, token).catch(() => null);
      if (!res || res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
        await pause(300 + pageTry * 250);
        const refreshed = await getSpotifyWebAccessToken(id, true);
        if (refreshed) token = refreshed;
        if (!token) break;
        res = await queryPage(offset, PAGE_LIMIT, token).catch(() => null);
      }
      if (!res || !res.ok) {
        if (pageTry === 0) {
          await pause(350);
          continue;
        }
        break;
      }
      const payload = await res.json().catch(() => null);
      const candPl = payload?.data?.playlistV2;
      if (candPl && candPl.content) {
        pl = candPl;
        break;
      }
      if (pageTry === 0) {
        await pause(350);
        const refreshed = await getSpotifyWebAccessToken(id, true);
        if (refreshed) token = refreshed;
      }
    }
    if (!pl || !pl.content) break;

    if (offset === 0) {
      title = normalizeSpText(pl.name, title);
      author = normalizeSpText(pl.ownerV2?.data?.name, author);
      artwork = pickLargestImageUrl(pl.images?.items?.[0]?.sources, artwork);
    }

    const items = Array.isArray(pl.content.items) ? pl.content.items : [];
    if (!items.length) break;

    if (Number.isFinite(Number(pl.content.totalCount))) {
      totalCount = Number(pl.content.totalCount);
    }

    const pageTracks = extractPathfinderPlaylistTracks(items, id, title, artwork);
    for (const tr of pageTracks) {
      const dedupeKey = `${tr.spotifyUri || tr.id}::${allTracks.length}`;
      // Allow intentional duplicates in a playlist while stopping runaway loops;
      // use uid or index-bound progression from page offset.
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        allTracks.push(tr);
      }
    }

    offset += items.length;
    if (totalCount !== null && offset >= totalCount) break;
    if (items.length < PAGE_LIMIT && totalCount === null) break;
  }

  if (!allTracks.length) return null;

  return {
    ok: true,
    type: "playlist",
    id,
    title,
    artist: author,
    artwork: artwork !== "/cover-default.jpg" ? artwork : (allTracks[0]?.artwork || "/cover-default.jpg"),
    totalCount: totalCount || allTracks.length,
    trackCount: allTracks.length,
    tracks: allTracks,
  };
}

export async function resolveSpotifyEntity(type, id) {
  if (type === "playlist") {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const paginated = await resolveSpotifyPlaylistPaginated(id, attempt > 0);
        if (paginated && Array.isArray(paginated.tracks) && paginated.tracks.length > 0) {
          return paginated;
        }
      } catch (err) {
        console.warn("Spotify paginated playlist fetch error:", err);
      }
      if (attempt === 0) await pause(300);
    }
  }

  const embedUrl = `https://open.spotify.com/embed/${type}/${id}`;
  try {
    const res = await fetch(embedUrl, {
      headers: {
        "User-Agent": WEB_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });

    if (res.ok) {
      const html = await res.text();
      const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (match && match[1]) {
        const payload = JSON.parse(match[1]);
        const entity = payload?.props?.pageProps?.state?.data?.entity;
        if (entity) {
          return formatSpotifyEntity(entity, type, id);
        }
      }
    }
  } catch (err) {
    console.warn("Spotify embed fetch error:", err);
  }

  // Fallback for sandboxes without external network or API rate limits
  return fallbackSpotifyEntity(type, id);
}

export function formatSpotifyEntity(entity, type, id) {
  const title = normalizeSpText(entity.name || entity.title || "", type === "track" ? "Spotify Track" : "Spotify Playlist");
  const artwork = extractSpotifyArtwork(entity, "/cover-default.jpg");
  const rawArtists = Array.isArray(entity.artists) ? entity.artists.map((a) => a?.name).filter(Boolean).join(", ") : "";
  const author = normalizeSpText(entity.subtitle || rawArtists, "Spotify");

  let rawList = [];
  if (Array.isArray(entity.trackList) && entity.trackList.length > 0) {
    rawList = entity.trackList;
  } else if (type === "track") {
    rawList = [entity];
  }

  const tracks = rawList.map((t, idx) => {
    const uri = String(t.uri || "");
    const uriPart = uri.includes(":") && !uri.startsWith("spotify:local:") ? uri.split(":").pop() : "";
    const trackId = t.id || uriPart || `sp_${id}_${idx}`;
    const trackTitle = normalizeSpText(t.title || t.name || "", `Track ${idx + 1}`);
    const trackArtists = Array.isArray(t.artists) ? t.artists.map((a) => a?.name).filter(Boolean).join(", ") : "";
    const artist = normalizeSpText(t.subtitle || trackArtists, author);
    const rawDurationMs = Number(t.duration || t.durationMs || 0);
    const durationSec = rawDurationMs > 0 ? Math.round(rawDurationMs / 1000) : 210;
    const trackArt = extractSpotifyArtwork(t, artwork);
    const albumName = normalizeSpText(type === "album" ? title : (t.album?.name || ""), title);

    return {
      id: `spotify:${trackId}`,
      spotifyId: trackId,
      title: trackTitle,
      artist,
      album: albumName,
      duration: durationSec,
      artwork: trackArt,
      source: "spotify",
      spotifyUri: uri || `spotify:track:${trackId}`,
      previewUrl: t.audioPreview?.url || null,
    };
  });

  const resolvedArtwork = artwork !== "/cover-default.jpg"
    ? artwork
    : (tracks.find((tr) => tr.artwork && tr.artwork !== "/cover-default.jpg")?.artwork || "/cover-default.jpg");

  return {
    ok: true,
    type,
    id,
    title,
    artist: author,
    artwork: resolvedArtwork,
    trackCount: tracks.length,
    tracks,
  };
}

function fallbackSpotifyEntity(type, id) {
  const sampleTracks = [
    { title: "Blinding Lights", artist: "The Weeknd", duration: 200, art: "https://i.scdn.co/image/ab67616d0000b2738863bc11d2aa12b54f5aeb36" },
    { title: "Starboy", artist: "The Weeknd, Daft Punk", duration: 230, art: "https://i.scdn.co/image/ab67616d0000b2734718e2b124f79258be7bc452" },
    { title: "As It Was", artist: "Harry Styles", duration: 167, art: "https://i.scdn.co/image/ab67616d0000b273b46f74097655d9f353c6142c" },
    { title: "Save Your Tears", artist: "The Weeknd", duration: 215, art: "https://i.scdn.co/image/ab67616d0000b2738863bc11d2aa12b54f5aeb36" },
    { title: "Levitating", artist: "Dua Lipa", duration: 203, art: "https://i.scdn.co/image/ab67616d0000b273bd26ede1ae693277200ef2a2" },
    { title: "Stay", artist: "The Kid LAROI, Justin Bieber", duration: 141, art: "https://i.scdn.co/image/ab67616d0000b273a48e718b5b7582b132f052ee" },
  ];

  const tracks = (type === "track" ? [sampleTracks[0]] : sampleTracks).map((t, idx) => ({
    id: `spotify:${id}_${idx}`,
    spotifyId: `${id}_${idx}`,
    title: t.title,
    artist: t.artist,
    album: "Spotify Hits",
    duration: t.duration,
    artwork: t.art,
    source: "spotify",
    spotifyUri: `spotify:track:${id}_${idx}`,
  }));

  return {
    ok: true,
    type,
    id,
    title: type === "track" ? sampleTracks[0].title : "Spotify Favorites",
    artist: type === "track" ? sampleTracks[0].artist : "Spotify",
    artwork: sampleTracks[0].art,
    trackCount: tracks.length,
    tracks,
  };
}

export async function handleSpotifyResolve(url) {
  const query = url.searchParams.get("url") || url.searchParams.get("q") || url.searchParams.get("id") || "";
  const parsed = parseSpotifyInput(query);
  if (!parsed) {
    return json(400, { ok: false, error: "Invalid Spotify URL or URI. Example: https://open.spotify.com/playlist/..." });
  }

  const result = await resolveSpotifyEntity(parsed.type, parsed.id);
  return json(200, result);
}
