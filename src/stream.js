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

function putDlResolved(key, src, mime) {
  if (!key || !src) return;
  if (dlResolvedCache.size > 300) {
    const oldest = dlResolvedCache.keys().next().value;
    if (oldest !== undefined) dlResolvedCache.delete(oldest);
  }
  dlResolvedCache.set(key, { src, mime: mime || "audio/mp4", at: Date.now() });
}

function invalidateDlResolved(key) {
  if (key) dlResolvedCache.delete(key);
}

function sanitizeForFilename(name) {
  const clean = String(name || "").replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
  return (clean || "download").slice(0, 120);
}

function extFor(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("flac")) return "flac";
  if (m.includes("wav") || m.includes("wave")) return "wav";
  if (m.includes("webm") || m.includes("ogg") || m.includes("opus")) return "webm";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "m4a";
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
              "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, Content-Range, Accept-Ranges",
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

  outHeaders["Access-Control-Expose-Headers"] = "Content-Disposition, Content-Length, Content-Range, Accept-Ranges";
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
    const expectedLen = Number(res.headers.get("content-length") || 0);
    // Keep Cloudflare Workers well under the 128 MB RAM limit: stream large lossless files directly as pass-through.
    if (expectedLen > 24 * 1024 * 1024) {
      return res;
    }
    try {
      const chunks = [];
      let received = 0;
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          chunks.push(value);
          received += value.byteLength;
          if (received > 28 * 1024 * 1024) {
            // Re-stream cleanly if an unannounced-length file exceeds safe Worker buffer size
            const overflowStream = new ReadableStream({
              async start(ctrl) {
                try {
                  for (const c of chunks) ctrl.enqueue(c);
                  chunks.length = 0;
                  while (true) {
                    const next = await reader.read();
                    if (next.done) break;
                    if (next.value && next.value.byteLength) ctrl.enqueue(next.value);
                  }
                  ctrl.close();
                } catch (err) {
                  ctrl.error(err);
                }
              },
            });
            return new Response(overflowStream, { status: 200, headers: new Headers(res.headers) });
          }
        }
      }
      if (received === 0 || (expectedLen > 0 && received < expectedLen)) {
        return json(502, { error: "incomplete upstream download" });
      }
      const buf = new Uint8Array(received);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      if (buf[0] === 0x7b || buf[0] === 0x3c) {
        return json(502, { error: "invalid upstream audio payload" });
      }
      const h = new Headers(res.headers);
      h.set("Content-Length", String(buf.byteLength));
      h.delete("content-range");
      return new Response(buf, { status: 200, headers: h });
    } catch {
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
              "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, Content-Range, Accept-Ranges",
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

  // Full-file download (!clientRange): buffer and verify complete audio bytes before returning 200 OK
  // so a mid-stream 403 on chunk 2+ or premature socket close never causes an unhandled ReadableStream crash.
  const chunks = [];
  let received = 0;
  let totalBytes = clen;
  let detectedCt = overrideMime || "";

  // Step 1: Try single-connection full-file fetch (open Range header, or full &range=0-(clen-1) query param)
  const isMobileYtClient = /c=(?:ANDROID|IOS)(?:&|$)/i.test(src);
  if (!isMobileYtClient) {
    try {
      const rFull = await fetchPublic(src, {
        headers: { ...baseHeaders, Range: "bytes=0-" },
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
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            chunks.push(value);
            received += value.byteLength;
            if (received > 45 * 1024 * 1024) break;
          }
        }
      }
    } catch {}
  }

  // Step 2: If single-connection was skipped, failed with 403, or ended before totalBytes,
  // fetch remaining bytes in verified 960 KB chunks (retrying each chunk with Range header and &range= query param).
  const CHUNK_SIZE = 983040;
  let rn = 1;
  while (totalBytes === 0 || received < totalBytes) {
    const end = totalBytes > 0 ? Math.min(received + CHUNK_SIZE - 1, totalBytes - 1) : (received + CHUNK_SIZE - 1);
    let chunkBytes = null;
    let lastStatus = 403;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const useQueryParam = attempt === 1;
        const target = useQueryParam ? withQueryRange(src, received, end, rn) : src;
        const reqHeaders = useQueryParam
          ? { ...baseHeaders }
          : { ...baseHeaders, Range: `bytes=${received}-${end}` };
        const rChunk = await fetchPublic(target, { headers: reqHeaders });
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
            chunkBytes = b;
            break;
          }
        }
      } catch {}
    }

    if (!chunkBytes || !chunkBytes.byteLength) {
      return json(lastStatus >= 400 ? lastStatus : 403, {
        error: `chunk ${received}-${end} failed with ${lastStatus}`,
      });
    }

    chunks.push(chunkBytes);
    const expectedChunkLen = end - received + 1;
    received += chunkBytes.byteLength;
    rn++;

    if (received > 45 * 1024 * 1024) break;
    if (totalBytes > 0 && received >= totalBytes) break;
    if (totalBytes === 0 && chunkBytes.byteLength < expectedChunkLen) break;
  }

  if (received === 0 || (totalBytes > 0 && received < totalBytes)) {
    return json(502, { error: "incomplete audio stream" });
  }

  const fullBuf = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    fullBuf.set(c, offset);
    offset += c.byteLength;
  }
  if (fullBuf[0] === 0x7b || fullBuf[0] === 0x3c) {
    return json(502, { error: "non-audio payload" });
  }

  let ct = overrideMime || detectedCt || "audio/mp4";
  if (ct === "application/octet-stream") ct = "audio/mp4";

  return new Response(fullBuf, {
    status: 200,
    headers: {
      "Content-Type": ct.split(";")[0],
      "Content-Length": String(fullBuf.byteLength),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, Content-Range, Accept-Ranges",
      ...corsHeaders(request),
    },
  });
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
  }
  if (!src && dlKey) {
    const cachedDl = getDlResolved(dlKey);
    if (cachedDl && cachedDl.src) {
      src = cachedDl.src;
      mime = cachedDl.mime || mime;
    }
  }
  if (!src && trackId) {
    try {
      src = await audiusStreamUrl(trackId);
      mime = "audio/mpeg";
    } catch (e) {
      return json(502, { error: String((e && e.message) || e) });
    }
  }

  const cleanName = sanitizeForFilename(name) || "track";
  let orig = src ? await fetchForDownload(request, src, PROXY_ACCEPT, mime) : { status: 502 };
  if (src && orig.status < 400 && dlKey) {
    putDlResolved(dlKey, src, mime);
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
        timeoutMs: 2200,
      });
      if (lStream && lStream.url) {
        const lMime = lStream.mimeType || "audio/flac";
        const lOrig = await fetchForDownload(request, lStream.url, PROXY_ACCEPT, lMime);
        if (lOrig.status < 400) {
          src = lStream.url;
          mime = lMime;
          orig = lOrig;
          if (dlKey) putDlResolved(dlKey, src, mime);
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
        if (orig.status < 400 && dlKey) {
          putDlResolved(dlKey, src, mime);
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
                if (dlKey) putDlResolved(dlKey, src, mime);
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
                  if (dlKey) putDlResolved(dlKey, src, mime);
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

  // Strict full-song Audius fallback ONLY if both title and artist genuinely match (Unicode/CJK & feat. aware)
  if ((!src || orig.status >= 400) && (title || query)) {
    try {
      const normText = (str) => String(str || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
      const strippedT = tidyTitle(title || query);
      const strippedA = tidyArtist(artist);
      const cleanT = normText(title || query);
      const coreT = normText(strippedT) || cleanT;
      const cleanA = normText(strippedA || artist);
      const primaryA = normText(String(strippedA || artist || "").split(/[,&/]|(?:\b(?:feat|ft|with|x)\b)/i)[0]);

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
      for (const sq of searchQueries.slice(0, 2)) {
        const audHits = await audiusSearch(sq).catch(() => []);
        if (!Array.isArray(audHits) || !audHits.length) continue;
        matchedAud = audHits.find((a) => {
          const ht = normText(a.title);
          const htCore = normText(tidyTitle(a.title)) || ht;
          const ha = normText(a.artist);
          if (!ht || (a.duration || 0) < 60) return false;
          const titleMatch =
            (cleanT && (ht.includes(cleanT) || cleanT.includes(ht))) ||
            (coreT && (ht.includes(coreT) || coreT.includes(ht) || htCore.includes(coreT) || coreT.includes(htCore)));
          const artistMatch =
            !cleanA ||
            (ha && (ha.includes(cleanA) || cleanA.includes(ha))) ||
            (primaryA && ha && (ha.includes(primaryA) || primaryA.includes(ha))) ||
            (cleanA && ht.includes(cleanA)) ||
            (primaryA && ht.includes(primaryA)) ||
            (cleanT && ha && cleanT.includes(ha));
          return titleMatch && artistMatch;
        });
        if (matchedAud) break;
      }

      const audId = matchedAud ? String(matchedAud.trackId || matchedAud.id || "").replace(/^audius:/, "") : "";
      if (audId) {
        const audUrl = await audiusStreamUrl(audId);
        if (audUrl) {
          src = audUrl;
          mime = "audio/mpeg";
          orig = await fetchForDownload(request, src, PROXY_ACCEPT, mime);
          if (orig.status < 400 && dlKey) {
            putDlResolved(dlKey, src, mime);
          }
        }
      }
    } catch {}
  }

  // Never fall back to 30-second Deezer/iTunes previews or synthetic previewAudioWav tunes!
  if (!src || orig.status >= 400) {
    return orig instanceof Response ? orig : json(orig.status || 502, { error: "download failed" });
  }
  const ext = extFor(mime);
  const asciiName = cleanName.replace(/[^\x20-\x7E]/g, "_");
  const encodedName = encodeURIComponent(`${cleanName}.${ext}`).replace(/['()]/g, escape).replace(/\*/g, "%2A");
  const disposition = `attachment; filename="${asciiName}.${ext}"; filename*=UTF-8''${encodedName}`;
  const h = new Headers(orig.headers);
  h.set("Content-Disposition", disposition);
  h.set("Content-Type", (mime || orig.headers.get("Content-Type") || "audio/mp4").split(";")[0]);
  h.set("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Range, Accept-Ranges");
  const clientHadRange = Boolean(request.headers.get("range"));
  const dlStatus = (clientHadRange && orig.status === 206) ? 206 : 200;
  if (!clientHadRange) h.delete("content-range");
  return new Response(orig.body, { status: dlStatus, headers: h });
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
