(function (root) {
  "use strict";

  const PROTECTED_ARTISTS = [
    "Tyler, The Creator",
    "Earth, Wind & Fire",
    "Crosby, Stills, Nash & Young",
    "Crosby, Stills & Nash",
    "Peter, Paul and Mary",
    "Florence + The Machine",
    "Daryl Hall & John Oates",
    "Hall & Oates",
    "Simon & Garfunkel",
    "Tears for Fears",
    "Brooks & Dunn",
    "Mumford & Sons",
    "Tegan and Sara",
    "Hootie & the Blowfish",
    "Bob Marley & The Wailers",
    "Bob Marley and the Wailers",
    "Tom Petty and the Heartbreakers",
    "Nick Cave & The Bad Seeds",
    "Bruce Springsteen & The E Street Band",
    "Huey Lewis & The News",
    "Sly & The Family Stone",
    "Kool & The Gang",
    "KC & The Sunshine Band",
    "Of Monsters and Men",
    "Belle and Sebastian",
    "Iron & Wine",
    "Angus & Julia Stone",
    "She & Him",
    "Above & Beyond",
    "Chase & Status",
    "Camo & Krooked",
    "Macklemore & Ryan Lewis",
    "Sonny & Cher",
    "Ike & Tina Turner",
    "Captain & Tennille",
    "Ashford & Simpson",
    "Dan + Shay",
    "Chloe x Halle",
    "AC/DC",
    "Echo & the Bunnymen",
    "Echo and the Bunnymen",
    "Smokey Robinson & The Miracles",
    "Diana Ross & The Supremes",
    "Gladys Knight & The Pips",
    "Katrina & The Waves",
    "Mike + The Mechanics",
    "Tom Petty & The Heartbreakers",
    "Fitz and The Tantrums",
    "Edward Sharpe & The Magnetic Zeros",
    "Portugal. The Man",
    "twenty one pilots",
  ];

  const NOISE_ARTIST_RE = /^(?:various artists?|unknown artist|official audio|official video|topic|youtube|live radio)$/i;

  function cleanSingleArtistToken(raw) {
    return String(raw || "")
      .replace(/\s*-\s*Topic$/i, "")
      .replace(/^[\s,;:|]+|[\s,;:|]+$/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  function protectCompoundArtists(input) {
    let text = String(input || "");
    const stash = [];
    for (const compound of PROTECTED_ARTISTS) {
      const esc = compound.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(^|[\\s,;(\\[&/])(${esc})(?=$|[\\s,;)\\]&/])`, "gi");
      text = text.replace(re, (_, pre, hit) => {
        const key = `__MUCHI_ART_${stash.length}__`;
        stash.push(hit);
        return `${pre}${key}`;
      });
    }
    return { text, stash };
  }

  function restoreProtectedArtists(token, stash) {
    return String(token || "").replace(/__MUCHI_ART_(\d+)__/g, (_, idx) => {
      const val = stash[Number(idx)];
      return val != null ? val : "";
    });
  }

  function splitArtistFragment(raw) {
    const src = String(raw || "").trim();
    if (!src) return [];
    const { text, stash } = protectCompoundArtists(src);
    const parts = text.split(
      /\s*(?:·|,|;|&|\+|\b(?:feat\.?|ft\.?|featuring|with)\b)\s*|\s+(?:x|×|\/)\s+/i
    );
    return parts
      .map((p) => cleanSingleArtistToken(restoreProtectedArtists(p, stash)))
      .filter((name) => name && !NOISE_ARTIST_RE.test(name));
  }

  function primaryArtistForLookup(raw) {
    const src = String(raw || "").split("·")[0].trim();
    if (!src) return "";
    const parts = splitArtistFragment(src);
    return (parts && parts[0]) || "";
  }

  function isVerifiedArtistPortraitUrl(url, meta) {
    const raw = String(url || "").trim();
    if (!raw || raw === "/cover-default.jpg" || raw.startsWith("/cover")) return false;
    if (/dzcdn\.net\/images\/artist|googleusercontent\.com|ggpht\.com/i.test(raw)) return true;
    const isFlaggedPortrait = Boolean(
      meta && (meta.artworkIsPortrait === true || meta.artworkKind === "portrait")
    );
    if (isFlaggedPortrait) {
      return /^\/api\/img\b/i.test(raw) || /^https?:\/\//i.test(raw);
    }
    return false;
  }

  function extractFeaturedFromTitle(title) {
    const raw = String(title || "");
    if (!raw) return [];
    const out = [];
    const parenRe = /[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^)\]]+)[\)\]]/gi;
    let m;
    while ((m = parenRe.exec(raw)) !== null) {
      out.push(...splitArtistFragment(m[1]));
    }
    const strippedParens = raw.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
    const inlineMatch = strippedParens.match(/\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
    if (inlineMatch && inlineMatch[1]) {
      const cleaned = inlineMatch[1]
        .replace(/\s*(?:-\s*)?(?:official\s+(?:audio|video|music\s+video|lyric\s+video)|lyric\s+video|audio|remix|radio\s+edit|deluxe|remastered.*)\s*$/i, "")
        .trim();
      out.push(...splitArtistFragment(cleaned));
    }
    return out;
  }

  function foldArtistKey(name) {
    return String(name || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
  }

  function parseTrackArtists(artistInput, titleInput) {
    const primaryNames = splitArtistFragment(artistInput);
    const featuredNames = extractFeaturedFromTitle(titleInput);
    const seen = new Set();
    const result = [];

    for (const name of primaryNames) {
      const key = foldArtistKey(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push({ name, role: "Primary" });
    }
    for (const name of featuredNames) {
      const key = foldArtistKey(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push({ name, role: "Featured" });
    }
    return result;
  }

  function shouldMarqueeTrackTitle(opts) {
    const {
      title = "",
      active = false,
      textWidth = 0,
      containerWidth = 0,
      fallbackMaxLen = 24,
    } = opts || {};
    const nextTitle = String(title || "").trim();
    if (!active || !nextTitle || nextTitle === "Nothing playing") return false;
    if (
      typeof textWidth === "number" &&
      typeof containerWidth === "number" &&
      Number.isFinite(textWidth) &&
      Number.isFinite(containerWidth) &&
      textWidth > 0 &&
      containerWidth > 0
    ) {
      return textWidth > containerWidth + 2;
    }
    return nextTitle.length > (Number(fallbackMaxLen) || 24);
  }

  function detectWebPlatform(env) {
    const {
      hasCoarsePointer = false,
      anyCoarsePointer = false,
      hasHover = true,
      maxTouchPoints = 0,
      viewportWidth = 1280,
      userAgent = "",
    } = env || {};
    const ua = String(userAgent || "");
    const mobileUa = /Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua);
    const desktopOsUa = /(Windows NT|Macintosh|X11|CrOS|Linux x86_64)/i.test(ua) && !/Android|Mobile/i.test(ua);

    if (desktopOsUa && (!hasCoarsePointer || hasHover)) {
      return "desktop";
    }
    if (hasCoarsePointer && !hasHover) {
      return "mobile";
    }
    if (mobileUa) {
      return "mobile";
    }
    if (!hasHover && anyCoarsePointer && maxTouchPoints > 0 && viewportWidth <= 1024) {
      return "mobile";
    }
    return "desktop";
  }

  function classifyKeyboardShortcut(ev, ctx) {
    const event = ev || {};
    const context = ctx || {};
    if (context.isNativeApp) return null;
    if (event.isComposing) return null;

    const key = String(event.key || "");
    const code = String(event.code || "");

    // Hardware media & Bluetooth headset keys emitted via KeyboardEvent
    if (key === "MediaPlayPause") return { action: "togglePlay", preventDefault: true };
    if (key === "MediaPlay") return { action: "play", preventDefault: true };
    if (key === "MediaPause" || key === "MediaStop") return { action: "pause", preventDefault: true };
    if (key === "MediaTrackNext") return { action: "nextTrack", preventDefault: true };
    if (key === "MediaTrackPrevious") return { action: "prevTrack", preventDefault: true };
    if (key === "AudioVolumeMute") return { action: "toggleMute", preventDefault: true };

    if (event.ctrlKey || event.metaKey || event.altKey) return null;

    if (key === "/" && !context.isEditable && !context.isModalOpen) {
      return { action: "focusSearch", preventDefault: true };
    }

    if (context.isEditable || context.searchKeyboardActive) return null;
    if (context.isModalOpen) return null;

    if (key === "?") {
      return { action: "openShortcutsHelp", preventDefault: true };
    }

    if (code === "Space" || key === " ") {
      if (context.isFormControl) return null;
      return { action: "togglePlay", preventDefault: true };
    }

    if (context.isSliderOrResizer) return null;

    if (key === "ArrowRight") {
      if (event.shiftKey) return { action: "seekRelative", delta: 10, preventDefault: true };
      return { action: "nextTrack", preventDefault: true };
    }
    if (key === "ArrowLeft") {
      if (event.shiftKey) return { action: "seekRelative", delta: -10, preventDefault: true };
      return { action: "prevTrack", preventDefault: true };
    }
    if (key === "ArrowUp" && !event.shiftKey) {
      return { action: "volumeDelta", delta: 10, preventDefault: true };
    }
    if (key === "ArrowDown" && !event.shiftKey) {
      return { action: "volumeDelta", delta: -10, preventDefault: true };
    }

    const lower = key.toLowerCase();
    if (code === "KeyM" || lower === "m") {
      return { action: "toggleMute", preventDefault: true };
    }
    if (code === "KeyL" || lower === "l") {
      return { action: "toggleLike", preventDefault: true };
    }
    if (code === "KeyQ" || lower === "q") {
      return { action: "toggleQueue", preventDefault: true };
    }
    if (lower === "n") {
      return { action: "nextTrack", preventDefault: true };
    }
    if (lower === "p") {
      return { action: "prevTrack", preventDefault: true };
    }

    return null;
  }

  function shouldBlurPointerFocusedElement(el) {
    if (!el || typeof el !== "object") return false;
    if (el.isContentEditable) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (!tag || tag === "BODY" || tag === "HTML" || tag === "TEXTAREA" || tag === "SELECT") {
      return false;
    }
    const role = String(
      el.role != null
        ? el.role
        : (typeof el.getAttribute === "function" ? (el.getAttribute("role") || "") : "")
    ).toLowerCase();
    if (
      role === "slider" ||
      role === "separator" ||
      role === "switch" ||
      role === "checkbox" ||
      role === "radio" ||
      role === "textbox" ||
      role === "searchbox" ||
      role === "combobox"
    ) {
      return false;
    }
    const inputType = String(el.inputType != null ? el.inputType : (el.type || "")).toLowerCase();
    if (tag === "INPUT") {
      return inputType === "button" || inputType === "submit" || inputType === "reset";
    }
    if (
      tag === "BUTTON" ||
      tag === "A" ||
      role === "button" ||
      role === "tab" ||
      role === "menuitem" ||
      role === "option"
    ) {
      return true;
    }
    const hasTabAttr = typeof el.hasAttribute === "function" ? el.hasAttribute("tabindex") : Boolean(el.hasTabIndex);
    if (hasTabAttr || (typeof el.tabIndex === "number" && el.tabIndex >= 0)) {
      return true;
    }
    return false;
  }

  function computeLikeAccentForTrack(input) {
    const opts = input || {};
    const isLight = Boolean(opts.isLight);
    const fallbackHueRaw = Number.isFinite(Number(opts.hue)) ? Number(opts.hue) : 340;
    let h = ((fallbackHueRaw % 360) + 360) % 360;
    let s = isLight ? 0.72 : 0.80;
    let l = isLight ? 0.44 : 0.68;

    const rgb = Array.isArray(opts.rgb) && opts.rgb.length >= 3 ? opts.rgb : null;
    if (rgb) {
      const r = Math.max(0, Math.min(255, Number(rgb[0]) || 0)) / 255;
      const g = Math.max(0, Math.min(255, Number(rgb[1]) || 0)) / 255;
      const b = Math.max(0, Math.min(255, Number(rgb[2]) || 0)) / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      const rawL = (max + min) / 2;
      const rawS = d === 0 ? 0 : d / (1 - Math.abs(2 * rawL - 1));
      if (rawS >= 0.14 && d > 0.001) {
        let computedH = 0;
        if (max === r) computedH = ((g - b) / d) % 6;
        else if (max === g) computedH = (b - r) / d + 2;
        else computedH = (r - g) / d + 4;
        h = Math.round(((computedH * 60) + 360) % 360);
        s = Math.max(0.64, Math.min(0.92, rawS));
        l = isLight
          ? Math.max(0.36, Math.min(0.48, rawL))
          : Math.max(0.60, Math.min(0.74, rawL));
      }
    }

    const sPct = Math.round(s * 100);
    const lPct = Math.round(l * 100);
    return {
      hue: Math.round(h),
      color: `hsl(${Math.round(h)} ${sPct}% ${lPct}%)`,
      glow: `hsl(${Math.round(h)} ${Math.min(96, sPct + 6)}% ${isLight ? 46 : 62}% / ${isLight ? 0.36 : 0.56})`,
    };
  }

  const CATALOG_GENERIC_ARTIST_RE = /^(?:various artists?|unknown(?: artist)?|artist|youtube|topic|official(?: audio| video| channel)?|music(?: channel)?|auto-generated|muchi)$/i;
  const CATALOG_ALT_VERSION_RE = /\b(remix|re-mix|bootleg|flip|mashup|cover|sped\s*up|slowed|reverb|nightcore|8d|karaoke|instrumental|tribute|parody|ringtone|lullaby|8-bit|acoustic|live)\b/i;

  function foldCatalogText(raw) {
    return String(raw || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9\u0900-\u0D7F\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0600-\u06FF]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function cleanCatalogTitleNoise(raw) {
    return String(raw || "")
      .replace(/\s*[\[(][^)\]]*(?:official|audio|video|music\s*video|lyric|visualizer|hd|hq|4k|8k|remaster(?:ed)?|topic|full\s*song|full\s*video|radio\s*edit|explicit|clean|deluxe|bonus|from\s)[^)\]]*[)\]]/gi, " ")
      .replace(/\s*[-–—|]\s*(?:official|audio|lyrics?|video|visualizer|full\s*song|full\s*video|remaster(?:ed)?|hd|hq|4k|from\s+["']?.*).*$/i, "")
      .replace(/\b(?:official\s+(?:music\s+)?(?:video|audio|lyric\s+video|visualizer)|lyric\s+video|full\s+(?:song|audio|video)|audio\s+only|hq|hd|4k)\b/gi, " ")
      .replace(/#[a-z0-9_]+/gi, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  function cleanCatalogArtistNoise(raw) {
    const base = String(raw || "")
      .split("·")[0]
      .split("|")[0]
      .replace(/\s*-\s*Topic$/i, "")
      .replace(/\bVEVO\b/gi, "")
      .replace(/\s*\b(?:official|music|channel|records|recordings|entertainment)\b$/i, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    return CATALOG_GENERIC_ARTIST_RE.test(base) ? "" : base;
  }

  function buildCatalogIdentityQueries(track) {
    const t = track || {};
    const rawTitle = String(t._resolvedTitle || t.title || "").trim();
    const rawArtist = String(t._resolvedArtist || t.artist || "").trim();
    if (!rawTitle && !rawArtist) return [];

    const cleanedTitle = cleanCatalogTitleNoise(rawTitle) || rawTitle;
    const coreTitle = cleanedTitle
      .replace(/\s*[\[(][^)\]]*[)\]]/g, " ")
      .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
      .replace(/\s{2,}/g, " ")
      .trim() || cleanedTitle;
    const cleanedArtist = cleanCatalogArtistNoise(rawArtist);
    const primaryArtist = splitArtistFragment(cleanedArtist)[0] || cleanedArtist;

    const queries = [];
    const pushQ = (q) => {
      const s = String(q || "").replace(/\s{2,}/g, " ").trim();
      if (s && !queries.some((x) => x.toLowerCase() === s.toLowerCase())) {
        queries.push(s);
      }
    };

    if (coreTitle && primaryArtist) pushQ(`${coreTitle} ${primaryArtist}`);
    if (cleanedTitle && cleanedArtist && cleanedArtist !== primaryArtist) {
      pushQ(`${cleanedTitle} ${cleanedArtist}`);
    }

    // Handle "Artist - Song Title" or "Song Title - Artist" YouTube upload titles
    const dashParts = cleanedTitle.split(/\s+[-–—|]\s+/).map((p) => p.trim()).filter(Boolean);
    if (dashParts.length >= 2) {
      const left = dashParts[0];
      const right = dashParts.slice(1).join(" - ");
      pushQ(`${right} ${left}`);
      pushQ(right);
      pushQ(left);
    }

    if (coreTitle) pushQ(coreTitle);
    if (cleanedTitle && cleanedTitle !== coreTitle) pushQ(cleanedTitle);
    return queries.slice(0, 5);
  }

  function pickBestCatalogIdentityMatch(candidates, originalTrack) {
    const list = Array.isArray(candidates) ? candidates : [];
    const orig = originalTrack || {};
    const rawTitle = String(orig.title || "").trim();
    const rawArtist = String(orig.artist || "").trim();
    if (!list.length || !rawTitle) return null;

    const cleanedTitle = cleanCatalogTitleNoise(rawTitle) || rawTitle;
    const coreTitle = cleanedTitle
      .replace(/\s*[\[(][^)\]]*[)\]]/g, " ")
      .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
      .replace(/\s{2,}/g, " ")
      .trim() || cleanedTitle;

    const dashParts = cleanedTitle.split(/\s+[-–—|]\s+/).map((p) => p.trim()).filter(Boolean);
    const wantTitleForms = [foldCatalogText(coreTitle), foldCatalogText(cleanedTitle)];
    if (dashParts.length >= 2) {
      wantTitleForms.push(foldCatalogText(dashParts.slice(1).join(" - ")));
      wantTitleForms.push(foldCatalogText(dashParts[0]));
    }
    const wantTitles = wantTitleForms.filter((s, idx, arr) => s && arr.indexOf(s) === idx);
    if (!wantTitles.length) return null;

    const cleanedArtist = cleanCatalogArtistNoise(rawArtist);
    const knownArtists = [
      ...splitArtistFragment(cleanedArtist),
      ...extractFeaturedFromTitle(rawTitle),
    ]
      .map(foldCatalogText)
      .filter((s, idx, arr) => s && arr.indexOf(s) === idx);
    if (dashParts.length >= 2 && !knownArtists.length) {
      const maybeA = foldCatalogText(cleanCatalogArtistNoise(dashParts[0]));
      if (maybeA) knownArtists.push(maybeA);
    }

    const wantDur = Number(orig.duration) || 0;
    const wantIsrc = String(orig.isrc || "").trim().toUpperCase();
    const wantAltVersion = CATALOG_ALT_VERSION_RE.test(rawTitle);

    let best = null;
    let bestScore = -Infinity;

    for (const item of list) {
      if (!item) continue;
      const candTitle = String(item.title || item.trackName || "").trim();
      const candArtist = String(
        (item.artist && (item.artist.name || item.artist)) || item.artistName || ""
      ).trim();
      if (!candTitle || !candArtist) continue;

      const candCoreTitle = candTitle
        .replace(/\s*[\[(][^)\]]*[)\]]/g, " ")
        .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
        .replace(/\s{2,}/g, " ")
        .trim() || candTitle;

      const ctFull = foldCatalogText(candTitle);
      const ctCore = foldCatalogText(candCoreTitle) || ctFull;
      const caFold = foldCatalogText(candArtist);
      if (!ctCore || !caFold) continue;

      let titleScore = 0;
      for (const wt of wantTitles) {
        if (ctCore === wt || ctFull === wt) {
          titleScore = Math.max(titleScore, 65);
        } else if (
          wt.length >= 4 &&
          (ctCore.startsWith(wt + " ") || wt.startsWith(ctCore + " ") || ctCore.includes(wt) || wt.includes(ctCore))
        ) {
          titleScore = Math.max(titleScore, 42);
        } else {
          const wToks = wt.split(" ").filter((w) => w.length >= 2);
          const cTokSet = new Set(ctCore.split(" ").filter(Boolean));
          if (wToks.length > 0) {
            let hitCount = 0;
            for (const tok of wToks) {
              if (cTokSet.has(tok) || (tok.length >= 5 && ctFull.includes(tok))) hitCount++;
            }
            const ratio = hitCount / wToks.length;
            if (ratio >= 0.75 && hitCount >= Math.min(2, wToks.length)) {
              titleScore = Math.max(titleScore, 34);
            } else if (ratio >= 0.6 && wToks.length >= 3) {
              titleScore = Math.max(titleScore, 24);
            }
          }
        }
      }
      if (titleScore < 24) continue;

      let score = titleScore;

      const candIsrc = String(item.isrc || "").trim().toUpperCase();
      if (wantIsrc && candIsrc) {
        if (candIsrc === wantIsrc) score += 80;
        else score -= 90;
      }

      if (knownArtists.length) {
        const artistHit = knownArtists.some(
          (ka) => caFold === ka || (ka.length >= 3 && (caFold.includes(ka) || ka.includes(caFold)))
        );
        if (artistHit) {
          score += 45;
        } else {
          const artistWordHit = knownArtists
            .flatMap((ka) => ka.split(" ").filter((w) => w.length >= 3))
            .some((w) => caFold.includes(w));
          if (artistWordHit) score += 16;
          else score -= 28;
        }
      } else {
        // When singer was missing/unknown, require a strong title match
        if (titleScore < 42) continue;
        score += 12;
      }

      if (!wantAltVersion && CATALOG_ALT_VERSION_RE.test(candTitle)) {
        score -= 70;
      }

      const rawDur = Number(item.duration || 0);
      const trackTimeSec = Number(item.trackTimeMillis || 0) > 0 ? Math.round(Number(item.trackTimeMillis) / 1000) : 0;
      const candDur = rawDur > 0 ? Math.round(rawDur) : trackTimeSec;
      if (wantDur > 30 && candDur > 30) {
        const diff = Math.abs(candDur - wantDur);
        if (diff <= 4) score += 28;
        else if (diff <= 10) score += 16;
        else if (diff <= 20) score += 4;
        else if (diff > 45) score -= 55;
      }

      const src = String(item.source || "").toLowerCase() === "deezer" ? "deezer" : "itunes";
      if (candIsrc) score += 8;

      if (score > bestScore) {
        bestScore = score;
        best = {
          title: candTitle,
          artist: candArtist,
          album: String(item.album || item.collectionName || "").trim(),
          duration: candDur > 0 ? candDur : 0,
          isrc: candIsrc,
          source: src,
          catalogId: String(item.trackId || item.id || "").trim(),
          score,
        };
      }
    }

    const minThreshold = knownArtists.length ? 55 : 54;
    if (!best || bestScore < minThreshold) return null;
    return best;
  }

  // ── Word-level lyrics timing (Phase 2) ─────────────────────────────────
  function parseElrcLineWords(rawLineBody, lineStartSec = 0, offsetSec = 0) {
    const raw = String(rawLineBody || "")
      .replace(/\[\d+:\d+(?:\.\d+)?\]/g, "")
      .trim();
    const tagRe = /<(\d+):(\d+(?:\.\d+)?)>/g;
    const tags = [...raw.matchAll(tagRe)];
    const cleanText = raw
      .replace(/<\d+:\d+(?:\.\d+)?>/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();

    if (tags.length < 2 || !cleanText) {
      return { text: cleanText, words: null, hasExactWordTiming: false };
    }

    const segments = [];
    const firstTagIdx = tags[0].index || 0;
    const prefix = raw.slice(0, firstTagIdx);
    const baseSec = Math.max(0, Number(lineStartSec) || 0);
    if (prefix.trim()) {
      segments.push({
        t: baseSec,
        rawText: prefix,
        spaceBefore: false,
      });
    }

    for (let i = 0; i < tags.length; i++) {
      const m = tags[i];
      const nextIdx = i + 1 < tags.length ? tags[i + 1].index : raw.length;
      const rawSec = Number(m[1]) * 60 + Number(m[2]) - (Number(offsetSec) || 0);
      const t = Number.isFinite(rawSec) ? Math.max(0, rawSec) : baseSec;
      const chunk = raw.slice(m.index + m[0].length, nextIdx);
      if (!chunk.trim()) continue;
      const prevHadTrailingSpace = segments.length > 0 && /\s$/.test(segments[segments.length - 1].rawText);
      const leadingSpace = /^\s/.test(chunk);
      segments.push({
        t,
        rawText: chunk,
        spaceBefore: segments.length > 0 && (leadingSpace || prevHadTrailingSpace),
      });
    }

    if (segments.length < 2) {
      return { text: cleanText, words: null, hasExactWordTiming: false };
    }

    // Enforce monotonic segment starts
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

    if (words.length < 2) {
      return { text: cleanText, words: null, hasExactWordTiming: false };
    }

    // Rebuild exact joined text from words to stay consistent with indices
    const rebuiltText = words.map((item, idx) => `${idx > 0 && item.spaceBefore ? " " : ""}${item.w}`).join("").trim();
    return {
      text: rebuiltText || cleanText,
      words,
      hasExactWordTiming: true,
    };
  }

  function tokenizeLineForWordTiming(cleanText) {
    const clean = String(cleanText || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    const tokens = [];
    const cjkCharRe = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
    const rawParts = clean.split(" ").filter(Boolean);
    for (let pi = 0; pi < rawParts.length; pi++) {
      const part = rawParts[pi];
      if (!cjkCharRe.test(part)) {
        tokens.push({ w: part, spaceBefore: pi > 0 });
        continue;
      }
      // Split mixed CJK + ASCII runs: each CJK char is a vocal syllable, contiguous ASCII/digits stay grouped
      const segs = part.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af][，。？！、,.!?…]*|[^\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g) || [part];
      for (let si = 0; si < segs.length; si++) {
        tokens.push({ w: segs[si], spaceBefore: pi > 0 && si === 0 });
      }
    }
    return tokens;
  }

  function buildInterpolatedLineWords(text, startSec, nextStartSec = null) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    const tokenObjs = tokenizeLineForWordTiming(clean);
    if (!tokenObjs.length) return [];

    const start = Math.max(0, Number(startSec) || 0);
    const hasNext = Number.isFinite(Number(nextStartSec)) && Number(nextStartSec) > start;
    const rawSpan = hasNext
      ? Number(nextStartSec) - start
      : Math.max(1.8, Math.min(5.2, 0.65 + tokenObjs.length * 0.34 + clean.length * 0.028));

    const estSungSpan = Math.max(1.1, Math.min(6.4, 0.5 + tokenObjs.length * 0.34 + clean.length * 0.028));
    let activeSpan = rawSpan;
    if (hasNext) {
      if (rawSpan > Math.max(6.2, estSungSpan * 1.85)) {
        // Genuine instrumental break or long trailing hold: finish singing cleanly instead of crawling across a 20s gap
        activeSpan = Math.min(rawSpan - 0.25, Math.max(1.2, Math.min(6.5, estSungSpan * 1.55)));
      } else {
        // Normal or slow ballad phrasing between adjacent lines: preserve full held-vocal cadence up to slight breath gap
        activeSpan = Math.max(0.24, rawSpan - Math.min(0.18, rawSpan * 0.06));
      }
    }
    activeSpan = Math.max(0.2, Math.min(rawSpan, activeSpan));

    const items = tokenObjs.map((obj, idx) => {
      const tok = obj.w;
      const alnumLen = tok.replace(/[^\p{L}\p{N}]/gu, "").length;
      const isCjkSyl = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(tok);
      const base = isCjkSyl ? 2.2 : Math.max(1.8, alnumLen || tok.length);
      const tailFactor = idx === tokenObjs.length - 1 ? 1.16 : 1;
      const hasCommaPause = /[,;，、:：]$/.test(tok) ? 0.9 : 0;
      const hasEndPause = /[.!?…。？！]$/.test(tok) ? 1.35 : 0;
      const pause = idx < tokenObjs.length - 1 ? (hasCommaPause || hasEndPause) : 0;
      return {
        tok,
        spaceBefore: obj.spaceBefore,
        speakWeight: base * tailFactor,
        pauseWeight: pause,
      };
    });

    const totalUnits = items.reduce((acc, it) => acc + it.speakWeight + it.pauseWeight, 0) || 1;
    const secPerUnit = activeSpan / totalUnits;
    let cursor = start;
    const words = [];

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const wStart = Number(cursor.toFixed(3));
      const speakDur = Math.max(0.06, it.speakWeight * secPerUnit);
      cursor += speakDur;
      const rawEnd = Math.min(start + rawSpan, Math.max(wStart + 0.06, cursor));
      const wEnd = Number(rawEnd.toFixed(3));
      cursor += it.pauseWeight * secPerUnit;
      words.push({
        w: it.tok,
        t: wStart,
        end: wEnd,
        spaceBefore: i > 0 ? Boolean(it.spaceBefore) : false,
      });
    }

    return words;
  }

  function synthesizeSyncedLyricsCore(plainText, durSec, vocalStartSec = null) {
    const raw = String(plainText || "").trim();
    if (!raw) return [];
    const rawLines = raw.split(/\r?\n/);
    const entries = [];
    let pendingStanzaBreak = false;
    for (const rl of rawLines) {
      const s = rl.trim();
      if (!s) {
        if (entries.length > 0) pendingStanzaBreak = true;
        continue;
      }
      if (/^\[(verse|chorus|bridge|intro|outro|pre-chorus|hook|instrumental|refrain|post-chorus|interlude).*?\]$/i.test(s)) {
        if (entries.length > 0) pendingStanzaBreak = true;
        continue;
      }
      const cjkCount = (s.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length;
      const latinWords = s.replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g, " ").split(/\s+/).filter(Boolean).length;
      const effWords = latinWords + cjkCount * 0.65;
      const chars = s.length;
      const weight = Math.max(1.15, Math.min(4.6, 0.7 + effWords * 0.26 + chars * 0.014));
      const pauseBefore = pendingStanzaBreak ? 0.95 : 0;
      pendingStanzaBreak = false;
      entries.push({ text: s, weight, pauseBefore });
    }
    if (!entries.length) return [];
    const totalDur = Math.max(30, Number(durSec) || 180);
    const detectedStart = Number(vocalStartSec);
    const defaultStartPad = Math.min(8.0, Math.max(2.8, totalDur * 0.048));
    const startPad = (Number.isFinite(detectedStart) && detectedStart >= 0.8 && detectedStart < totalDur * 0.38)
      ? detectedStart
      : defaultStartPad;
    const endPad = Math.min(9.0, Math.max(4.0, totalDur * 0.06));
    const usableSpan = Math.max(12, totalDur - startPad - endPad);
    const totalWeight = entries.reduce((acc, e) => acc + e.weight + e.pauseBefore, 0) || 1;
    const secPerUnit = usableSpan / totalWeight;
    let cursor = startPad;
    return entries.map((e) => {
      cursor += e.pauseBefore * secPerUnit;
      const lineTime = Number(cursor.toFixed(2));
      cursor += e.weight * secPerUnit;
      return { t: lineTime, text: e.text };
    });
  }

  function enrichSyncedLyricsWordTimings(rows, options = {}) {
    if (!Array.isArray(rows) || !rows.length) return [];
    const synthesized = Boolean(options && options.synthesized);
    if (synthesized) return rows;

    return rows.map((row, idx) => {
      if (!row || typeof row !== "object") return row;
      const startSec = Math.max(0, Number(row.t) || 0);
      const nextRow = idx + 1 < rows.length ? rows[idx + 1] : null;
      const nextStartSec = nextRow && Number.isFinite(Number(nextRow.t)) && Number(nextRow.t) > startSec
        ? Number(nextRow.t)
        : null;

      if (Array.isArray(row.words) && row.words.length > 0) {
        const clampedWords = row.words.map((w, wi) => {
          const wt = Math.max(startSec, Number(w.t) || startSec);
          let wEnd = Math.max(wt + 0.05, Number(w.end) || (wt + 0.25));
          if (nextStartSec !== null && wEnd > nextStartSec) {
            wEnd = Math.max(wt + 0.04, nextStartSec);
          }
          return {
            w: String(w.w || ""),
            t: Number(wt.toFixed(3)),
            end: Number(wEnd.toFixed(3)),
            spaceBefore: w.spaceBefore !== undefined ? Boolean(w.spaceBefore) : wi > 0,
          };
        }).filter((w) => w.w.length > 0);
        return {
          ...row,
          words: clampedWords,
          exactWords: row.exactWords !== false && clampedWords.length > 0,
        };
      }

      const words = buildInterpolatedLineWords(row.text || "", startSec, nextStartSec);
      return {
        ...row,
        words,
        exactWords: false,
      };
    });
  }

  function getWordTimingProgressAt(words, posSec) {
    if (!Array.isArray(words) || !words.length) {
      return { wordIdx: -1, progress: 0, allDone: false };
    }
    const pos = Number(posSec);
    if (!Number.isFinite(pos) || pos < (Number(words[0].t) || 0)) {
      return { wordIdx: -1, progress: 0, allDone: false };
    }
    const last = words[words.length - 1];
    const lastEnd = Number(last.end) || ((Number(last.t) || 0) + 0.3);
    if (pos >= lastEnd) {
      return { wordIdx: words.length - 1, progress: 1, allDone: true };
    }
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const t0 = Number(w.t) || 0;
      const t1 = Math.max(t0 + 0.04, Number(w.end) || (t0 + 0.25));
      if (pos < t0) {
        return { wordIdx: i - 1, progress: 1, allDone: false };
      }
      if (pos >= t0 && pos < t1) {
        const prog = Math.max(0, Math.min(1, (pos - t0) / (t1 - t0)));
        return { wordIdx: i, progress: Number(prog.toFixed(4)), allDone: false };
      }
    }
    return { wordIdx: words.length - 1, progress: 1, allDone: true };
  }

  function buildStreamCacheKeys(opts) {
    const o = opts || {};
    const vid = String(o.videoId || "").trim();
    const cleanT = String(o.title || "").trim().toLowerCase();
    const cleanA = String(o.artist || "").trim().toLowerCase();
    const cleanIsrc = String(o.isrc || "").trim().toUpperCase();
    const tier = String(o.qualityTier || "high_m4a").trim().toLowerCase() || "high_m4a";
    const baseKey = vid || (cleanT ? `q:${cleanT}|${cleanA}` : (cleanIsrc ? `isrc:${cleanIsrc}` : ""));
    if (!baseKey && !cleanIsrc) return { primaryKey: "", isrcKey: "", queryKey: "", tier };
    return {
      primaryKey: `${baseKey}|q:${tier}`,
      isrcKey: cleanIsrc ? `isrc:${cleanIsrc}|q:${tier}` : "",
      queryKey: cleanT ? `q:${cleanT}|${cleanA}|q:${tier}` : "",
      tier,
    };
  }

  function computePredictiveSeekSec(opts) {
    const o = opts || {};
    const livePos = Math.max(0, Number(o.livePosSec) || 0);
    const dur = Number(o.durationSec) || 0;
    const lead = Math.max(0, Number(o.bufferLeadSec != null ? o.bufferLeadSec : 0.18));
    const headroom = Math.max(0.1, Number(o.minHeadroomSec != null ? o.minHeadroomSec : 0.4));
    const target = livePos + lead;
    if (dur > headroom) {
      return Math.max(0, Math.min(dur - headroom, target));
    }
    return Math.max(0, target);
  }

  function evaluateShadowHandoffReadiness(opts) {
    const o = opts || {};
    if (o.seq !== o.activeSeq || !o.targetTrackKey || o.currentTrackKey !== o.targetTrackKey) {
      return "aborted";
    }
    const elapsed = Math.max(0, (Number(o.nowMs) || 0) - (Number(o.startedAtMs) || 0));
    const timeoutMs = Math.max(1000, Number(o.timeoutMs != null ? o.timeoutMs : 10000));
    if (elapsed >= timeoutMs) return "timed_out";
    if (Number(o.readyState || 0) >= 3 && Boolean(o.seekCompleted)) return "ready";
    return "waiting";
  }

  function computeShadowCatchupAction(opts) {
    const o = opts || {};
    const livePos = Math.max(0, Number(o.deckAPosSec) || 0);
    const target = Math.max(0, Number(o.targetSeekSec) || 0);
    const slack = Math.max(0, Number(o.caughtUpSlackSec != null ? o.caughtUpSlackSec : 0.025));
    const tol = Math.max(0.05, Number(o.driftToleranceSec != null ? o.driftToleranceSec : 0.25));
    const retries = Number(o.retriesUsed) || 0;
    const maxRetries = Number(o.maxRetries != null ? o.maxRetries : 1);
    const dur = Number(o.durationSec) || 0;

    if (livePos + slack < target) {
      return { action: "wait_raf", deltaSec: Number((target - livePos).toFixed(3)) };
    }
    if (livePos - target > tol && retries < maxRetries) {
      const nextSeekSec = computePredictiveSeekSec({
        livePosSec: livePos,
        durationSec: dur,
        bufferLeadSec: 0.12,
        minHeadroomSec: 0.35,
      });
      return { action: "resync", nextSeekSec };
    }
    return { action: "swap", deltaSec: Number((livePos - target).toFixed(3)) };
  }

  function planQualitySwitchStrategy(opts) {
    const o = opts || {};
    if (!o.hasTrack || o.isRadio || o.isSaved || o.showVideo) return "noop";
    if (o.effPrev === o.effNext && !o.needsQualityReload) return "noop";
    if (!o.wasPlaying) return "paused_defer";
    if (o.isNative && o.npActive) return "native_seamless";
    if (
      !o.isNative &&
      !o.npActive &&
      !o.wasUsingAudio &&
      o.effPrev !== "lossless" &&
      o.effNext !== "lossless" &&
      o.trackVideoId &&
      o.ytPlayingId &&
      String(o.ytPlayingId) === String(o.trackVideoId)
    ) {
      return "yt_bitrate_update";
    }
    if (!o.isNative && !o.npActive) {
      if (o.effNext === "lossless" || o.wasUsingAudio) {
        return "web_dual_deck_audio";
      }
      return "fallback_reload";
    }
    return "fallback_reload";
  }

  function pickPreferredStreamUrl(payload, opts) {
    const p = payload && typeof payload === "object" ? payload : {};
    const o = opts && typeof opts === "object" ? opts : {};
    const proxyUrl = String(p.url || "").trim();
    const directUrl = String(p.directUrl || "").trim();
    const apiBase = String(o.apiBase || "").trim();
    const preferDirect = o.preferDirect !== false;
    const isLossless = Boolean(p.lossless || p.qualityTier === "lossless" || /\.(?:flac|wav|alac|aiff)(?:\?|$)/i.test(directUrl || proxyUrl));
    const isGooglevideo = /googlevideo\.com/i.test(directUrl);
    const fullProxy = proxyUrl.startsWith("/") && apiBase ? `${apiBase}${proxyUrl}` : proxyUrl;
    if (preferDirect && isLossless && /^https:\/\//i.test(directUrl) && !isGooglevideo) {
      return { url: directUrl, fallbackUrl: fullProxy || directUrl, usingDirect: true, isLossless };
    }
    return {
      url: fullProxy || directUrl,
      fallbackUrl: fullProxy || directUrl,
      usingDirect: false,
      isLossless,
    };
  }

  function planColdStartStrategy(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    if (o.isOffline || o.isRadio || o.showVideo || o.isNative || o.useNativeAudioPipe) {
      return "standard";
    }
    if (String(o.qualityTier || "").toLowerCase() !== "lossless") {
      return "standard";
    }
    if (o.hasWarmLossless || (o.hasTrackStream && o.isLosslessStream)) {
      return "direct_lossless";
    }
    if (o.hasVideoOrTitle) {
      return "instant_m4a_with_shadow_lossless";
    }
    return "standard";
  }

  function isEligibleNextDeckPrebuffer(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    if (o.isNative || o.showVideo || !o.isPlaying || !o.hasNextTrack || o.nextIsRadio) {
      return false;
    }
    const nextUrl = String(o.nextStreamUrl || "").trim();
    if (!nextUrl) return false;
    if (nextUrl === String(o.alreadyPrebufferedUrl || "").trim()) return false;
    return /^https?:\/\//i.test(nextUrl) || nextUrl.startsWith("/");
  }

  const api = {
    parseTrackArtists,
    primaryArtistForLookup,
    isVerifiedArtistPortraitUrl,
    shouldMarqueeTrackTitle,
    detectWebPlatform,
    classifyKeyboardShortcut,
    shouldBlurPointerFocusedElement,
    computeLikeAccentForTrack,
    buildCatalogIdentityQueries,
    pickBestCatalogIdentityMatch,
    parseElrcLineWords,
    tokenizeLineForWordTiming,
    buildInterpolatedLineWords,
    synthesizeSyncedLyricsCore,
    enrichSyncedLyricsWordTimings,
    getWordTimingProgressAt,
    buildStreamCacheKeys,
    computePredictiveSeekSec,
    evaluateShadowHandoffReadiness,
    computeShadowCatchupAction,
    planQualitySwitchStrategy,
    pickPreferredStreamUrl,
    planColdStartStrategy,
    isEligibleNextDeckPrebuffer,
  };

  root.MuchiCore = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

