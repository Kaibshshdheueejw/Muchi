// MUCHI — URL proxy endpoints: /api/stream, /api/img, /api/audius/file,
// /api/audius/stream. Ported from server.js (pipeUrl 1100–1143, img
// 2015–2057, audius 1995–2015).
//
// /api/stream + /api/audius/file: pure pass-through. The Worker returns the
// upstream Response directly so the edge streams the body with ~zero JS CPU
// (free plan 10 ms CPU survives hours-long radio). Redirects are followed
// upstream; Range is forwarded and a 206 upstream stays 206 (the Node server
// ignored Range — no current MUCHI client sends one, behavior is identical).
//
// /api/img: buffered like server.js (10 s abort, 8 MB cap → 413, public
// cache 86400) with an early Content-Length guard added.

import { json, corsHeaders, cached, hasCached, invalidateCached, tidyTitle, tidyArtist, normalizeIsrc } from "./util.js";
import { assertPublicUrl, fetchPublic } from "./ssrf.js";
import { APP_NAME, APP_VERSION } from "./config.js";
import { audiusStreamUrl, youtubeAudioStream, youtubeAudioStreamDirect, losslessStreamByIsrcOrQuery, normalizeQualityTier, searchYouTube, audiusSearch } from "./providers.js";

const PROXY_ACCEPT = "audio/*,*/*";

const dlResolvedCache = new Map();
const DL_RESOLVED_TTL = 20 * 60 * 1000;

function getDlResolved(key) {
  if (!key) return null;
  const hit = dlResolvedCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= DL_RESOLVED_TTL) {
    dlResolvedCache.delete(key);
    return null;
  }
  return hit;
}

const EXPOSE_HEADERS = "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, X-Muchi-Source, X-Muchi-Quality, X-Muchi-Lossless, X-Muchi-Codec, X-Muchi-Bitrate";
const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const AUDIUS_MISMATCH_TERMS = [
  "remix",
  "cover",
  "slowed",
  "reverb",
  "sped up",
  "nightcore",
  "karaoke",
  "instrumental",
  "mashup",
  "live",
  "edit",
  "bootleg",
];

function putDlResolved(key, src, mime, meta = null) {
  if (!key || !src) return;
  if (dlResolvedCache.size > 300) {
    const oldest = dlResolvedCache.keys().next().value;
    if (oldest !== undefined) dlResolvedCache.delete(oldest);
  }
  dlResolvedCache.set(key, {
    src,
    mime: mime || "audio/mp4",
    meta: meta || null,
    at: Date.now(),
  });
}

function invalidateDlResolved(key) {
  if (key) dlResolvedCache.delete(key);
}

export function sanitizeForFilename(name) {
  let clean = String(name || "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/g, "");
  if (!clean) clean = "download";
  if (WIN_RESERVED_NAME_RE.test(clean)) clean = `_${clean}`;
  return clean.slice(0, 120).replace(/[.\s]+$/g, "") || "download";
}

export function extFor(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("flac")) return "flac";
  if (m.includes("wav") || m.includes("wave")) return "wav";
  if (m.includes("alac")) return "m4a";
  if (m.includes("opus")) return "opus";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("webm")) return "webm";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "m4a";
}

function codecForMime(mime, fallbackCodec = "") {
  if (fallbackCodec) return String(fallbackCodec).toLowerCase();
  const m = String(mime || "").toLowerCase();
  if (m.includes("flac")) return "flac";
  if (m.includes("alac")) return "alac";
  if (m.includes("wav") || m.includes("wave")) return "pcm";
  if (m.includes("opus")) return "opus";
  if (m.includes("vorbis")) return "vorbis";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("webm")) return "opus";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("mp4") || m.includes("aac") || m.includes("m4a")) return "aac";
  return "";
}

