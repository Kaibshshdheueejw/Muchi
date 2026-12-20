/* MUCHI — Universal Cross-Platform Library Backup & Restore Engine (Pure JS, Zero Dependencies).
 * Supports:
 *   Export: All-in-One .zip (STORE, UTF-8 flag 0x0800), .json, .csv (RFC 4180 + UTF-8 BOM), .m3u8
 *   Import: .zip (STORE + DEFLATE via DecompressionStream), Muchi .json, Spotify Account Data JSON,
 *           universal .csv (Spotify/Exportify/TuneMyMusic/Soundiiz/SongShift/Apple/YT), .m3u/.m3u8, .txt
 * Strictly strips auth tokens, cookies, OAuth credentials, passwords, and absolute device paths.
 */
(function (root) {
  "use strict";

  const MAX_IMPORT_BYTES = 25 * 1024 * 1024; // 25 MB safety cap
  const MAX_ZIP_ENTRIES = 500;
  const MAX_ZIP_EXPANDED_BYTES = 40 * 1024 * 1024;
  const SCHEMA_VERSION = 2;

  const SENSITIVE_KEY_RE = /(?:token|cookie|secret|password|passwd|auth(?:key|token|header)?|session|bearer|refresh|credential|api[_-]?key|client[_-]?secret|private[_-]?key|devicepath|localpath|absolutepath|filepath|savedpath)/i;
  const ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\/(?:Users|home|var|data|storage|mnt|sdcard|private|Library|Documents|tmp)\/)/;

  const enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  const dec = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8", { fatal: false }) : null;

  function toUtf8Bytes(str) {
    const s = String(str == null ? "" : str);
    if (enc) return enc.encode(s);
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c < 0xd800 || c >= 0xe000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      else {
        i++;
        c = 0x10000 + (((c & 0x3ff) << 10) | (s.charCodeAt(i) & 0x3ff));
        out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function fromUtf8Bytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    if (dec) return dec.decode(u8);
    let out = "";
    for (let i = 0; i < u8.length; i++) out += String.fromCharCode(u8[i]);
    try { return decodeURIComponent(escape(out)); } catch { return out; }
  }

  function bytesToBase64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
      return Buffer.from(u8).toString("base64");
    }
    const chunk = 0x8000;
    let bin = "";
    for (let i = 0; i < u8.length; i += chunk) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const clean = String(b64 || "").replace(/\s+/g, "");
    if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
      return new Uint8Array(Buffer.from(clean, "base64"));
    }
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ── Privacy & Sanitization ────────────────────────────────────────────────
  function sanitizeValue(val, depth) {
    if (depth > 8 || val == null) return val;
    if (typeof val === "string") {
      if (ABS_PATH_RE.test(val)) return undefined;
      return val;
    }
    if (typeof val === "number" || typeof val === "boolean") return val;
    if (Array.isArray(val)) {
      return val.map((item) => sanitizeValue(item, depth + 1)).filter((x) => x !== undefined);
    }
    if (typeof val === "object") {
      const out = {};
      for (const k of Object.keys(val)) {
        if (SENSITIVE_KEY_RE.test(k)) continue;
        const sv = sanitizeValue(val[k], depth + 1);
        if (sv !== undefined) out[k] = sv;
      }
      return out;
    }
    return undefined;
  }

  function sanitizePrefs(prefs) {
    if (!prefs || typeof prefs !== "object") return {};
    return sanitizeValue(prefs, 0) || {};
  }

  function sanitizeTrack(t) {
    if (!t || typeof t !== "object") return null;
    const title = String(t.title || t.name || "").trim();
    const artist = String(t.artist || t.artistName || (Array.isArray(t.artists) ? t.artists.join(", ") : "") || "").trim();
    if (!title && !artist && !t.videoId && !t.id) return null;
    const durationMs = normalizeDurationMs(t.durationMs != null ? t.durationMs : (t.duration_ms != null ? t.duration_ms : t.duration));
    const videoId = String(t.videoId || (t.source === "youtube" && t.id ? t.id : "") || "").trim();
    const rawUrl = String(t.url || t.sourceUrl || "").trim();
    const sourceUrl = /^https?:\/\//i.test(rawUrl)
      ? rawUrl
      : (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId) ? `https://www.youtube.com/watch?v=${videoId}` : "");
    const artwork = String(t.artwork || t.image || "").trim();
    const safeArt = /^(?:https?:\/\/|\/cover-|data:image\/)/i.test(artwork) ? artwork : "";
    const out = {
      id: String(t.id || videoId || "").trim(),
      title: title || "Untitled",
      artist: artist || "Unknown Artist",
      album: String(t.album || t.albumName || "").trim(),
      isrc: String(t.isrc || "").trim().toUpperCase(),
      durationMs,
      releaseDate: String(t.releaseDate || t.release_date || t.year || "").trim(),
      source: String(t.source || (videoId ? "youtube" : "catalog")).trim(),
      videoId,
      url: sourceUrl,
    };
    if (safeArt) out.artwork = safeArt;
    if (t.explicit) out.explicit = true;
    return out;
  }

  function normalizeDurationMs(raw) {
    if (raw == null || raw === "") return 0;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      // Heuristic: values <= 7200 are almost certainly seconds, otherwise ms
      return raw <= 7200 ? Math.round(raw * 1000) : Math.round(raw);
    }
    const s = String(raw).trim();
    if (!s) return 0;
    if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(s)) {
      const parts = s.split(":").map(Number);
      if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
      if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    }
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n <= 7200 ? Math.round(n * 1000) : Math.round(n);
  }

  function extractVideoIdFromUrl(url) {
    const s = String(url || "").trim();
    if (!s) return "";
    if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
    const m = s.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/|music\.youtube\.com\/watch\?v=)([a-zA-Z0-9_-]{11})/);
    return m ? m[1] : "";
  }

  function sanitizeFilename(name, fallback) {
    const base = String(name || "")
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+|\.+$/g, "");
    return (base || fallback || "playlist").slice(0, 72);
  }

  function normalizeTextKey(str) {
    return String(str || "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, " ")
      .trim();
  }

  function trackDedupKey(t) {
    if (!t) return "";
    const vid = String(t.videoId || "").trim();
    if (vid && /^[a-zA-Z0-9_-]{11}$/.test(vid)) return `yt:${vid}`;
    const isrc = String(t.isrc || "").trim().toUpperCase();
    if (isrc && /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) return `isrc:${isrc}`;
    const nt = normalizeTextKey(t.title);
    const na = normalizeTextKey(t.artist);
    if (nt || na) return `ta:${nt}|${na}`;
    return t.id ? `id:${String(t.id).trim()}` : "";
  }

  function buildBackupPayload(state, appVersion) {
    const src = state || {};
    const liked = (Array.isArray(src.liked) ? src.liked : (Array.isArray(src.likes) ? src.likes : []))
      .map(sanitizeTrack)
      .filter(Boolean);
    const recents = (Array.isArray(src.recents) ? src.recents : (Array.isArray(src.history) ? src.history : []))
      .slice(0, 200)
      .map(sanitizeTrack)
      .filter(Boolean);
    const playlists = (Array.isArray(src.playlists) ? src.playlists : [])
      .filter((p) => p && typeof p === "object")
      .map((p, idx) => ({
        id: String(p.id || `pl_${idx + 1}`).trim(),
        name: String(p.name || p.title || `Playlist ${idx + 1}`).trim(),
        description: String(p.description || "").trim(),
        pinned: Boolean(p.pinned),
        createdAt: Number(p.createdAt) || Date.now(),
        tracks: (Array.isArray(p.tracks) ? p.tracks : []).map(sanitizeTrack).filter(Boolean),
      }));
    const following = (Array.isArray(src.following) ? src.following : [])
      .filter((f) => f && typeof f === "object" && (f.name || f.key))
      .map((f) => sanitizeValue(f, 0))
      .filter(Boolean);
    const savedAlbums = (Array.isArray(src.savedAlbums) ? src.savedAlbums : [])
      .map((a) => sanitizeValue(a, 0))
      .filter(Boolean);

    return {
      schema: "muchi-backup",
      schemaVersion: SCHEMA_VERSION,
      version: String(appVersion || "1.10.5"),
      exportedAt: new Date().toISOString(),
      privacy: "No tokens, cookies, OAuth credentials, passwords, or device paths are included.",
      liked,
      playlists,
      following,
      savedAlbums,
      recents,
      prefs: sanitizePrefs(src.prefs),
    };
  }

  // ── RFC 4180 CSV Builder & Parser ─────────────────────────────────────────
  const CSV_HEADERS = [
    "Track Name",
    "Artist Name(s)",
    "Album Name",
    "ISRC",
    "Duration (ms)",
    "Release Date",
    "Playlist Name",
    "Source URL",
    "Video ID",
  ];

  function escapeCsvCell(val) {
    const s = String(val == null ? "" : val);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  function buildCsvFromRows(rows) {
    const lines = [CSV_HEADERS.map(escapeCsvCell).join(",")];
    for (const r of rows) {
      const t = r.track || r;
      const vals = [
        t.title || "",
        t.artist || "",
        t.album || "",
        t.isrc || "",
        t.durationMs > 0 ? String(Math.round(t.durationMs)) : "",
        t.releaseDate || "",
        r.playlistName || "",
        t.url || "",
        t.videoId || "",
      ];
      lines.push(vals.map(escapeCsvCell).join(","));
    }
    return "\uFEFF" + lines.join("\r\n") + "\r\n";
  }

  function parseCsvRows(text) {
    const clean = String(text || "").replace(/^\uFEFF/, "");
    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            cell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cell += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ",") {
          row.push(cell);
          cell = "";
        } else if (ch === "\r") {
          row.push(cell);
          rows.push(row);
          row = [];
          cell = "";
          if (clean[i + 1] === "\n") i++;
        } else if (ch === "\n") {
          row.push(cell);
          rows.push(row);
          row = [];
          cell = "";
        } else {
          cell += ch;
        }
      }
    }
    if (cell.length > 0 || row.length > 0) {
      row.push(cell);
      rows.push(row);
    }
    return rows.filter((r) => r.some((c) => String(c || "").trim().length > 0));
  }

  function headerColIndex(headers, aliases) {
    const norm = headers.map((h) => String(h || "").replace(/^\uFEFF/, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
    for (const a of aliases) {
      const na = a.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const idx = norm.indexOf(na);
      if (idx >= 0) return idx;
    }
    return -1;
  }

  function parseCsvLibrary(text, fallbackPlaylistName) {
    const rows = parseCsvRows(text);
    if (rows.length < 2) throw new Error("CSV file has no data rows.");
    const headers = rows[0];
    const iTitle = headerColIndex(headers, ["track name", "title", "song", "song name", "name", "track"]);
    const iArtist = headerColIndex(headers, ["artist name s", "artist names", "artist name", "artist", "artists", "performer", "channel"]);
    const iAlbum = headerColIndex(headers, ["album name", "album", "record"]);
    const iIsrc = headerColIndex(headers, ["isrc", "track isrc"]);
    const iDur = headerColIndex(headers, ["duration ms", "track duration ms", "duration", "length", "duration sec", "duration s"]);
    const iDate = headerColIndex(headers, ["release date", "album release date", "year", "released"]);
    const iPl = headerColIndex(headers, ["playlist name", "playlist", "list"]);
    const iUrl = headerColIndex(headers, ["source url", "track uri", "track url", "url", "uri", "link"]);
    const iVid = headerColIndex(headers, ["video id", "youtube id", "videoid", "yt id"]);

    if (iTitle < 0 && iUrl < 0 && iVid < 0) {
      throw new Error("CSV headers not recognized (expected Track Name / Title / Song).");
    }

    const liked = [];
    const plMap = new Map();
    const isLikedName = (n) => /^(?:liked songs?|favorites?|favourites?|loved)$/i.test(String(n || "").trim());

    for (let r = 1; r < rows.length; r++) {
      const cols = rows[r];
      const title = iTitle >= 0 ? String(cols[iTitle] || "").trim() : "";
      const artist = iArtist >= 0 ? String(cols[iArtist] || "").trim().replace(/\s*;\s*/g, ", ") : "";
      const album = iAlbum >= 0 ? String(cols[iAlbum] || "").trim() : "";
      const isrc = iIsrc >= 0 ? String(cols[iIsrc] || "").trim().toUpperCase() : "";
      const durRaw = iDur >= 0 ? cols[iDur] : "";
      const releaseDate = iDate >= 0 ? String(cols[iDate] || "").trim() : "";
      const rawUrl = iUrl >= 0 ? String(cols[iUrl] || "").trim() : "";
      let videoId = iVid >= 0 ? String(cols[iVid] || "").trim() : "";
      if (!videoId) videoId = extractVideoIdFromUrl(rawUrl);

      if (!title && !videoId) continue;
      const track = sanitizeTrack({
        title: title || videoId,
        artist: artist || "Unknown Artist",
        album,
        isrc,
        durationMs: normalizeDurationMs(durRaw),
        releaseDate,
        videoId,
        url: /^https?:\/\//i.test(rawUrl) ? rawUrl : "",
        source: videoId ? "youtube" : "catalog",
      });
      if (!track) continue;

      const plName = iPl >= 0 ? String(cols[iPl] || "").trim() : String(fallbackPlaylistName || "").trim();
      if (!plName || isLikedName(plName)) {
        liked.push(track);
      } else {
        if (!plMap.has(plName)) plMap.set(plName, []);
        plMap.get(plName).push(track);
      }
    }

    const playlists = [];
    for (const [name, tracks] of plMap.entries()) {
      playlists.push({ id: `imp_${Date.now()}_${playlists.length}`, name, description: "", tracks, createdAt: Date.now() });
    }
    if (!liked.length && !playlists.length) throw new Error("CSV file contained no valid tracks.");
    return { format: "csv", liked, playlists, following: [], savedAlbums: [], recents: [], prefs: null };
  }

  // ── M3U / M3U8 Builder & Parser ───────────────────────────────────────────
  function buildM3u8(playlistName, tracks) {
    const lines = ["#EXTM3U"];
    if (playlistName) lines.push(`#PLAYLIST:${String(playlistName).replace(/[\r\n]+/g, " ").trim()}`);
    for (const raw of (Array.isArray(tracks) ? tracks : [])) {
      const t = sanitizeTrack(raw);
      if (!t) continue;
      const sec = t.durationMs > 0 ? Math.round(t.durationMs / 1000) : -1;
      const label = t.artist && t.artist !== "Unknown Artist" ? `${t.artist} - ${t.title}` : t.title;
      lines.push(`#EXTINF:${sec},${label.replace(/[\r\n]+/g, " ")}`);
      if (t.url && /^https?:\/\//i.test(t.url)) {
        lines.push(t.url);
      } else if (t.videoId && /^[a-zA-Z0-9_-]{11}$/.test(t.videoId)) {
        lines.push(`https://www.youtube.com/watch?v=${t.videoId}`);
      } else {
        lines.push(`#MUCHI:${t.isrc || ""}`);
      }
    }
    return lines.join("\n") + "\n";
  }

  function splitArtistTitle(raw) {
    const s = String(raw || "").trim();
    const parts = s.split(/\s+(?:[-–—])\s+/);
    if (parts.length >= 2) {
      return { artist: parts[0].trim(), title: parts.slice(1).join(" - ").trim() };
    }
    return { artist: "Unknown Artist", title: s };
  }

  function parseM3u8Library(text, fallbackPlaylistName) {
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    const playlists = [];
    let curName = String(fallbackPlaylistName || "Imported Playlist").trim();
    let curTracks = [];
    let pending = null;

    const flush = () => {
      if (curTracks.length) {
        playlists.push({ id: `m3u_${Date.now()}_${playlists.length}`, name: curName, description: "", tracks: curTracks, createdAt: Date.now() });
        curTracks = [];
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^#PLAYLIST:/i.test(line)) {
        flush();
        curName = line.slice(line.indexOf(":") + 1).trim() || curName;
        continue;
      }
      if (/^#EXTINF:/i.test(line)) {
        const body = line.slice(8);
        const comma = body.indexOf(",");
        const durSec = comma >= 0 ? Number(body.slice(0, comma).trim()) : -1;
        const label = comma >= 0 ? body.slice(comma + 1).trim() : body.trim();
        const { artist, title } = splitArtistTitle(label);
        pending = {
          title,
          artist,
          durationMs: Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0,
        };
        continue;
      }
      if (line.startsWith("#")) {
        if (/^#MUCHI:/i.test(line) && pending) {
          const isrc = line.slice(7).trim().toUpperCase();
          curTracks.push(sanitizeTrack({ ...pending, isrc }));
          pending = null;
        }
        continue;
      }
      // Track URL or local path line
      if (/^https?:\/\//i.test(line)) {
        const vid = extractVideoIdFromUrl(line);
        const base = pending || { title: vid || line.split("/").pop() || "Imported Track", artist: "Unknown Artist", durationMs: 0 };
        curTracks.push(sanitizeTrack({ ...base, url: line, videoId: vid, source: vid ? "youtube" : "catalog" }));
        pending = null;
      } else if (pending) {
        // Ignore unreachable local file path, keep track metadata safely
        curTracks.push(sanitizeTrack({ ...pending, source: "catalog" }));
        pending = null;
      }
    }
    if (pending) curTracks.push(sanitizeTrack({ ...pending, source: "catalog" }));
    flush();

    if (!playlists.length) throw new Error("M3U/M3U8 playlist contained no recognizable tracks.");
    return { format: "m3u8", liked: [], playlists, following: [], savedAlbums: [], recents: [], prefs: null };
  }

  function parseTxtLibrary(text, fallbackPlaylistName) {
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    const tracks = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (/^https?:\/\//i.test(line)) {
        const vid = extractVideoIdFromUrl(line);
        if (vid) tracks.push(sanitizeTrack({ title: vid, artist: "YouTube", videoId: vid, url: line, source: "youtube" }));
        continue;
      }
      const { artist, title } = splitArtistTitle(line);
      if (title) tracks.push(sanitizeTrack({ title, artist, source: "catalog" }));
    }
    if (!tracks.length) throw new Error("Text file contained no track lines.");
    return {
      format: "txt",
      liked: [],
      playlists: [{ id: `txt_${Date.now()}`, name: String(fallbackPlaylistName || "Imported List").trim(), description: "", tracks, createdAt: Date.now() }],
      following: [],
      savedAlbums: [],
      recents: [],
      prefs: null,
    };
  }

  // ── Pure-JS CRC-32 & ZIP Builder (STORE, UTF-8 flag 0x0800) ───────────────
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function createZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = toUtf8Bytes(entry.name);
      const dataBytes = entry.data instanceof Uint8Array ? entry.data : toUtf8Bytes(entry.data);
      const crc = crc32(dataBytes);
      const size = dataBytes.length;

      // Local file header (30 + nameBytes.length)
      const lh = new Uint8Array(30 + nameBytes.length);
      const ldv = new DataView(lh.buffer);
      ldv.setUint32(0, 0x04034b50, true);
      ldv.setUint16(4, 20, true);       // version needed
      ldv.setUint16(6, 0x0800, true);   // UTF-8 filename flag
      ldv.setUint16(8, 0, true);        // STORE (0)
      ldv.setUint16(10, 0, true);       // mod time
      ldv.setUint16(12, 0x5421, true);  // mod date
      ldv.setUint32(14, crc, true);
      ldv.setUint32(18, size, true);
      ldv.setUint32(22, size, true);
      ldv.setUint16(26, nameBytes.length, true);
      ldv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      localParts.push(lh, dataBytes);

      // Central directory header (46 + nameBytes.length)
      const ch = new Uint8Array(46 + nameBytes.length);
      const cdv = new DataView(ch.buffer);
      cdv.setUint32(0, 0x02014b50, true);
      cdv.setUint16(4, 20, true);
      cdv.setUint16(6, 20, true);
      cdv.setUint16(8, 0x0800, true);   // UTF-8 filename flag
      cdv.setUint16(10, 0, true);       // STORE
      cdv.setUint16(12, 0, true);
      cdv.setUint16(14, 0x5421, true);
      cdv.setUint32(16, crc, true);
      cdv.setUint32(20, size, true);
      cdv.setUint32(24, size, true);
      cdv.setUint16(28, nameBytes.length, true);
      cdv.setUint16(30, 0, true);
      cdv.setUint16(32, 0, true);
      cdv.setUint16(34, 0, true);
      cdv.setUint16(36, 0, true);
      cdv.setUint32(38, 0, true);
      cdv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      centralParts.push(ch);

      offset += lh.length + dataBytes.length;
    }

    const cdStart = offset;
    let cdSize = 0;
    for (const c of centralParts) cdSize += c.length;

    const eocd = new Uint8Array(22);
    const edv = new DataView(eocd.buffer);
    edv.setUint32(0, 0x06054b50, true);
    edv.setUint16(4, 0, true);
    edv.setUint16(6, 0, true);
    edv.setUint16(8, entries.length, true);
    edv.setUint16(10, entries.length, true);
    edv.setUint32(12, cdSize, true);
    edv.setUint32(16, cdStart, true);
    edv.setUint16(20, 0, true);

    const total = cdStart + cdSize + eocd.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of localParts) { out.set(p, pos); pos += p.length; }
    for (const p of centralParts) { out.set(p, pos); pos += p.length; }
    out.set(eocd, pos);
    return out;
  }

  async function inflateRaw(compressed) {
    if (typeof DecompressionStream !== "undefined") {
      const ds = new DecompressionStream("deflate-raw");
      const stream = new Blob([compressed]).stream().pipeThrough(ds);
      const ab = await new Response(stream).arrayBuffer();
      return new Uint8Array(ab);
    }
    throw new Error("Compressed DEFLATE ZIP is not supported on this browser/WebView — export as Muchi .zip (STORE) or .json/.csv instead.");
  }

  async function readZip(inputBytes) {
    const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
    if (u8.length < 22) throw new Error("Invalid or truncated ZIP archive.");
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

    // Locate EOCD scanning backwards (max comment length 65535)
    let eocdPos = -1;
    const minPos = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) throw new Error("ZIP End-of-Central-Directory record not found.");

    const totalEntries = dv.getUint16(eocdPos + 10, true);
    const cdSize = dv.getUint32(eocdPos + 12, true);
    const cdOffset = dv.getUint32(eocdPos + 16, true);
    if (totalEntries > MAX_ZIP_ENTRIES) throw new Error("ZIP archive has too many entries.");
    if (cdOffset + cdSize > u8.length) throw new Error("ZIP central directory is corrupt.");

    const files = [];
    let pos = cdOffset;
    let expandedTotal = 0;
    for (let i = 0; i < totalEntries; i++) {
      if (pos + 46 > u8.length || dv.getUint32(pos, true) !== 0x02014b50) {
        throw new Error("Corrupt ZIP central directory entry.");
      }
      const method = dv.getUint16(pos + 10, true);
      const compSize = dv.getUint32(pos + 20, true);
      const uncompSize = dv.getUint32(pos + 24, true);
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const lhOffset = dv.getUint32(pos + 42, true);
      const name = fromUtf8Bytes(u8.subarray(pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commentLen;

      if (name.endsWith("/") || name.includes("..")) continue;
      if (lhOffset + 30 > u8.length || dv.getUint32(lhOffset, true) !== 0x04034b50) {
        throw new Error(`Corrupt local header for "${name}".`);
      }
      const lNameLen = dv.getUint16(lhOffset + 26, true);
      const lExtraLen = dv.getUint16(lhOffset + 28, true);
      const dataStart = lhOffset + 30 + lNameLen + lExtraLen;
      if (dataStart + compSize > u8.length) throw new Error(`Truncated data for "${name}".`);

      expandedTotal += Math.max(compSize, uncompSize);
      if (expandedTotal > MAX_ZIP_EXPANDED_BYTES) throw new Error("ZIP archive expands beyond safety limit (40 MB).");

      const slice = u8.subarray(dataStart, dataStart + compSize);
      let out;
      if (method === 0) {
        out = new Uint8Array(slice);
      } else if (method === 8) {
        out = await inflateRaw(slice);
      } else {
        throw new Error(`Unsupported ZIP compression method (${method}) for "${name}".`);
      }
      files.push({ name, data: out });
    }
    return files;
  }

  // ── Export Bundle Generator ───────────────────────────────────────────────
  function buildExportBundle(state, format, appVersion) {
    const fmt = String(format || "zip").toLowerCase();
    const date = new Date().toISOString().slice(0, 10);
    const payload = buildBackupPayload(state, appVersion);

    const masterRows = [];
    for (const t of payload.liked) masterRows.push({ track: t, playlistName: "Liked Songs" });
    for (const pl of payload.playlists) {
      for (const t of pl.tracks) masterRows.push({ track: t, playlistName: pl.name });
    }

    if (fmt === "json") {
      const jsonStr = JSON.stringify(payload, null, 2);
      return {
        filename: `muchi-backup-${date}.json`,
        mimeType: "application/json",
        bytes: toUtf8Bytes(jsonStr),
        summary: `${payload.liked.length} liked, ${payload.playlists.length} playlists`,
      };
    }

    if (fmt === "csv") {
      const csvStr = buildCsvFromRows(masterRows);
      return {
        filename: `muchi-tracks-${date}.csv`,
        mimeType: "text/csv;charset=utf-8",
        bytes: toUtf8Bytes(csvStr),
        summary: `${masterRows.length} rows`,
      };
    }

    if (fmt === "m3u8" || fmt === "m3u") {
      const combined = payload.playlists.length
        ? payload.playlists.map((pl) => buildM3u8(pl.name, pl.tracks)).join("\n")
        : buildM3u8("Liked Songs", payload.liked);
      return {
        filename: `muchi-playlists-${date}.m3u8`,
        mimeType: "audio/x-mpegurl;charset=utf-8",
        bytes: toUtf8Bytes(combined),
        summary: `${payload.playlists.length || 1} playlists`,
      };
    }

    // All-in-One ZIP bundle (default)
    const entries = [];
    entries.push({ name: "muchi-backup.json", data: JSON.stringify(payload, null, 2) });
    entries.push({ name: "liked-songs.csv", data: buildCsvFromRows(payload.liked.map((t) => ({ track: t, playlistName: "Liked Songs" }))) });
    entries.push({ name: "all-tracks-master.csv", data: buildCsvFromRows(masterRows) });

    const usedNames = new Set();
    const uniqueSlug = (name, ext) => {
      let base = sanitizeFilename(name, "playlist");
      let candidate = `${base}.${ext}`;
      let n = 2;
      while (usedNames.has(candidate.toLowerCase())) {
        candidate = `${base} (${n}).${ext}`;
        n++;
      }
      usedNames.add(candidate.toLowerCase());
      return candidate;
    };

    for (const pl of payload.playlists) {
      const csvName = uniqueSlug(pl.name, "csv");
      entries.push({
        name: `playlists-csv/${csvName}`,
        data: buildCsvFromRows(pl.tracks.map((t) => ({ track: t, playlistName: pl.name }))),
      });
      const m3uName = csvName.replace(/\.csv$/i, ".m3u8");
      entries.push({
        name: `playlists-m3u8/${m3uName}`,
        data: buildM3u8(pl.name, pl.tracks),
      });
    }
    if (payload.liked.length) {
      entries.push({ name: "playlists-m3u8/Liked Songs.m3u8", data: buildM3u8("Liked Songs", payload.liked) });
    }

    const readme = [
      "MUCHI ALL-IN-ONE LIBRARY BACKUP",
      `Exported: ${payload.exportedAt}`,
      `Version: ${payload.version}`,
      "",
      "Privacy: This archive contains NO login tokens, cookies, OAuth credentials,",
      "passwords, API keys, or local device paths.",
      "",
      "How to restore or transfer:",
      "1. Muchi (Web, Desktop .exe, Android, iOS):",
      "   Settings > Storage & Backups > Import Backup -> select this .zip or muchi-backup.json.",
      "2. Spotify / Apple Music / YouTube Music / Tidal / Deezer:",
      "   Upload liked-songs.csv or any file from playlists-csv/ to TuneMyMusic, Soundiiz, or SongShift.",
      "3. VLC / MusicBee / foobar2000 / Poweramp / Symfonium:",
      "   Open any .m3u8 file inside playlists-m3u8/.",
      "",
    ].join("\r\n");
    entries.push({ name: "README.txt", data: readme });

    return {
      filename: `muchi-backup-${date}.zip`,
      mimeType: "application/zip",
      bytes: createZip(entries),
      summary: `${payload.liked.length} liked, ${payload.playlists.length} playlists (${entries.length} files)`,
    };
  }

  // ── JSON Parser (Muchi current/legacy + Spotify Official Account Data) ────
  function parseJsonLibrary(text) {
    const clean = String(text || "").replace(/^\uFEFF/, "").trim();
    const data = JSON.parse(clean);
    if (!data || typeof data !== "object") throw new Error("Invalid JSON backup.");

    // Spotify Playlist1.json: { playlists: [ { name, items: [ { track: { trackName, artistName, albumName, trackUri } } ] } ] }
    if (Array.isArray(data.playlists) && data.playlists.some((p) => p && Array.isArray(p.items))) {
      const playlists = data.playlists.map((p, idx) => ({
        id: `sp_${Date.now()}_${idx}`,
        name: String(p.name || `Spotify Playlist ${idx + 1}`).trim(),
        description: String(p.description || "").trim(),
        createdAt: Date.now(),
        tracks: (p.items || []).map((it) => {
          const tr = (it && it.track) || it;
          if (!tr || !tr.trackName) return null;
          return sanitizeTrack({
            title: tr.trackName,
            artist: tr.artistName || "Unknown Artist",
            album: tr.albumName || "",
            source: "spotify-export",
          });
        }).filter(Boolean),
      })).filter((p) => p.tracks.length);
      return { format: "spotify-json", liked: [], playlists, following: [], savedAlbums: [], recents: [], prefs: null };
    }

    // Spotify YourLibrary.json: { tracks: [{ artist, album, track, uri }], albums: [...] }
    if (Array.isArray(data.tracks) && data.tracks.some((t) => t && t.track && t.artist)) {
      const liked = data.tracks.map((t) => sanitizeTrack({
        title: t.track,
        artist: t.artist,
        album: t.album || "",
        source: "spotify-export",
      })).filter(Boolean);
      const savedAlbums = Array.isArray(data.albums) ? data.albums.map((a) => sanitizeValue(a, 0)).filter(Boolean) : [];
      return { format: "spotify-json", liked, playlists: [], following: [], savedAlbums, recents: [], prefs: null };
    }

    // Spotify StreamingHistory*.json: [ { endTime, artistName, trackName, msPlayed } ]
    if (Array.isArray(data) && data.some((h) => h && h.trackName && h.artistName)) {
      const recents = data.slice(0, 200).map((h) => sanitizeTrack({
        title: h.trackName,
        artist: h.artistName,
        source: "spotify-export",
      })).filter(Boolean);
      return { format: "spotify-json", liked: [], playlists: [], following: [], savedAlbums: [], recents, prefs: null };
    }

    // Muchi backup (current & legacy schemas: likes/liked, recents/history, playlists, following, prefs)
    const rawLiked = Array.isArray(data.liked) ? data.liked : (Array.isArray(data.likes) ? data.likes : []);
    const rawPlaylists = Array.isArray(data.playlists) ? data.playlists : [];
    const rawFollowing = Array.isArray(data.following) ? data.following : [];
    const rawRecents = Array.isArray(data.recents) ? data.recents : (Array.isArray(data.history) ? data.history : []);
    const rawAlbums = Array.isArray(data.savedAlbums) ? data.savedAlbums : [];
    const prefs = data.prefs && typeof data.prefs === "object" ? sanitizePrefs(data.prefs) : null;

    if (!rawLiked.length && !rawPlaylists.length && !rawFollowing.length && !rawRecents.length && !rawAlbums.length && !prefs && data.schema !== "muchi-backup") {
      throw new Error("JSON file does not match a Muchi or Spotify backup format.");
    }

    return {
      format: "muchi-json",
      liked: rawLiked.map(sanitizeTrack).filter(Boolean),
      playlists: rawPlaylists.filter((p) => p && typeof p === "object").map((p, idx) => ({
        id: String(p.id || `pl_${Date.now()}_${idx}`),
        name: String(p.name || p.title || `Playlist ${idx + 1}`).trim(),
        description: String(p.description || "").trim(),
        pinned: Boolean(p.pinned),
        createdAt: Number(p.createdAt) || Date.now(),
        tracks: (Array.isArray(p.tracks) ? p.tracks : []).map(sanitizeTrack).filter(Boolean),
      })),
      following: rawFollowing.filter((f) => f && typeof f === "object").map((f) => sanitizeValue(f, 0)).filter(Boolean),
      savedAlbums: rawAlbums.map((a) => sanitizeValue(a, 0)).filter(Boolean),
      recents: rawRecents.slice(0, 200).map(sanitizeTrack).filter(Boolean),
      prefs,
    };
  }

  // ── Universal Auto-Detect Import Parser ───────────────────────────────────
  async function parseImportData({ name = "", bytes = null, text = null } = {}) {
    const u8 = bytes ? (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) : null;
    if (u8 && u8.length > MAX_IMPORT_BYTES) {
      throw new Error("Backup file exceeds the 25 MB safety limit.");
    }
    if (text && text.length > MAX_IMPORT_BYTES) {
      throw new Error("Pasted backup text exceeds the 25 MB safety limit.");
    }

    const lowerName = String(name || "").toLowerCase();
    const stem = String(name || "").replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").trim();
    const isZipMagic = Boolean(u8 && u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 0x03 || u8[2] === 0x05));

    if (isZipMagic || lowerName.endsWith(".zip")) {
      if (!u8) throw new Error("ZIP archive bytes are missing.");
      const files = await readZip(u8);
      if (!files.length) throw new Error("ZIP archive is empty.");
      // Prefer muchi-backup.json inside ZIP
      const jsonEntry = files.find((f) => /(?:^|\/)muchi-backup\.json$/i.test(f.name))
        || files.find((f) => /\.json$/i.test(f.name));
      if (jsonEntry) {
        try {
          const parsed = parseJsonLibrary(fromUtf8Bytes(jsonEntry.data));
          parsed.format = "zip-json";
          return parsed;
        } catch {}
      }
      // Fallback: combine CSV + M3U8 entries inside ZIP
      const acc = { format: "zip-media", liked: [], playlists: [], following: [], savedAlbums: [], recents: [], prefs: null };
      for (const f of files) {
        const fl = f.name.toLowerCase();
        const fStem = f.name.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
        try {
          if (fl.endsWith(".csv")) {
            const p = parseCsvLibrary(fromUtf8Bytes(f.data), /liked/i.test(fStem) ? "Liked Songs" : fStem);
            acc.liked.push(...p.liked);
            acc.playlists.push(...p.playlists);
          } else if (fl.endsWith(".m3u8") || fl.endsWith(".m3u")) {
            const p = parseM3u8Library(fromUtf8Bytes(f.data), fStem);
            acc.playlists.push(...p.playlists);
          }
        } catch {}
      }
      if (!acc.liked.length && !acc.playlists.length) {
        throw new Error("No supported JSON, CSV, or M3U8 library files found inside ZIP.");
      }
      return acc;
    }

    const str = text != null ? String(text) : (u8 ? fromUtf8Bytes(u8) : "");
    const trimmed = str.replace(/^\uFEFF/, "").trim();
    if (!trimmed) throw new Error("Backup file is empty.");

    if (lowerName.endsWith(".json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return parseJsonLibrary(trimmed);
    }
    if (lowerName.endsWith(".m3u8") || lowerName.endsWith(".m3u") || /^#EXTM3U\b/i.test(trimmed) || /^#EXTINF:/im.test(trimmed)) {
      return parseM3u8Library(trimmed, stem || "Imported Playlist");
    }
    if (lowerName.endsWith(".csv")) {
      return parseCsvLibrary(trimmed, stem || "");
    }
    if (lowerName.endsWith(".txt")) {
      return parseTxtLibrary(trimmed, stem || "Imported List");
    }
    // Sniff CSV header vs plain text
    const firstLine = trimmed.split(/\r?\n/, 1)[0] || "";
    if (firstLine.includes(",") && /(?:track|title|song|artist)/i.test(firstLine)) {
      return parseCsvLibrary(trimmed, stem || "");
    }
    return parseTxtLibrary(trimmed, stem || "Imported List");
  }

  // ── Safe Merge & Deduplication ────────────────────────────────────────────
  function mergeTrackLists(existing, incoming) {
    const out = Array.isArray(existing) ? existing.slice() : [];
    const seen = new Set(out.map(trackDedupKey).filter(Boolean));
    let added = 0;
    let skipped = 0;
    for (const raw of (Array.isArray(incoming) ? incoming : [])) {
      const t = sanitizeTrack(raw);
      if (!t) continue;
      const k = trackDedupKey(t);
      if (k && seen.has(k)) {
        skipped++;
        continue;
      }
      if (k) seen.add(k);
      out.push(t);
      added++;
    }
    return { list: out, added, skipped };
  }

  function mergeLibraries(existing, imported, mode) {
    const isReplace = mode === "replace";
    const ex = existing || {};
    const im = imported || {};

    let liked, likedAdded = 0, skipped = 0;
    if (isReplace) {
      const r = mergeTrackLists([], im.liked || []);
      liked = r.list; likedAdded = r.added; skipped += r.skipped;
    } else {
      const r = mergeTrackLists(ex.liked || [], im.liked || []);
      liked = r.list; likedAdded = r.added; skipped += r.skipped;
    }

    let recents, recentsAdded = 0;
    if (isReplace) {
      const r = mergeTrackLists([], (im.recents || []).slice(0, 200));
      recents = r.list.slice(0, 200); recentsAdded = r.added;
    } else {
      const r = mergeTrackLists(ex.recents || [], (im.recents || []).slice(0, 200));
      recents = r.list.slice(0, 200); recentsAdded = r.added; skipped += r.skipped;
    }

    const playlists = isReplace ? [] : (Array.isArray(ex.playlists) ? ex.playlists.map((p) => ({ ...p, tracks: Array.isArray(p.tracks) ? p.tracks.slice() : [] })) : []);
    let playlistsAdded = 0;
    for (const inPl of (Array.isArray(im.playlists) ? im.playlists : [])) {
      if (!inPl || !inPl.name) continue;
      const normName = normalizeTextKey(inPl.name);
      const match = !isReplace ? playlists.find((p) => normalizeTextKey(p.name) === normName) : null;
      if (match) {
        const merged = mergeTrackLists(match.tracks, inPl.tracks || []);
        match.tracks = merged.list;
        skipped += merged.skipped;
        if (merged.added > 0) playlistsAdded++;
      } else {
        const deduped = mergeTrackLists([], inPl.tracks || []);
        playlists.push({
          id: String(inPl.id || `pl_${Date.now()}_${playlists.length}`),
          name: String(inPl.name).trim(),
          description: String(inPl.description || "").trim(),
          pinned: Boolean(inPl.pinned),
          createdAt: Number(inPl.createdAt) || Date.now(),
          tracks: deduped.list,
        });
        skipped += deduped.skipped;
        playlistsAdded++;
      }
    }

    let following = isReplace ? [] : (Array.isArray(ex.following) ? ex.following.slice() : []);
    const folSeen = new Set(following.map((f) => normalizeTextKey((f && (f.key || f.name)) || "")).filter(Boolean));
    for (const f of (Array.isArray(im.following) ? im.following : [])) {
      const k = normalizeTextKey((f && (f.key || f.name)) || "");
      if (!k || folSeen.has(k)) continue;
      folSeen.add(k);
      following.push(f);
    }

    const prefs = im.prefs ? (isReplace ? sanitizePrefs(im.prefs) : Object.assign({}, sanitizePrefs(ex.prefs), sanitizePrefs(im.prefs))) : null;

    return {
      liked,
      playlists,
      following,
      recents,
      prefs,
      stats: {
        playlistsAdded,
        likedAdded,
        recentsAdded,
        skipped,
        mode: isReplace ? "replace" : "merge",
      },
    };
  }

  root.MuchiBackup = {
    SCHEMA_VERSION,
    MAX_IMPORT_BYTES,
    CSV_HEADERS,
    toUtf8Bytes,
    fromUtf8Bytes,
    bytesToBase64,
    base64ToBytes,
    sanitizePrefs,
    sanitizeTrack,
    sanitizeFilename,
    normalizeDurationMs,
    trackDedupKey,
    buildBackupPayload,
    escapeCsvCell,
    buildCsvFromRows,
    parseCsvRows,
    parseCsvLibrary,
    buildM3u8,
    parseM3u8Library,
    parseTxtLibrary,
    parseJsonLibrary,
    createZip,
    readZip,
    buildExportBundle,
    parseImportData,
    mergeLibraries,
  };
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this));
