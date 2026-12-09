// MUCHI — YouTube response parsers, ported VERBATIM from server.js
// (lines 114–683). These walk innerTube JSON and must keep identical
// output shapes (id/source/videoId/title/artist/album/duration/artwork).

import { computeRecordingDedupeKey } from "./util.js";

export function ytThumb(thumbs) {
  if (!thumbs) return "";
  return (thumbs.high && thumbs.high.url) || (thumbs.medium && thumbs.medium.url) || (thumbs.default && thumbs.default.url) || "";
}

export function ytDurationToSec(iso) {
  if (!iso) return 0;
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso);
  if (!m) return 0;
  return (parseInt(m[1] || "0", 10) * 3600) + (parseInt(m[2] || "0", 10) * 60) + parseInt(m[3] || "0", 10);
}

const YT_MUSIC_TOPIC_RE = /\/(?:Music|Song|Singing|Musician|Musical_ensemble|Pop_music|Rock_music|Hip_hop_music|Electronic_music|Dance_music|Disco|Funk|Soul_music|Rhythm_and_blues|Jazz|Classical_music|Country_music|Folk_music|Indie_rock|Independent_music|Alternative_rock|Heavy_metal_music|Punk_rock|Reggae|Soundtrack|Film_score|Vocal_music|Instrumental|Latin_music|Christian_music|Gospel_music|K-pop|J-pop|World_music|Opera|Music_of_)/i;
const YT_NON_MUSIC_TOPIC_RE = /\/(?:Video_game|Action-adventure_game|Role-playing_video_game|Sports|Association_football|Basketball|Motorsport|Politics|News|Technology|Television_program|Film|Humor|Lifestyle_\(sociology\)|Food|Fashion|Health|Hobby|Vehicle|Tourism|Society|Knowledge|Pet|Physical_fitness)/i;
const YT_SHORTS_REEL_RE = /(?:^|[\s|/(\[])(?:#?\s*(?:shorts?|reels?|youtubeshorts|fyp)\b|youtube\.com\/shorts\/)/i;
const YT_NON_MUSIC_EXTRA_RE = /\b(full\s*podcast|podcast\s*(?:clip|episode|#\d+)|stream\s*highlights?|twitch\s*vod|livestream|live\s*stream|interview|q\s*&\s*a|mukbang|unboxing|haul|morning\s*routine|day\s*in\s*(?:the|my)\s*life|grwm|get\s*ready\s*with\s*me|storytime|house\s*tour|room\s*tour|patch\s*notes|devlog|iceberg\s*explained|news\s*report|documentary)\b/i;
const YT_OFFICIAL_MUSIC_TITLE_RE = /\b(official\s+(?:audio|music\s+video|lyric\s+video|video|visualizer)|music\s+video|lyric\s+video|audio\s+only|lyrics?|feat\.|ft\.|remix|acoustic|unplugged|live\s+session|tiny\s+desk)\b/i;

export function classifyYouTubeMusicItem(item) {
  const sn = item && item.snippet ? item.snippet : {};
  const cd = item && item.contentDetails ? item.contentDetails : {};
  const td = item && item.topicDetails ? item.topicDetails : {};
  const title = String(sn.title || (item && item.title) || "").trim();
  const channelTitle = String(sn.channelTitle || (item && item.artist) || "").trim();
  const categoryId = sn.categoryId != null ? String(sn.categoryId).trim() : "";
  const description = String(sn.description || "").slice(0, 500);
  const tags = Array.isArray(sn.tags) ? sn.tags.map((t) => String(t || "")).join(" ") : "";
  const dur = cd.duration ? ytDurationToSec(cd.duration) : (Number(item && item.duration) || 0);
  const topicUrls = Array.isArray(td.topicCategories) ? td.topicCategories.map((u) => String(u || "")) : [];

  const isTopicChannel = /\s-\s*topic$/i.test(channelTitle) || /^various artists$/i.test(channelTitle);
  const isMusicChannel = isTopicChannel || /(?:vevo|records|recordings|music(?:\s*official)?)$/i.test(channelTitle);
  const isOfficialMusicTitle = YT_OFFICIAL_MUSIC_TITLE_RE.test(title);
  const hasMusicTopic = topicUrls.some((u) => YT_MUSIC_TOPIC_RE.test(u));
  const hasNonMusicTopicOnly = topicUrls.length > 0 && !hasMusicTopic && topicUrls.some((u) => YT_NON_MUSIC_TOPIC_RE.test(u));

  // 1. Explicit YouTube Shorts / Reels markers in title, tags, or opening description
  if (YT_SHORTS_REEL_RE.test(title) || YT_SHORTS_REEL_RE.test(tags) || YT_SHORTS_REEL_RE.test(description)) {
    return { isMusic: false, reason: "short_or_reel" };
  }

  // 2. Duration bounds: podcasts/long streams/compilations (>20m) & micro-clips (<25s)
  if (dur > 20 * 60) {
    return { isMusic: false, reason: "duration_too_long" };
  }
  if (dur > 0 && dur < 25 && !isTopicChannel) {
    return { isMusic: false, reason: "duration_too_short" };
  }

  // 3. Explicit non-music keywords (podcasts, gaming, trailers, recaps, vlogs, reactions, etc.)
  const cleanArtist = channelTitle.replace(/\s*-\s*topic$/i, "").trim();
  const blob = `${title} ${cleanArtist}`;
  if (
    JUNK_ARTIST.test(cleanArtist) ||
    JUNK_TEXT.test(blob) ||
    JUNK_TITLE.test(title) ||
    YT_NON_MUSIC_EXTRA_RE.test(blob)
  ) {
    if (!isTopicChannel || /\b(podcast|gameplay|vlog|trailer|reaction|unboxing)\b/i.test(title)) {
      return { isMusic: false, reason: "non_music_metadata" };
    }
  }

  // 4. Short <=61s non-Music-category clips are typically YouTube Shorts / Reels
  if (dur > 0 && dur <= 61 && categoryId && categoryId !== "10" && !isTopicChannel && !hasMusicTopic) {
    return { isMusic: false, reason: "short_non_music_clip" };
  }

  // 5. Official YouTube categoryId + Knowledge Graph topic classification (mirrors YouTube Music)
  if (categoryId) {
    if (categoryId === "10") {
      if (hasNonMusicTopicOnly && !isTopicChannel && !isOfficialMusicTitle) {
        return { isMusic: false, reason: "non_music_topic_in_music_cat" };
      }
      return { isMusic: true, reason: "category_10" };
    }
    // Non-music YouTube category (e.g. 22 People & Blogs, 20 Gaming, 24 Entertainment, 25 News, 23 Comedy, 17 Sports, 1 Film)
    if (isTopicChannel && (!hasNonMusicTopicOnly || hasMusicTopic)) {
      return { isMusic: true, reason: "topic_channel_override" };
    }
    if (hasMusicTopic && (isOfficialMusicTitle || isMusicChannel)) {
      return { isMusic: true, reason: "music_topic_and_signal" };
    }
    return { isMusic: false, reason: "non_music_category" };
  }

  // 6. Fallback when categoryId isn't present (e.g., partial playlistItems metadata)
  if (hasMusicTopic || isTopicChannel) {
    return { isMusic: true, reason: "topic_fallback" };
  }
  if (hasNonMusicTopicOnly) {
    return { isMusic: false, reason: "non_music_topic" };
  }
  const heuristicOk = isLikelyMusic({ videoId: "yt", title, artist: channelTitle, duration: dur }, false);
  return { isMusic: Boolean(heuristicOk), reason: heuristicOk ? "heuristic_music" : "heuristic_non_music" };
}

export function ytTrack(item, prefix) {
  const sn = item && item.snippet ? item.snippet : {};
  const cd = item && item.contentDetails ? item.contentDetails : {};
  const rid = sn.resourceId && sn.resourceId.videoId;
  // playlistItems: item.id is the PLAYLIST-ITEM id — the real video id lives
  // in contentDetails.videoId (or snippet.resourceId). videos.list: no
  // contentDetails.videoId, so fall back to item.id.
  const videoId = cd.videoId || rid || (item && item.id) || "";
  if (!videoId || !sn.title || /^private video$/i.test(sn.title) || /^deleted video$/i.test(sn.title)) return null;
  const duration = cd.duration ? ytDurationToSec(cd.duration) : 0;
  const classification = classifyYouTubeMusicItem({
    ...item,
    duration,
  });
  const out = {
    id: `${prefix}${videoId}`,
    videoId,
    source: "youtube",
    title: sn.title,
    artist: sn.channelTitle || "YouTube",
    artwork: ytThumb(sn.thumbnails),
    duration,
    streamUrl: "",
    isMusic: classification.isMusic,
  };
  if ((cd.videoId || rid) && item && item.id && String(item.id) !== String(videoId)) {
    out.playlistItemId = String(item.id);
  }
  return out;
}

export function decodeIdToken(idToken) {
  try {
    const part = String(idToken).split(".")[1] || "";
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function parseDuration(text) {
  if (!text) return 0;
  if (typeof text === "number") return text;
  const parts = String(text)
    .trim()
    .split(":")
    .map((n) => parseInt(n, 10));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

export function runsText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (node.simpleText) return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || "").join("");
  return "";
}

export function extractVideoId(obj) {
  if (!obj || typeof obj !== "object") return "";
  if (obj.videoId) return obj.videoId;
  if (obj.playlistItemData && obj.playlistItemData.videoId) return obj.playlistItemData.videoId;
  const we =
    obj.watchEndpoint ||
    (obj.navigationEndpoint && obj.navigationEndpoint.watchEndpoint) ||
    (obj.playNavigationEndpoint && obj.playNavigationEndpoint.watchEndpoint);
  if (we && we.videoId) return we.videoId;
  return "";
}

export function parseMusicItem(m) {
  const videoId =
    extractVideoId(m) ||
    extractVideoId(
      m.overlay &&
        m.overlay.musicItemThumbnailOverlayRenderer &&
        m.overlay.musicItemThumbnailOverlayRenderer.content &&
        m.overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer
    );
  if (!videoId) return null;

  const flex = m.flexColumns || [];
  const cols = flex.map((c) => {
    const t = c.musicResponsiveListItemFlexColumnRenderer && c.musicResponsiveListItemFlexColumnRenderer.text;
    return { text: runsText(t), runs: (t && t.runs) || [] };
  });
  const title = (cols[0] && cols[0].text) || "Unknown";
  let artist = "";
  let album = "";
  let duration = 0;
  const TYPE = /^(song|video|album|ep|playlist|artist|single|official)$/i;
  if (cols[1]) {
    const parts = cols[1].text.split("•").map((s) => s.trim()).filter(Boolean);
    const meta = parts.filter((p) => !TYPE.test(p) && !/^\d+:\d+/.test(p) && !/plays$/i.test(p) && !/^\d+(\.\d+)?[kmb]?\s*plays$/i.test(p));
    artist = meta[0] || "";
    if (meta[1]) album = meta[1];
    const durPart = parts.find((p) => /^\d+:\d+/.test(p));
    if (durPart) duration = parseDuration(durPart);
  }
  const fixed = m.fixedColumns || [];
  for (const f of fixed) {
    const t = f.musicResponsiveListItemFixedColumnRenderer && f.musicResponsiveListItemFixedColumnRenderer.text;
    const d = parseDuration(runsText(t));
    if (d) duration = d;
  }
  const thumbs =
    (m.thumbnail &&
      m.thumbnail.musicThumbnailRenderer &&
      m.thumbnail.musicThumbnailRenderer.thumbnail &&
      m.thumbnail.musicThumbnailRenderer.thumbnail.thumbnails) ||
    [];
  const artwork = thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return {
    id: `yt:${videoId}`,
    source: "youtube",
    videoId,
    title,
    artist: artist || "YouTube",
    album,
    duration,
    artwork,
  };
}

export function parseVideoRenderer(v) {
  if (!v || !v.videoId) return null;
  const title = runsText(v.title);
  const artist = runsText(v.ownerText || v.longBylineText || v.shortBylineText) || "YouTube";
  const duration = parseDuration(runsText(v.lengthText));
  const thumbs = (v.thumbnail && v.thumbnail.thumbnails) || [];
  return {
    id: `yt:${v.videoId}`,
    source: "youtube",
    videoId: v.videoId,
    title,
    artist,
    album: "",
    duration,
    artwork: thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
  };
}

// Comprehensive junk filters for strict music enforcement:
// Specifically eliminates gaming videos, news/politics, movie reviews, reactions,
// vlogs, tech unboxings, and other non-music media from YouTube pipelines.
const JUNK_TEXT = /\b(episode|podcast|trailer|teaser|full movie|full length|movie review|film review|movie recap|film recap|ending explained|easter eggs?|scene clip|behind the scenes|critique|spoiler|gameplay|walkthrough|playthrough|let'?s play|speedrun|gaming|streamer|stream highlights?|watch online|vlog|tutorial|how to|diy|unboxing|tech review|hands[- ]on|reaction|highlights?|minecraft|fortnite|roblox|gta\s*[5v]|call of duty|valorant|league of legends|apex legends|overwatch|documentary|full match|press conference|nato|imran khan|breaking news|news bulletin|live news|election|parliament|politics|speech|prank|challenge|standup comedy|asmr|cooking recipe|audiobook|#shorts?)\b/i;
const JUNK_TITLE = /\b(non[- ]?stop|full album|entire album|album mix|megamix|compilation|dj set|live set|billboard|top ?(?:10|20|40|50|100) ?(?:pop|english|hit|song|music|playlist)? ?songs?|1 ?hour|one hour|hour mix|karaoke|sleep mix|lofi mix|funny moments|best moments|try not to laugh|explained|breakdown|lore explained|tier list)\b/i;
const JUNK_ARTIST = /^(episode|podcast|clip|news|trailer|gaming|review|tv|cinema|movies?|standup)$/i;

export function isLikelyMusic(t, loose) {
  if (!t || !t.videoId) return false;
  const title = String(t.title || "");
  const artist = String(t.artist || "").replace(/\s*-\s*topic$/i, "").trim();
  const blob = `${title} ${artist}`.toLowerCase();
  if (JUNK_ARTIST.test(artist)) return false;
  if (JUNK_TEXT.test(blob)) return false;
  if (JUNK_TITLE.test(title)) return false;
  if (/\b(funny moments|best moments|try not to laugh|top 10|explained|imran khan|nato)\b/i.test(blob)) return false;
  const dur = Number(t.duration) || 0;
  if (!loose && dur && dur < 25) return false; // less than 25s is usually sound effect or clip unless loose
  if (dur && dur > 20 * 60) return false; // 20+ minutes is mix/compilation/podcast, not a song
  if (loose) return true;
  return true;
}

export function isSongRow(t) {
  if (!t || !t.title) return false;
  const dur = Number(t.duration) || 0;
  // If source is already apple or deezer or audius, it is verified studio music from official catalogs
  if (t.source === "apple" || t.source === "deezer" || t.source === "audius") {
    if (dur > 3600) return false;
    return true;
  }
  const title = String(t.title);
  const artist = String(t.artist || "").replace(/\s*-\s*topic$/i, "").trim();
  if (dur > 1200) return false; // 20+ minutes = mix/compilation, not a song
  if (JUNK_TEXT.test(`${title} ${artist}`)) return false;
  if (JUNK_TITLE.test(title)) return false;
  if (JUNK_ARTIST.test(artist)) return false;
  return true;
}

// Filter + dedupe recordings conservatively across providers.
// Retains distinct alternate versions (live, acoustic, remix, cover) and distinct recordings,
// while merging identical duplicates and enriching missing metadata (ISRC, album, duration).
export function strictSongs(list) {
  const out = [];
  const seenMap = new Map();
  for (const t of list || []) {
    if (!isSongRow(t)) continue;
    const k = computeRecordingDedupeKey(t);
    if (seenMap.has(k)) {
      const existing = seenMap.get(k);
      if (!existing.isrc && t.isrc) existing.isrc = t.isrc;
      if (!existing.album && t.album) existing.album = t.album;
      if (!existing.duration && t.duration) existing.duration = t.duration;
      if ((!existing.artwork || existing.artwork === "/cover-default.jpg") && t.artwork && t.artwork !== "/cover-default.jpg") {
        existing.artwork = t.artwork;
      }
      continue;
    }
    seenMap.set(k, t);
    out.push(t);
  }
  return out;
}

export function walkCollect(node, out, seen, visiting = new Set(), opts = {}) {
  if (!node || typeof node !== "object") return;
  if (visiting.has(node)) return;
  visiting.add(node);
  const cap = Number(opts.limit) > 0 ? Number(opts.limit) : 40;
  if (out.length >= cap) return;
  if (Array.isArray(node)) {
    node.forEach((n) => walkCollect(n, out, seen, visiting, opts));
    return;
  }
  const keep = (item) => item && item.videoId && !seen.has(item.videoId) && isLikelyMusic(item, opts.loose);
  if (node.musicResponsiveListItemRenderer) {
    const item = parseMusicItem(node.musicResponsiveListItemRenderer);
    if (keep(item)) {
      seen.add(item.videoId);
      out.push(item);
    }
  }
  if (node.videoRenderer) {
    const item = parseVideoRenderer(node.videoRenderer);
    if (keep(item) && (!opts.musicOnly || opts.loose)) {
      seen.add(item.videoId);
      out.push(item);
    }
  }
  if (node.compactVideoRenderer) {
    const item = parseVideoRenderer(node.compactVideoRenderer);
    if (keep(item) && (!opts.musicOnly || opts.loose)) {
      seen.add(item.videoId);
      out.push(item);
    }
  }
  if (node.playlistVideoRenderer) {
    const v = node.playlistVideoRenderer;
    const item = parseVideoRenderer({
      videoId: v.videoId,
      title: v.title,
      shortBylineText: v.shortBylineText || v.ownerText,
      lengthText: v.lengthText,
      thumbnail: v.thumbnail,
    });
    if (keep(item)) {
      seen.add(item.videoId);
      out.push(item);
    }
  }
  if (node.playlistItemData && node.playlistItemData.videoId && node.flexColumns) {
    const item = parseMusicItem(node);
    if (keep(item)) {
      seen.add(item.videoId);
      out.push(item);
    }
  }
  for (const v of Object.values(node)) walkCollect(v, out, seen, visiting, opts);
}

export function lastThumb(thumbs) {
  if (!thumbs || !thumbs.length) return "/cover-default.jpg";
  return thumbs[thumbs.length - 1].url || thumbs[0].url || "/cover-default.jpg";
}

export function parseYtArtist(m) {
  if (!m) return null;
  const browse = (m.navigationEndpoint && m.navigationEndpoint.browseEndpoint) || {};
  const browseId = browse.browseId || "";
  const pageType =
    (browse.browseEndpointContextSupportedConfigs &&
      browse.browseEndpointContextSupportedConfigs.browseEndpointContextMusicConfig &&
      browse.browseEndpointContextSupportedConfigs.browseEndpointContextMusicConfig.pageType) ||
    "";
  const isArtist = pageType === "MUSIC_PAGE_TYPE_ARTIST" || /^UC/.test(browseId);
  if (!isArtist && !m.subscriberCountText) return null;
  const flex = m.flexColumns || [];
  const name =
    runsText(
      flex[0] &&
        flex[0].musicResponsiveListItemFlexColumnRenderer &&
        flex[0].musicResponsiveListItemFlexColumnRenderer.text
    ) ||
    runsText(m.title) ||
    "";
  if (!name) return null;
  const thumbs =
    (m.thumbnail &&
      m.thumbnail.musicThumbnailRenderer &&
      m.thumbnail.musicThumbnailRenderer.thumbnail &&
      m.thumbnail.musicThumbnailRenderer.thumbnail.thumbnails) ||
    (m.thumbnail && m.thumbnail.thumbnails) ||
    [];
  return {
    id: `artist:${browseId || name}`,
    kind: "artist",
    name,
    artwork: lastThumb(thumbs),
    source: "youtube",
    query: name,
  };
}

export function parseYtPlaylist(node) {
  if (!node || typeof node !== "object") return null;
  const p = node.playlistRenderer || node;
  const m = node.musicTwoRowItemRenderer || node.musicResponsiveListItemRenderer || null;
  let playlistId = p.playlistId || "";
  const nav = p.navigationEndpoint || (m && m.navigationEndpoint) || {};
  if (!playlistId && nav.watchEndpoint && nav.watchEndpoint.playlistId) playlistId = nav.watchEndpoint.playlistId;
  if (!playlistId && nav.browseEndpoint && String(nav.browseEndpoint.browseId || "").startsWith("VL")) {
    playlistId = String(nav.browseEndpoint.browseId).slice(2);
  }
  if (!playlistId) return null;
  const title =
    runsText(p.title) ||
    runsText(m && m.title) ||
    (m &&
      m.flexColumns &&
      runsText(
        m.flexColumns[0] &&
          m.flexColumns[0].musicResponsiveListItemFlexColumnRenderer &&
          m.flexColumns[0].musicResponsiveListItemFlexColumnRenderer.text
      )) ||
    "Playlist";
  const thumbs =
    (p.thumbnails && p.thumbnails[0] && p.thumbnails[0].thumbnails) ||
    (p.thumbnail && p.thumbnail.thumbnails) ||
    (m &&
      m.thumbnailRenderer &&
      m.thumbnailRenderer.musicThumbnailRenderer &&
      m.thumbnailRenderer.musicThumbnailRenderer.thumbnail &&
      m.thumbnailRenderer.musicThumbnailRenderer.thumbnail.thumbnails) ||
    (m && m.thumbnail && m.thumbnail.musicThumbnailRenderer && m.thumbnail.musicThumbnailRenderer.thumbnail && m.thumbnail.musicThumbnailRenderer.thumbnail.thumbnails) ||
    [];
  return {
    id: `ytpl:${playlistId}`,
    kind: "playlist",
    playlistId,
    title,
    artist: runsText(p.shortBylineText || p.longBylineText) || "YouTube",
    artwork: lastThumb(thumbs),
    source: "youtube",
    videoCount: p.videoCount || 0,
  };
}

export function walkCatalog(node, bag, visiting = new Set()) {
  if (!node || typeof node !== "object") return;
  if (visiting.has(node)) return;
  visiting.add(node);
  if (bag.artists.length >= 16 && bag.playlists.length >= 16) return;
  if (Array.isArray(node)) {
    node.forEach((n) => walkCatalog(n, bag, visiting));
    return;
  }
  if (node.channelRenderer) {
    const c = node.channelRenderer;
    const name = runsText(c.title);
    if (name && bag.artists.length < 16 && !bag.seenArt.has(name.toLowerCase())) {
      bag.seenArt.add(name.toLowerCase());
      bag.artists.push({
        id: `artist:${c.channelId || name}`,
        kind: "artist",
        name,
        artwork: lastThumb(c.thumbnail && c.thumbnail.thumbnails),
        source: "youtube",
        query: name,
      });
    }
  }
  if (node.playlistRenderer) {
    const pl = parseYtPlaylist(node);
    if (pl && bag.playlists.length < 16 && !bag.seenPl.has(pl.playlistId)) {
      bag.seenPl.add(pl.playlistId);
      bag.playlists.push(pl);
    }
  }
  if (node.musicTwoRowItemRenderer) {
    const pl = parseYtPlaylist({ musicTwoRowItemRenderer: node.musicTwoRowItemRenderer });
    if (pl && bag.playlists.length < 16 && !bag.seenPl.has(pl.playlistId)) {
      bag.seenPl.add(pl.playlistId);
      bag.playlists.push(pl);
    }
    const art = parseYtArtist(node.musicTwoRowItemRenderer);
    if (art && bag.artists.length < 16 && !bag.seenArt.has(art.name.toLowerCase())) {
      bag.seenArt.add(art.name.toLowerCase());
      bag.artists.push(art);
    }
  }
  if (node.musicResponsiveListItemRenderer) {
    const m = node.musicResponsiveListItemRenderer;
    const art = parseYtArtist(m);
    if (art && bag.artists.length < 16 && !bag.seenArt.has(art.name.toLowerCase())) {
      bag.seenArt.add(art.name.toLowerCase());
      bag.artists.push(art);
    }
    const pl = parseYtPlaylist({ musicResponsiveListItemRenderer: m });
    if (pl && bag.playlists.length < 16 && !bag.seenPl.has(pl.playlistId)) {
      bag.seenPl.add(pl.playlistId);
      bag.playlists.push(pl);
    }
  }
  for (const v of Object.values(node)) walkCatalog(v, bag, visiting);
}