function normMatchText(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeSignificant(str, dropStop = true) {
  const tokens = normMatchText(str).split(" ").filter(Boolean);
  if (!dropStop) return tokens;
  const filtered = tokens.filter((w) => w.length > 1 && !/^(the|and|for|with|from|feat|ft)$/.test(w));
  return filtered.length ? filtered : tokens;
}

function hasMismatchTerm(text, term) {
  if (term === "sped up") return /\bsped\s*up\b/i.test(text);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(text);
}

export function matchesAudiusFallback(cand, want = {}) {
  if (!cand) return false;
  const rawCandTitle = String(cand.title || "").trim();
  const rawCandArtist = String(cand.artist || "").trim();
  const audDur = Number(cand.duration || 0);
  const wantTitle = String(want.title || want.query || "").trim();
  const wantArtist = String(want.artist || "").trim();
  const wantDur = Number(want.duration || 0);

  if (!rawCandTitle) return false;
  if (audDur > 0 && audDur < 60 && !(wantDur > 0 && wantDur < 75)) return false;

  // Reject remix/cover/slowed/live/edit/etc. unless requested title itself includes that term.
  const wantTitleNorm = wantTitle.toLowerCase();
  for (const term of AUDIUS_MISMATCH_TERMS) {
    if (hasMismatchTerm(rawCandTitle, term) && !hasMismatchTerm(wantTitleNorm, term)) {
      return false;
    }
  }

  // Enforce duration tolerance when target duration is known.
  if (wantDur > 0 && audDur > 0) {
    const tol = Math.max(12, Math.round(wantDur * 0.12));
    if (Math.abs(audDur - wantDur) > tol) return false;
  }

  // Strict title token match
  const wantTitleCore = tidyTitle(wantTitle);
  const candTitleCore = tidyTitle(rawCandTitle);
  const wantTitleTokens = tokenizeSignificant(wantTitleCore || wantTitle);
  const candTitleTokenSet = new Set(tokenizeSignificant(candTitleCore || rawCandTitle, false));
  if (wantTitleTokens.length > 0) {
    let titleHits = 0;
    for (const tok of wantTitleTokens) {
      if (candTitleTokenSet.has(tok)) titleHits++;
    }
    const minHits = wantTitleTokens.length <= 2
      ? wantTitleTokens.length
      : Math.ceil(wantTitleTokens.length * 0.7);
    if (titleHits < minHits) return false;
  }

  // Strict artist token match against candidate artist field ONLY (never candidate title).
  const strippedWantArtist = tidyArtist(wantArtist);
  const primaryWantArtist = String(strippedWantArtist || wantArtist || "")
    .split(/[,&/]|(?:\b(?:feat|ft|with|x)\b)/i)[0]
    .trim();
  const wantArtistNorm = normMatchText(primaryWantArtist || strippedWantArtist || wantArtist);
  if (wantArtistNorm) {
    const candArtistNorm = normMatchText(rawCandArtist);
    if (!candArtistNorm) return false;
    const wantArtistTokens = tokenizeSignificant(primaryWantArtist || wantArtist);
    const candArtistTokens = new Set(tokenizeSignificant(rawCandArtist, false));
    const exactOrSub =
      candArtistNorm === wantArtistNorm ||
      candArtistNorm.includes(wantArtistNorm) ||
      wantArtistNorm.includes(candArtistNorm);
    const tokenHits = wantArtistTokens.filter((t) => candArtistTokens.has(t)).length;
    const tokenOk = wantArtistTokens.length > 0 && tokenHits === wantArtistTokens.length;
    if (!exactOrSub && !tokenOk) return false;
  }

  return true;
}

async function pipeUrl(request, src, accept, overrideMime) {
  try {
    await assertPublicUrl(src);
  } catch (e) {
    return json(400, { error: e.message || "bad url" });
  }

  const isYt = /googlevideo\.com|youtube\.com/i.test(src);
  const isDeezerCdn = /dzcdn\.net|deezer\.com/i.test(src);
  const isAppleCdn = /mzstatic\.com|apple\.com|itunes\.com/i.test(src);
  const isAudius = /audius|cidstream|open-audio-validator/i.test(src) || overrideMime === "audio/mpeg" || isDeezerCdn;
  const isRadio = /radio/i.test(src) || request.headers.get("icy-metadata") === "1";

  const isLosslessCdn = /\.(?:flac|wav|aiff|alac)(?:\?|$)/i.test(src) || /tidal|dabmusic|dab\.yeet|squid\.wtf|spotisaver|kinoplus|hifi|qobuz|monochrome/i.test(src);

  const headers = {
    Accept: accept || "*/*",
  };

  if (isYt) {
    if (/c=ANDROID_VR/i.test(src)) {
      headers["User-Agent"] = /cver=1\.61/i.test(src)
        ? "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
        : "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
    } else if (/c=ANDROID_TESTSUITE/i.test(src)) {
      headers["User-Agent"] = "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip";
    } else if (/c=TVHTML5/i.test(src)) {
      headers["User-Agent"] = "Mozilla/5.0 (PlayStation; PlayStation 4/11.50) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15";
      headers.Origin = "https://www.youtube.com";
      headers.Referer = "https://www.youtube.com/";
    } else if (/c=ANDROID/i.test(src)) {
      headers["User-Agent"] = "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip";
    } else if (/c=IOS/i.test(src)) {
      headers["User-Agent"] = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)";
    } else {
      const clientUa = request && request.headers && request.headers.get("user-agent");
      headers["User-Agent"] = (clientUa && !clientUa.includes("Cloudflare-Workers") && !clientUa.includes("node-fetch"))
        ? clientUa
        : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
      headers.Origin = "https://www.youtube.com";
      headers.Referer = "https://www.youtube.com/";
    }
  } else if (isDeezerCdn || isAppleCdn || isLosslessCdn) {
    headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    if (isDeezerCdn) headers.Referer = "https://www.deezer.com/";
  } else {
    headers["User-Agent"] = `${APP_NAME}/${APP_VERSION}`;
    if (isRadio) headers["Icy-MetaData"] = "1";
  }

  const range = request.headers.get("range");
  if (range) {
    headers.Range = range;
  } else if (isYt) {
    // Googlevideo videoplayback streams require a byte range
    headers.Range = "bytes=0-";
  }

  // Connect + headers timeout ONLY. The body stream itself is
  // unbounded — long-lived radio must survive for hours.
  // IMPORTANT (workerd-verified): the fetch AbortSignal cancels the response
  // BODY stream too once it fires, so the timer must be cleared as soon as
  // headers arrive (fetch() resolves at headers, before any body reads).
  const ctrl = new AbortController();
  const connectTimeoutMs = isRadio ? 30000 : (isLosslessCdn ? 4500 : 10000);
  const connectTimer = setTimeout(() => ctrl.abort(), connectTimeoutMs);
  let r;
  try {
    r = await fetchPublic(src, {
      headers,
      signal: ctrl.signal,
    });
  } catch {
    return json(502, { error: "stream failed" });
  }
  clearTimeout(connectTimer);

  // If Googlevideo returns 403, retry with standard browser User-Agent AND explicit Referer/Origin
  if (isYt && r.status === 403) {
    try {
      const retryHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        Origin: "https://www.youtube.com",
        Referer: "https://www.youtube.com/",
        Accept: accept || "*/*",
        Range: headers.Range || "bytes=0-",
      };
      const r2 = await fetchPublic(src, {
        headers: retryHeaders,
        });
      if (r2.ok && r2.body) {
        r = r2;
      } else if (r2.status === 403) {
        // Fallback retry without Referer (certain Android/GoogleVideo edge nodes reject browser Referer)
        const r3 = await fetchPublic(src, {
          headers: {
            "User-Agent": headers["User-Agent"] || retryHeaders["User-Agent"],
            Accept: accept || "*/*",
            Range: headers.Range || "bytes=0-",
          },
            });
        if (r3.ok && r3.body) r = r3;
      }
    } catch {}
  }

  // Googlevideo IOS/ANDROID streams reject open-ended "Range: bytes=0-" with HTTP 403
  // but accept bounded <= 960 KB Range chunks ("Range: bytes=0-983039"). When a full-file
  // or open-ended initial Range: bytes=0- request hits 403, stream the file in 960 KB chunks.
  const isOpenEndedZeroRange = !range || /^bytes=0-\s*$/i.test(String(range).trim());
  if (isYt && isOpenEndedZeroRange && (!r || r.status === 403)) {
    try {
      const CHUNK_SIZE = 983040; // 960 KB (< 1 MB Googlevideo IOS/ANDROID chunk ceiling)
      let clen = 0;
      try {
        clen = Number(new URL(src).searchParams.get("clen")) || 0;
      } catch {}
      const firstEnd = clen > 0 ? Math.min(CHUNK_SIZE - 1, clen - 1) : CHUNK_SIZE - 1;
      const chunkHeaders = {
        "User-Agent": headers["User-Agent"],
        Accept: accept || "*/*",
        Range: `bytes=0-${firstEnd}`,
      };
      const rFirst = await fetchPublic(src, { headers: chunkHeaders });
      if ((rFirst.status === 206 || rFirst.status === 200) && rFirst.body) {
        let totalBytes = clen;
        const cr = rFirst.headers.get("content-range") || "";
        const mTotal = cr.match(/\/(\d+)/);
        if (mTotal && Number(mTotal[1]) > 0) totalBytes = Number(mTotal[1]);
        if (rFirst.status === 200 || (totalBytes > 0 && firstEnd >= totalBytes - 1)) {
          r = rFirst;
        } else if (totalBytes > 0) {
          let ctChunk = overrideMime || rFirst.headers.get("content-type") || "audio/mp4";
          if (ctChunk === "application/octet-stream") ctChunk = "audio/mp4";
          const uaForChunks = headers["User-Agent"];
          const acceptForChunks = accept || "*/*";
          const streamBody = new ReadableStream({
            async start(controller) {
              try {
                const reader0 = rFirst.body.getReader();
                while (true) {
                  const { done, value } = await reader0.read();
                  if (done) break;
                  controller.enqueue(value);
                }
                let offset = firstEnd + 1;
                while (offset < totalBytes) {
                  const end = Math.min(offset + CHUNK_SIZE - 1, totalBytes - 1);
                  const rNext = await fetchPublic(src, {
                    headers: {
                      "User-Agent": uaForChunks,
                      Accept: acceptForChunks,
                      Range: `bytes=${offset}-${end}`,
                    },
                                });
                  if (!rNext.ok || !rNext.body) {
                    throw new Error(`chunk ${offset}-${end} failed with ${rNext.status}`);
                  }
                  const reader = rNext.body.getReader();
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    controller.enqueue(value);
                  }
                  offset = end + 1;
                }
                controller.close();
              } catch (err) {
                controller.error(err);
              }
            },
          });
          return new Response(streamBody, {
            status: 200,
            headers: {
              "Content-Type": ctChunk.split(";")[0],
              "Content-Length": String(totalBytes),
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
              "Access-Control-Expose-Headers": EXPOSE_HEADERS,
              ...corsHeaders(request),
            },
          });
        }
      }
    } catch {}
  }

  if (!r.ok || !r.body) return json(r.status || 502, { error: "stream failed" });

  let ct = overrideMime || r.headers.get("content-type") || "application/octet-stream";
  if (isAudius && (!overrideMime || ct === "application/octet-stream")) {
    ct = "audio/mpeg";
  } else if (isYt && ct === "application/octet-stream") {
    ct = "audio/mp4";
  } else if (isLosslessCdn && (!overrideMime || ct === "application/octet-stream")) {
    ct = /\.wav(?:\?|$)/i.test(src) ? "audio/wav" : "audio/flac";
  }

  const outHeaders = {
    "Content-Type": ct.split(";")[0],
    "Cache-Control": "no-store",
    ...corsHeaders(request),
  };

  const clientHadRange = Boolean(range);
  for (const h of ["content-length", "content-range", "accept-ranges"]) {
    const v = r.headers.get(h);
    if (v) outHeaders[h] = v;
  }
  // Ensure Accept-Ranges is advertised for shadow-deck seeking
  outHeaders["accept-ranges"] = "bytes";

  // If client did not send a Range header, do not echo an unsolicited content-range
  if (!clientHadRange) {
    delete outHeaders["content-range"];
  }

  outHeaders["Access-Control-Expose-Headers"] = EXPOSE_HEADERS;
  return new Response(r.body, {
    status: (clientHadRange && r.status === 206) ? 206 : (r.status === 206 && !clientHadRange ? 200 : r.status),
    headers: outHeaders,
  });
}

