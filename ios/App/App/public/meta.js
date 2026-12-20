/* MUCHI — real audio metadata (ID3v2, MP4 ilst, FLAC Vorbis+Picture, WAV RIFF+id3, Ogg/Opus) for downloaded files.
 *
 * Pure browser-safe JavaScript (zero Node Buffer dependencies).
 * Shared across Web/Desktop and Capacitor Android/iOS shells.
 *
 *   window.MuchiMeta.embed(u8, ext, meta) -> Uint8Array
 *   window.MuchiMeta.read(u8) -> { container,title,artist,album,genre,lyrics,isrc,picture,... }
 */
(function (g) {
  "use strict";
  var TextEncoderC = g.TextEncoder || function () { return { encode: function (s) { var a = []; for (var i = 0; i < s.length; i++) a.push(s.charCodeAt(i) & 0xff); return new Uint8Array(a); } }; };
  var TextDecoderC = g.TextDecoder || function () { return { decode: function (b) { var s = ""; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return s; } }; };

  function u32be(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
  function u32le(n) { return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]; }
  function u24be(n) { return [(n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
  function utf8(s) { return new TextEncoderC().encode(String(s == null ? "" : s)); }
  function utf8str(b) { return new TextDecoderC().decode(b); }
  function latin(s) { var t = String(s == null ? "" : s); var a = new Uint8Array(t.length); for (var i = 0; i < t.length; i++) a[i] = t.charCodeAt(i) & 0xff; return a; }
  function latinstr(b) { var s = ""; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return s; }
  function utf16lestr(b) { var s = ""; for (var i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] & 255) | ((b[i + 1] & 255) << 8)); return s; }
  function concat() { var n = 0, i, a; for (i = 0; i < arguments.length; i++) n += arguments[i].length; var out = new Uint8Array(n), o = 0; for (i = 0; i < arguments.length; i++) { a = arguments[i]; out.set(a, o); o += a.length; } return out; }
  function u8slice(ar, s, e) { return ar.subarray(s, e == null ? ar.length : e); }

  function toBase64(u8) {
    if (typeof g.btoa === "function") {
      var bin = "";
      var chunk = 0x8000;
      for (var i = 0; i < u8.length; i += chunk) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + chunk, u8.length)));
      }
      return g.btoa(bin);
    }
    if (typeof Buffer !== "undefined") return Buffer.from(u8).toString("base64");
    return "";
  }
  function fromBase64(b64) {
    if (typeof g.atob === "function") {
      var bin = g.atob(b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
    return new Uint8Array(0);
  }

  function findId3v2Size(b) {
    if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
    var sz = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
    return 10 + sz;
  }

  function textFrame(id, value) {
    var payload = concat(new Uint8Array([0x03]), utf8(value));
    var f = new Uint8Array(10 + payload.length);
    f.set(latin(id), 0); f.set(u32be(payload.length), 4); f.set(payload, 10);
    return f;
  }
  function apicFrame(mime, data) {
    var md = data || new Uint8Array(0);
    var mimeBytes = latin(mime || "image/jpeg"), desc = latin("cover");
    var payload = new Uint8Array(1 + mimeBytes.length + 1 + 1 + desc.length + 1 + md.length);
    var o = 0; payload[o++] = 0x03; payload.set(mimeBytes, o); o += mimeBytes.length;
    payload[o++] = 0; payload[o++] = 0x03; payload.set(desc, o); o += desc.length;
    payload[o++] = 0; payload.set(md, o); o += md.length;
    var f = new Uint8Array(10 + payload.length);
    f.set(latin("APIC"), 0); f.set(u32be(payload.length), 4); f.set(payload, 10);
    return f;
  }
  function usltFrame(lyricsText) {
    var txtBytes = utf8(lyricsText || "");
    var lang = latin("eng");
    var payload = new Uint8Array(1 + 3 + 1 + txtBytes.length);
    payload[0] = 0x03;
    payload.set(lang, 1);
    payload[4] = 0x00;
    payload.set(txtBytes, 5);
    var f = new Uint8Array(10 + payload.length);
    f.set(latin("USLT"), 0); f.set(u32be(payload.length), 4); f.set(payload, 10);
    return f;
  }
  function buildId3v2TagBytes(meta) {
    meta = meta || {};
    var frames = [];
    if (meta.title) frames.push(textFrame("TIT2", meta.title));
    if (meta.artist) frames.push(textFrame("TPE1", meta.artist));
    if (meta.album) frames.push(textFrame("TALB", meta.album));
    if (meta.albumArtist) frames.push(textFrame("TPE2", meta.albumArtist));
    if (meta.genre) frames.push(textFrame("TCON", meta.genre));
    if (meta.trackNumber) {
      var trkStr = String(meta.trackNumber) + (meta.trackTotal ? ("/" + String(meta.trackTotal)) : "");
      frames.push(textFrame("TRCK", trkStr));
    }
    if (meta.discNumber) {
      var discStr = String(meta.discNumber) + (meta.discTotal ? ("/" + String(meta.discTotal)) : "");
      frames.push(textFrame("TPOS", discStr));
    }
    var fullDate = String(meta.releaseDate || meta.year || "").trim();
    var y4 = String(meta.year || (fullDate ? fullDate.slice(0, 4) : "")).trim();
    if (y4 && /^\d{4}$/.test(y4)) frames.push(textFrame("TYER", y4));
    if (fullDate) frames.push(textFrame("TDRC", fullDate));
    if (meta.isrc) frames.push(textFrame("TSRC", String(meta.isrc).trim()));
    if (meta.lyrics) frames.push(usltFrame(meta.lyrics));
    if (meta.picture && meta.picture.data && meta.picture.data.length) frames.push(apicFrame(meta.picture.mime, meta.picture.data));
    var bodyLen = 0, i; for (i = 0; i < frames.length; i++) bodyLen += frames[i].length;
    var header = new Uint8Array(10);
    header.set(latin("ID3"), 0); header[3] = 3; header[4] = 0; header[5] = 0;
    header[6] = ((bodyLen >> 21) & 0x7f); header[7] = ((bodyLen >> 14) & 0x7f); header[8] = ((bodyLen >> 7) & 0x7f); header[9] = (bodyLen & 0x7f);
    var out = new Uint8Array(10 + bodyLen);
    out.set(header, 0); var o = 10;
    for (i = 0; i < frames.length; i++) { out.set(frames[i], o); o += frames[i].length; }
    return out;
  }
  function id3v2Tag(audio, meta) {
    var existingSz = findId3v2Size(audio);
    var rawAudio = existingSz > 0 && existingSz <= audio.length ? u8slice(audio, existingSz) : audio;
    var tag = buildId3v2TagBytes(meta);
    return concat(tag, rawAudio);
  }
  function readId3v2(bytes, containerName) {
    if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null;
    var total = findId3v2Size(bytes), out = { container: containerName || "mp3", title: "", artist: "", album: "", genre: "", lyrics: "", picture: null, trackNumber: "", trackTotal: "", discNumber: "", discTotal: "", albumArtist: "", year: "", releaseDate: "", isrc: "" };
    var o = 10, end = Math.min(bytes.length, total);
    while (o + 10 <= end) {
      var id = latinstr(u8slice(bytes, o, o + 4));
      var size = ((bytes[o + 4] << 24) | (bytes[o + 5] << 16) | (bytes[o + 6] << 8) | bytes[o + 7]) >>> 0;
      var dataStart = o + 10, dataEnd = dataStart + size;
      if (dataEnd > bytes.length) break;
      var data = u8slice(bytes, dataStart, dataEnd);
      if (id === "TIT2" || id === "TPE1" || id === "TALB" || id === "TCON" || id === "TPE2" || id === "TRCK" || id === "TPOS" || id === "TYER" || id === "TDRC" || id === "TSRC") {
        var text = "";
        var raw = u8slice(data, 1);
        if (data[0] === 3) text = utf8str(raw);
        else if (data[0] === 1) text = utf16lestr(raw);
        else text = latinstr(raw);
        if (id === "TIT2") out.title = text;
        else if (id === "TPE1") out.artist = text;
        else if (id === "TALB") out.album = text;
        else if (id === "TCON") out.genre = text;
        else if (id === "TPE2") out.albumArtist = text;
        else if (id === "TRCK") {
          var trkParts = text.split("/");
          out.trackNumber = trkParts[0];
          if (trkParts[1]) out.trackTotal = trkParts[1];
        } else if (id === "TPOS") {
          var dParts = text.split("/");
          out.discNumber = dParts[0];
          if (dParts[1]) out.discTotal = dParts[1];
        } else if (id === "TYER") {
          out.year = text;
          if (!out.releaseDate) out.releaseDate = text;
        } else if (id === "TDRC") {
          out.releaseDate = text;
          if (!out.year && /^\d{4}/.test(text)) out.year = text.slice(0, 4);
        } else if (id === "TSRC") {
          out.isrc = text;
        }
      } else if (id === "USLT" && data.length > 4) {
        var enc = data[0];
        var pU = 4;
        if (enc === 1 || enc === 2) {
          while (pU + 1 < data.length && (data[pU] !== 0 || data[pU + 1] !== 0)) pU += 2;
          pU += 2;
        } else {
          while (pU < data.length && data[pU] !== 0) pU++;
          pU++;
        }
        var lyrRaw = u8slice(data, pU);
        out.lyrics = enc === 3 ? utf8str(lyrRaw) : enc === 1 ? utf16lestr(lyrRaw) : latinstr(lyrRaw);
      } else if (id === "APIC") {
        var p = 1, mime = "";
        while (p < data.length && data[p] !== 0) { mime += String.fromCharCode(data[p]); p++; }
        p++; p++;
        while (p < data.length && data[p] !== 0) p++;
        p++;
        out.picture = { mime: mime || "image/jpeg", data: u8slice(data, p) };
      }
      o = dataEnd;
    }
    return out;
  }

  // ── MP4 box helpers ──────────────────────────────────────────────────────
  function parseBoxes(bytes, start, end) {
    var boxes = [], o = start;
    while (o + 8 <= end) {
      var size = ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
      var type = latinstr(u8slice(bytes, o + 4, o + 8));
      var header = 8;
      if (size === 1 && o + 16 <= end) {
        size = Number((((bytes[o + 8] >>> 0) << 24) | (bytes[o + 9] << 16) | (bytes[o + 10] << 8) | bytes[o + 11]) >>> 0) * 4294967296 + (((bytes[o + 12] << 24) | (bytes[o + 13] << 16) | (bytes[o + 14] << 8) | bytes[o + 15]) >>> 0);
        header = 16;
      } else if (size === 0) { size = end - o; }
      if (size < header || o + size > end) break;
      boxes.push({ type: type, start: o, header: header, size: size, payloadStart: o + header, payloadEnd: o + size });
      o += size;
    }
    return boxes;
  }
  function box(type, payload) {
    var out = new Uint8Array(8 + payload.length);
    out.set(u32be(8 + payload.length), 0); out.set(latin(String(type).substring(0, 4)), 4); out.set(payload, 8);
    return out;
  }
  function ilstDataItem(value, kind) {
    var payload, typeCode = 1;
    if (kind === "jpeg") { typeCode = 0x0000000d; payload = value; }
    else if (kind === "png") { typeCode = 0x0000000e; payload = value; }
    else { payload = utf8(value); }
    return box("data", concat(new Uint8Array(u32be(typeCode)), new Uint8Array(u32be(0)), payload));
  }
  function ilstTrknItem(num, total) {
    var p = new Uint8Array(8);
    var n = Number(num) || 0, t = Number(total) || 0;
    p[2] = (n >> 8) & 255; p[3] = n & 255;
    p[4] = (t >> 8) & 255; p[5] = t & 255;
    return box("data", concat(new Uint8Array(u32be(0)), new Uint8Array(u32be(0)), p));
  }
  function ilstDiskItem(num, total) {
    var p = new Uint8Array(6);
    var n = Number(num) || 0, t = Number(total) || 0;
    p[2] = (n >> 8) & 255; p[3] = n & 255;
    p[4] = (t >> 8) & 255; p[5] = t & 255;
    return box("data", concat(new Uint8Array(u32be(0)), new Uint8Array(u32be(0)), p));
  }
  function ilstFreeformIsrc(isrc) {
    var mean = box("mean", concat(new Uint8Array(u32be(0)), latin("com.apple.iTunes")));
    var name = box("name", concat(new Uint8Array(u32be(0)), latin("ISRC")));
    var data = ilstDataItem(isrc);
    return box("----", concat(mean, name, data));
  }
  var COPY = "\u00a9";
  function buildIlst(m) {
    var items = [];
    if (m.title) items.push(box(COPY + "nam", ilstDataItem(m.title)));
    if (m.artist) items.push(box(COPY + "ART", ilstDataItem(m.artist)));
    if (m.albumArtist) items.push(box("aART", ilstDataItem(m.albumArtist)));
    if (m.album) items.push(box(COPY + "alb", ilstDataItem(m.album)));
    if (m.genre) items.push(box(COPY + "gen", ilstDataItem(m.genre)));
    if (m.lyrics) items.push(box(COPY + "lyr", ilstDataItem(m.lyrics)));
    if (m.releaseDate || m.year) items.push(box(COPY + "day", ilstDataItem(String(m.releaseDate || m.year))));
    if (m.trackNumber) items.push(box("trkn", ilstTrknItem(m.trackNumber, m.trackTotal)));
    if (m.discNumber) items.push(box("disk", ilstDiskItem(m.discNumber, m.discTotal)));
    if (m.isrc) items.push(ilstFreeformIsrc(String(m.isrc).trim()));
    if (m.picture && m.picture.data && metaPicOk(m.picture)) items.push(box("covr", ilstDataItem(m.picture.data, /png/i.test(m.picture.mime || "") ? "png" : "jpeg")));
    return box("ilst", concat.apply(null, items));
  }
  function metaPicOk(pic) { return Boolean(pic && pic.data && pic.data.length); }
  function buildMeta(m) {
    var ilst = buildIlst(m);
    var hdlr = box("hdlr", u8slice(concat(new Uint8Array(u32be(0)), new Uint8Array(u32be(0)), latin("mdir"), new Uint8Array(12), new Uint8Array([0]))));
    return box("meta", concat(new Uint8Array(u32be(0)), hdlr, ilst));
  }
  function buildUdta(m) { return box("udta", buildMeta(m)); }
  function shiftSampleTableOffsets(bytes, start, end, thresholdOffset, delta) {
    if (!delta) return;
    var boxes = parseBoxes(bytes, start, end);
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i];
      if (b.type === "trak" || b.type === "mdia" || b.type === "minf" || b.type === "stbl" || b.type === "moof" || b.type === "traf") {
        shiftSampleTableOffsets(bytes, b.payloadStart, b.payloadEnd, thresholdOffset, delta);
      } else if (b.type === "stco") {
        if (b.payloadStart + 8 <= b.payloadEnd) {
          var count = ((bytes[b.payloadStart + 4] << 24) | (bytes[b.payloadStart + 5] << 16) | (bytes[b.payloadStart + 6] << 8) | bytes[b.payloadStart + 7]) >>> 0;
          var pos = b.payloadStart + 8;
          for (var j = 0; j < count && pos + 4 <= b.payloadEnd; j++, pos += 4) {
            var off = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
            if (off >= thresholdOffset) bytes.set(u32be((off + delta) >>> 0), pos);
          }
        }
      } else if (b.type === "co64") {
        if (b.payloadStart + 8 <= b.payloadEnd) {
          var count64 = ((bytes[b.payloadStart + 4] << 24) | (bytes[b.payloadStart + 5] << 16) | (bytes[b.payloadStart + 6] << 8) | bytes[b.payloadStart + 7]) >>> 0;
          var pos64 = b.payloadStart + 8;
          for (var k = 0; k < count64 && pos64 + 8 <= b.payloadEnd; k++, pos64 += 8) {
            var hi = ((bytes[pos64] << 24) | (bytes[pos64 + 1] << 16) | (bytes[pos64 + 2] << 8) | bytes[pos64 + 3]) >>> 0;
            var lo = ((bytes[pos64 + 4] << 24) | (bytes[pos64 + 5] << 16) | (bytes[pos64 + 6] << 8) | bytes[pos64 + 7]) >>> 0;
            var val = hi * 4294967296 + lo;
            if (val >= thresholdOffset) {
              var nextVal = val + delta;
              bytes.set(u32be(Math.floor(nextVal / 4294967296) >>> 0), pos64);
              bytes.set(u32be(nextVal >>> 0), pos64 + 4);
            }
          }
        }
      } else if (b.type === "tfhd") {
        if (b.payloadStart + 16 <= b.payloadEnd) {
          var flags = ((bytes[b.payloadStart + 1] << 16) | (bytes[b.payloadStart + 2] << 8) | bytes[b.payloadStart + 3]) >>> 0;
          if (flags & 0x000001) {
            var pTf = b.payloadStart + 8;
            var hiTf = ((bytes[pTf] << 24) | (bytes[pTf + 1] << 16) | (bytes[pTf + 2] << 8) | bytes[pTf + 3]) >>> 0;
            var loTf = ((bytes[pTf + 4] << 24) | (bytes[pTf + 5] << 16) | (bytes[pTf + 6] << 8) | bytes[pTf + 7]) >>> 0;
            var baseOff = hiTf * 4294967296 + loTf;
            if (baseOff >= thresholdOffset) {
              var nextBase = baseOff + delta;
              bytes.set(u32be(Math.floor(nextBase / 4294967296) >>> 0), pTf);
              bytes.set(u32be(nextBase >>> 0), pTf + 4);
            }
          }
        }
      }
    }
  }
  function rebuildWithTags(bytes, moov, m) {
    var inner = parseBoxes(bytes, moov.payloadStart, moov.payloadEnd);
    var udta = null, i;
    for (i = 0; i < inner.length; i++) if (inner[i].type === "udta") { udta = inner[i]; break; }
    var before = u8slice(bytes, 0, moov.start);
    var after = new Uint8Array(u8slice(bytes, moov.payloadEnd));
    var rawInner = [];
    for (i = 0; i < inner.length; i++) rawInner.push(new Uint8Array(u8slice(bytes, inner[i].start, inner[i].start + inner[i].size)));
    var newInner;
    if (udta) {
      var udtaInner = parseBoxes(bytes, udta.payloadStart, udta.payloadEnd);
      var metaIdx = -1;
      for (i = 0; i < udtaInner.length; i++) if (udtaInner[i].type === "meta") { metaIdx = i; break; }
      var udtaRaw = [];
      for (i = 0; i < udtaInner.length; i++) udtaRaw.push(u8slice(bytes, udtaInner[i].start, udtaInner[i].start + udtaInner[i].size));
      var rebuiltUdta;
      if (metaIdx >= 0) rebuiltUdta = box("udta", concat.apply(null, udtaRaw.slice(0, metaIdx).concat([buildMeta(m)]).concat(udtaRaw.slice(metaIdx + 1))));
      else rebuiltUdta = box("udta", concat.apply(null, udtaRaw.concat([buildMeta(m)])));
      var udtaIdx = -1;
      for (i = 0; i < inner.length; i++) if (inner[i].type === "udta") { udtaIdx = i; break; }
      newInner = rawInner.slice(); newInner[udtaIdx] = rebuiltUdta;
    } else {
      newInner = rawInner.concat([buildUdta(m)]);
    }
    var newMoov = box("moov", concat.apply(null, newInner));
    var delta = newMoov.length - moov.size;
    if (delta !== 0 && after.length > 0) {
      shiftSampleTableOffsets(newMoov, 8, newMoov.length, moov.payloadEnd, delta);
      shiftSampleTableOffsets(after, 0, after.length, moov.payloadEnd, delta);
    }
    return concat(before, newMoov, after);
  }
  function mp4IlstTag(audio, meta) {
    var top = parseBoxes(audio, 0, audio.length), moov = null, i;
    for (i = 0; i < top.length; i++) if (top[i].type === "moov") { moov = top[i]; break; }
    if (moov) return rebuildWithTags(audio, moov, meta);
    return concat(box("moov", buildUdta(meta)), audio);
  }

  // ── Vorbis Comments + Picture (shared by FLAC & Ogg Opus) ───────────────
  function buildVorbisCommentPayload(m, includeBase64Pic) {
    var comments = [];
    if (m.title) comments.push("TITLE=" + m.title);
    if (m.artist) comments.push("ARTIST=" + m.artist);
    if (m.album) comments.push("ALBUM=" + m.album);
    if (m.albumArtist) comments.push("ALBUMARTIST=" + m.albumArtist);
    if (m.genre) comments.push("GENRE=" + m.genre);
    var dt = String(m.releaseDate || m.year || "").trim();
    if (dt) comments.push("DATE=" + dt);
    if (m.trackNumber) comments.push("TRACKNUMBER=" + String(m.trackNumber));
    if (m.trackTotal) comments.push("TRACKTOTAL=" + String(m.trackTotal));
    if (m.discNumber) comments.push("DISCNUMBER=" + String(m.discNumber));
    if (m.discTotal) comments.push("DISCTOTAL=" + String(m.discTotal));
    if (m.isrc) comments.push("ISRC=" + String(m.isrc).trim());
    if (m.lyrics) comments.push("LYRICS=" + m.lyrics);
    if (includeBase64Pic && m.picture && m.picture.data && m.picture.data.length) {
      var picB = buildFlacPicturePayload(m.picture);
      comments.push("METADATA_BLOCK_PICTURE=" + toBase64(picB));
    }

    var vendor = utf8("Muchi");
    var parts = [new Uint8Array(u32le(vendor.length)), vendor, new Uint8Array(u32le(comments.length))];
    for (var i = 0; i < comments.length; i++) {
      var cb = utf8(comments[i]);
      parts.push(new Uint8Array(u32le(cb.length)), cb);
    }
    return concat.apply(null, parts);
  }

  function buildFlacPicturePayload(picture) {
    var mimeStr = (picture && picture.mime) || "image/jpeg";
    var mimeB = utf8(mimeStr);
    var imgData = (picture && picture.data) || new Uint8Array(0);
    return concat(
      new Uint8Array(u32be(3)),
      new Uint8Array(u32be(mimeB.length)),
      mimeB,
      new Uint8Array(u32be(0)), // desc len
      new Uint8Array(u32be(0)), // width
      new Uint8Array(u32be(0)), // height
      new Uint8Array(u32be(0)), // depth
      new Uint8Array(u32be(0)), // colors
      new Uint8Array(u32be(imgData.length)),
      imgData
    );
  }

  function parseVorbisCommentPayload(payload, targetOut) {
    if (payload.length < 8) return;
    var vLen = ((payload[0]) | (payload[1] << 8) | (payload[2] << 16) | (payload[3] << 24)) >>> 0;
    var p = 4 + vLen;
    if (p + 4 > payload.length) return;
    var cCount = ((payload[p]) | (payload[p + 1] << 8) | (payload[p + 2] << 16) | (payload[p + 3] << 24)) >>> 0;
    p += 4;
    for (var i = 0; i < cCount && p + 4 <= payload.length; i++) {
      var len = ((payload[p]) | (payload[p + 1] << 8) | (payload[p + 2] << 16) | (payload[p + 3] << 24)) >>> 0;
      p += 4;
      if (p + len > payload.length) break;
      var line = utf8str(u8slice(payload, p, p + len));
      p += len;
      var eq = line.indexOf("=");
      if (eq <= 0) continue;
      var k = line.slice(0, eq).toUpperCase();
      var v = line.slice(eq + 1);
      if (k === "TITLE") targetOut.title = v;
      else if (k === "ARTIST") targetOut.artist = v;
      else if (k === "ALBUM") targetOut.album = v;
      else if (k === "ALBUMARTIST") targetOut.albumArtist = v;
      else if (k === "GENRE") targetOut.genre = v;
      else if (k === "DATE") { targetOut.releaseDate = v; if (/^\d{4}/.test(v)) targetOut.year = v.slice(0, 4); }
      else if (k === "TRACKNUMBER") targetOut.trackNumber = v;
      else if (k === "TRACKTOTAL") targetOut.trackTotal = v;
      else if (k === "DISCNUMBER") targetOut.discNumber = v;
      else if (k === "DISCTOTAL") targetOut.discTotal = v;
      else if (k === "ISRC") targetOut.isrc = v;
      else if (k === "LYRICS" || k === "UNSYNCEDLYRICS") targetOut.lyrics = v;
      else if (k === "METADATA_BLOCK_PICTURE" && !targetOut.picture) {
        var pic = parseFlacPicturePayload(fromBase64(v));
        if (pic) targetOut.picture = pic;
      }
    }
  }

  function parseFlacPicturePayload(p) {
    if (!p || p.length < 32) return null;
    var mimeLen = ((p[4] << 24) | (p[5] << 16) | (p[6] << 8) | p[7]) >>> 0;
    var pos = 8;
    if (pos + mimeLen + 4 > p.length) return null;
    var mime = latinstr(u8slice(p, pos, pos + mimeLen)) || "image/jpeg";
    pos += mimeLen;
    var descLen = ((p[pos] << 24) | (p[pos + 1] << 16) | (p[pos + 2] << 8) | p[pos + 3]) >>> 0;
    pos += 4 + descLen + 16; // skip w/h/depth/colors
    if (pos + 4 > p.length) return null;
    var imgLen = ((p[pos] << 24) | (p[pos + 1] << 16) | (p[pos + 2] << 8) | p[pos + 3]) >>> 0;
    pos += 4;
    if (pos + imgLen > p.length) return null;
    return { mime: mime, data: u8slice(p, pos, pos + imgLen) };
  }

  function flacBlockHeader(isLast, type, len) {
    var b0 = (isLast ? 0x80 : 0x00) | (type & 0x7f);
    return new Uint8Array([b0].concat(u24be(len)));
  }

  function flacTag(audio, meta) {
    if (audio.length < 42 || latinstr(u8slice(audio, 0, 4)) !== "fLaC") return audio;
    var pos = 4, streamInfo = null;
    while (pos + 4 <= audio.length) {
      var hdr = audio[pos];
      var isLast = (hdr & 0x80) !== 0;
      var type = hdr & 0x7f;
      var len = (audio[pos + 1] << 16) | (audio[pos + 2] << 8) | audio[pos + 3];
      pos += 4;
      if (pos + len > audio.length) return audio;
      if (type === 0 && !streamInfo) streamInfo = u8slice(audio, pos, pos + len);
      pos += len;
      if (isLast) break;
    }
    if (!streamInfo) return audio;
    var frames = u8slice(audio, pos);
    var vcPayload = buildVorbisCommentPayload(meta || {}, false);
    var hasPic = Boolean(meta && meta.picture && meta.picture.data && meta.picture.data.length);
    var parts = [
      latin("fLaC"),
      flacBlockHeader(false, 0, streamInfo.length), streamInfo,
      flacBlockHeader(!hasPic, 4, vcPayload.length), vcPayload
    ];
    if (hasPic) {
      var picPayload = buildFlacPicturePayload(meta.picture);
      parts.push(flacBlockHeader(true, 6, picPayload.length), picPayload);
    }
    parts.push(frames);
    return concat.apply(null, parts);
  }

  function readFlac(bytes) {
    if (bytes.length < 42 || latinstr(u8slice(bytes, 0, 4)) !== "fLaC") return null;
    var out = { container: "flac", title: "", artist: "", album: "", genre: "", lyrics: "", picture: null, trackNumber: "", trackTotal: "", discNumber: "", discTotal: "", albumArtist: "", year: "", releaseDate: "", isrc: "" };
    var pos = 4;
    while (pos + 4 <= bytes.length) {
      var hdr = bytes[pos];
      var isLast = (hdr & 0x80) !== 0;
      var type = hdr & 0x7f;
      var len = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
      pos += 4;
      if (pos + len > bytes.length) break;
      var payload = u8slice(bytes, pos, pos + len);
      if (type === 4) parseVorbisCommentPayload(payload, out);
      else if (type === 6 && !out.picture) out.picture = parseFlacPicturePayload(payload);
      pos += len;
      if (isLast) break;
    }
    return out;
  }

  // ── WAV (RIFF LIST/INFO + id3  chunk) ────────────────────────────────────
  function wavTag(audio, meta) {
    if (audio.length < 12 || latinstr(u8slice(audio, 0, 4)) !== "RIFF" || latinstr(u8slice(audio, 8, 12)) !== "WAVE") {
      return audio;
    }
    var chunks = [u8slice(audio, 0, 12)];
    var pos = 12;
    while (pos + 8 <= audio.length) {
      var cid = latinstr(u8slice(audio, pos, pos + 4));
      var cSize = ((audio[pos + 4]) | (audio[pos + 5] << 8) | (audio[pos + 6] << 16) | (audio[pos + 7] << 24)) >>> 0;
      var padded = cSize + (cSize & 1);
      var end = Math.min(audio.length, pos + 8 + padded);
      if (cid !== "LIST" && cid !== "id3 " && cid !== "ID3 ") {
        chunks.push(u8slice(audio, pos, end));
      }
      pos += 8 + padded;
    }

    meta = meta || {};
    var infoItems = [];
    function pushInfo(fourCC, val) {
      if (!val) return;
      var vb = concat(utf8(String(val)), new Uint8Array([0]));
      var rec = [latin(fourCC), new Uint8Array(u32le(vb.length)), vb];
      if (vb.length & 1) rec.push(new Uint8Array([0]));
      infoItems.push(concat.apply(null, rec));
    }
    pushInfo("INAM", meta.title);
    pushInfo("IART", meta.artist);
    pushInfo("IPRD", meta.album);
    pushInfo("IGNR", meta.genre);
    pushInfo("ICRD", meta.releaseDate || meta.year);
    if (meta.trackNumber) pushInfo("ITRK", String(meta.trackNumber));
    if (meta.isrc) pushInfo("ISRC", String(meta.isrc).trim());

    if (infoItems.length) {
      var listBody = concat.apply(null, [latin("INFO")].concat(infoItems));
      chunks.push(latin("LIST"), new Uint8Array(u32le(listBody.length)), listBody);
      if (listBody.length & 1) chunks.push(new Uint8Array([0]));
    }

    var id3Bytes = buildId3v2TagBytes(meta);
    chunks.push(latin("id3 "), new Uint8Array(u32le(id3Bytes.length)), id3Bytes);
    if (id3Bytes.length & 1) chunks.push(new Uint8Array([0]));

    var combined = concat.apply(null, chunks);
    combined.set(u32le(Math.max(0, combined.length - 8)), 4);
    return combined;
  }

  function readWav(bytes) {
    if (bytes.length < 12 || latinstr(u8slice(bytes, 0, 4)) !== "RIFF" || latinstr(u8slice(bytes, 8, 12)) !== "WAVE") return null;
    var out = { container: "wav", title: "", artist: "", album: "", genre: "", lyrics: "", picture: null, trackNumber: "", trackTotal: "", discNumber: "", discTotal: "", albumArtist: "", year: "", releaseDate: "", isrc: "" };
    var pos = 12;
    while (pos + 8 <= bytes.length) {
      var cid = latinstr(u8slice(bytes, pos, pos + 4));
      var cSize = ((bytes[pos + 4]) | (bytes[pos + 5] << 8) | (bytes[pos + 6] << 16) | (bytes[pos + 7] << 24)) >>> 0;
      var bodyStart = pos + 8;
      var bodyEnd = Math.min(bytes.length, bodyStart + cSize);
      if ((cid === "id3 " || cid === "ID3 ") && bodyEnd > bodyStart + 10) {
        var parsed = readId3v2(u8slice(bytes, bodyStart, bodyEnd), "wav");
        if (parsed) return parsed;
      } else if (cid === "LIST" && bodyStart + 4 <= bodyEnd && latinstr(u8slice(bytes, bodyStart, bodyStart + 4)) === "INFO") {
        var ip = bodyStart + 4;
        while (ip + 8 <= bodyEnd) {
          var fk = latinstr(u8slice(bytes, ip, ip + 4));
          var fl = ((bytes[ip + 4]) | (bytes[ip + 5] << 8) | (bytes[ip + 6] << 16) | (bytes[ip + 7] << 24)) >>> 0;
          var valRaw = u8slice(bytes, ip + 8, Math.min(bodyEnd, ip + 8 + fl));
          var z = valRaw.indexOf(0);
          var vs = utf8str(z >= 0 ? u8slice(valRaw, 0, z) : valRaw);
          if (fk === "INAM") out.title = vs;
          else if (fk === "IART") out.artist = vs;
          else if (fk === "IPRD") out.album = vs;
          else if (fk === "IGNR") out.genre = vs;
          else if (fk === "ICRD") { out.releaseDate = vs; if (/^\d{4}/.test(vs)) out.year = vs.slice(0, 4); }
          else if (fk === "ITRK") out.trackNumber = vs;
          else if (fk === "ISRC") out.isrc = vs;
          ip += 8 + fl + (fl & 1);
        }
      }
      pos += 8 + cSize + (cSize & 1);
    }
    return out;
  }

  // ── Ogg Opus Comment Rewriter (CRC-32 page rebuild) ──────────────────────
  function oggCrc32(pageBytes) {
    var crc = 0;
    for (var i = 0; i < pageBytes.length; i++) {
      crc = (crc ^ ((pageBytes[i] & 0xff) << 24)) >>> 0;
      for (var b = 0; b < 8; b++) {
        crc = (crc & 0x80000000) ? (((crc << 1) ^ 0x04c11db7) >>> 0) : ((crc << 1) >>> 0);
      }
    }
    return crc >>> 0;
  }

  function opusTag(audio, meta) {
    if (audio.length < 56 || latinstr(u8slice(audio, 0, 4)) !== "OggS") return audio;
    var p0Segs = audio[26], p0Body = 0, i;
    for (i = 0; i < p0Segs && 27 + i < audio.length; i++) p0Body += audio[27 + i];
    var p1Start = 27 + p0Segs + p0Body;
    if (p1Start + 27 >= audio.length || latinstr(u8slice(audio, p1Start, p1Start + 4)) !== "OggS") return audio;
    var p1Segs = audio[p1Start + 26];
    var p1BodyStart = p1Start + 27 + p1Segs;
    if (p1BodyStart + 8 > audio.length || latinstr(u8slice(audio, p1BodyStart, p1BodyStart + 8)) !== "OpusTags") return audio;

    // Walk all existing OpusTags pages (in case input already spans multiple continuation pages)
    var cur = p1Start, oldTagPages = 0;
    while (cur + 27 <= audio.length && latinstr(u8slice(audio, cur, cur + 4)) === "OggS") {
      if (oldTagPages > 0 && (audio[cur + 5] & 0x01) === 0) break;
      var cSegs = audio[cur + 26];
      if (cur + 27 + cSegs > audio.length) break;
      var cBody = 0, lastSeg = 0;
      for (i = 0; i < cSegs; i++) {
        lastSeg = audio[cur + 27 + i];
        cBody += lastSeg;
      }
      var nextOff = cur + 27 + cSegs + cBody;
      if (nextOff > audio.length) break;
      oldTagPages++;
      cur = nextOff;
      if (cSegs === 0 || lastSeg < 255) break;
    }
    var p2Start = cur;

    var packet = concat(latin("OpusTags"), buildVorbisCommentPayload(meta || {}, true));
    var version = audio[p1Start + 4];
    var serialBytes = u8slice(audio, p1Start + 14, p1Start + 18);
    var startSeq = ((audio[p1Start + 18]) | (audio[p1Start + 19] << 8) | (audio[p1Start + 20] << 16) | (audio[p1Start + 21] << 24)) >>> 0;

    // Split across Ogg pages (<= 254 * 255 = 64770 bytes per page so segment count never exceeds 255)
    var MAX_PAGE_BYTES = 254 * 255;
    var tagPages = [];
    var off = 0, seq = startSeq, cont = false;
    while (off < packet.length || !cont) {
      var chunkLen = Math.min(MAX_PAGE_BYTES, packet.length - off);
      var finishes = (off + chunkLen >= packet.length);
      var laces = [];
      var rem = chunkLen;
      while (rem >= 255) { laces.push(255); rem -= 255; }
      if (finishes) laces.push(rem);
      var hdr = new Uint8Array(27);
      hdr.set(latin("OggS"), 0);
      hdr[4] = version;
      hdr[5] = cont ? 0x01 : 0x00;
      if (!finishes) {
        // RFC 3533 §6: unfinished packet spanning page uses granule_position = -1
        for (i = 6; i < 14; i++) hdr[i] = 0xff;
      }
      hdr.set(serialBytes, 14);
      hdr.set(u32le(seq >>> 0), 18);
      hdr[26] = laces.length;
      var page = concat(hdr, new Uint8Array(laces), u8slice(packet, off, off + chunkLen));
      page.set(u32le(oggCrc32(page)), 22);
      tagPages.push(page);
      seq++;
      off += chunkLen;
      cont = true;
      if (finishes) break;
    }

    var tailBytes = u8slice(audio, p2Start);
    var extraPages = tagPages.length - oldTagPages;
    if (extraPages !== 0 && tailBytes.length > 0) {
      var renumbered = [];
      var tp = 0;
      while (tp + 27 <= tailBytes.length && latinstr(u8slice(tailBytes, tp, tp + 4)) === "OggS") {
        var tSegs = tailBytes[tp + 26];
        if (tp + 27 + tSegs > tailBytes.length) break;
        var tBody = 0;
        for (i = 0; i < tSegs; i++) tBody += tailBytes[tp + 27 + i];
        var tEnd = tp + 27 + tSegs + tBody;
        if (tEnd > tailBytes.length) break;
        var pg = new Uint8Array(u8slice(tailBytes, tp, tEnd));
        var oldSeq = ((pg[18]) | (pg[19] << 8) | (pg[20] << 16) | (pg[21] << 24)) >>> 0;
        pg.set(u32le((oldSeq + extraPages) >>> 0), 18);
        pg[22] = 0; pg[23] = 0; pg[24] = 0; pg[25] = 0;
        pg.set(u32le(oggCrc32(pg)), 22);
        renumbered.push(pg);
        tp = tEnd;
      }
      if (tp < tailBytes.length) renumbered.push(u8slice(tailBytes, tp));
      tailBytes = concat.apply(null, renumbered);
    }

    return concat.apply(null, [u8slice(audio, 0, p1Start)].concat(tagPages).concat([tailBytes]));
  }

  function readOpus(bytes) {
    if (bytes.length < 56 || latinstr(u8slice(bytes, 0, 4)) !== "OggS") return null;
    var p0Segs = bytes[26], p0Body = 0, i;
    for (i = 0; i < p0Segs && 27 + i < bytes.length; i++) p0Body += bytes[27 + i];
    var p1Start = 27 + p0Segs + p0Body;
    if (p1Start + 27 >= bytes.length || latinstr(u8slice(bytes, p1Start, p1Start + 4)) !== "OggS") return null;
    var cur = p1Start, chunks = [], pageIdx = 0;
    while (cur + 27 <= bytes.length && latinstr(u8slice(bytes, cur, cur + 4)) === "OggS") {
      if (pageIdx > 0 && (bytes[cur + 5] & 0x01) === 0) break;
      var cSegs = bytes[cur + 26];
      if (cur + 27 + cSegs > bytes.length) break;
      var cBody = 0, lastSeg = 0;
      for (i = 0; i < cSegs; i++) {
        lastSeg = bytes[cur + 27 + i];
        cBody += lastSeg;
      }
      var bodyStart = cur + 27 + cSegs;
      var bodyEnd = Math.min(bytes.length, bodyStart + cBody);
      chunks.push(u8slice(bytes, bodyStart, bodyEnd));
      cur = bodyEnd;
      pageIdx++;
      if (cSegs === 0 || lastSeg < 255) break;
    }
    var tagPacket = concat.apply(null, chunks);
    if (tagPacket.length < 8 || latinstr(u8slice(tagPacket, 0, 8)) !== "OpusTags") return null;
    var out = { container: "opus", title: "", artist: "", album: "", genre: "", lyrics: "", picture: null, trackNumber: "", trackTotal: "", discNumber: "", discTotal: "", albumArtist: "", year: "", releaseDate: "", isrc: "" };
    parseVorbisCommentPayload(u8slice(tagPacket, 8), out);
    return out;
  }

  function embed(u8, ext, meta) {
    var e = String(ext || "").toLowerCase();
    if (e === "mp3" || e === "mp2") return id3v2Tag(u8, meta);
    if (e === "m4a" || e === "aac" || e === "mp4" || e === "m4b" || e === "alac") return mp4IlstTag(u8, meta);
    if (e === "flac") return flacTag(u8, meta);
    if (e === "wav") return wavTag(u8, meta);
    if (e === "opus" || e === "ogg") return opusTag(u8, meta);
    return u8;
  }
  function read(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return readId3v2(bytes, "mp3");
    if (bytes.length >= 4 && latinstr(u8slice(bytes, 0, 4)) === "fLaC") return readFlac(bytes);
    if (bytes.length >= 12 && latinstr(u8slice(bytes, 0, 4)) === "RIFF" && latinstr(u8slice(bytes, 8, 12)) === "WAVE") return readWav(bytes);
    if (bytes.length >= 4 && latinstr(u8slice(bytes, 0, 4)) === "OggS") {
      var op = readOpus(bytes);
      if (op) return op;
    }
    var top = parseBoxes(bytes, 0, bytes.length), moov = null, i;
    for (i = 0; i < top.length; i++) if (top[i].type === "moov") { moov = top[i]; break; }
    if (!moov) return { container: "unknown", title: "", artist: "", album: "", genre: "", lyrics: "", picture: null };
    var inner = parseBoxes(bytes, moov.payloadStart, moov.payloadEnd), udta = null;
    for (i = 0; i < inner.length; i++) if (inner[i].type === "udta") { udta = inner[i]; break; }
    var out = { container: "mp4", title: "", artist: "", album: "", genre: "", lyrics: "", picture: null, trackNumber: "", trackTotal: "", discNumber: "", discTotal: "", albumArtist: "", year: "", releaseDate: "", isrc: "" };
    if (!udta) return out;
    var udtai = parseBoxes(bytes, udta.payloadStart, udta.payloadEnd), meta = null;
    for (i = 0; i < udtai.length; i++) if (udtai[i].type === "meta") { meta = udtai[i]; break; }
    if (!meta) return out;
    var metai = parseBoxes(bytes, meta.payloadStart + 4, meta.payloadEnd), ilst = null;
    for (i = 0; i < metai.length; i++) if (metai[i].type === "ilst") { ilst = metai[i]; break; }
    if (!ilst) return out;
    var items = parseBoxes(bytes, ilst.payloadStart, ilst.payloadEnd);
    for (i = 0; i < items.length; i++) {
      if (items[i].type === "----") {
        var fKids = parseBoxes(bytes, items[i].payloadStart, items[i].payloadEnd);
        var fName = "", fVal = "";
        for (var fk = 0; fk < fKids.length; fk++) {
          if (fKids[fk].type === "name" && fKids[fk].payloadStart + 4 <= fKids[fk].payloadEnd) fName = latinstr(u8slice(bytes, fKids[fk].payloadStart + 4, fKids[fk].payloadEnd));
          else if (fKids[fk].type === "data" && fKids[fk].payloadStart + 8 <= fKids[fk].payloadEnd) fVal = utf8str(u8slice(bytes, fKids[fk].payloadStart + 8, fKids[fk].payloadEnd));
        }
        if (fName.toUpperCase() === "ISRC" && fVal) out.isrc = fVal;
        continue;
      }
      var kids = parseBoxes(bytes, items[i].payloadStart, items[i].payloadEnd), dataBox = null, k;
      for (k = 0; k < kids.length; k++) if (kids[k].type === "data") { dataBox = kids[k]; break; }
      if (!dataBox) continue;
      var tCode = ((bytes[dataBox.payloadStart] << 24) | (bytes[dataBox.payloadStart + 1] << 16) | (bytes[dataBox.payloadStart + 2] << 8) | bytes[dataBox.payloadStart + 3]) >>> 0;
      var value = u8slice(bytes, dataBox.payloadStart + 8, dataBox.payloadEnd);
      if (items[i].type === COPY + "nam") out.title = utf8str(value);
      else if (items[i].type === COPY + "ART") out.artist = utf8str(value);
      else if (items[i].type === "aART") out.albumArtist = utf8str(value);
      else if (items[i].type === COPY + "alb") out.album = utf8str(value);
      else if (items[i].type === COPY + "gen") out.genre = utf8str(value);
      else if (items[i].type === COPY + "lyr") out.lyrics = utf8str(value);
      else if (items[i].type === COPY + "day") {
        out.releaseDate = utf8str(value);
        if (/^\d{4}/.test(out.releaseDate)) out.year = out.releaseDate.slice(0, 4);
      }
      else if (items[i].type === "trkn") {
        if (value.length >= 4) {
          var tn = ((value[2] << 8) | value[3]) >>> 0;
          if (tn > 0) out.trackNumber = String(tn);
        }
        if (value.length >= 6) {
          var tt = ((value[4] << 8) | value[5]) >>> 0;
          if (tt > 0) out.trackTotal = String(tt);
        }
      }
      else if (items[i].type === "disk") {
        if (value.length >= 4) {
          var dn = ((value[2] << 8) | value[3]) >>> 0;
          if (dn > 0) out.discNumber = String(dn);
        }
        if (value.length >= 6) {
          var dt = ((value[4] << 8) | value[5]) >>> 0;
          if (dt > 0) out.discTotal = String(dt);
        }
      }
      else if (items[i].type === "covr") out.picture = { mime: tCode === 0x0e ? "image/png" : "image/jpeg", data: value };
    }
    return out;
  }

  g.MuchiMeta = { embed: embed, read: read, id3v2Tag: id3v2Tag, mp4IlstTag: mp4IlstTag, flacTag: flacTag, wavTag: wavTag, opusTag: opusTag };
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
