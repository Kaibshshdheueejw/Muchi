// @ts-check
(function (root) {
  "use strict";

  const MAX_DURATION_DIFF_MS = 3000;
  const VERSION_QUALIFIER_RE = /\b(live|remix|acoustic|mtv\s*unplugged|unplugged|sped\s*up|slowed(?:\s*\+\s*reverb)?|nightcore|instrumental|karaoke|mixed|dj\s*mix|mashup|cover|8d|symphonic|orchestral|stripped|piano\s*version|tribute)\b/i;
  const MUSIC_VIDEO_SIGNAL_RE = /\b(official\s*(?:music\s*)?(?:hd\s*)?(?:4k\s*)?video|music\s*video|official\s*visualizer|short\s*film|m\/v|mv)\b/i;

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

  function fold(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9\u00c0-\u024f\u0400-\u04ff\u0600-\u06ff\u0900-\u0dff\u0e00-\u0e7f\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function hasMusicVideoSignals(rawTitle, rawArtist = "") {
    return MUSIC_VIDEO_SIGNAL_RE.test(`${String(rawTitle || "")} ${String(rawArtist || "")}`);
  }

  /**
   * Extract version qualifiers (Live, Remix, Acoustic, Unplugged, Sped Up, Slowed, Nightcore, Instrumental, Mixed, Cover)
   * so mismatched versions are never accidentally synced.
   * @param {string} title
   * @param {string} [album]
   * @returns {string[]}
   */
  function extractVersionQualifiers(title, album = "") {
    const text = `${String(title || "")} ${String(album || "")}`;
    const found = new Set();
    const matches = text.match(/\b(live|remix|acoustic|mtv\s*unplugged|unplugged|sped\s*up|slowed(?:\s*\+\s*reverb)?|nightcore|instrumental|karaoke|mixed|dj\s*mix|mashup|cover|8d|symphonic|orchestral|stripped|piano\s*version|tribute)\b/gi) || [];
    for (const m of matches) {
      let norm = m.toLowerCase().replace(/\s+/g, " ").trim();
      if (norm === "mtv unplugged") norm = "unplugged";
      found.add(norm);
    }
    return Array.from(found);
  }

  /**
   * Strip noise like (Remastered), (Official Video), [Lyrics], etc.
   * while strictly preserving version qualifiers (Live, Remix, Acoustic, Sped Up, etc.).
   * @param {string} rawTitle
   * @returns {string}
   */
  function cleanTitlePreservingVersion(rawTitle) {
    let s = String(rawTitle || "").trim();
    if (!s) return "";

    // Remove bracketed/parenthetical noise ONLY if it doesn't contain a version qualifier
    s = s.replace(/\s*([\[(])([^)\]]*)([)\]])/g, (full, _open, inner) => {
      if (VERSION_QUALIFIER_RE.test(inner)) {
        // Keep the version qualifier clean inside parens
        const qual = inner.match(VERSION_QUALIFIER_RE);
        if (qual && qual[0]) {
          // Strip accompanying "official audio/video/remastered/lyrics" noise if combined
          const trimmedInner = inner
            .replace(/\b(official(?:\s+music)?\s*(?:hd|4k)?\s*(?:video|audio|visualizer)|lyrics?|hd|4k|hq|remaster(?:ed)?(?:\s+\d{4})?|full\s+(?:song|audio|video))\b/gi, "")
            .replace(/\s{2,}/g, " ")
            .trim();
          return trimmedInner ? ` (${trimmedInner})` : ` (${qual[0]})`;
        }
        return full;
      }
      if (/(official|audio|video|lyric|visualizer|with\s+lyrics|hd|4k|hq|remaster|explicit|clean\s+version|radio\s+edit|from\s|full\s+song|full\s+video|topic)/i.test(inner)) {
        return "";
      }
      return full;
    });

    // Remove trailing "- Official Video / - Remastered / | Lyrics" only when not a version qualifier
    s = s.replace(/\s*[-–—|]\s*(official(?:\s+music)?\s*(?:hd|4k)?\s*(?:video|audio)|lyrics?(?:\s+video)?|visualizer|remaster(?:ed)?(?:\s+\d{4})?|hd|4k|hq|from\s+["']?.*).*$/i, "");
    s = s.replace(/\b(official\s+music\s+video|official\s+hd\s+video|official\s+4k\s+video|official\s+audio|official\s+video|lyrics?\s+video|visualizer|audio\s+only)\b/gi, "");
    s = s.replace(/#[a-z0-9_]+/gi, "");
    s = s.replace(/\s{2,}/g, " ").trim();
    return s || String(rawTitle || "").trim();
  }

  /**
   * Clean track metadata for provider queries while preserving version qualifiers and artists.
   * @param {{ title?: string, artist?: string, album?: string, duration?: number, videoId?: string }} track
   */
  function cleanTrackMetadata(track) {
    const rawTitle = String((track && track.title) || "").trim();
    const rawArtist = String((track && track.artist) || "").trim();
    const rawAlbum = String((track && track.album) || "").trim();
    const durationMs = Math.max(0, Math.round((Number(track && track.duration) || 0) * 1000));

    let title = cleanTitlePreservingVersion(rawTitle);
    const cleanArtistBase = rawArtist
      .split("·")[0]
      .split("|")[0]
      .replace(/\s*-\s*Topic$/i, "")
      .replace(/([a-z0-9])vevo\b/gi, "$1")
      .replace(/\bVEVO\b/gi, "")
      .replace(/\s*\b(official|music|channel|records|recordings|entertainment)\b$/i, "")
      .trim();

    const artists = cleanArtistBase
      .split(/\s*(?:,|&|\/|、|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bx\b)\s*/i)
      .map((x) => x.trim())
      .filter((x) => x && !/^(youtube|various artists|unknown|unknown artist|topic)$/i.test(x));

    // Handle "Artist - Song" (and third-party lyric channels where Artist isn't uploader)
    const dashParts = title.split(/\s+[-–—]\s+/).map((x) => x.trim()).filter(Boolean);
    let artist = artists[0] || cleanArtistBase;
    if (dashParts.length >= 2) {
      const left = dashParts[0];
      const right = dashParts.slice(1).join(" - ");
      const fLeft = fold(left);
      const fRight = fold(right);
      const fArt = fold(artist);
      if (!artist || fLeft === fArt || fArt.includes(fLeft) || fLeft.includes(fArt)) {
        title = right;
        if (!artist) artist = left;
      } else if (fArt && (fRight === fArt || fRight.includes(fArt))) {
        title = left;
      }
    }

    const album = cleanTitlePreservingVersion(rawAlbum);
    const qualifiers = extractVersionQualifiers(title, album);
    const coreTitle = title.replace(/\s*[\[(][^)\]]*[)\]]/g, " ").replace(/\s{2,}/g, " ").trim() || title;

    return {
      title,
      coreTitle,
      artist,
      artists: artists.length ? artists : (artist ? [artist] : []),
      album,
      durationMs,
      durationSec: Math.round(durationMs / 1000),
      qualifiers,
      isMusicVideo: hasMusicVideoSignals(rawTitle, rawArtist),
      videoId: track && track.videoId ? String(track.videoId) : "",
      isrc: track && track.isrc ? String(track.isrc).trim().toUpperCase().replace(/[^A-Z0-9]/g, "") : "",
    };
  }

  /**
   * Check whether target artist(s) match candidate artist/title genuinely.
   * Prevents unrelated same-title covers or different songs (e.g. Sparks the Rescue / Katy Perry) from passing.
   */
  function isArtistMatch(wantArtistsFold, candArtistRaw, candTitleRaw = "") {
    const rawWants = Array.isArray(wantArtistsFold) ? wantArtistsFold : [wantArtistsFold];
    const wants = rawWants.map(fold).filter(Boolean);
    const ca = fold(candArtistRaw);
    const ct = fold(candTitleRaw);
    if (!wants.length || !ca) return { matched: true, exact: false };
    if (wants.some((wa) => ca === wa || ca.includes(wa) || wa.includes(ca))) {
      return { matched: true, exact: true };
    }
    // Check significant individual word tokens (>= 3 chars, or >= 2 chars when target artist is 1-word short name)
    const tokHit = wants.some((wa) => {
      const wToks = wa.split(" ").filter((w) => w.length >= 3 || (w.length >= 2 && !wa.includes(" ")));
      return wToks.some((tok) => {
        const caWords = ca.split(" ");
        const ctWords = ct.split(" ");
        return caWords.includes(tok) || (tok.length >= 4 && ca.includes(tok)) || ctWords.includes(tok);
      });
    });
    return { matched: tokHit, exact: false };
  }

  /**
   * Strict ±3000ms duration check when track duration is known (> 0).
   * @param {number} candidateDurMs
   * @param {number} trackDurMs
   * @param {number} [toleranceMs=3000]
   * @returns {boolean}
   */
  function isDurationWithinTolerance(candidateDurMs, trackDurMs, toleranceMs = MAX_DURATION_DIFF_MS) {
    const trackMs = Number(trackDurMs) || 0;
    const candMs = Number(candidateDurMs) || 0;
    if (trackMs <= 0 || candMs <= 0) return true;
    return Math.abs(candMs - trackMs) <= toleranceMs;
  }

  /**
   * Check whether candidate version qualifiers match target qualifiers strictly for synced candidates.
   * @param {string[]} wantQualifiers
   * @param {string[]} candQualifiers
   * @returns {boolean}
   */
  function areVersionQualifiersCompatible(wantQualifiers, candQualifiers) {
    const want = new Set(wantQualifiers || []);
    const cand = new Set(candQualifiers || []);
    for (const q of want) {
      if (!cand.has(q)) return false;
    }
    for (const q of cand) {
      if (!want.has(q)) return false;
    }
    return true;
  }

  /**
   * Pick the best candidate from LRCLIB or LyricsPlus search arrays using:
   * 1. Strict artist rejection when artist is known & disagrees
   * 2. Version-qualifier compatibility (Live/Remix/Acoustic/Unplugged/Sped Up)
   * 3. Duration check (with MV studio tolerance when Music Video padding is allowed)
   * 4. Title/Artist similarity + synced/word-level preference
   * @param {Array<any>} candidates
   * @param {ReturnType<typeof cleanTrackMetadata>} meta
   * @param {{ toleranceMs?: number, allowShorterStudioInMv?: boolean }} [opts]
   */
  function pickBestCandidate(candidates, meta, opts = {}) {
    if (!Array.isArray(candidates) || !candidates.length) return null;
    const wantTitleFold = fold(meta.coreTitle);
    const wantFullFold = fold(meta.title);
    const wantArtistsFold = (meta.artists || [meta.artist]).map(fold).filter(Boolean);
    const tolMs = Number(opts && opts.toleranceMs) > 0 ? Number(opts.toleranceMs) : MAX_DURATION_DIFF_MS;
    const allowMvStudio = Boolean((opts && opts.allowShorterStudioInMv) || (meta && meta.isMusicVideo));

    let best = null;
    let bestScore = -Infinity;

    for (const item of candidates) {
      if (!item || typeof item !== "object") continue;
      const candTitleRaw = String(item.trackName || item.title || item.name || "").trim();
      const candArtistRaw = String(item.artistName || item.artist || "").trim();
      const candAlbumRaw = String(item.albumName || item.album || "").trim();
      const candDurMs = item.durationMs != null
        ? Math.round(Number(item.durationMs) || 0)
        : Math.round((Number(item.duration) || 0) * 1000);

      const isSynced = Boolean(item.syncedLyrics || item.hasWordTiming || item.ttml || (Array.isArray(item.synced) && item.synced.length));
      const isInstrumental = Boolean(item.instrumental);

      // Strict wrong-artist rejection first so another artist's same-title song never wins
      const artCheck = isArtistMatch(wantArtistsFold, candArtistRaw, candTitleRaw);
      if (wantArtistsFold.length && candArtistRaw && !artCheck.matched) {
        continue;
      }

      if (meta.durationMs > 0 && candDurMs > 0 && !isDurationWithinTolerance(candDurMs, meta.durationMs, tolMs)) {
        const mvStudioDiffOk = allowMvStudio && candDurMs < meta.durationMs && (meta.durationMs - candDurMs) <= 45000 && artCheck.exact;
        if (!mvStudioDiffOk) continue;
      }

      const candQuals = extractVersionQualifiers(candTitleRaw, candAlbumRaw);
      if (!areVersionQualifiersCompatible(meta.qualifiers, candQuals)) {
        // Never match Remix/Live/Acoustic/Unplugged/Sped Up against original or vice versa
        continue;
      }

      const ct = fold(cleanTitlePreservingVersion(candTitleRaw).replace(/\s*[\[(][^)\]]*[)\]]/g, " "));
      const ctFull = fold(candTitleRaw);
      const ca = fold(candArtistRaw);

      let score = 0;
      if (wantTitleFold && ct) {
        if (ct === wantTitleFold || ctFull === wantFullFold) score += 80;
        else if (ct.startsWith(wantTitleFold) || wantTitleFold.startsWith(ct)) score += 52;
        else if (ct.includes(wantTitleFold) || wantTitleFold.includes(ct)) score += 26;
        else continue;
      }

      if (wantArtistsFold.length && ca) {
        if (artCheck.exact) score += 65;
        else if (artCheck.matched) score += 30;
        else continue;
      }

      if (meta.album && candAlbumRaw && fold(meta.album) === fold(candAlbumRaw)) {
        score += 18;
      }

      if (isInstrumental) score += 90;
      else if (isSynced) score += 110;
      else if (item.plainLyrics || item.lyrics) score += 25;
      else continue;

      if (meta.durationMs > 0 && candDurMs > 0) {
        const diffMs = Math.abs(candDurMs - meta.durationMs);
        score += Math.max(0, Math.round((tolMs - Math.min(tolMs, diffMs)) / 100));
      }

      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }

    return bestScore >= 60 ? best : null;
  }

  const api = {
    MAX_DURATION_DIFF_MS,
    parseDurationStringSec,
    hasMusicVideoSignals,
    extractVersionQualifiers,
    cleanTitlePreservingVersion,
    cleanTrackMetadata,
    isArtistMatch,
    isDurationWithinTolerance,
    areVersionQualifiersCompatible,
    pickBestCandidate,
  };

  root.MuchiLyricsMatcher = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