/** /api/stream?url=… */
export async function handleStream(request, url) {
  const targetUrl = url.searchParams.get("url") || "";
  const qualityTier = normalizeQualityTier(url.searchParams.get("quality") || url.searchParams.get("codec") || "auto");
  const primaryRes = await pipeUrl(request, targetUrl, PROXY_ACCEPT);
  if (primaryRes.status < 400) return primaryRes;

  // If upstream (e.g. expired or IP-bound googlevideo URL) failed with 403/410/502,
  // first try re-resolving a fresh full-length YouTube audio stream for the videoId or track query.
  const vId = (url.searchParams.get("v") || url.searchParams.get("videoId") || "").trim();
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  const q = `${title} ${artist}`.trim();

  if (vId) {
    try {
      invalidateCached(`ytstream:${vId}:${qualityTier}`);
      invalidateCached(`ytstream:${vId}`);
      const fresh = await youtubeAudioStream(vId, qualityTier);
      if (fresh && fresh.url && fresh.url !== targetUrl) {
        const rFresh = await pipeUrl(request, fresh.url, PROXY_ACCEPT, fresh.mimeType || "audio/mp4");
        if (rFresh.status < 400) return rFresh;
      }
    } catch {}
  }

  if (q) {
    try {
      const ytHits = await searchYouTube(`${q} official audio`, "US", true);
      const candidates = (Array.isArray(ytHits) ? ytHits : [])
        .filter((x) => x && x.videoId && x.videoId !== vId && (!x.duration || x.duration >= 45))
        .slice(0, 3);
      for (const cand of candidates) {
        try {
          const alt = await youtubeAudioStream(cand.videoId, qualityTier);
          if (alt && alt.url) {
            const rAlt = await pipeUrl(request, alt.url, PROXY_ACCEPT, alt.mimeType || "audio/mp4");
            if (rAlt.status < 400) return rAlt;
          }
        } catch {}
      }
    } catch {}
  }

  return primaryRes;
}

/** /api/audius/file/{trackId} — resolve stream URL then pass through. */
export async function handleAudiusFile(request, url) {
  const id = url.pathname.split("/").pop();
  try {
    const stream = await audiusStreamUrl(id);
    return pipeUrl(request, stream, "audio/mpeg, audio/*;q=0.9, */*;q=0.8", "audio/mpeg");
  } catch (e) {
    return json(502, { error: String((e && e.message) || e) });
  }
}

/** /api/audius/stream/{trackId} — JSON with the stream URL (server.js:1995). */
export async function handleAudiusStream(url) {
  const id = url.pathname.split("/").pop();
  try {
    const stream = await audiusStreamUrl(id);
    return json(200, { url: stream });
  } catch (e) {
    return json(502, { error: String((e && e.message) || e) });
  }
}

