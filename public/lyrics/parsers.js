// @ts-check
(function (root) {
  "use strict";

  const WORD_END_MAX_DURATION_MS = 3500;
  const WORD_MIN_DURATION_MS = 40;

  /**
   * Parse LRC/ELRC time string (mm:ss.xx or hh:mm:ss.xxx) into milliseconds.
   * @param {string} raw
   * @returns {number}
   */
  function parseTimecodeToMs(raw) {
    const s = String(raw || "").trim();
    if (!s) return NaN;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      return Math.max(0, Math.round(Number(s) * 1000));
    }
    const parts = s.split(":").map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n))) return NaN;
    if (parts.length === 2) {
      return Math.max(0, Math.round((parts[0] * 60 + parts[1]) * 1000));
    }
    if (parts.length === 3) {
      return Math.max(0, Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000));
    }
    return NaN;
  }

  /**
   * Ensure words preserve trailing whitespace so joining `words.map(w => w.text).join('')`
   * reproduces `line.text`, and clamp omitted `endMs` cleanly to `min(nextStartMs, word.startMs + 3500)`.
   * @param {Array<{ text: string, startMs: number, endMs?: number | null }>} rawWords
   * @param {number} [lineEndCapMs]
   * @returns {Array<{ text: string, startMs: number, endMs: number }>}
   */
  function normalizeWordsWithTrailingSpaces(rawWords, lineEndCapMs) {
    if (!Array.isArray(rawWords) || !rawWords.length) return [];
    const cleaned = [];
    for (let i = 0; i < rawWords.length; i++) {
      const w = rawWords[i];
      if (!w || typeof w.text !== "string") continue;
      if (!w.text.trim()) {
        if (cleaned.length > 0 && !/\s$/.test(cleaned[cleaned.length - 1].text)) {
          cleaned[cleaned.length - 1].text += " ";
        }
        continue;
      }
      const startMs = Math.max(0, Math.round(Number(w.startMs) || 0));
      const rawEnd = w.endMs == null || !Number.isFinite(Number(w.endMs)) ? null : Math.round(Number(w.endMs));
      cleaned.push({
        text: w.text,
        startMs,
        rawEndMs: rawEnd,
      });
    }
    if (!cleaned.length) return [];

    // Enforce monotonic word starts
    for (let i = 1; i < cleaned.length; i++) {
      if (cleaned[i].startMs < cleaned[i - 1].startMs) {
        cleaned[i].startMs = cleaned[i - 1].startMs;
      }
    }

    const out = [];
    for (let i = 0; i < cleaned.length; i++) {
      const item = cleaned[i];
      const nextStart = i + 1 < cleaned.length ? cleaned[i + 1].startMs : null;
      const capUpper = lineEndCapMs != null && Number.isFinite(lineEndCapMs)
        ? Math.max(item.startMs + WORD_MIN_DURATION_MS, Math.round(lineEndCapMs))
        : null;

      let endMs;
      if (item.rawEndMs !== null && item.rawEndMs > item.startMs) {
        endMs = Math.min(item.rawEndMs, item.startMs + WORD_END_MAX_DURATION_MS);
        if (nextStart !== null && nextStart > item.startMs) {
          endMs = Math.min(endMs, nextStart);
        }
      } else if (nextStart !== null && nextStart > item.startMs) {
        endMs = Math.min(nextStart, item.startMs + WORD_END_MAX_DURATION_MS);
      } else if (capUpper !== null) {
        endMs = Math.min(capUpper, item.startMs + WORD_END_MAX_DURATION_MS);
      } else {
        endMs = item.startMs + 600;
      }

      endMs = Math.max(item.startMs + WORD_MIN_DURATION_MS, Math.round(endMs));
      out.push({
        text: item.text,
        startMs: item.startMs,
        endMs,
        _explicitEnd: item.rawEndMs !== null && item.rawEndMs > item.startMs,
      });
    }
    return out;
  }

  /**
   * Parse Enhanced LRC (`<mm:ss.xx>` or `<mm:ss.xxx>`) and standard LRC (`[mm:ss.xx]`).
   * Applies `[offset:+/-ms]` header cleanly when `applyOffset !== false` and records `lrcOffsetMs`.
   * @param {string} rawText
   * @param {{ source?: string, applyOffset?: boolean }} [opts]
   */
  function parseEnhancedLrc(rawText, opts = {}) {
    const str = String(rawText || "").trim();
    if (!str) return null;

    const applyOffset = opts.applyOffset !== false;
    let lrcOffsetMs = 0;
    const rawLines = [];
    const plainLines = [];

    for (const rawLine of str.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const offMatch = line.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
      if (offMatch) {
        lrcOffsetMs = Math.round(Number(offMatch[1]) || 0);
        continue;
      }
      if (/^\[(ti|ar|al|au|by|length|re|ve|tool):/i.test(line)) continue;

      const tags = [...line.matchAll(/\[(\d+:\d+(?:\.\d+)?)\]/g)];
      if (tags.length > 0) {
        const lineBody = line.replace(/\[\d+:\d+(?:\.\d+)?\]/g, "");
        rawLines.push({ tags, lineBody });
      } else {
        plainLines.push(line);
      }
    }

    const offsetDelta = applyOffset ? lrcOffsetMs : 0;
    const astLines = [];

    for (const item of rawLines) {
      const wordTagRe = /<(\d+:\d+(?:\.\d+)?)>([^<]*)/g;
      const wordMatches = [...item.lineBody.matchAll(wordTagRe)];
      const cleanLineText = item.lineBody.replace(/<\d+:\d+(?:\.\d+)?>/g, "").replace(/\s{2,}/g, " ").trim();
      if (!cleanLineText) continue;

      if (item.tags.length === 1 && wordMatches.length >= 2) {
        const lineRawMs = parseTimecodeToMs(item.tags[0][1]);
        const lineStartMs = Math.max(0, Math.round(lineRawMs - offsetDelta));
        const rawWords = [];

        // Capture any text before the first `<tag>`
        const firstTagIdx = wordMatches[0].index || 0;
        const prefix = item.lineBody.slice(0, firstTagIdx);
        if (prefix.trim()) {
          rawWords.push({ text: prefix.replace(/^\s+/, ""), startMs: lineStartMs, endMs: null });
        }

        for (let i = 0; i < wordMatches.length; i++) {
          const wm = wordMatches[i];
          const rawWordMs = parseTimecodeToMs(wm[1]);
          const wordStartMs = Number.isFinite(rawWordMs) ? Math.max(0, Math.round(rawWordMs - offsetDelta)) : lineStartMs;
          const nextWm = i + 1 < wordMatches.length ? wordMatches[i + 1] : null;
          const nextRawMs = nextWm ? parseTimecodeToMs(nextWm[1]) : NaN;
          const nextTagMs = Number.isFinite(nextRawMs) ? Math.max(0, Math.round(nextRawMs - offsetDelta)) : null;
          const chunk = wm[2] || "";
          if (!chunk.trim()) {
            if (chunk.length > 0 && rawWords.length > 0 && !/\s$/.test(rawWords[rawWords.length - 1].text)) {
              rawWords[rawWords.length - 1].text += " ";
            }
            continue;
          }
          // Split multi-word chunk cleanly within [wordStartMs, nextTagMs] so real subsequent tags never drift late
          const subTokens = chunk.match(/\S+\s*/g) || [chunk];
          if (subTokens.length === 1) {
            rawWords.push({ text: subTokens[0].replace(/^\s+/, ""), startMs: wordStartMs, endMs: null });
          } else {
            const weights = subTokens.map((tk) => Math.max(1.5, tk.trim().length || 1));
            const totalW = weights.reduce((a, b) => a + b, 0) || 1;
            const minNaturalSpan = Math.max(240, Math.min(2200, 180 + chunk.trim().length * 85));
            const spanEndMs = nextTagMs !== null && nextTagMs > wordStartMs
              ? Math.min(nextTagMs, wordStartMs + Math.max(minNaturalSpan, subTokens.length * 600))
              : wordStartMs + minNaturalSpan;
            const spanMs = Math.max(subTokens.length * WORD_MIN_DURATION_MS, spanEndMs - wordStartMs);
            let cursorMs = wordStartMs;
            for (let si = 0; si < subTokens.length; si++) {
              const sub = subTokens[si];
              const subDurMs = Math.max(WORD_MIN_DURATION_MS, Math.round((weights[si] / totalW) * spanMs));
              const subStart = Math.round(cursorMs);
              cursorMs = Math.min(spanEndMs, cursorMs + subDurMs);
              const subEnd = si === subTokens.length - 1
                ? (nextTagMs !== null && nextTagMs > subStart ? Math.min(nextTagMs, Math.max(subStart + WORD_MIN_DURATION_MS, Math.round(cursorMs))) : null)
                : Math.max(subStart + WORD_MIN_DURATION_MS, Math.round(cursorMs));
              rawWords.push({ text: sub.replace(/^\s+/, ""), startMs: subStart, endMs: subEnd });
            }
          }
          if (/^\s/.test(chunk) && rawWords.length > subTokens.length) {
            const prevIdx = rawWords.length - subTokens.length - 1;
            if (prevIdx >= 0 && !/\s$/.test(rawWords[prevIdx].text)) {
              rawWords[prevIdx].text += " ";
            }
          }
        }

        const words = normalizeWordsWithTrailingSpaces(rawWords);
        const joinedText = words.map((w) => w.text).join("").trim() || cleanLineText;
        const startMs = words.length ? Math.min(lineStartMs, words[0].startMs) : lineStartMs;
        const endMs = words.length ? words[words.length - 1].endMs : startMs + 2500;
        astLines.push({
          text: joinedText,
          startMs,
          endMs,
          isBackground: false,
          words: words.length ? words : null,
        });
      } else {
        for (const tm of item.tags) {
          const rawMs = parseTimecodeToMs(tm[1]);
          if (!Number.isFinite(rawMs)) continue;
          const startMs = Math.max(0, Math.round(rawMs - offsetDelta));
          astLines.push({
            text: cleanLineText,
            startMs,
            endMs: startMs + 3000,
            isBackground: false,
            words: null,
          });
        }
      }
    }

    astLines.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < astLines.length; i++) {
      const cur = astLines[i];
      const next = i + 1 < astLines.length ? astLines[i + 1] : null;
      if (next && next.startMs > cur.startMs) {
        if (cur.words && cur.words.length) {
          const lastWord = cur.words[cur.words.length - 1];
          const upper = Math.min(next.startMs, lastWord.startMs + WORD_END_MAX_DURATION_MS);
          lastWord.endMs = lastWord._explicitEnd
            ? Math.max(lastWord.startMs + WORD_MIN_DURATION_MS, Math.min(lastWord.endMs, upper))
            : Math.max(lastWord.startMs + WORD_MIN_DURATION_MS, upper);
          cur.endMs = Math.max(cur.startMs + 200, Math.min(lastWord.endMs, next.startMs));
        } else {
          cur.endMs = Math.max(cur.startMs + 200, Math.min(next.startMs, cur.startMs + 8000));
        }
      } else if (cur.words && cur.words.length) {
        cur.endMs = cur.words[cur.words.length - 1].endMs;
      }
      if (cur.words) {
        for (const w of cur.words) {
          if ("_explicitEnd" in w) delete w._explicitEnd;
        }
      }
    }

    if (astLines.length > 0) {
      const hasWords = astLines.some((l) => Array.isArray(l.words) && l.words.length > 0);
      const plainText = astLines.map((l) => l.text).join("\n");
      return {
        mode: hasWords ? "WORD" : "LINE",
        lines: astLines,
        plainText,
        source: opts.source || "lrc",
        lrcOffsetMs,
        appliedOffset: applyOffset,
      };
    }

    const plainText = plainLines.join("\n").trim();
    if (!plainText) return null;
    return {
      mode: "PLAIN",
      lines: plainText.split(/\r?\n/).filter(Boolean).map((text) => ({
        text,
        startMs: 0,
        endMs: 0,
        isBackground: false,
        words: null,
      })),
      plainText,
      source: opts.source || "plain",
      lrcOffsetMs: 0,
      appliedOffset: true,
    };
  }

  function decodeXmlEntities(str) {
    return String(str || "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'");
  }

  function stripXmlTags(str) {
    return decodeXmlEntities(String(str || "").replace(/<[^>]+>/g, ""));
  }

  /**
   * Parse TTML timed text XML (`<p begin="..." end="...">` + word `<span>` elements + `ttm:role="x-bg"`).
   * Safe dependency-free parser working in both Browser and Node.
   * @param {string} xmlText
   * @param {{ source?: string }} [opts]
   */
  function parseTtmlLyrics(xmlText, opts = {}) {
    const xml = String(xmlText || "").trim();
    if (!xml || !/<p\b/i.test(xml)) return null;

    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    const attrRe = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    const readAttrs = (rawAttrs) => {
      const map = {};
      let m;
      attrRe.lastIndex = 0;
      while ((m = attrRe.exec(rawAttrs))) {
        map[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : (m[3] || "");
      }
      return map;
    };

    const lines = [];
    let pm;
    while ((pm = pRe.exec(xml))) {
      const pAttrs = readAttrs(pm[1] || "");
      const pBody = pm[2] || "";
      const pStartMs = parseTimecodeToMs(pAttrs.begin || "");
      const pEndMs = parseTimecodeToMs(pAttrs.end || "");
      const pBg = String(pAttrs["ttm:role"] || "").toLowerCase() === "x-bg";

      const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>/gi;
      const wordRaw = [];
      let bgTextParts = [];
      let bgStartMs = Infinity;
      let bgEndMs = 0;
      const bgWordsRaw = [];
      let sm;
      let matchedAnySpan = false;

      while ((sm = spanRe.exec(pBody))) {
        matchedAnySpan = true;
        const sAttrs = readAttrs(sm[1] || "");
        const sRole = String(sAttrs["ttm:role"] || "").toLowerCase();
        const sBegin = parseTimecodeToMs(sAttrs.begin || "");
        const sEnd = parseTimecodeToMs(sAttrs.end || "");
        // Preserve trailing whitespace inside or right after </span>
        const afterEndIdx = sm.index + sm[0].length;
        const trailingWsMatch = pBody.slice(afterEndIdx).match(/^(\s+)/);
        const rawInner = stripXmlTags(sm[2] || "");
        const textWithSpace = rawInner + (trailingWsMatch && !/\s$/.test(rawInner) ? " " : "");
        if (!rawInner.trim()) continue;

        if (sRole === "x-bg" && !pBg) {
          bgTextParts.push(textWithSpace);
          if (Number.isFinite(sBegin)) bgStartMs = Math.min(bgStartMs, sBegin);
          if (Number.isFinite(sEnd)) bgEndMs = Math.max(bgEndMs, sEnd);
          if (Number.isFinite(sBegin)) {
            bgWordsRaw.push({ text: textWithSpace.replace(/^\s+/, ""), startMs: sBegin, endMs: Number.isFinite(sEnd) ? sEnd : null });
          }
        } else if (Number.isFinite(sBegin)) {
          wordRaw.push({
            text: textWithSpace.replace(/^\s+/, ""),
            startMs: sBegin,
            endMs: Number.isFinite(sEnd) ? sEnd : null,
          });
        }
      }

      if (wordRaw.length > 0) {
        const words = normalizeWordsWithTrailingSpaces(wordRaw, Number.isFinite(pEndMs) ? pEndMs : undefined);
        const startMs = Number.isFinite(pStartMs) ? pStartMs : words[0].startMs;
        const endMs = Number.isFinite(pEndMs) ? pEndMs : words[words.length - 1].endMs;
        const lineText = words.map((w) => w.text).join("").trim();
        if (lineText) {
          lines.push({
            text: lineText,
            startMs,
            endMs: Math.max(startMs + 100, endMs),
            isBackground: pBg,
            words,
          });
        }
      } else if (!matchedAnySpan || !bgTextParts.length) {
        const plainLine = stripXmlTags(pBody).replace(/\s+/g, " ").trim();
        if (plainLine && Number.isFinite(pStartMs)) {
          lines.push({
            text: plainLine,
            startMs: pStartMs,
            endMs: Number.isFinite(pEndMs) ? Math.max(pStartMs + 200, pEndMs) : pStartMs + 3000,
            isBackground: pBg,
            words: null,
          });
        }
      }

      if (bgTextParts.length > 0) {
        const bgWords = normalizeWordsWithTrailingSpaces(bgWordsRaw);
        const bgText = (bgWords.length ? bgWords.map((w) => w.text).join("") : bgTextParts.join(" ")).trim();
        if (bgText && (Number.isFinite(bgStartMs) || Number.isFinite(pStartMs))) {
          const st = Number.isFinite(bgStartMs) && bgStartMs !== Infinity ? bgStartMs : pStartMs;
          const en = bgEndMs > st ? bgEndMs : (Number.isFinite(pEndMs) ? pEndMs : st + 2000);
          lines.push({
            text: bgText,
            startMs: st,
            endMs: Math.max(st + 100, en),
            isBackground: true,
            words: bgWords.length ? bgWords : null,
          });
        }
      }
    }

    if (!lines.length) return null;
    lines.sort((a, b) => a.startMs - b.startMs);
    const hasWordTiming = lines.some((l) => Array.isArray(l.words) && l.words.length > 0);
    return {
      mode: hasWordTiming ? "WORD" : "LINE",
      lines,
      plainText: lines.map((l) => l.text).join("\n"),
      source: opts.source || "ttml",
      lrcOffsetMs: 0,
      appliedOffset: true,
    };
  }

  /**
   * Convert a server/legacy synced payload ({ synced, lyrics, instrumental, lrcOffsetMs, source })
   * into the unified 4-tier TrackLyrics AST.
   * @param {any} payload
   * @param {string} [sourceName]
   */
  function normalizeAstFromLegacy(payload, sourceName) {
    if (!payload) return null;
    if (payload.instrumental === true || payload.mode === "INSTRUMENTAL") {
      return {
        mode: "INSTRUMENTAL",
        lines: [],
        plainText: "",
        source: String(payload.source || sourceName || "lrclib"),
        lrcOffsetMs: 0,
        appliedOffset: true,
        instrumental: true,
      };
    }

    if (typeof payload.ttml === "string" && payload.ttml.trim()) {
      const parsedTtml = parseTtmlLyrics(payload.ttml, { source: sourceName || "ttml" });
      if (parsedTtml) return parsedTtml;
    }

    const rawSynced = Array.isArray(payload.synced) ? payload.synced : [];
    const nonSynthSynced = !payload._synthesized ? rawSynced : [];

    if (nonSynthSynced.length > 0) {
      const astLines = [];
      for (let i = 0; i < nonSynthSynced.length; i++) {
        const row = nonSynthSynced[i];
        if (!row) continue;
        const startMs = Math.max(0, Math.round((Number(row.t) || 0) * 1000));
        const nextRow = i + 1 < nonSynthSynced.length ? nonSynthSynced[i + 1] : null;
        const nextStartMs = nextRow ? Math.max(startMs + 200, Math.round((Number(nextRow.t) || 0) * 1000)) : null;

        let words = null;
        if (row.exactWords !== false && Array.isArray(row.words) && row.words.length) {
          const rawW = row.words.map((w, wi) => ({
            text: `${w.w || ""}${wi < row.words.length - 1 && row.words[wi + 1] && row.words[wi + 1].spaceBefore !== false ? " " : ""}`,
            startMs: Math.round((Number(w.t) || 0) * 1000),
            endMs: w.end != null ? Math.round(Number(w.end) * 1000) : null,
          }));
          words = normalizeWordsWithTrailingSpaces(rawW, nextStartMs || undefined);
        }

        const text = String(row.text || (words ? words.map((w) => w.text).join("") : "")).trim();
        if (!text) continue;

        const defaultEnd = nextStartMs ? Math.min(nextStartMs, startMs + 8000) : startMs + 3500;
        const endMs = words && words.length ? Math.max(startMs + 100, words[words.length - 1].endMs) : defaultEnd;

        astLines.push({
          text,
          startMs,
          endMs,
          isBackground: Boolean(row.isBackground),
          words,
        });
      }

      if (astLines.length > 0) {
        const hasExactWords = astLines.some((l) => Array.isArray(l.words) && l.words.length > 0);
        return {
          mode: hasExactWords ? "WORD" : "LINE",
          lines: astLines,
          plainText: String(payload.lyrics || astLines.map((l) => l.text).join("\n")).trim(),
          source: String(payload.source || sourceName || (hasExactWords ? "word-synced" : "lrc")),
          lrcOffsetMs: Math.round(Number(payload.lrcOffsetMs) || 0),
          mvIntroOffsetMs: Math.max(0, Math.round(Number(payload.mvIntroOffsetMs) || 0)),
          matchedDurationSec: Math.max(0, Math.round(Number(payload.duration) || 0)),
          artist: typeof payload.artist === "string" ? payload.artist : "",
          appliedOffset: true,
        };
      }
    }

    if (typeof payload.syncedLyrics === "string" && payload.syncedLyrics.trim()) {
      const parsed = parseEnhancedLrc(payload.syncedLyrics, { source: sourceName || "lrc" });
      if (parsed) return parsed;
    }

    const plainText = String(payload.lyrics || payload.plainLyrics || "").trim();
    if (!plainText) return null;
    return {
      mode: "PLAIN",
      lines: plainText.split(/\r?\n/).filter(Boolean).map((text) => ({
        text,
        startMs: 0,
        endMs: 0,
        isBackground: false,
        words: null,
      })),
      plainText,
      source: String(payload.source || sourceName || "plain"),
      lrcOffsetMs: 0,
      appliedOffset: true,
    };
  }

  /**
   * Convert TrackLyrics AST back into Muchi's existing `state.lyrics` compatible synced/lyrics shape
   * so existing `.ly-word` / export `.lrc` / offline IDB storage works identically.
   * @param {any} ast
   */
  function astToLegacySyncedRows(ast) {
    if (!ast || ast.mode === "INSTRUMENTAL" || ast.mode === "PLAIN" || !Array.isArray(ast.lines)) {
      return [];
    }
    const shiftMs = ast.appliedOffset === false ? (Number(ast.lrcOffsetMs) || 0) : 0;
    return ast.lines.map((line) => {
      const startSec = Number((Math.max(0, line.startMs - shiftMs) / 1000).toFixed(2));
      const row = {
        t: startSec,
        end: Number((Math.max(line.startMs, line.endMs - shiftMs) / 1000).toFixed(3)),
        text: line.text,
        ...(line.isBackground ? { isBackground: true } : {}),
      };
      if (Array.isArray(line.words) && line.words.length) {
        row.exactWords = true;
        row.words = line.words.map((w, wi) => ({
          w: String(w.text || "").trim(),
          t: Number((Math.max(0, w.startMs - shiftMs) / 1000).toFixed(3)),
          end: Number((Math.max(w.startMs, w.endMs - shiftMs) / 1000).toFixed(3)),
          spaceBefore: wi > 0 && /\s$/.test(String(line.words[wi - 1].text || "")),
        })).filter((w) => w.w.length > 0);
      }
      return row;
    });
  }

  const api = {
    WORD_END_MAX_DURATION_MS,
    parseTimecodeToMs,
    normalizeWordsWithTrailingSpaces,
    parseEnhancedLrc,
    parseTtmlLyrics,
    normalizeAstFromLegacy,
    astToLegacySyncedRows,
  };

  root.MuchiLyricsParsers = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
