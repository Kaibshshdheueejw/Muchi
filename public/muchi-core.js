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
      /\s*(?:,|;|&|\+|\b(?:feat\.?|ft\.?|featuring|with)\b)\s*|\s+(?:x|×|\/)\s+/i
    );
    return parts
      .map((p) => cleanSingleArtistToken(restoreProtectedArtists(p, stash)))
      .filter((name) => name && !NOISE_ARTIST_RE.test(name));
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

  const api = {
    parseTrackArtists,
    shouldMarqueeTrackTitle,
    detectWebPlatform,
    classifyKeyboardShortcut,
    computeLikeAccentForTrack,
  };

  root.MuchiCore = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