async function fetchForDownload(request, src, accept, overrideMime) {
  try {
    await assertPublicUrl(src);
  } catch (e) {
    return json(400, { error: e.message || "bad url" });
  }

  const isYt = /googlevideo\.com|youtube\.com/i.test(src);
  const clientRange = request.headers.get("range");

  if (!isYt) {
    const res = await pipeUrl(request, src, accept, overrideMime);
    if (clientRange || !res || res.status >= 400 || !res.body) return res;
    const reqSignal = request && request.signal;
    const reader = res.body.getReader();
    const cancelUpstream = () => {
      try { reader.cancel(); } catch {}
    };
    if (reqSignal && reqSignal.aborted) {
      cancelUpstream();
      return json(499, { error: "download aborted" });
    }
    try {
      let firstChunk = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          firstChunk = value;
          break;
        }
      }
      if (!firstChunk || !firstChunk.byteLength) {
        return json(502, { error: "incomplete upstream download" });
      }
      if (firstChunk[0] === 0x7b || firstChunk[0] === 0x3c) {
        cancelUpstream();
        return json(502, { error: "invalid upstream audio payload" });
      }
      const onAbort = () => cancelUpstream();
      if (reqSignal && typeof reqSignal.addEventListener === "function") {
        reqSignal.addEventListener("abort", onAbort, { once: true });
      }
      let firstSent = false;
      const bodyStream = new ReadableStream({
        async pull(ctrl) {
          try {
            if (!firstSent) {
              firstSent = true;
              ctrl.enqueue(firstChunk);
              firstChunk = null;
              return;
            }
            const { done, value } = await reader.read();
            if (done) {
              if (reqSignal && typeof reqSignal.removeEventListener === "function") {
                try { reqSignal.removeEventListener("abort", onAbort); } catch {}
              }
              ctrl.close();
              return;
            }
            if (value && value.byteLength) ctrl.enqueue(value);
          } catch (err) {
            if (reqSignal && typeof reqSignal.removeEventListener === "function") {
              try { reqSignal.removeEventListener("abort", onAbort); } catch {}
            }
            ctrl.error(err);
          }
        },
        cancel() {
          if (reqSignal && typeof reqSignal.removeEventListener === "function") {
            try { reqSignal.removeEventListener("abort", onAbort); } catch {}
          }
          cancelUpstream();
        },
      });
      const h = new Headers(res.headers);
      h.delete("content-range");
      h.set("Access-Control-Expose-Headers", EXPOSE_HEADERS);
      return new Response(bodyStream, { status: 200, headers: h });
    } catch {
      cancelUpstream();
      return json(502, { error: "upstream stream interrupted" });
    }
  }

  const baseHeaders = {
    Accept: accept || "*/*",
  };
  if (/c=ANDROID_VR/i.test(src)) {
    baseHeaders["User-Agent"] = /cver=1\.61/i.test(src)
      ? "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
      : "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
  } else if (/c=ANDROID_TESTSUITE/i.test(src)) {
    baseHeaders["User-Agent"] = "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip";
  } else if (/c=TVHTML5/i.test(src)) {
    baseHeaders["User-Agent"] = "Mozilla/5.0 (PlayStation; PlayStation 4/11.50) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15";
    baseHeaders.Origin = "https://www.youtube.com";
    baseHeaders.Referer = "https://www.youtube.com/";
  } else if (/c=ANDROID/i.test(src)) {
    baseHeaders["User-Agent"] = "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip";
  } else if (/c=IOS/i.test(src)) {
    baseHeaders["User-Agent"] = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)";
  } else {
    const clientUa = request && request.headers && request.headers.get("user-agent");
    baseHeaders["User-Agent"] = (clientUa && !clientUa.includes("Cloudflare-Workers") && !clientUa.includes("node-fetch"))
      ? clientUa
      : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
    baseHeaders.Origin = "https://www.youtube.com";
    baseHeaders.Referer = "https://www.youtube.com/";
  }

  let clen = 0;
  try {
    clen = Number(new URL(src).searchParams.get("clen")) || 0;
  } catch {}

  const withQueryRange = (rawUrl, start, end, rn) => {
    try {
      const u = new URL(rawUrl);
      u.searchParams.set("range", `${start}-${end}`);
      if (rn) u.searchParams.set("rn", String(rn));
      return u.toString();
    } catch {
      return `${rawUrl}&range=${start}-${end}${rn ? `&rn=${rn}` : ""}`;
    }
  };

  // Explicit Range request from client (e.g., Web/native chunked fallback)
  if (clientRange) {
    const mRange = clientRange.match(/bytes=(\d+)-(\d*)/i);
    const start = mRange ? Number(mRange[1]) : 0;
    const end = (mRange && mRange[2]) ? Number(mRange[2]) : (clen > 0 ? clen - 1 : start + 983039);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const useQueryRange = attempt === 1;
        const target = useQueryRange ? withQueryRange(src, start, end, 1) : src;
        const reqHeaders = useQueryRange ? { ...baseHeaders } : { ...baseHeaders, Range: clientRange };
        const r = await fetchPublic(target, { headers: reqHeaders });
        if ((r.status === 206 || r.status === 200) && r.body) {
          const ab = await r.arrayBuffer();
          const bytes = new Uint8Array(ab);
          if (bytes.byteLength > 0 && bytes[0] !== 0x7b && bytes[0] !== 0x3c) {
            let ct = overrideMime || r.headers.get("content-type") || "audio/mp4";
            if (ct === "application/octet-stream") ct = "audio/mp4";
            const total = clen || (() => {
              const cr = r.headers.get("content-range") || "";
              const m = cr.match(/\/(\d+)/);
              return m ? Number(m[1]) : 0;
            })();
            const outHeaders = {
              "Content-Type": ct.split(";")[0],
              "Content-Length": String(bytes.byteLength),
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
              "Access-Control-Expose-Headers": EXPOSE_HEADERS,
              ...corsHeaders(request),
            };
            if (total > 0) {
              outHeaders["Content-Range"] = `bytes ${start}-${start + bytes.byteLength - 1}/${total}`;
            }
            return new Response(bytes, { status: 206, headers: outHeaders });
          }
        }
      } catch {}
    }
    return json(403, { error: "range chunk failed" });
  }

  // Full-file download (!clientRange): stream directly with no arbitrary size cutoff,
  // verifying the first chunk is non-empty and non-JSON/HTML before sending 200 OK.
  const reqSignal = request && request.signal;
  let totalBytes = clen;
  let detectedCt = overrideMime || "";
  const isMobileYtClient = /c=(?:ANDROID|IOS)(?:&|$)/i.test(src);

  // Step 1: Try single-connection full-file streaming pass-through
  if (!isMobileYtClient) {
    try {
      const rFull = await fetchPublic(src, {
        headers: { ...baseHeaders, Range: "bytes=0-" },
        signal: reqSignal,
      });
      if ((rFull.status === 206 || rFull.status === 200) && rFull.body) {
        if (!detectedCt) detectedCt = rFull.headers.get("content-type") || "";
        if (!totalBytes) {
          const cr = rFull.headers.get("content-range") || "";
          const m = cr.match(/\/(\d+)/);
          if (m && Number(m[1]) > 0) totalBytes = Number(m[1]);
          else totalBytes = Number(rFull.headers.get("content-length") || 0);
        }
        const reader = rFull.body.getReader();
        let firstChunk = null;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            firstChunk = value;
            break;
          }
        }
        if (firstChunk && firstChunk.byteLength && firstChunk[0] !== 0x7b && firstChunk[0] !== 0x3c) {
          const onAbort = () => { try { reader.cancel(); } catch {} };
          if (reqSignal && typeof reqSignal.addEventListener === "function") {
            reqSignal.addEventListener("abort", onAbort, { once: true });
          }
          let firstSent = false;
          const bodyStream = new ReadableStream({
            async pull(ctrl) {
              try {
                if (!firstSent) {
                  firstSent = true;
                  ctrl.enqueue(firstChunk);
                  firstChunk = null;
                  return;
                }
                const { done, value } = await reader.read();
                if (done) {
                  if (reqSignal && typeof reqSignal.removeEventListener === "function") {
                    try { reqSignal.removeEventListener("abort", onAbort); } catch {}
                  }
                  ctrl.close();
                  return;
                }
                if (value && value.byteLength) ctrl.enqueue(value);
              } catch (err) {
                if (reqSignal && typeof reqSignal.removeEventListener === "function") {
                  try { reqSignal.removeEventListener("abort", onAbort); } catch {}
                }
                ctrl.error(err);
              }
            },
            cancel() {
              if (reqSignal && typeof reqSignal.removeEventListener === "function") {
                try { reqSignal.removeEventListener("abort", onAbort); } catch {}
              }
              try { reader.cancel(); } catch {}
            },
          });
          let ct = overrideMime || detectedCt || "audio/mp4";
          if (ct === "application/octet-stream") ct = "audio/mp4";
          const outHeaders = {
            "Content-Type": ct.split(";")[0],
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
            "Access-Control-Expose-Headers": EXPOSE_HEADERS,
            ...corsHeaders(request),
          };
          if (totalBytes > 0) outHeaders["Content-Length"] = String(totalBytes);
          return new Response(bodyStream, { status: 200, headers: outHeaders });
        }
        try { reader.cancel(); } catch {}
      }
    } catch {
      if (reqSignal && reqSignal.aborted) {
        return json(499, { error: "download aborted" });
      }
    }
  }

  // Step 2: Pull-based 960 KB chunked streaming (no 45 MB cap, bounded RAM, abort-safe).
  const CHUNK_SIZE = 983040;
  const fetchChunkAt = async (offset, rn) => {
    const end = totalBytes > 0 ? Math.min(offset + CHUNK_SIZE - 1, totalBytes - 1) : (offset + CHUNK_SIZE - 1);
    let lastStatus = 403;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (reqSignal && reqSignal.aborted) return { bytes: null, status: 499, expectedLen: 0, aborted: true };
      try {
        const useQueryParam = attempt === 1;
        const target = useQueryParam ? withQueryRange(src, offset, end, rn) : src;
        const reqHeaders = useQueryParam
          ? { ...baseHeaders }
          : { ...baseHeaders, Range: `bytes=${offset}-${end}` };
        const rChunk = await fetchPublic(target, { headers: reqHeaders, signal: reqSignal });
        lastStatus = rChunk.status || 403;
        if ((rChunk.status === 206 || rChunk.status === 200) && rChunk.body) {
          if (!detectedCt) detectedCt = rChunk.headers.get("content-type") || "";
          if (!totalBytes) {
            const cr = rChunk.headers.get("content-range") || "";
            const m = cr.match(/\/(\d+)/);
            if (m && Number(m[1]) > 0) totalBytes = Number(m[1]);
            else if (rChunk.status === 200) totalBytes = Number(rChunk.headers.get("content-length") || 0);
          }
          const ab = await rChunk.arrayBuffer();
          const b = new Uint8Array(ab);
          if (b.byteLength > 0) {
            return { bytes: b, status: rChunk.status, expectedLen: end - offset + 1, aborted: false };
          }
        }
      } catch {
        if (reqSignal && reqSignal.aborted) return { bytes: null, status: 499, expectedLen: 0, aborted: true };
      }
    }
    return { bytes: null, status: lastStatus, expectedLen: end - offset + 1, aborted: false };
  };

  // Verify the very first chunk before committing to 200 OK
  const first = await fetchChunkAt(0, 1);
  if (first.aborted) return json(499, { error: "download aborted" });
  if (!first.bytes || !first.bytes.byteLength) {
    return json(first.status >= 400 ? first.status : 403, {
      error: `chunk 0 failed with ${first.status}`,
    });
  }
  if (first.bytes[0] === 0x7b || first.bytes[0] === 0x3c) {
    return json(502, { error: "non-audio payload" });
  }

  let offset = first.bytes.byteLength;
  let rn = 2;
  let firstChunkPending = first.bytes;
  const firstWasShort = totalBytes === 0 && first.bytes.byteLength < first.expectedLen;
  let streamDone = firstWasShort || (totalBytes > 0 && offset >= totalBytes);
  let cancelled = false;

  const chunkedStream = new ReadableStream({
    async pull(ctrl) {
      if (cancelled || (reqSignal && reqSignal.aborted)) {
        ctrl.close();
        return;
      }
      if (firstChunkPending) {
        const b = firstChunkPending;
        firstChunkPending = null;
        ctrl.enqueue(b);
        if (streamDone) ctrl.close();
        return;
      }
      if (streamDone || (totalBytes > 0 && offset >= totalBytes)) {
        ctrl.close();
        return;
      }
      const next = await fetchChunkAt(offset, rn++);
      if (cancelled || next.aborted) {
        ctrl.close();
        return;
      }
      if (!next.bytes || !next.bytes.byteLength) {
        ctrl.error(new Error(`chunk ${offset} failed with ${next.status}`));
        return;
      }
      offset += next.bytes.byteLength;
      ctrl.enqueue(next.bytes);
      if ((totalBytes > 0 && offset >= totalBytes) || (totalBytes === 0 && next.bytes.byteLength < next.expectedLen)) {
        streamDone = true;
        ctrl.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  let ct = overrideMime || detectedCt || "audio/mp4";
  if (ct === "application/octet-stream") ct = "audio/mp4";
  const outHeaders = {
    "Content-Type": ct.split(";")[0],
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Access-Control-Expose-Headers": EXPOSE_HEADERS,
    ...corsHeaders(request),
  };
  if (totalBytes > 0) outHeaders["Content-Length"] = String(totalBytes);
  return new Response(chunkedStream, { status: 200, headers: outHeaders });
}

/**
 * /api/download?videoId=…|trackId=…|name=… — stream a track as an attachment
 * with a real filename + Content-Disposition so the client can save an actual
 * audio file (the Spotube-style "download with tagged metadata" flow). It
 * reuses the same proxying that makes native background playback work: the
 * raw source URL (Googlevideo / Audius) is fetched edge-side with proper
 * headers and streamed back, so the client always gets a valid, playable,
 * storable file.
 */
export async function handleDownload(request, url) {
  const videoId = (url.searchParams.get("videoId") || url.searchParams.get("v") || "").trim();
  const trackId = (url.searchParams.get("trackId") || "").trim();
  const rawStreamUrl = (url.searchParams.get("streamUrl") || url.searchParams.get("url") || "").trim();
  const isPreviewStreamUrl = (u) =>
    !u ||
    /^yt:/i.test(u) ||
    /\/api\/preview\/audio|dzcdn\.net|mzstatic\.com|itunes\.apple\.com|allowPreview=1/i.test(u);
  const streamUrl = isPreviewStreamUrl(rawStreamUrl) ? "" : rawStreamUrl;
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  const query = (url.searchParams.get("query") || url.searchParams.get("q") || `${title} ${artist}`.trim()).trim();
  const name = sanitizeForFilename(url.searchParams.get("name") || title || "");
  const rawCands = (url.searchParams.get("candidates") || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[a-zA-Z0-9_-]{6,20}$/.test(s) && s !== videoId);

  if (!videoId && !trackId && !streamUrl && !query) {
    return json(400, { error: "Missing videoId or trackId" });
  }

  const qualityTier = normalizeQualityTier(url.searchParams.get("quality") || url.searchParams.get("codec") || "auto");
  const validIsrc = normalizeIsrc(url.searchParams.get("isrc") || "");
  const targetDur = Number(url.searchParams.get("dur") || url.searchParams.get("duration") || 0) || 0;
  const dlKeyBase =
    videoId ||
    trackId ||
    (title ? `${tidyTitle(title).toLowerCase()}::${tidyArtist(artist).toLowerCase()}` : query.toLowerCase());
  const dlKey = dlKeyBase ? `${dlKeyBase}|${qualityTier}` : "";

  let src = "";
  let mime = url.searchParams.get("mime") || (trackId ? "audio/mpeg" : "audio/mp4");
  let dlMeta = { source: "", quality: "", lossless: false, codec: "", bitrate: "" };
  let audiusRejected = false;

  const setMeta = (patch = {}) => {
    const m = patch.mime || mime;
    const isLossless = Boolean(patch.lossless) && /flac|wav|wave|alac/i.test(String(m || patch.codec || ""));
    dlMeta = {
      source: patch.source || dlMeta.source || "",
      quality: patch.quality || "",
      lossless: isLossless,
      codec: codecForMime(m, patch.codec || ""),
      bitrate: patch.bitrate ? String(patch.bitrate) : "",
    };
  };

  const collectYtCandidateIds = async (seedId) => {
    const ids = [];
    if (seedId && !ids.includes(seedId)) ids.push(seedId);
    for (const c of rawCands.slice(0, 6)) {
      if (c && !ids.includes(c)) ids.push(c);
    }
    const cleanT = tidyTitle(title);
    const cleanA = tidyArtist(artist);
    const searchBase = `${cleanT} ${cleanA}`.trim() || query;
    if (searchBase && ids.length < 6) {
      try {
        const res = await searchYouTube(`${searchBase} official audio`.trim());
        const coreTitleWords = String(cleanT || title || "")
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]+/gu, " ")
          .replace(/\s+/g, " ")
          .trim()
          .split(" ")
          .filter((w) => w && !/^(the|and|for|with|from)$/.test(w));
        for (const h of res || []) {
          if (!h || !h.videoId || ids.includes(h.videoId) || (h.duration && h.duration < 45)) continue;
          if (coreTitleWords.length > 0 && h.title) {
            const hWords = new Set(String(h.title).toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ").split(/\s+/).filter(Boolean));
            const titleOk = coreTitleWords.length <= 2
              ? coreTitleWords.every((w) => hWords.has(w))
              : coreTitleWords.some((w) => hWords.has(w));
            if (!titleOk) continue;
          }
          ids.push(h.videoId);
          if (ids.length >= 6) break;
        }
      } catch {}
    }
    return ids.slice(0, 6);
  };

  if (streamUrl) {
    src = streamUrl;
    try {
      if (src.includes("/api/stream") && src.includes("url=")) {
        const parsed = new URL(src, "http://localhost");
        const inner = parsed.searchParams.get("url");
        if (inner) src = isPreviewStreamUrl(inner) ? "" : inner;
      }
    } catch {}
    if (src) {
      const srcIsYt = /googlevideo\.com|youtube\.com/i.test(src);
      const srcIsAud = /audius|cidstream|open-audio-validator/i.test(src);
      setMeta({
        source: srcIsYt ? "youtube" : (srcIsAud ? "audius" : "direct"),
        lossless: false,
        mime,
      });
    }
  }
  if (!src && dlKey) {
    const cachedDl = getDlResolved(dlKey);
    if (cachedDl && cachedDl.src) {
      src = cachedDl.src;
      mime = cachedDl.mime || mime;
      if (cachedDl.meta) dlMeta = { ...cachedDl.meta };
      else setMeta({ source: "cache", lossless: false, mime });
    }
  }
  if (!src && trackId) {
    try {
      src = await audiusStreamUrl(trackId);
      mime = "audio/mpeg";
      setMeta({ source: "audius", quality: "MP3 (Audius)", lossless: false, codec: "mp3", mime });
    } catch (e) {
      return json(502, { error: String((e && e.message) || e) });
    }
  }

  const cleanName = sanitizeForFilename(name) || "track";
  let orig = src ? await fetchForDownload(request, src, PROXY_ACCEPT, mime) : { status: 502 };
  if (src && orig.status < 400 && dlKey) {
    putDlResolved(dlKey, src, mime, dlMeta);
  } else if (src && orig.status >= 400 && dlKey) {
    invalidateDlResolved(dlKey);
  }

  // If the upstream returned an explicit 404 (not found), do not attempt resolution or
  // fallback — pass the error through directly without Content-Disposition.
  if (orig.status === 404) {
    return orig instanceof Response ? orig : json(404, { error: "not found" });
  }

  // Try genuine SpotiFLAC-style lossless stream before YouTube fallback when lossless tier is requested
  if ((!src || orig.status >= 400) && qualityTier === "lossless" && (validIsrc || title)) {
    try {
      const lStream = await losslessStreamByIsrcOrQuery({
        isrc: validIsrc,
        title,
        artist,
        duration: targetDur,
        timeoutMs: 1500,
      });
      if (lStream && lStream.url) {
        const lMime = lStream.mimeType || "audio/flac";
        const lOrig = await fetchForDownload(request, lStream.url, PROXY_ACCEPT, lMime);
        if (lOrig.status < 400) {
          src = lStream.url;
          mime = lMime;
          orig = lOrig;
          setMeta({
            source: lStream.source || "lossless",
            quality: lStream.quality || "FLAC",
            lossless: lStream.lossless !== false,
            codec: lStream.format || "",
            bitrate: lStream.bitrate || "",
            mime: lMime,
          });
          if (dlKey) putDlResolved(dlKey, src, mime, dlMeta);
        }
      }
    } catch {}
  }

  // If no direct streamUrl succeeded (or it failed with 403/410/5xx), iterate through
  // candidate videoIds using direct InnerTube resolution (no duplicate resolution or dead Piped fanout).
  if (orig.status === 403 || orig.status === 410 || orig.status >= 500 || !src) {
    try {
      let vId = videoId;
      let tId = trackId;
      if (!vId && !tId && streamUrl) {
        const mYt = streamUrl.match(/[?&](?:id|v|docid)=([a-zA-Z0-9_-]{11})/);
        if (mYt) vId = mYt[1];
        const mAud = streamUrl.match(/\/audius\/(?:file|stream)\/([a-zA-Z0-9_-]+)/) || streamUrl.match(/tracks\/([a-zA-Z0-9_-]+)\/stream/);
        if (mAud) tId = mAud[1];
      }
      if (tId) {
        const audCleanId = String(tId).replace(/^audius:/, "");
        src = await audiusStreamUrl(audCleanId);
        mime = "audio/mpeg";
        orig = await fetchForDownload(request, src, PROXY_ACCEPT, mime);
        if (orig.status < 400) {
          setMeta({ source: "audius", quality: "MP3 (Audius)", lossless: false, codec: "mp3", mime });
          if (dlKey) putDlResolved(dlKey, src, mime, dlMeta);
        }
      } else if (vId || rawCands.length || query) {
        if (vId && streamUrl) {
          invalidateCached(`ytstream:${vId}:${qualityTier}`);
        }
        const ids = await collectYtCandidateIds(vId);
        for (const vid of ids) {
          try {
            const cacheKey = `ytstream:${vid}:${qualityTier}`;
            const wasCached = hasCached(cacheKey);
            let s = await cached(cacheKey, 15 * 60 * 1000, () => (!qualityTier || qualityTier === "auto") ? youtubeAudioStreamDirect(vid) : youtubeAudioStreamDirect(vid, qualityTier)).catch(() => null);
            if (s && s.url) {
              const testMime = s.mimeType || mime;
              const testOrig = await fetchForDownload(request, s.url, PROXY_ACCEPT, testMime);
              if (testOrig.status < 400) {
                src = s.url;
                mime = testMime;
                orig = testOrig;
                setMeta({
                  source: "youtube",
                  quality: s.quality || "",
                  lossless: false,
                  codec: codecForMime(testMime),
                  bitrate: s.bitrate || "",
                  mime: testMime,
                });
                if (dlKey) putDlResolved(dlKey, src, mime, dlMeta);
                break;
              }
            }
            // Only re-resolve if we tested a previously cached URL that expired/403'd.
            // Never re-resolve when wasCached is false (avoids duplicate resolution).
            if (wasCached) {
              invalidateCached(cacheKey);
              const fresh = await ((!qualityTier || qualityTier === "auto") ? youtubeAudioStreamDirect(vid) : youtubeAudioStreamDirect(vid, qualityTier)).catch(() => null);
              if (fresh && fresh.url) {
                const freshMime = fresh.mimeType || mime;
                const freshOrig = await fetchForDownload(request, fresh.url, PROXY_ACCEPT, freshMime);
                if (freshOrig.status < 400) {
                  src = fresh.url;
                  mime = freshMime;
                  orig = freshOrig;
                  setMeta({
                    source: "youtube",
                    quality: fresh.quality || "",
                    lossless: false,
                    codec: codecForMime(freshMime),
                    bitrate: fresh.bitrate || "",
                    mime: freshMime,
                  });
                  if (dlKey) putDlResolved(dlKey, src, mime, dlMeta);
                  break;
                }
              }
            } else {
              invalidateCached(cacheKey);
            }
          } catch {}
        }
      }
    } catch {}
  }

  // Strict full-song Audius fallback ONLY if title, artist, duration, and version descriptors genuinely match.
  if ((!src || orig.status >= 400) && (title || query)) {
    try {
      const strippedT = tidyTitle(title || query);
      const strippedA = tidyArtist(artist);
      const searchQueries = [];
      for (const qCand of [
        `${strippedT} ${strippedA}`.trim(),
        `${title} ${artist}`.trim(),
        strippedT,
        query,
      ]) {
        if (qCand && !searchQueries.includes(qCand)) searchQueries.push(qCand);
      }

      let matchedAud = null;
      let sawCandidates = false;
      for (const sq of searchQueries.slice(0, 2)) {
        const audHits = await audiusSearch(sq).catch(() => []);
        if (!Array.isArray(audHits) || !audHits.length) continue;
        sawCandidates = true;
        matchedAud = audHits.find((a) =>
          matchesAudiusFallback(a, { title, artist, query, duration: targetDur })
        );
        if (matchedAud) break;
      }

      if (!matchedAud && sawCandidates) audiusRejected = true;

      const audId = matchedAud ? String(matchedAud.trackId || matchedAud.id || "").replace(/^audius:/, "") : "";
      if (audId) {
        const audUrl = await audiusStreamUrl(audId);
        if (audUrl) {
          src = audUrl;
          mime = "audio/mpeg";
          orig = await fetchForDownload(request, src, PROXY_ACCEPT, mime);
          if (orig.status < 400) {
            setMeta({ source: "audius", quality: "MP3 (Audius)", lossless: false, codec: "mp3", mime });
            if (dlKey) putDlResolved(dlKey, src, mime, dlMeta);
          }
        }
      }
    } catch {}
  }

  // Never fall back to 30-second Deezer/iTunes previews, wrong Audius tracks, or synthetic previewAudioWav tunes!
  if (!src || orig.status >= 400) {
    if (audiusRejected || !src) {
      return json(404, {
        error: "No matching audio stream found for this track",
        reason: audiusRejected ? "no_matching_fallback" : "no_stream_available",
      });
    }
    return orig instanceof Response ? orig : json(orig.status || 502, { error: "download failed" });
  }
  const effectiveMime = (orig.headers.get("Content-Type") || mime || "audio/mp4").split(";")[0];
  const ext = extFor(mime || effectiveMime);
  const asciiName = cleanName.replace(/[^\x20-\x7E]/g, "_");
  const encodedName = encodeURIComponent(`${cleanName}.${ext}`).replace(/['()]/g, escape).replace(/\*/g, "%2A");
  const disposition = `attachment; filename="${asciiName}.${ext}"; filename*=UTF-8''${encodedName}`;
  const h = new Headers(orig.headers);
  h.set("Content-Disposition", disposition);
  h.set("Content-Type", (mime || effectiveMime || "audio/mp4").split(";")[0]);
  h.set("Access-Control-Expose-Headers", EXPOSE_HEADERS);
  h.set("X-Muchi-Source", dlMeta.source || "unknown");
  h.set("X-Muchi-Quality", dlMeta.quality || "");
  h.set("X-Muchi-Lossless", dlMeta.lossless ? "true" : "false");
  h.set("X-Muchi-Codec", dlMeta.codec || codecForMime(mime || effectiveMime));
  if (dlMeta.bitrate) h.set("X-Muchi-Bitrate", String(dlMeta.bitrate));
  const clientHadRange = Boolean(request.headers.get("range"));
  const dlStatus = (clientHadRange && orig.status === 206) ? 206 : 200;
  if (!clientHadRange) h.delete("content-range");
  return new Response(orig.body, { status: dlStatus, headers: h });
}

/**
 * /api/download/probe?videoId=…&title=…&artist=…&isrc=…&dur=…
 * Lightweight availability probe that discovers genuinely available source tiers
 * without downloading full audio bytes twice.
 */
export async function handleDownloadProbe(request, url) {
  const videoId = (url.searchParams.get("videoId") || url.searchParams.get("v") || "").trim();
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  const query = (url.searchParams.get("query") || url.searchParams.get("q") || `${title} ${artist}`.trim()).trim();
  const isrc = normalizeIsrc(url.searchParams.get("isrc") || "");
  const targetDur = Number(url.searchParams.get("dur") || url.searchParams.get("duration") || 0) || 0;

  if (!videoId && !title && !isrc && !query) {
    return json(400, { error: "Missing videoId, isrc, or title" }, request);
  }

  const tiers = [];
  const seenKey = new Set();
  const addTier = (t) => {
    if (!t || !t.id) return;
    const key = `${t.source}|${t.codec}|${t.bitrate || ""}|${t.lossless ? "1" : "0"}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    tiers.push(t);
  };

  const tasks = [];

  // 1. Check lossless mirrors (fast 1500ms race, metadata only)
  if (isrc || title) {
    tasks.push((async () => {
      try {
        const l = await losslessStreamByIsrcOrQuery({
          isrc,
          title,
          artist,
          duration: targetDur,
          timeoutMs: 1500,
          signal: request && request.signal,
        });
        if (l && l.url) {
          const lMime = l.mimeType || "audio/flac";
          const br = Number(l.bitrate || 0) || 0;
          addTier({
            id: "lossless",
            label: l.quality || "FLAC (lossless)",
            codec: codecForMime(lMime, l.format || "flac"),
            mime: lMime,
            container: extFor(lMime),
            bitrate: br,
            bitrateKbps: br > 0 ? Math.round(br / 1000) : 0,
            lossless: l.lossless !== false,
            source: l.source || "lossless",
            available: true,
          });
        }
      } catch {}
    })());
  }

  // 2. Check YouTube stream tiers (metadata only, no body download)
  if (videoId) {
    for (const tier of ["high_m4a", "standard", "data_saver"]) {
      tasks.push((async () => {
        try {
          const cacheKey = `ytstream:${videoId}:${tier}`;
          const s = await cached(cacheKey, 15 * 60 * 1000, () => youtubeAudioStreamDirect(videoId, tier)).catch(() => null);
          if (s && s.url) {
            const sMime = s.mimeType || "audio/mp4";
            const br = Number(s.bitrate || 0) || 0;
            const codec = codecForMime(sMime);
            const kbps = br > 0 ? Math.round(br / 1000) : 0;
            addTier({
              id: tier,
              label: s.quality || `${codec.toUpperCase()}${kbps ? ` ~${kbps} kbps` : ""}`,
              codec,
              mime: sMime,
              container: extFor(sMime),
              bitrate: br,
              bitrateKbps: kbps,
              lossless: false,
              source: "youtube",
              available: true,
            });
          }
        } catch {}
      })());
    }
  }

  // 3. Check strict Audius fallback match (metadata only)
  if (title || query) {
    tasks.push((async () => {
      try {
        const sq = `${tidyTitle(title || query)} ${tidyArtist(artist)}`.trim() || query;
        const hits = await audiusSearch(sq).catch(() => []);
        const match = Array.isArray(hits)
          ? hits.find((a) => matchesAudiusFallback(a, { title, artist, query, duration: targetDur }))
          : null;
        if (match) {
          addTier({
            id: "audius",
            label: "MP3 (Audius)",
            codec: "mp3",
            mime: "audio/mpeg",
            container: "mp3",
            bitrate: 0,
            bitrateKbps: 0,
            lossless: false,
            source: "audius",
            available: true,
            trackId: String(match.trackId || match.id || "").replace(/^audius:/, ""),
          });
        }
      } catch {}
    })());
  }

  await Promise.all(tasks);

  // Sort lossless first, then highest known bitrate first
  tiers.sort((a, b) => {
    if (Boolean(a.lossless) !== Boolean(b.lossless)) return a.lossless ? -1 : 1;
    return (Number(b.bitrateKbps) || 0) - (Number(a.bitrateKbps) || 0);
  });

  return json(200, {
    ok: true,
    track: { title, artist, isrc, duration: targetDur },
    tiers,
  }, request);
}

/** /api/img?url=… — buffered artwork proxy (server.js:2015). */
export async function handleImg(requestOrUrl, maybeUrl) {
  const request = maybeUrl ? requestOrUrl : null;
  const url = maybeUrl || requestOrUrl;
  const src = url.searchParams.get("url") || "";
  try {
    await assertPublicUrl(src);
  } catch (e) {
    return json(400, { error: e.message || "bad url" });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const imgHeaders = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
    };
    if (/dzcdn\.net|deezer\.com/i.test(src)) {
      imgHeaders.Referer = "https://www.deezer.com/";
    } else if (/ytimg\.com|googleusercontent\.com|ggpht\.com|youtube\.com/i.test(src)) {
      imgHeaders.Referer = "https://www.youtube.com/";
    }
    const r = await fetchPublic(src, {
      signal: ctrl.signal,
      headers: imgHeaders,
    });
    if (!r.ok) return json(r.status, { error: "image fetch failed" });

    // Early guard: reject oversized responses before buffering them.
    const len = Number(r.headers.get("content-length") || 0);
    if (len > 8 * 1024 * 1024) {
      ctrl.abort();
      return json(413, { error: "image too large" });
    }
    const chunks = [];
    let total = 0;
    const reader = r.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 8 * 1024 * 1024) {
        ctrl.abort();
        return json(413, { error: "image too large" });
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.length;
    }
    // Block XSS / Content Sniffing: strictly restrict allowed content-types to safe raster images
    const rawCt = (r.headers.get("content-type") || "image/jpeg").toLowerCase().split(";")[0].trim();
    const safeImageTypes = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "image/x-icon"];
    const ct = safeImageTypes.includes(rawCt) ? rawCt : "image/jpeg";

    return new Response(buf, {
      status: 200,
      headers: {
        ...corsHeaders(request),
        "Content-Type": ct,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (e) {
    return json(502, { error: "image fetch failed" });
  } finally {
    clearTimeout(timer);
  }
}
