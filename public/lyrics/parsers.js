// @ts-check
(function (root) {
  "use strict";

  const WORD_END_MAX_DURATION_MS = 3500;
  const WORD_MIN_DURATION_MS = 40;

  /**
   * Parse LRC/ELRC/TTML time string (mm:ss.xx, hh:mm:ss.xxx, or seconds float) into milliseconds.
   * @param {string} raw
   * @returns {number}
   */
  function parseTimecodeToMs(raw) {
    const s = String(raw || "").trim();
    if (!s) return NaN;
    if (/^\d+(?:\.\d+)?s?$/i.test(s)) {
      const n = Number(s.replace(/s$/i, ""));
      return Number.isFinite(n) ? Math.max(0, Math.round(n * 1000)) : NaN;
    }
    const msMatch = s.match(/^(\d+(?:\.\d+)?)ms$/i);
    if (msMatch) {
      return Math.max(0, Math.round(Number(msMatch[1])));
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
        timingTier: hasWords ? "WORD" : "LINE",
        exactWords: hasWords,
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
      timingTier: "PLAIN",
      exactWords: false,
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
      .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
      })
      .replace(/&#(\d+);/g, (_m, dec) => {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
      })
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'");
  }

  function parseXmlAttrs(rawAttrs) {
    /** @type {Record<string, string>} */
    const map = {};
    const attrRe = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = attrRe.exec(rawAttrs || ""))) {
      map[m[1].toLowerCase()] = decodeXmlEntities(m[2] !== undefined ? m[2] : (m[3] || ""));
    }
    return map;
  }

  /**
   * Balanced depth-tracking XML tokenizer that safely parses nested <span> elements
   * (including Apple Music / lrc.red / Unison `<span ttm:role="x-bg"><span begin="...">...</span></span>`)
   * with zero DOMParser dependency (works in Browser, WebView, Electron, Node, Cloudflare Worker).
   * @param {string} xmlFragment
   */
  function parseXmlNodes(xmlFragment) {
    const src = String(xmlFragment || "");
    const rootNode = { tag: "#root", attrs: /** @type {Record<string, string>} */ ({}), children: /** @type {any[]} */ ([]) };
    const stack = [rootNode];
    const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([a-zA-Z_][\w:.-]*)\s*>|<([a-zA-Z_][\w:.-]*)([^>]*?)(\/?)>/g;
    let lastIndex = 0;
    let m;

    while ((m = tokenRe.exec(src))) {
      if (m.index > lastIndex) {
        const txt = decodeXmlEntities(src.slice(lastIndex, m.index));
        if (txt) stack[stack.length - 1].children.push({ type: "text", text: txt });
      }
      lastIndex = tokenRe.lastIndex;

      if (m[0].startsWith("<!--")) {
        continue;
      }
      if (m[1] !== undefined) {
        stack[stack.length - 1].children.push({ type: "text", text: m[1] });
        continue;
      }
      if (m[2]) {
        // Closing tag
        const closeName = m[2].toLowerCase();
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tag === closeName) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      if (m[3]) {
        const tag = m[3].toLowerCase();
        const attrs = parseXmlAttrs(m[4] || "");
        const selfClose = m[5] === "/";
        const el = { type: "el", tag, attrs, children: [] };
        stack[stack.length - 1].children.push(el);
        if (!selfClose && tag !== "br") {
          stack.push(el);
        }
      }
    }

    if (lastIndex < src.length) {
      const tail = decodeXmlEntities(src.slice(lastIndex));
      if (tail) stack[stack.length - 1].children.push({ type: "text", text: tail });
    }
    return rootNode;
  }

  function collectNodeText(node) {
    if (!node) return "";
    if (node.type === "text") return node.text;
    if (!Array.isArray(node.children)) return "";
    return node.children.map(collectNodeText).join("");
  }

  /**
   * Walk a `<p>` element's children collecting main vocal words and nested `<span ttm:role="x-bg">` words
   * while preserving exact inter-span whitespace (`hasTrailingSpace`) so words never glue together.
   */
  function extractTtmlParagraph(pNode) {
    const pAttrs = pNode.attrs || {};
    const pStartMs = parseTimecodeToMs(pAttrs.begin || "");
    const pEndMs = parseTimecodeToMs(pAttrs.end || "");
    const pRole = String(pAttrs["ttm:role"] || "").toLowerCase();
    const pBg = pRole === "x-bg";
    const pAgent = String(pAttrs["ttm:agent"] || "").trim();

    /** @type {Array<{ text: string, startMs: number, endMs: number | null }>} */
    const mainWords = [];
    /** @type {Array<{ text: string, startMs: number, endMs: number | null }>} */
    const bgWords = [];
    const bgPlainParts = [];
    let bgStartMs = Infinity;
    let bgEndMs = 0;

    const appendTrailingSpace = (arr) => {
      if (arr.length > 0 && !/\s$/.test(arr[arr.length - 1].text)) {
        arr[arr.length - 1].text += " ";
      }
    };

    const walk = (children, inBg, parentBegin, parentEnd) => {
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (!ch) continue;
        if (ch.type === "text") {
          const target = inBg ? bgWords : mainWords;
          if (!ch.text.trim()) {
            if (ch.text.length > 0) appendTrailingSpace(target);
            continue;
          }
          // Non-span literal text inside a timed span or x-bg container
          if (inBg) {
            bgPlainParts.push(ch.text);
          }
          if (Number.isFinite(parentBegin) && !inBg) {
            const clean = ch.text.replace(/^\s+/, "");
            if (clean) target.push({ text: clean, startMs: parentBegin, endMs: Number.isFinite(parentEnd) ? parentEnd : null });
          } else if (Number.isFinite(parentBegin) && inBg) {
            const clean = ch.text.replace(/^\s+/, "");
            if (clean) target.push({ text: clean, startMs: parentBegin, endMs: Number.isFinite(parentEnd) ? parentEnd : null });
          }
          continue;
        }
        if (ch.type !== "el") continue;
        if (ch.tag === "br") {
          appendTrailingSpace(inBg ? bgWords : mainWords);
          continue;
        }
        if (ch.tag !== "span") {
          walk(ch.children || [], inBg, parentBegin, parentEnd);
          continue;
        }

        const sAttrs = ch.attrs || {};
        const sRole = String(sAttrs["ttm:role"] || "").toLowerCase();
        // Skip Apple Music inline translations / romanizations so they never contaminate sung lines
        if (sRole === "x-translation" || sRole === "x-roman") continue;

        const isThisBg = inBg || sRole === "x-bg";
        const sBegin = parseTimecodeToMs(sAttrs.begin || "");
        const sEnd = parseTimecodeToMs(sAttrs.end || "");
        const effBegin = Number.isFinite(sBegin) ? sBegin : parentBegin;
        const effEnd = Number.isFinite(sEnd) ? sEnd : parentEnd;

        if (isThisBg && !pBg) {
          if (Number.isFinite(sBegin)) bgStartMs = Math.min(bgStartMs, sBegin);
          if (Number.isFinite(sEnd)) bgEndMs = Math.max(bgEndMs, sEnd);
        }

        const hasNestedSpan = Array.isArray(ch.children) && ch.children.some((sub) => sub && sub.type === "el" && sub.tag === "span");
        if (hasNestedSpan) {
          walk(ch.children || [], isThisBg, effBegin, effEnd);
          // Preserve whitespace right after a wrapper span
          const next = children[i + 1];
          if (next && next.type === "text" && /^\s/.test(next.text)) {
            appendTrailingSpace(isThisBg && !pBg ? bgWords : mainWords);
          }
          continue;
        }

        const rawTxt = collectNodeText(ch);
        if (!rawTxt.trim()) {
          if (rawTxt.length > 0) appendTrailingSpace(isThisBg && !pBg ? bgWords : mainWords);
          continue;
        }

        const targetArr = isThisBg && !pBg ? bgWords : mainWords;
        const nextSibling = children[i + 1];
        const nextHasLeadingWs = nextSibling && nextSibling.type === "text" && /^\s/.test(nextSibling.text);
        const leadingWs = /^\s/.test(rawTxt);
        if (leadingWs) appendTrailingSpace(targetArr);

        const trailingWs = /\s$/.test(rawTxt) || nextHasLeadingWs;
        const wordTxt = rawTxt.replace(/^\s+/, "").replace(/\s+$/, "") + (trailingWs ? " " : "");

        if (isThisBg && !pBg) {
          bgPlainParts.push(rawTxt);
        }
        if (Number.isFinite(effBegin)) {
          targetArr.push({
            text: wordTxt,
            startMs: effBegin,
            endMs: Number.isFinite(effEnd) ? effEnd : null,
          });
        }
      }
    };

    walk(pNode.children || [], pBg, NaN, NaN);

    const outLines = [];
    if (mainWords.length > 0) {
      mainWords[mainWords.length - 1].text = mainWords[mainWords.length - 1].text.replace(/\s+$/, "");
      const words = normalizeWordsWithTrailingSpaces(mainWords, Number.isFinite(pEndMs) ? pEndMs : undefined);
      const startMs = Number.isFinite(pStartMs) ? pStartMs : words[0].startMs;
      const endMs = Number.isFinite(pEndMs) ? pEndMs : words[words.length - 1].endMs;
      const lineText = words.map((w) => w.text).join("").trim();
      if (lineText) {
        outLines.push({
          text: lineText,
          startMs,
          endMs: Math.max(startMs + 100, endMs),
          isBackground: pBg,
          ...(pAgent ? { agent: pAgent } : {}),
          words,
        });
      }
    } else if (!bgWords.length && !bgPlainParts.length) {
      const plainLine = collectNodeText(pNode).replace(/\s+/g, " ").trim();
      if (plainLine && Number.isFinite(pStartMs)) {
        outLines.push({
          text: plainLine,
          startMs: pStartMs,
          endMs: Number.isFinite(pEndMs) ? Math.max(pStartMs + 200, pEndMs) : pStartMs + 3000,
          isBackground: pBg,
          ...(pAgent ? { agent: pAgent } : {}),
          words: null,
        });
      }
    }

    if (bgWords.length > 0 || bgPlainParts.length > 0) {
      if (bgWords.length) {
        bgWords[bgWords.length - 1].text = bgWords[bgWords.length - 1].text.replace(/\s+$/, "");
      }
      const bWords = bgWords.length ? normalizeWordsWithTrailingSpaces(bgWords) : [];
      const bgText = (bWords.length ? bWords.map((w) => w.text).join("") : bgPlainParts.join(" ")).replace(/\s+/g, " ").trim();
      const st = Number.isFinite(bgStartMs) && bgStartMs !== Infinity
        ? bgStartMs
        : (bWords.length ? bWords[0].startMs : pStartMs);
      const en = bgEndMs > st
        ? bgEndMs
        : (bWords.length ? bWords[bWords.length - 1].endMs : (Number.isFinite(pEndMs) ? pEndMs : st + 2000));
      if (bgText && Number.isFinite(st)) {
        outLines.push({
          text: bgText,
          startMs: st,
          endMs: Math.max(st + 100, en),
          isBackground: true,
          ...(pAgent ? { agent: pAgent } : {}),
          words: bWords.length ? bWords : null,
        });
      }
    }

    return outLines;
  }

  /**
   * Parse TTML timed text XML (`<p begin="..." end="...">` + nested word `<span>` + `ttm:role="x-bg"` + `ttm:agent`).
   * Safe dependency-free balanced XML parser working in Browser, Node, Electron, and Cloudflare Workers.
   * @param {string} xmlText
   * @param {{ source?: string }} [opts]
   */
  function parseTtmlLyrics(xmlText, opts = {}) {
    const xml = String(xmlText || "").trim();
    if (!xml || !/<p\b/i.test(xml)) return null;

    const doc = parseXmlNodes(xml);
    let timingAttr = "";
    let lang = "";
    let durSec = 0;
    const pNodes = [];

    const scan = (node) => {
      if (!node || node.type !== "el" && node.tag !== "#root") return;
      if (node.tag === "tt") {
        timingAttr = String(node.attrs["itunes:timing"] || node.attrs["lrc:timing"] || node.attrs["composer:timing"] || "").trim();
        lang = String(node.attrs["xml:lang"] || node.attrs.lang || "").trim();
      } else if (node.tag === "body" && node.attrs.dur) {
        const ms = parseTimecodeToMs(node.attrs.dur);
        if (Number.isFinite(ms) && ms > 0) durSec = Math.round(ms / 1000);
      } else if (node.tag === "p") {
        pNodes.push(node);
        return;
      }
      for (const ch of node.children || []) {
        if (ch && ch.type === "el") scan(ch);
      }
    };
    scan(doc);

    const lines = [];
    for (const pNode of pNodes) {
      const extracted = extractTtmlParagraph(pNode);
      for (const l of extracted) lines.push(l);
    }

    if (!lines.length) return null;
    lines.sort((a, b) => a.startMs - b.startMs || (a.isBackground === b.isBackground ? 0 : (a.isBackground ? 1 : -1)));

    const hasWordTiming = lines.some((l) => Array.isArray(l.words) && l.words.length > 0);
    // Distinguish genuine SYLLABLE vs WORD when TTML explicitly advertises it
    const isSyllable = hasWordTiming && /^syllable$/i.test(timingAttr);
    return {
      mode: hasWordTiming ? "WORD" : "LINE",
      timingTier: hasWordTiming ? (isSyllable ? "SYLLABLE" : "WORD") : "LINE",
      exactWords: hasWordTiming,
      lines,
      plainText: lines.map((l) => l.text).join("\n"),
      source: opts.source || "ttml",
      language: lang,
      matchedDurationSec: durSec,
      lrcOffsetMs: 0,
      appliedOffset: true,
    };
  }

  function unquoteYamlScalar(raw) {
    const s = String(raw || "").trim();
    if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
      return s.slice(1, -1).replace(/''/g, "'");
    }
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    return s;
  }

  /**
   * Dependency-free parser for LRCLIB `Lyricsfile` 1.0 YAML (`version: '1.0'`, `metadata:`, `lines:`, `words:`).
   * Verified against live `GET https://lrclib.net/api/get/{id}` responses.
   * @param {string} yamlText
   * @param {{ source?: string }} [opts]
   */
  function parseLyricsfileYaml(yamlText, opts = {}) {
    const raw = String(yamlText || "").replace(/\r\n/g, "\n").trim();
    if (!raw || !/\blines\s*:/m.test(raw)) return null;

    const linesArr = raw.split("\n");
    let section = "";
    let durationMs = 0;
    let language = "";
    let artist = "";
    let instrumental = false;
    const astLines = [];
    let curLine = null;
    let curWord = null;
    let inWords = false;

    const flushWord = () => {
      if (curWord && curLine && typeof curWord.text === "string" && Number.isFinite(curWord.startMs)) {
        curLine.rawWords.push(curWord);
      }
      curWord = null;
    };
    const flushLine = () => {
      flushWord();
      if (curLine && curLine.text && Number.isFinite(curLine.startMs)) {
        const words = curLine.rawWords.length
          ? normalizeWordsWithTrailingSpaces(curLine.rawWords, Number.isFinite(curLine.endMs) ? curLine.endMs : undefined)
          : null;
        astLines.push({
          text: String(curLine.text).trim(),
          startMs: Math.max(0, Math.round(curLine.startMs)),
          endMs: Number.isFinite(curLine.endMs)
            ? Math.max(Math.round(curLine.startMs) + 100, Math.round(curLine.endMs))
            : (words && words.length ? words[words.length - 1].endMs : Math.round(curLine.startMs) + 3000),
          isBackground: false,
          words: words && words.length ? words : null,
        });
      }
      curLine = null;
      inWords = false;
    };

    for (const line of linesArr) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const indent = line.search(/\S/);
      const trimmed = line.trim();

      if (indent === 0 && !trimmed.startsWith("-")) {
        if (/^metadata\s*:/i.test(trimmed)) { flushLine(); section = "metadata"; continue; }
        if (/^lines\s*:/i.test(trimmed)) { flushLine(); section = "lines"; continue; }
        if (/^plain\s*:/i.test(trimmed)) { flushLine(); section = "plain"; continue; }
        section = "";
        continue;
      }

      if (section === "metadata") {
        const kv = trimmed.match(/^([a-z_]+)\s*:\s*(.*)$/i);
        if (!kv) continue;
        const k = kv[1].toLowerCase();
        const v = unquoteYamlScalar(kv[2]);
        if (k === "duration_ms" && Number.isFinite(Number(v))) durationMs = Math.round(Number(v));
        else if (k === "language") language = v;
        else if (k === "artist") artist = v;
        else if (k === "instrumental") instrumental = v.toLowerCase() === "true";
        continue;
      }

      if (section === "lines") {
        // New line entry: `- text: ...` at base indent (0..1)
        const newLineMatch = line.match(/^(?: {0,1})- text\s*:\s*(.*)$/);
        if (newLineMatch) {
          flushLine();
          curLine = { text: unquoteYamlScalar(newLineMatch[1]), startMs: NaN, endMs: NaN, rawWords: [] };
          continue;
        }
        // New word entry inside `words:`: `  - text: ...`
        const newWordMatch = inWords && line.match(/^ {2,}- text\s*:\s*(.*)$/);
        if (newWordMatch) {
          flushWord();
          curWord = { text: unquoteYamlScalar(newWordMatch[1]), startMs: NaN, endMs: null };
          continue;
        }
        if (/^words\s*:\s*$/i.test(trimmed) && curLine) {
          inWords = true;
          continue;
        }
        const kv = trimmed.match(/^([a-z_]+)\s*:\s*(.*)$/i);
        if (!kv) continue;
        const k = kv[1].toLowerCase();
        const v = unquoteYamlScalar(kv[2]);
        if (inWords && curWord) {
          if (k === "start_ms" && Number.isFinite(Number(v))) curWord.startMs = Number(v);
          else if (k === "end_ms" && Number.isFinite(Number(v))) curWord.endMs = Number(v);
          else if (k === "text") curWord.text = v;
        } else if (curLine) {
          if (k === "start_ms" && Number.isFinite(Number(v))) curLine.startMs = Number(v);
          else if (k === "end_ms" && Number.isFinite(Number(v))) curLine.endMs = Number(v);
          else if (k === "text") curLine.text = v;
        }
      }
    }
    flushLine();

    if (instrumental) {
      return {
        mode: "INSTRUMENTAL",
        timingTier: "INSTRUMENTAL",
        exactWords: false,
        lines: [],
        plainText: "",
        source: opts.source || "lrclib",
        language,
        artist,
        matchedDurationSec: durationMs > 0 ? Math.round(durationMs / 1000) : 0,
        lrcOffsetMs: 0,
        appliedOffset: true,
        instrumental: true,
      };
    }

    if (!astLines.length) return null;
    astLines.sort((a, b) => a.startMs - b.startMs);
    const hasWords = astLines.some((l) => Array.isArray(l.words) && l.words.length > 0);
    return {
      mode: hasWords ? "WORD" : "LINE",
      timingTier: hasWords ? "WORD" : "LINE",
      exactWords: hasWords,
      lines: astLines,
      plainText: astLines.map((l) => l.text).join("\n"),
      source: opts.source || "lrclib",
      language,
      artist,
      matchedDurationSec: durationMs > 0 ? Math.round(durationMs / 1000) : 0,
      lrcOffsetMs: 0,
      appliedOffset: true,
    };
  }

  /**
   * Convert a server/legacy synced payload ({ synced, lyrics, instrumental, lrcOffsetMs, source })
   * into the unified TrackLyrics AST.
   * @param {any} payload
   * @param {string} [sourceName]
   */
  function normalizeAstFromLegacy(payload, sourceName) {
    if (!payload) return null;
    if (payload.instrumental === true || payload.mode === "INSTRUMENTAL") {
      return {
        mode: "INSTRUMENTAL",
        timingTier: "INSTRUMENTAL",
        exactWords: false,
        lines: [],
        plainText: "",
        source: String(payload.source || sourceName || "lrclib"),
        sourceUrl: String(payload.sourceUrl || ""),
        submitterName: String(payload.submitterName || ""),
        submitterUrl: String(payload.submitterUrl || ""),
        lrcOffsetMs: 0,
        appliedOffset: true,
        instrumental: true,
      };
    }

    if (typeof payload.ttml === "string" && payload.ttml.trim()) {
      const parsedTtml = parseTtmlLyrics(payload.ttml, { source: payload.source || sourceName || "ttml" });
      if (parsedTtml) {
        if (payload.sourceUrl) parsedTtml.sourceUrl = String(payload.sourceUrl);
        if (payload.submitterName) parsedTtml.submitterName = String(payload.submitterName);
        if (payload.submitterUrl) parsedTtml.submitterUrl = String(payload.submitterUrl);
        return parsedTtml;
      }
    }

    if (typeof payload.lyricsfile === "string" && payload.lyricsfile.trim()) {
      const parsedYaml = parseLyricsfileYaml(payload.lyricsfile, { source: payload.source || sourceName || "lrclib" });
      if (parsedYaml) return parsedYaml;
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
          ...(row.agent ? { agent: String(row.agent) } : {}),
          words,
        });
      }

      if (astLines.length > 0) {
        const hasExactWords = astLines.some((l) => Array.isArray(l.words) && l.words.length > 0);
        return {
          mode: hasExactWords ? "WORD" : "LINE",
          timingTier: payload.timingTier || (hasExactWords ? "WORD" : "LINE"),
          exactWords: hasExactWords,
          lines: astLines,
          plainText: String(payload.lyrics || astLines.map((l) => l.text).join("\n")).trim(),
          source: String(payload.source || sourceName || (hasExactWords ? "word-synced" : "lrc")),
          sourceUrl: String(payload.sourceUrl || ""),
          submitterName: String(payload.submitterName || ""),
          submitterUrl: String(payload.submitterUrl || ""),
          isrc: String(payload.isrc || ""),
          lrcOffsetMs: Math.round(Number(payload.lrcOffsetMs) || 0),
          mvIntroOffsetMs: Math.max(0, Math.round(Number(payload.mvIntroOffsetMs) || 0)),
          matchedDurationSec: Math.max(0, Math.round(Number(payload.duration) || 0)),
          artist: typeof payload.artist === "string" ? payload.artist : "",
          appliedOffset: true,
        };
      }
    }

    if (typeof payload.syncedLyrics === "string" && payload.syncedLyrics.trim()) {
      const parsed = parseEnhancedLrc(payload.syncedLyrics, { source: payload.source || sourceName || "lrc" });
      if (parsed) return parsed;
    }

    const plainText = String(payload.lyrics || payload.plainLyrics || "").trim();
    if (!plainText) return null;
    return {
      mode: "PLAIN",
      timingTier: "PLAIN",
      exactWords: false,
      lines: plainText.split(/\r?\n/).filter(Boolean).map((text) => ({
        text,
        startMs: 0,
        endMs: 0,
        isBackground: false,
        words: null,
      })),
      plainText,
      source: String(payload.source || sourceName || "plain"),
      sourceUrl: String(payload.sourceUrl || ""),
      submitterName: String(payload.submitterName || ""),
      submitterUrl: String(payload.submitterUrl || ""),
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
        ...(line.agent ? { agent: line.agent } : {}),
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
    parseLyricsfileYaml,
    normalizeAstFromLegacy,
    astToLegacySyncedRows,
  };

  root.MuchiLyricsParsers = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
