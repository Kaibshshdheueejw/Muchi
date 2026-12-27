package app.muchi.music;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;

import com.naman14.androidlame.AndroidLame;
import com.naman14.androidlame.LameBuilder;

import io.github.jaredmdobson.concentus.OpusApplication;
import io.github.jaredmdobson.concentus.OpusDecoder;
import io.github.jaredmdobson.concentus.OpusEncoder;
import io.github.jaredmdobson.concentus.OpusSignal;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * On-device audio container transcoder (MediaExtractor + MediaCodec PCM +
 * TAndroidLame MP3 320 kbps + Concentus Ogg Opus 160 kbps + FLAC/WAV/ALAC/AAC)
 * and multi-container binary tagger (FLAC VorbisComment + PICTURE,
 * MP4/M4A/ALAC ilst + stco/co64 shift, MP3 ID3v2.3, WAV RIFF LIST/INFO + id3,
 * Ogg OpusTags).
 */
final class MuchiAudioTranscoderTag {

    static final class TagMetadata {
        String title = "";
        String artist = "";
        String album = "";
        String albumArtist = "";
        String genre = "";
        String releaseDate = "";
        String isrc = "";
        String lyrics = "";
        int year = 0;
        int trackNumber = 0;
        int trackTotal = 0;
        int discNumber = 0;
        int discTotal = 0;
        byte[] artworkBytes = null;
        String artworkMime = "image/jpeg";
    }

    static final class ProcessResult {
        final File file;
        final String mime;
        final String ext;
        ProcessResult(File file, String mime, String ext) {
            this.file = file;
            this.mime = mime;
            this.ext = ext;
        }
    }

    private MuchiAudioTranscoderTag() {}

    static String normalizeTargetFormat(String raw) {
        if (raw == null) return "";
        String f = raw.trim().toLowerCase(Locale.ROOT);
        if (f.isEmpty() || "auto".equals(f)) return "";
        if ("flac".equals(f)) return "flac";
        if ("wav".equals(f) || "wave".equals(f)) return "wav";
        if ("alac".equals(f)) return "alac";
        if ("mp3".equals(f)) return "mp3";
        if ("m4a".equals(f) || "aac".equals(f)) return "m4a";
        if ("opus".equals(f) || "ogg".equals(f) || "webm".equals(f)) return "opus";
        return "";
    }

    static String detectContainer(File file, String mimeHint) {
        byte[] head = new byte[64];
        int read = 0;
        if (file != null && file.isFile()) {
            try (InputStream in = new FileInputStream(file)) {
                read = in.read(head);
            } catch (Exception ignored) {}
        }
        if (read >= 4) {
            if (head[0] == 'f' && head[1] == 'L' && head[2] == 'a' && head[3] == 'C') return "flac";
            if (head[0] == 'R' && head[1] == 'I' && head[2] == 'F' && head[3] == 'F') return "wav";
            if (head[0] == 'O' && head[1] == 'g' && head[2] == 'g' && head[3] == 'S') {
                if (read >= 36 && head[26] > 0) {
                    int bodyOff = 27 + (head[26] & 0xFF);
                    if (bodyOff + 8 <= read && new String(head, bodyOff, 8, StandardCharsets.US_ASCII).equals("OpusHead")) {
                        return "opus";
                    }
                    if (bodyOff + 7 <= read && head[bodyOff] == 0x01 && new String(head, bodyOff + 1, 6, StandardCharsets.US_ASCII).equals("vorbis")) {
                        return "ogg";
                    }
                }
                return "opus";
            }
            if (head[0] == 0x1A && head[1] == 0x45 && head[2] == (byte) 0xDF && head[3] == (byte) 0xA3) return "webm";
            if (head[0] == 'I' && head[1] == 'D' && head[2] == '3') return "mp3";
            if ((head[0] & 0xFF) == 0xFF && (head[1] & 0xE0) == 0xE0 && (head[1] & 0x06) != 0) return "mp3";
            if (read >= 8 && head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p') {
                return isMp4Alac(file) ? "alac" : "m4a";
            }
        }
        String m = mimeHint == null ? "" : mimeHint.toLowerCase(Locale.ROOT);
        if (m.contains("flac")) return "flac";
        if (m.contains("wav")) return "wav";
        if (m.contains("alac")) return "alac";
        if (m.contains("mpeg") || m.contains("mp3")) return "mp3";
        if (m.contains("opus")) return "opus";
        if (m.contains("ogg")) return "ogg";
        if (m.contains("webm")) return "webm";
        return "m4a";
    }

    static String mimeForFormat(String fmt) {
        if ("flac".equals(fmt)) return "audio/flac";
        if ("wav".equals(fmt)) return "audio/wav";
        if ("alac".equals(fmt) || "m4a".equals(fmt)) return "audio/mp4";
        if ("mp3".equals(fmt)) return "audio/mpeg";
        if ("opus".equals(fmt)) return "audio/ogg";
        if ("webm".equals(fmt)) return "audio/webm";
        return "audio/mp4";
    }

    static String extForFormat(String fmt) {
        if ("flac".equals(fmt)) return "flac";
        if ("wav".equals(fmt)) return "wav";
        if ("mp3".equals(fmt)) return "mp3";
        if ("opus".equals(fmt)) return "opus";
        if ("webm".equals(fmt)) return "webm";
        return "m4a";
    }

    static byte[] fetchArtworkBytes(String artworkUrl, String artworkDataUri) {
        if (artworkDataUri != null && !artworkDataUri.trim().isEmpty()) {
            try {
                String raw = artworkDataUri.trim();
                int comma = raw.indexOf(',');
                if (raw.startsWith("data:") && comma >= 0) {
                    raw = raw.substring(comma + 1);
                }
                byte[] decoded = android.util.Base64.decode(raw, android.util.Base64.DEFAULT);
                if (decoded != null && decoded.length > 64) return decoded;
            } catch (Exception ignored) {}
        }
        if (artworkUrl == null || artworkUrl.trim().isEmpty()) return null;
        String url = artworkUrl.trim();
        if (url.startsWith("/api/")) {
            url = "https://muchi.twiarimascord.workers.dev" + url;
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) return null;
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL(url).openConnection();
            con.setConnectTimeout(5000);
            con.setReadTimeout(7000);
            con.setInstanceFollowRedirects(true);
            con.setRequestProperty("User-Agent", "Muchi/1.10.4");
            if (con.getResponseCode() >= 200 && con.getResponseCode() < 300) {
                try (InputStream in = con.getInputStream()) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[16384];
                    int n;
                    int total = 0;
                    while ((n = in.read(buf)) > 0 && total < 2 * 1024 * 1024) {
                        out.write(buf, 0, n);
                        total += n;
                    }
                    byte[] res = out.toByteArray();
                    if (res.length > 64) return res;
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (con != null) con.disconnect();
        }
        return null;
    }

    static ProcessResult transcodeAndTag(File srcFile, File outDir, String baseNameNoExt, String srcMime,
                                         String requestedTargetFormat, boolean embedMetadata, TagMetadata meta) throws IOException {
        String detected = detectContainer(srcFile, srcMime);
        String targetFmt = normalizeTargetFormat(requestedTargetFormat);
        String activeFmt = targetFmt.isEmpty() ? detected : targetFmt;
        File workFile = srcFile;
        File tempCreated = null;

        boolean needsTranscode = !targetFmt.isEmpty() && !targetFmt.equals(detected);
        if ("alac".equals(targetFmt) && "m4a".equals(detected)) {
            needsTranscode = !isMp4Alac(srcFile);
        }

        if (needsTranscode) {
            File converted = transcodeAudioFile(srcFile, outDir, baseNameNoExt + "." + System.nanoTime(), detected, targetFmt);
            if (converted == null || !converted.isFile() || converted.length() <= 4096L) {
                if (converted != null && converted.exists()) converted.delete();
                throw new IOException("Failed to transcode audio from " + detected + " to " + targetFmt);
            }
            String convFmt = detectContainer(converted, mimeForFormat(targetFmt));
            if (!targetFmt.equals(convFmt)) {
                converted.delete();
                throw new IOException("Transcoded output container mismatch: expected " + targetFmt + ", got " + convFmt);
            }
            tempCreated = converted;
            workFile = converted;
            activeFmt = convFmt;
        } else if (!targetFmt.isEmpty() && !targetFmt.equals(activeFmt)) {
            throw new IOException("Container format mismatch: expected " + targetFmt + ", got " + activeFmt);
        }

        String finalExt = extForFormat(activeFmt);
        String finalMime = mimeForFormat(activeFmt);
        File finalFile = new File(outDir, baseNameNoExt + "." + finalExt);
        if (!finalFile.equals(workFile)) {
            if (finalFile.exists()) finalFile.delete();
            if (!workFile.renameTo(finalFile)) {
                copyFile(workFile, finalFile);
            }
            if (tempCreated != null && tempCreated.exists() && !tempCreated.equals(finalFile)) {
                tempCreated.delete();
            }
            if (!srcFile.equals(finalFile) && srcFile.exists()) {
                srcFile.delete();
            }
        }

        if (embedMetadata && meta != null) {
            if (meta.artworkBytes != null && meta.artworkBytes.length > 0) {
                meta.artworkMime = detectImageMime(meta.artworkBytes);
            }
            embedTagsInPlace(finalFile, activeFmt, meta);
        }

        return new ProcessResult(finalFile, finalMime, finalExt);
    }

    private static String detectImageMime(byte[] img) {
        if (img != null && img.length >= 12) {
            if ((img[0] & 0xFF) == 0x89 && img[1] == 0x50 && img[2] == 0x4E && img[3] == 0x47) return "image/png";
            if (img[0] == 'R' && img[1] == 'I' && img[2] == 'F' && img[3] == 'F'
                    && img[8] == 'W' && img[9] == 'E' && img[10] == 'B' && img[11] == 'P') return "image/webp";
            if (img[0] == 'G' && img[1] == 'I' && img[2] == 'F' && img[3] == '8') return "image/gif";
        }
        return "image/jpeg";
    }

    private static boolean isMp4Alac(File f) {
        if (f == null || !f.isFile()) return false;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
            long len = raf.length();
            int headLen = (int) Math.min(16384L, len);
            if (headLen > 8) {
                byte[] buf = new byte[headLen];
                raf.readFully(buf);
                if (new String(buf, StandardCharsets.ISO_8859_1).contains("alac")) return true;
            }
            if (len > 16384L) {
                long tailStart = Math.max(0L, len - 65536L);
                int tailLen = (int) (len - tailStart);
                raf.seek(tailStart);
                byte[] tail = new byte[tailLen];
                raf.readFully(tail);
                if (new String(tail, StandardCharsets.ISO_8859_1).contains("alac")) return true;
            }
        } catch (Exception ignored) {}
        return false;
    }

    private static void copyFile(File src, File dst) throws IOException {
        try (InputStream in = new BufferedInputStream(new FileInputStream(src));
             OutputStream out = new BufferedOutputStream(new FileOutputStream(dst))) {
            byte[] buf = new byte[32768];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        }
    }

    /* ── PCM decode + native encoders ─────────────────────────────────── */

    private static final class PcmInfo {
        final File pcmFile;
        final int sampleRate;
        final int channels;
        final long totalBytes;
        PcmInfo(File pcmFile, int sampleRate, int channels, long totalBytes) {
            this.pcmFile = pcmFile;
            this.sampleRate = sampleRate;
            this.channels = channels;
            this.totalBytes = totalBytes;
        }
    }

    private static PcmInfo decodeToPcmFile(File srcFile, String detectedFmt, File tmpDir) throws IOException {
        try {
            return decodeViaMediaCodec(srcFile, tmpDir);
        } catch (IOException codecErr) {
            if ("opus".equals(detectedFmt)) {
                return decodeOggOpusToPcmFile(srcFile, tmpDir);
            }
            throw codecErr;
        }
    }

    private static PcmInfo decodeViaMediaCodec(File srcFile, File tmpDir) throws IOException {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec decoder = null;
        File pcmFile = new File(tmpDir, "muchi_pcm_" + System.nanoTime() + ".raw");
        int sampleRate = 44100;
        int channels = 2;
        int pcmEncoding = AudioFormat.ENCODING_PCM_16BIT;
        long totalBytes = 0L;
        boolean ok = false;
        try (OutputStream pcmOut = new BufferedOutputStream(new FileOutputStream(pcmFile))) {
            extractor.setDataSource(srcFile.getAbsolutePath());
            int audioTrack = -1;
            MediaFormat inFmt = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat fmt = extractor.getTrackFormat(i);
                String mime = fmt.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    audioTrack = i;
                    inFmt = fmt;
                    break;
                }
            }
            if (audioTrack < 0 || inFmt == null) {
                throw new IOException("No audio track found in downloaded file");
            }
            extractor.selectTrack(audioTrack);
            String inMime = inFmt.getString(MediaFormat.KEY_MIME);
            if (inFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                sampleRate = inFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            }
            if (inFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                channels = inFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            }
            decoder = MediaCodec.createDecoderByType(inMime);
            decoder.configure(inFmt, null, null, 0);
            decoder.start();

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean sawInputEOS = false;
            boolean sawOutputEOS = false;
            byte[] copyBuf = null;
            byte[] normBuf = null;
            while (!sawOutputEOS) {
                if (Thread.currentThread().isInterrupted()) throw new IOException("Transcode cancelled");
                if (!sawInputEOS) {
                    int inIdx = decoder.dequeueInputBuffer(10000);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = decoder.getInputBuffer(inIdx);
                        if (inBuf != null) {
                            int sz = extractor.readSampleData(inBuf, 0);
                            if (sz < 0) {
                                decoder.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                sawInputEOS = true;
                            } else {
                                decoder.queueInputBuffer(inIdx, 0, sz, extractor.getSampleTime(), 0);
                                extractor.advance();
                            }
                        }
                    }
                }
                int outIdx = decoder.dequeueOutputBuffer(info, 10000);
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat outFmt = decoder.getOutputFormat();
                    if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                        sampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                        channels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                        pcmEncoding = outFmt.getInteger(MediaFormat.KEY_PCM_ENCODING);
                    }
                } else if (outIdx >= 0) {
                    ByteBuffer outBuf = decoder.getOutputBuffer(outIdx);
                    if (outBuf != null && info.size > 0) {
                        outBuf.position(info.offset);
                        outBuf.limit(info.offset + info.size);
                        if (copyBuf == null || copyBuf.length < info.size) {
                            copyBuf = new byte[info.size];
                        }
                        outBuf.get(copyBuf, 0, info.size);
                        if (pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT) {
                            int nSamples = info.size / 4;
                            int outLen = nSamples * 2;
                            if (normBuf == null || normBuf.length < outLen) normBuf = new byte[outLen];
                            for (int i = 0; i < nSamples; i++) {
                                float f = Float.intBitsToFloat(readIntLE(copyBuf, i * 4));
                                if (f > 1.0f) f = 1.0f;
                                else if (f < -1.0f) f = -1.0f;
                                int s = Math.round(f * 32767.0f);
                                normBuf[i * 2] = (byte) (s & 0xFF);
                                normBuf[i * 2 + 1] = (byte) ((s >>> 8) & 0xFF);
                            }
                            pcmOut.write(normBuf, 0, outLen);
                            totalBytes += outLen;
                        } else {
                            pcmOut.write(copyBuf, 0, info.size);
                            totalBytes += info.size;
                        }
                    }
                    decoder.releaseOutputBuffer(outIdx, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        sawOutputEOS = true;
                    }
                }
            }
            pcmOut.flush();
            ok = true;
        } finally {
            try { if (decoder != null) { decoder.stop(); decoder.release(); } } catch (Exception ignored) {}
            try { extractor.release(); } catch (Exception ignored) {}
            if (!ok && pcmFile.exists()) pcmFile.delete();
        }
        return new PcmInfo(pcmFile, sampleRate, channels, totalBytes);
    }

    private static PcmInfo decodeOggOpusToPcmFile(File srcFile, File tmpDir) throws IOException {
        byte[] raw = readAllBytes(srcFile);
        if (raw.length < 47 || raw[0] != 'O' || raw[1] != 'g' || raw[2] != 'g' || raw[3] != 'S') {
            throw new IOException("Invalid Ogg Opus container");
        }
        File pcmFile = new File(tmpDir, "muchi_opus_dec_" + System.nanoTime() + ".raw");
        int channels = 2;
        int preSkip = 0;
        long totalBytes = 0L;
        boolean ok = false;
        try (OutputStream pcmOut = new BufferedOutputStream(new FileOutputStream(pcmFile))) {
            OpusDecoder decoder = null;
            int pos = 0;
            int pktIdx = 0;
            long remainingSkip = 0;
            ByteArrayOutputStream pktBuf = new ByteArrayOutputStream();
            short[] pcmShorts = new short[5760 * 2];
            byte[] leBytes = new byte[5760 * 4];
            while (pos + 27 <= raw.length) {
                if (raw[pos] != 'O' || raw[pos + 1] != 'g' || raw[pos + 2] != 'g' || raw[pos + 3] != 'S') break;
                int segs = raw[pos + 26] & 0xFF;
                if (pos + 27 + segs > raw.length) break;
                int dataPos = pos + 27 + segs;
                for (int i = 0; i < segs; i++) {
                    int segLen = raw[pos + 27 + i] & 0xFF;
                    if (dataPos + segLen > raw.length) break;
                    pktBuf.write(raw, dataPos, segLen);
                    dataPos += segLen;
                    if (segLen < 255) {
                        byte[] pkt = pktBuf.toByteArray();
                        pktBuf.reset();
                        if (pktIdx == 0) {
                            if (pkt.length >= 19 && new String(pkt, 0, 8, StandardCharsets.US_ASCII).equals("OpusHead")) {
                                channels = Math.max(1, Math.min(2, pkt[9] & 0xFF));
                                preSkip = (pkt[10] & 0xFF) | ((pkt[11] & 0xFF) << 8);
                                remainingSkip = preSkip;
                                decoder = new OpusDecoder(48000, channels);
                            }
                        } else if (pktIdx == 1 && pkt.length >= 8 && new String(pkt, 0, 8, StandardCharsets.US_ASCII).equals("OpusTags")) {
                            // skip OpusTags header packet
                        } else if (decoder != null && pkt.length > 0) {
                            int decoded = decoder.decode(pkt, 0, pkt.length, pcmShorts, 0, 5760, false);
                            int startSample = 0;
                            if (remainingSkip > 0) {
                                int skipNow = (int) Math.min(remainingSkip, decoded);
                                startSample = skipNow;
                                remainingSkip -= skipNow;
                            }
                            int emitSamples = decoded - startSample;
                            if (emitSamples > 0) {
                                int nShort = emitSamples * channels;
                                int sOff = startSample * channels;
                                for (int k = 0; k < nShort; k++) {
                                    short s = pcmShorts[sOff + k];
                                    leBytes[k * 2] = (byte) (s & 0xFF);
                                    leBytes[k * 2 + 1] = (byte) ((s >>> 8) & 0xFF);
                                }
                                pcmOut.write(leBytes, 0, nShort * 2);
                                totalBytes += nShort * 2L;
                            }
                        }
                        pktIdx++;
                    }
                }
                pos = dataPos;
            }
            pcmOut.flush();
            ok = totalBytes > 0;
        } catch (Exception e) {
            throw new IOException("Failed to decode Ogg Opus stream: " + e.getMessage(), e);
        } finally {
            if (!ok && pcmFile.exists()) pcmFile.delete();
        }
        if (!ok) throw new IOException("Ogg Opus decode produced empty PCM");
        return new PcmInfo(pcmFile, 48000, channels, totalBytes);
    }

    private static File transcodeAudioFile(File srcFile, File outDir, String prefix, String detectedFmt, String targetFormat) throws IOException {
        PcmInfo pcm = null;
        File out = null;
        boolean ok = false;
        try {
            pcm = decodeToPcmFile(srcFile, detectedFmt, outDir);
            if (pcm.totalBytes <= 4096) {
                throw new IOException("Decoded PCM audio stream is empty");
            }
            if ("wav".equals(targetFormat)) {
                out = new File(outDir, prefix + ".wav");
                encodePcmToWav(pcm, out);
                ok = true;
                return out;
            }
            if ("flac".equals(targetFormat)) {
                out = new File(outDir, prefix + ".flac");
                encodePcmToFlac(pcm, out);
                ok = true;
                return out;
            }
            if ("alac".equals(targetFormat)) {
                out = new File(outDir, prefix + ".m4a");
                encodePcmToAlacMp4(pcm, out);
                ok = true;
                return out;
            }
            if ("m4a".equals(targetFormat)) {
                out = new File(outDir, prefix + ".m4a");
                encodePcmToMediaMuxer(pcm, out, MediaFormat.MIMETYPE_AUDIO_AAC, 256000, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
                ok = true;
                return out;
            }
            if ("mp3".equals(targetFormat)) {
                out = new File(outDir, prefix + ".mp3");
                encodePcmToMp3(pcm, out, outDir);
                ok = true;
                return out;
            }
            if ("opus".equals(targetFormat)) {
                out = new File(outDir, prefix + ".opus");
                encodePcmToOggOpus(pcm, out, outDir);
                ok = true;
                return out;
            }
            throw new IOException("Unsupported target audio format: " + targetFormat);
        } finally {
            if (!ok && out != null && out.exists()) {
                out.delete();
            }
            if (pcm != null && pcm.pcmFile != null && pcm.pcmFile.exists()) {
                pcm.pcmFile.delete();
            }
        }
    }

    private static void encodePcmToWav(PcmInfo pcm, File outFile) throws IOException {
        long dataLen = pcm.totalBytes;
        int channels = Math.max(1, pcm.channels);
        int sr = Math.max(8000, pcm.sampleRate);
        int byteRate = sr * channels * 2;
        int blockAlign = channels * 2;
        try (InputStream in = new BufferedInputStream(new FileInputStream(pcm.pcmFile));
             OutputStream out = new BufferedOutputStream(new FileOutputStream(outFile))) {
            ByteArrayOutputStream hdr = new ByteArrayOutputStream(44);
            hdr.write("RIFF".getBytes(StandardCharsets.US_ASCII));
            writeIntLE(hdr, (int) (36L + dataLen));
            hdr.write("WAVEfmt ".getBytes(StandardCharsets.US_ASCII));
            writeIntLE(hdr, 16);
            writeShortLE(hdr, 1);
            writeShortLE(hdr, channels);
            writeIntLE(hdr, sr);
            writeIntLE(hdr, byteRate);
            writeShortLE(hdr, blockAlign);
            writeShortLE(hdr, 16);
            hdr.write("data".getBytes(StandardCharsets.US_ASCII));
            writeIntLE(hdr, (int) dataLen);
            out.write(hdr.toByteArray());
            byte[] buf = new byte[32768];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        }
    }

    private static void encodePcmToFlac(PcmInfo pcm, File outFile) throws IOException {
        int ch = Math.max(1, Math.min(8, pcm.channels));
        int sr = Math.max(8000, pcm.sampleRate);
        int bytesPerSampleFrame = ch * 2;
        long totalSamples = pcm.totalBytes / bytesPerSampleFrame;
        final int maxBlock = 4096;

        byte[] md5 = new byte[16];
        try {
            MessageDigest md = MessageDigest.getInstance("MD5");
            try (InputStream mdIn = new BufferedInputStream(new FileInputStream(pcm.pcmFile))) {
                byte[] buf = new byte[32768];
                int n;
                while ((n = mdIn.read(buf)) > 0) md.update(buf, 0, n);
            }
            md5 = md.digest();
        } catch (Exception ignored) {}

        try (InputStream in = new BufferedInputStream(new FileInputStream(pcm.pcmFile));
             OutputStream out = new BufferedOutputStream(new FileOutputStream(outFile))) {
            out.write("fLaC".getBytes(StandardCharsets.US_ASCII));
            // Metadata block header: last=1, type=0 (STREAMINFO), length=34
            out.write(0x80);
            out.write(0);
            out.write(0);
            out.write(34);
            byte[] si = new byte[34];
            si[0] = (byte) ((maxBlock >> 8) & 0xFF);
            si[1] = (byte) (maxBlock & 0xFF);
            si[2] = si[0];
            si[3] = si[1];
            // min/max frame size = 0 (bytes 4..9)
            long packed = (((long) sr & 0xFFFFFL) << 44)
                    | (((long) (ch - 1) & 0x7L) << 41)
                    | (((long) 15 & 0x1FL) << 36)
                    | (totalSamples & 0xFFFFFFFFFL);
            for (int b = 0; b < 8; b++) {
                si[10 + b] = (byte) ((packed >>> (56 - b * 8)) & 0xFF);
            }
            System.arraycopy(md5, 0, si, 18, 16);
            out.write(si);

            byte[] pcmBuf = new byte[maxBlock * bytesPerSampleFrame];
            long frameIndex = 0;
            while (true) {
                int read = readFully(in, pcmBuf, pcmBuf.length);
                if (read <= 0) break;
                int samplesInBlock = read / bytesPerSampleFrame;
                if (samplesInBlock <= 0) break;
                ByteArrayOutputStream frame = new ByteArrayOutputStream(samplesInBlock * bytesPerSampleFrame + 32);
                // Frame header: sync 0xFFF8 (fixed blocksize=0), blocksize code 15 (16-bit -1 at end), sr=0 (from STREAMINFO)
                frame.write(0xFF);
                frame.write(0xF8);
                int bsCode = (samplesInBlock == 4096) ? 0x0C : 0x07;
                int srCode = flacSampleRateCode(sr);
                frame.write((bsCode << 4) | srCode);
                frame.write((((ch - 1) & 0x07) << 4) | 0x08); // 16-bit (code 4 => 100 << 1 = 0x08)
                writeUtf8Vint(frame, frameIndex++);
                if (bsCode == 0x07) {
                    int bsMinus1 = samplesInBlock - 1;
                    frame.write((bsMinus1 >> 8) & 0xFF);
                    frame.write(bsMinus1 & 0xFF);
                }
                byte[] hdrBytes = frame.toByteArray();
                frame.write(crc8(hdrBytes, 0, hdrBytes.length) & 0xFF);
                // Write verbatim subframes per channel (subframe header byte = 0x02: type=01 VERBATIM << 1, zero wasted bits)
                byte[] chanBuf = new byte[samplesInBlock * 2];
                for (int c = 0; c < ch; c++) {
                    frame.write(0x02);
                    for (int s = 0; s < samplesInBlock; s++) {
                        int off = (s * ch + c) * 2;
                        // PCM is LE; FLAC verbatim subframe samples are big-endian signed 16-bit
                        chanBuf[s * 2] = pcmBuf[off + 1];
                        chanBuf[s * 2 + 1] = pcmBuf[off];
                    }
                    frame.write(chanBuf);
                }
                byte[] bodyBytes = frame.toByteArray();
                int c16 = crc16(bodyBytes, 0, bodyBytes.length);
                out.write(bodyBytes);
                out.write((c16 >> 8) & 0xFF);
                out.write(c16 & 0xFF);
            }
        }
    }

    private static void encodePcmToAlacMp4(PcmInfo pcm, File outFile) throws IOException {
        int ch = Math.max(1, Math.min(2, pcm.channels));
        int sr = Math.max(8000, pcm.sampleRate);
        final int frameSamples = 4096;
        int bytesPerFrame = frameSamples * ch * 2;
        long totalFrames = (pcm.totalBytes + bytesPerFrame - 1L) / bytesPerFrame;
        if (totalFrames <= 0) return;

        List<Integer> sampleSizes = new ArrayList<>();
        ByteArrayOutputStream mdatBody = new ByteArrayOutputStream();
        try (InputStream in = new BufferedInputStream(new FileInputStream(pcm.pcmFile))) {
            byte[] pcmBuf = new byte[bytesPerFrame];
            while (true) {
                int read = readFully(in, pcmBuf, bytesPerFrame);
                if (read <= 0) break;
                int ns = read / (ch * 2);
                if (ns <= 0) break;
                // Uncompressed ALAC frame:
                // 3 bits channel index (0/1), 16 bits unused=0, 1 bit hasSize (1 if partial), 2 bits unused, 1 bit isCompressed=1 (uncompressed)
                // Big-endian bit writer:
                ByteArrayOutputStream pkt = new ByteArrayOutputStream(ns * ch * 2 + 12);
                boolean hasSize = (ns != frameSamples);
                if (!hasSize) {
                    // 24 bits header (3 bits ch + 16 bits unused + 1 hasSize + 2 unused + 1 isUncompressed = 23 bits; padded/aligned with PCM below)
                    // Wait: exact ALAC uncompressed frame bit-stream per Apple Open Source ALAC:
                    // channels (3 bits: ch-1), 16 bits zero, hasSize (1 bit), 2 bits zero, isNotCompressed (1 bit = 1) -> total 23 bits!
                    // Then optional 32-bit numSamples if hasSize=1, then big-endian 16-bit interleaved PCM samples!
                    int totalBits = 23 + (ns * ch * 16);
                    byte[] out = new byte[(totalBits + 7) / 8];
                    int bitPos = 0;
                    bitPos = writeBits(out, bitPos, ch - 1, 3);
                    bitPos = writeBits(out, bitPos, 0, 16);
                    bitPos = writeBits(out, bitPos, 0, 1); // hasSize = 0
                    bitPos = writeBits(out, bitPos, 0, 2);
                    bitPos = writeBits(out, bitPos, 1, 1); // uncompressed = 1
                    for (int i = 0; i < ns * ch; i++) {
                        int lo = pcmBuf[i * 2] & 0xFF;
                        int hi = pcmBuf[i * 2 + 1] & 0xFF;
                        bitPos = writeBits(out, bitPos, (hi << 8) | lo, 16);
                    }
                    pkt.write(out);
                } else {
                    int totalBits = 23 + 32 + (ns * ch * 16);
                    byte[] out = new byte[(totalBits + 7) / 8];
                    int bitPos = 0;
                    bitPos = writeBits(out, bitPos, ch - 1, 3);
                    bitPos = writeBits(out, bitPos, 0, 16);
                    bitPos = writeBits(out, bitPos, 1, 1); // hasSize = 1
                    bitPos = writeBits(out, bitPos, 0, 2);
                    bitPos = writeBits(out, bitPos, 1, 1); // uncompressed = 1
                    bitPos = writeBits(out, bitPos, (ns >>> 16) & 0xFFFF, 16);
                    bitPos = writeBits(out, bitPos, ns & 0xFFFF, 16);
                    for (int i = 0; i < ns * ch; i++) {
                        int lo = pcmBuf[i * 2] & 0xFF;
                        int hi = pcmBuf[i * 2 + 1] & 0xFF;
                        bitPos = writeBits(out, bitPos, (hi << 8) | lo, 16);
                    }
                    pkt.write(out);
                }
                byte[] pktBytes = pkt.toByteArray();
                mdatBody.write(pktBytes);
                sampleSizes.add(pktBytes.length);
            }
        }
        long totalSamples = pcm.totalBytes / (ch * 2);
        byte[] ftyp = makeAtom("ftyp", concatBytes(
                "M4A ".getBytes(StandardCharsets.US_ASCII),
                int32BE(0),
                "M4A mp42isom".getBytes(StandardCharsets.US_ASCII)));
        // alac magic cookie (24 bytes Apple LosslessSpecificConfig)
        ByteArrayOutputStream alacCfg = new ByteArrayOutputStream(24);
        writeIntBE(alacCfg, frameSamples);
        alacCfg.write(0); // compatibleVersion
        alacCfg.write(16); // bitDepth
        alacCfg.write(40); // pb
        alacCfg.write(10); // mb
        alacCfg.write(14); // kb
        alacCfg.write(ch); // numChannels
        writeShortBE(alacCfg, 255); // maxRun
        writeIntBE(alacCfg, bytesPerFrame + 16); // maxFrameBytes
        writeIntBE(alacCfg, sr * ch * 16); // avgBitRate
        writeIntBE(alacCfg, sr); // sampleRate
        byte[] alacCookieAtom = makeFullAtom("alac", 0, 0, alacCfg.toByteArray());

        ByteArrayOutputStream alacEntry = new ByteArrayOutputStream();
        alacEntry.write(new byte[6]); // reserved
        writeShortBE(alacEntry, 1); // data reference index
        alacEntry.write(new byte[8]); // reserved
        writeShortBE(alacEntry, ch);
        writeShortBE(alacEntry, 16);
        alacEntry.write(new byte[4]); // reserved
        writeShortBE(alacEntry, sr);
        writeShortBE(alacEntry, 0);
        alacEntry.write(alacCookieAtom);

        byte[] stsd = makeFullAtom("stsd", 0, 0, concatBytes(int32BE(1), makeAtom("alac", alacEntry.toByteArray())));
        ByteArrayOutputStream sttsBody = new ByteArrayOutputStream();
        writeIntBE(sttsBody, sampleSizes.size() > 1 && totalSamples % frameSamples != 0 ? 2 : 1);
        if (sampleSizes.size() > 1 && totalSamples % frameSamples != 0) {
            writeIntBE(sttsBody, sampleSizes.size() - 1);
            writeIntBE(sttsBody, frameSamples);
            writeIntBE(sttsBody, 1);
            writeIntBE(sttsBody, (int) (totalSamples % frameSamples));
        } else {
            writeIntBE(sttsBody, sampleSizes.size());
            writeIntBE(sttsBody, (int) Math.min(frameSamples, totalSamples));
        }
        byte[] stts = makeFullAtom("stts", 0, 0, sttsBody.toByteArray());
        ByteArrayOutputStream stscBody = new ByteArrayOutputStream();
        writeIntBE(stscBody, 1);
        writeIntBE(stscBody, 1);
        writeIntBE(stscBody, sampleSizes.size());
        writeIntBE(stscBody, 1);
        byte[] stsc = makeFullAtom("stsc", 0, 0, stscBody.toByteArray());
        ByteArrayOutputStream stszBody = new ByteArrayOutputStream();
        writeIntBE(stszBody, 0);
        writeIntBE(stszBody, sampleSizes.size());
        for (int sz : sampleSizes) writeIntBE(stszBody, sz);
        byte[] stsz = makeFullAtom("stsz", 0, 0, stszBody.toByteArray());

        // mdat comes RIGHT after moov, so temporarily build stco with offset=0, compute ftyp+moov+8, patch stco
        byte[] dummyStco = makeFullAtom("stco", 0, 0, concatBytes(int32BE(1), int32BE(0)));
        byte[] stblTmp = makeAtom("stbl", concatBytes(stsd, stts, stsc, stsz, dummyStco));
        byte[] dref = makeFullAtom("dref", 0, 0, concatBytes(int32BE(1), makeFullAtom("url ", 0, 1, new byte[0])));
        byte[] dinf = makeAtom("dinf", dref);
        byte[] smhd = makeFullAtom("smhd", 0, 0, new byte[4]);
        byte[] minfTmp = makeAtom("minf", concatBytes(smhd, dinf, stblTmp));

        ByteArrayOutputStream mdhdBody = new ByteArrayOutputStream(20);
        writeIntBE(mdhdBody, 0); writeIntBE(mdhdBody, 0);
        writeIntBE(mdhdBody, sr);
        writeIntBE(mdhdBody, (int) totalSamples);
        writeShortBE(mdhdBody, 0x55C4);
        writeShortBE(mdhdBody, 0);
        byte[] mdhd = makeFullAtom("mdhd", 0, 0, mdhdBody.toByteArray());
        byte[] hdlr = makeFullAtom("hdlr", 0, 0, concatBytes(int32BE(0), "soun".getBytes(StandardCharsets.US_ASCII), new byte[12], "SoundHandler\0".getBytes(StandardCharsets.US_ASCII)));
        byte[] mdiaTmp = makeAtom("mdia", concatBytes(mdhd, hdlr, minfTmp));
        byte[] tkhd = buildTkhdAtom(sr, totalSamples);
        byte[] trakTmp = makeAtom("trak", concatBytes(tkhd, mdiaTmp));
        byte[] mvhd = buildMvhdAtom(sr, totalSamples);
        byte[] moovTmp = makeAtom("moov", concatBytes(mvhd, trakTmp));

        int mdatDataOffset = ftyp.length + moovTmp.length + 8;
        byte[] realStco = makeFullAtom("stco", 0, 0, concatBytes(int32BE(1), int32BE(mdatDataOffset)));
        byte[] realStbl = makeAtom("stbl", concatBytes(stsd, stts, stsc, stsz, realStco));
        byte[] realMinf = makeAtom("minf", concatBytes(smhd, dinf, realStbl));
        byte[] realMdia = makeAtom("mdia", concatBytes(mdhd, hdlr, realMinf));
        byte[] realTrak = makeAtom("trak", concatBytes(tkhd, realMdia));
        byte[] realMoov = makeAtom("moov", concatBytes(mvhd, realTrak));
        byte[] mdatBytes = mdatBody.toByteArray();

        try (OutputStream out = new BufferedOutputStream(new FileOutputStream(outFile))) {
            out.write(ftyp);
            out.write(realMoov);
            writeIntBE(out, 8 + mdatBytes.length);
            out.write("mdat".getBytes(StandardCharsets.US_ASCII));
            out.write(mdatBytes);
        }
    }

    private static byte[] buildMvhdAtom(int sr, long totalSamples) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(96);
        writeIntBE(b, 0); writeIntBE(b, 0);
        writeIntBE(b, sr);
        writeIntBE(b, (int) totalSamples);
        writeIntBE(b, 0x00010000);
        writeShortBE(b, 0x0100);
        b.write(new byte[10]);
        int[] matrix = { 0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000 };
        for (int m : matrix) writeIntBE(b, m);
        b.write(new byte[24]);
        writeIntBE(b, 2);
        return makeFullAtom("mvhd", 0, 0, b.toByteArray());
    }

    private static byte[] buildTkhdAtom(int sr, long totalSamples) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(80);
        writeIntBE(b, 0); writeIntBE(b, 0);
        writeIntBE(b, 1);
        writeIntBE(b, 0);
        writeIntBE(b, (int) totalSamples);
        b.write(new byte[8]);
        writeShortBE(b, 0);
        writeShortBE(b, 0);
        writeShortBE(b, 0x0100);
        writeShortBE(b, 0);
        int[] matrix = { 0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000 };
        for (int m : matrix) writeIntBE(b, m);
        writeIntBE(b, 0);
        writeIntBE(b, 0);
        return makeFullAtom("tkhd", 0, 7, b.toByteArray());
    }

    private static void encodePcmToMediaMuxer(PcmInfo pcm, File outFile, String mime, int bitrate, int muxFormat) throws IOException {
        MediaCodec encoder = null;
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        int ch = Math.max(1, Math.min(2, pcm.channels));
        int sr = Math.max(8000, pcm.sampleRate);
        try (InputStream in = new BufferedInputStream(new FileInputStream(pcm.pcmFile))) {
            MediaFormat fmt = MediaFormat.createAudioFormat(mime, sr, ch);
            fmt.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
            if (MediaFormat.MIMETYPE_AUDIO_AAC.equals(mime)) {
                fmt.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
            }
            fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 32768);
            encoder = MediaCodec.createEncoderByType(mime);
            encoder.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            encoder.start();
            muxer = new MediaMuxer(outFile.getAbsolutePath(), muxFormat);

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            byte[] readBuf = new byte[8192];
            boolean inputDone = false;
            boolean outputDone = false;
            long totalSamplesRead = 0L;
            int trackIdx = -1;

            while (!outputDone) {
                if (Thread.currentThread().isInterrupted()) throw new IOException("Encode cancelled");
                if (!inputDone) {
                    int inIdx = encoder.dequeueInputBuffer(10000);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = encoder.getInputBuffer(inIdx);
                        if (inBuf != null) {
                            inBuf.clear();
                            int maxBytes = Math.min(readBuf.length, inBuf.remaining());
                            int n = in.read(readBuf, 0, maxBytes);
                            if (n <= 0) {
                                encoder.queueInputBuffer(inIdx, 0, 0, (totalSamplesRead * 1_000_000L) / sr, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                inputDone = true;
                            } else {
                                long ptsUs = (totalSamplesRead * 1_000_000L) / sr;
                                inBuf.put(readBuf, 0, n);
                                encoder.queueInputBuffer(inIdx, 0, n, ptsUs, 0);
                                totalSamplesRead += n / (ch * 2L);
                            }
                        }
                    }
                }
                int outIdx = encoder.dequeueOutputBuffer(info, 10000);
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    trackIdx = muxer.addTrack(encoder.getOutputFormat());
                    muxer.start();
                    muxerStarted = true;
                } else if (outIdx >= 0) {
                    ByteBuffer outBuf = encoder.getOutputBuffer(outIdx);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                        info.size = 0;
                    }
                    if (outBuf != null && info.size > 0 && muxerStarted && trackIdx >= 0) {
                        outBuf.position(info.offset);
                        outBuf.limit(info.offset + info.size);
                        muxer.writeSampleData(trackIdx, outBuf, info);
                    }
                    encoder.releaseOutputBuffer(outIdx, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        outputDone = true;
                    }
                }
            }
        } finally {
            try { if (muxer != null && muxerStarted) muxer.stop(); } catch (Exception ignored) {}
            try { if (muxer != null) muxer.release(); } catch (Exception ignored) {}
            try { if (encoder != null) { encoder.stop(); encoder.release(); } } catch (Exception ignored) {}
        }
    }

    private static PcmInfo resamplePcm(PcmInfo src, int targetRate, int targetChannels, File tmpDir) throws IOException {
        int inCh = Math.max(1, src.channels);
        int outCh = Math.max(1, Math.min(2, targetChannels));
        int inRate = Math.max(8000, src.sampleRate);
        int outRate = Math.max(8000, targetRate);
        int inFrameBytes = inCh * 2;
        long inFramesTotal = src.totalBytes / inFrameBytes;
        if (inFramesTotal <= 1) throw new IOException("Empty PCM input for resampling");

        File outFile = new File(tmpDir, "muchi_rs_" + System.nanoTime() + ".raw");
        long outTotalBytes = 0L;
        boolean ok = false;
        // Streaming chunked linear interpolator with 1-frame overlap so RAM stays < 256 KB
        final int chunkInFrames = 16384;
        byte[] inBuf = new byte[(chunkInFrames + 1) * inFrameBytes];
        byte[] outBuf = new byte[8192 * outCh * 2];
        int outPos = 0;

        try (InputStream in = new BufferedInputStream(new FileInputStream(src.pcmFile));
             OutputStream out = new BufferedOutputStream(new FileOutputStream(outFile))) {
            long outFrames = Math.max(1L, Math.round((double) inFramesTotal * (double) outRate / (double) inRate));
            double ratio = (double) inRate / (double) outRate;

            int firstRead = readFully(in, inBuf, chunkInFrames * inFrameBytes);
            int validFrames = firstRead / inFrameBytes;
            if (validFrames <= 0) throw new IOException("Empty PCM input for resampling");
            long windowStartFrame = 0L;
            boolean eof = (firstRead < chunkInFrames * inFrameBytes);

            for (long i = 0; i < outFrames; i++) {
                double pos = i * ratio;
                long idx0 = (long) pos;
                if (idx0 >= inFramesTotal) idx0 = inFramesTotal - 1;
                long idx1 = (idx0 + 1 < inFramesTotal) ? (idx0 + 1) : idx0;
                double frac = pos - (double) ((long) pos);

                while (!eof && idx1 >= windowStartFrame + validFrames) {
                    int carryOff = (validFrames - 1) * inFrameBytes;
                    System.arraycopy(inBuf, carryOff, inBuf, 0, inFrameBytes);
                    windowStartFrame += validFrames - 1;
                    int nr = readFully(in, inBuf, inFrameBytes, chunkInFrames * inFrameBytes);
                    int readFrames = Math.max(0, nr) / inFrameBytes;
                    validFrames = 1 + readFrames;
                    if (nr < chunkInFrames * inFrameBytes) {
                        eof = true;
                    }
                }

                int local0 = (int) Math.max(0L, Math.min(validFrames - 1, idx0 - windowStartFrame));
                int local1 = (int) Math.max(0L, Math.min(validFrames - 1, idx1 - windowStartFrame));
                for (int c = 0; c < outCh; c++) {
                    int sc = (inCh == 1) ? 0 : c;
                    int off0 = (local0 * inCh + sc) * 2;
                    int off1 = (local1 * inCh + sc) * 2;
                    short s0 = (short) ((inBuf[off0] & 0xFF) | ((inBuf[off0 + 1] & 0xFF) << 8));
                    short s1 = (short) ((inBuf[off1] & 0xFF) | ((inBuf[off1 + 1] & 0xFF) << 8));
                    int val = (int) Math.round(s0 + (s1 - s0) * frac);
                    if (val > 32767) val = 32767;
                    else if (val < -32768) val = -32768;
                    outBuf[outPos++] = (byte) (val & 0xFF);
                    outBuf[outPos++] = (byte) ((val >>> 8) & 0xFF);
                }
                if (outPos >= outBuf.length - outCh * 2) {
                    out.write(outBuf, 0, outPos);
                    outTotalBytes += outPos;
                    outPos = 0;
                }
            }
            if (outPos > 0) {
                out.write(outBuf, 0, outPos);
                outTotalBytes += outPos;
            }
            out.flush();
            ok = true;
        } finally {
            if (!ok && outFile.exists()) outFile.delete();
        }
        return new PcmInfo(outFile, outRate, outCh, outTotalBytes);
    }

    private static int readFully(InputStream in, byte[] buf, int off, int len) throws IOException {
        int total = 0;
        while (total < len) {
            int r = in.read(buf, off + total, len - total);
            if (r < 0) break;
            total += r;
        }
        return total;
    }

    private static void encodePcmToMp3(PcmInfo pcm, File outFile, File tmpDir) throws IOException {
        int ch = Math.max(1, Math.min(2, pcm.channels));
        int sr = Math.max(8000, pcm.sampleRate);
        PcmInfo work = pcm;
        PcmInfo resampled = null;
        if (sr > 48000 || pcm.channels > 2) {
            int targetSr = sr > 48000 ? 48000 : sr;
            resampled = resamplePcm(pcm, targetSr, ch, tmpDir);
            work = resampled;
            sr = resampled.sampleRate;
            ch = resampled.channels;
        }

        AndroidLame lame = null;
        try (InputStream in = new BufferedInputStream(new FileInputStream(work.pcmFile));
             OutputStream out = new BufferedOutputStream(new FileOutputStream(outFile))) {
            lame = new LameBuilder()
                    .setInSampleRate(sr)
                    .setOutSampleRate(sr)
                    .setOutChannels(ch)
                    .setOutBitrate(320)
                    .setVbrMode(LameBuilder.VbrMode.VBR_OFF)
                    .setMode(ch == 1 ? LameBuilder.Mode.MONO : LameBuilder.Mode.STEREO)
                    .setQuality(2)
                    .build();

            final int chunkFrames = 4096;
            byte[] pcmBytes = new byte[chunkFrames * ch * 2];
            short[] left = new short[chunkFrames];
            short[] right = new short[chunkFrames];
            byte[] mp3Buf = new byte[(int) (1.25 * chunkFrames + 7200)];

            while (true) {
                if (Thread.currentThread().isInterrupted()) throw new IOException("MP3 encode cancelled");
                int nBytes = readFully(in, pcmBytes, pcmBytes.length);
                if (nBytes <= 0) break;
                int nFrames = nBytes / (ch * 2);
                if (nFrames <= 0) break;
                if (ch == 1) {
                    for (int i = 0; i < nFrames; i++) {
                        left[i] = (short) ((pcmBytes[i * 2] & 0xFF) | ((pcmBytes[i * 2 + 1] & 0xFF) << 8));
                    }
                    int enc = lame.encode(left, left, nFrames, mp3Buf);
                    if (enc > 0) out.write(mp3Buf, 0, enc);
                } else {
                    for (int i = 0; i < nFrames; i++) {
                        int off = i * 4;
                        left[i] = (short) ((pcmBytes[off] & 0xFF) | ((pcmBytes[off + 1] & 0xFF) << 8));
                        right[i] = (short) ((pcmBytes[off + 2] & 0xFF) | ((pcmBytes[off + 3] & 0xFF) << 8));
                    }
                    int enc = lame.encode(left, right, nFrames, mp3Buf);
                    if (enc > 0) out.write(mp3Buf, 0, enc);
                }
            }
            int flushed = lame.flush(mp3Buf);
            if (flushed > 0) out.write(mp3Buf, 0, flushed);
            out.flush();
        } finally {
            if (lame != null) {
                try { lame.close(); } catch (Exception ignored) {}
            }
            if (resampled != null && resampled.pcmFile != null && resampled.pcmFile.exists()) {
                resampled.pcmFile.delete();
            }
        }
    }

    private static void encodePcmToOggOpus(PcmInfo pcm, File outFile, File tmpDir) throws IOException {
        int ch = Math.max(1, Math.min(2, pcm.channels));
        int origRate = Math.max(8000, pcm.sampleRate);
        PcmInfo work = pcm;
        PcmInfo resampled = null;
        if (origRate != 48000 || pcm.channels != ch) {
            resampled = resamplePcm(pcm, 48000, ch, tmpDir);
            work = resampled;
        }

        try (InputStream in = new BufferedInputStream(new FileInputStream(work.pcmFile));
             OutputStream out = new BufferedOutputStream(new FileOutputStream(outFile))) {
            OpusEncoder encoder = new OpusEncoder(48000, ch, OpusApplication.OPUS_APPLICATION_AUDIO);
            encoder.setBitrate(160000);
            encoder.setSignalType(OpusSignal.OPUS_SIGNAL_MUSIC);
            encoder.setComplexity(8);
            int preSkip = Math.max(0, encoder.getLookahead());
            final int serial = 0x4D554348; // "MUCH"
            int pageSeq = 0;

            // Page 0: OpusHead (RFC 7845 Section 5.1)
            ByteArrayOutputStream opusHead = new ByteArrayOutputStream(19);
            opusHead.write("OpusHead".getBytes(StandardCharsets.US_ASCII));
            opusHead.write(1); // Version 1
            opusHead.write(ch);
            writeShortLE(opusHead, preSkip);
            writeIntLE(opusHead, origRate);
            writeShortLE(opusHead, 0); // Output gain 0 dB
            opusHead.write(0); // Channel mapping family 0
            out.write(buildOggSinglePacketPage(opusHead.toByteArray(), serial, pageSeq++, 0x02, 0L));

            // Page 1: OpusTags (minimal valid packet; embedOggOpus replaces with full metadata)
            ByteArrayOutputStream opusTags = new ByteArrayOutputStream();
            opusTags.write("OpusTags".getBytes(StandardCharsets.US_ASCII));
            byte[] vendor = "Muchi/1.10.4".getBytes(StandardCharsets.UTF_8);
            writeIntLE(opusTags, vendor.length);
            opusTags.write(vendor);
            writeIntLE(opusTags, 0);
            out.write(buildOggSinglePacketPage(opusTags.toByteArray(), serial, pageSeq++, 0x00, 0L));

            final int frameSize = 960; // 20 ms at 48 kHz
            byte[] byteBuf = new byte[frameSize * ch * 2];
            short[] pcmShorts = new short[frameSize * ch];
            byte[] pktBuf = new byte[4000];

            long total48kSamples = work.totalBytes / (ch * 2L);
            long granule = 0L;
            List<byte[]> pagePackets = new ArrayList<>(25);
            long tailFlushSamples = preSkip;
            boolean eofPcm = false;

            while (!eofPcm || tailFlushSamples > 0) {
                if (Thread.currentThread().isInterrupted()) throw new IOException("Opus encode cancelled");
                int framesRead = 0;
                if (!eofPcm) {
                    int r = readFully(in, byteBuf, byteBuf.length);
                    if (r <= 0) {
                        eofPcm = true;
                    } else {
                        framesRead = r / (ch * 2);
                        for (int i = 0; i < framesRead * ch; i++) {
                            pcmShorts[i] = (short) ((byteBuf[i * 2] & 0xFF) | ((byteBuf[i * 2 + 1] & 0xFF) << 8));
                        }
                        if (r < byteBuf.length) {
                            eofPcm = true;
                        }
                    }
                }
                if (framesRead == 0 && tailFlushSamples <= 0) break;
                if (framesRead < frameSize) {
                    Arrays.fill(pcmShorts, framesRead * ch, pcmShorts.length, (short) 0);
                    int padUsed = Math.min(frameSize - framesRead, (int) tailFlushSamples);
                    tailFlushSamples -= padUsed;
                }
                int encLen = encoder.encode(pcmShorts, 0, frameSize, pktBuf, 0, pktBuf.length);
                if (encLen > 0) {
                    pagePackets.add(Arrays.copyOf(pktBuf, encLen));
                    granule += frameSize;
                }
                boolean isEnd = eofPcm && tailFlushSamples <= 0;
                if (pagePackets.size() >= 25 || isEnd) {
                    long pageGranule = isEnd ? Math.min(granule, total48kSamples + preSkip) : granule;
                    int flags = isEnd ? 0x04 : 0x00;
                    out.write(buildOggMultiPacketPage(pagePackets, serial, pageSeq++, flags, pageGranule));
                    pagePackets.clear();
                }
            }
            if (!pagePackets.isEmpty()) {
                out.write(buildOggMultiPacketPage(pagePackets, serial, pageSeq++, 0x04, Math.min(granule, total48kSamples + preSkip)));
            }
            out.flush();
        } catch (IOException ioe) {
            throw ioe;
        } catch (Exception e) {
            throw new IOException("Opus encoding failed: " + e.getMessage(), e);
        } finally {
            if (resampled != null && resampled.pcmFile != null && resampled.pcmFile.exists()) {
                resampled.pcmFile.delete();
            }
        }
    }

    private static byte[] buildOggSinglePacketPage(byte[] packet, int serial, int seq, int hdrType, long granule) {
        List<byte[]> list = new ArrayList<>(1);
        list.add(packet);
        return buildOggMultiPacketPage(list, serial, seq, hdrType, granule);
    }

    private static byte[] buildOggMultiPacketPage(List<byte[]> packets, int serial, int seq, int hdrType, long granule) {
        List<Integer> laces = new ArrayList<>(packets.size() * 2);
        int bodyLen = 0;
        for (byte[] p : packets) {
            int rem = p.length;
            while (rem >= 255) {
                laces.add(255);
                rem -= 255;
            }
            laces.add(rem);
            bodyLen += p.length;
        }
        byte[] page = new byte[27 + laces.size() + bodyLen];
        page[0] = 'O'; page[1] = 'g'; page[2] = 'g'; page[3] = 'S';
        page[4] = 0;
        page[5] = (byte) hdrType;
        for (int i = 0; i < 8; i++) {
            page[6 + i] = (byte) ((granule >>> (i * 8)) & 0xFF);
        }
        writeIntLEAt(page, 14, serial);
        writeIntLEAt(page, 18, seq);
        page[26] = (byte) laces.size();
        for (int i = 0; i < laces.size(); i++) page[27 + i] = (byte) (laces.get(i) & 0xFF);
        int off = 27 + laces.size();
        for (byte[] p : packets) {
            System.arraycopy(p, 0, page, off, p.length);
            off += p.length;
        }
        updateOggCrc(page);
        return page;
    }

    /* ── Multi-container binary metadata tagger ─────────────────────────── */

    static void embedTagsInPlace(File file, String fmt, TagMetadata meta) throws IOException {
        if (file == null || !file.isFile() || meta == null) return;
        byte[] raw = readAllBytes(file);
        if (raw.length < 32) return;
        byte[] tagged = null;
        if ("flac".equals(fmt)) {
            tagged = embedFlac(raw, meta);
        } else if ("wav".equals(fmt)) {
            tagged = embedWav(raw, meta);
        } else if ("mp3".equals(fmt)) {
            tagged = embedMp3(raw, meta);
        } else if ("opus".equals(fmt)) {
            tagged = embedOggOpus(raw, meta);
        } else if ("m4a".equals(fmt) || "alac".equals(fmt)) {
            tagged = embedMp4(raw, meta);
        }
        if (tagged != null && tagged.length >= 32) {
            File tmp = new File(file.getParentFile(), file.getName() + ".tagtmp");
            try (OutputStream out = new BufferedOutputStream(new FileOutputStream(tmp))) {
                out.write(tagged);
            }
            if (!tmp.renameTo(file)) {
                if (file.exists()) file.delete();
                if (!tmp.renameTo(file)) {
                    copyFile(tmp, file);
                    tmp.delete();
                }
            }
        }
    }

    private static byte[] readAllBytes(File file) throws IOException {
        try (InputStream in = new BufferedInputStream(new FileInputStream(file));
             ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.min(Integer.MAX_VALUE, file.length()))) {
            byte[] buf = new byte[32768];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    private static byte[] buildVorbisComments(TagMetadata meta, boolean includePictureBase64) throws IOException {
        List<String> comments = new ArrayList<>();
        addVc(comments, "TITLE", meta.title);
        addVc(comments, "ARTIST", meta.artist);
        addVc(comments, "ALBUM", meta.album);
        addVc(comments, "ALBUMARTIST", meta.albumArtist);
        addVc(comments, "GENRE", meta.genre);
        String dateVal = meta.releaseDate != null && !meta.releaseDate.isEmpty()
                ? meta.releaseDate
                : (meta.year > 0 ? String.valueOf(meta.year) : "");
        addVc(comments, "DATE", dateVal);
        if (meta.trackNumber > 0) addVc(comments, "TRACKNUMBER", String.valueOf(meta.trackNumber));
        if (meta.trackTotal > 0) addVc(comments, "TRACKTOTAL", String.valueOf(meta.trackTotal));
        if (meta.discNumber > 0) addVc(comments, "DISCNUMBER", String.valueOf(meta.discNumber));
        if (meta.discTotal > 0) addVc(comments, "DISCTOTAL", String.valueOf(meta.discTotal));
        addVc(comments, "ISRC", meta.isrc);
        addVc(comments, "LYRICS", meta.lyrics);
        if (includePictureBase64 && meta.artworkBytes != null && meta.artworkBytes.length > 0) {
            byte[] picBlock = buildFlacPictureBlock(meta.artworkBytes, meta.artworkMime);
            String b64 = android.util.Base64.encodeToString(picBlock, android.util.Base64.NO_WRAP);
            addVc(comments, "METADATA_BLOCK_PICTURE", b64);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] vendor = "Muchi/1.10.4".getBytes(StandardCharsets.UTF_8);
        writeIntLE(out, vendor.length);
        out.write(vendor);
        writeIntLE(out, comments.size());
        for (String c : comments) {
            byte[] cb = c.getBytes(StandardCharsets.UTF_8);
            writeIntLE(out, cb.length);
            out.write(cb);
        }
        return out.toByteArray();
    }

    private static void addVc(List<String> list, String key, String val) {
        if (val != null && !val.trim().isEmpty()) {
            list.add(key + "=" + val.trim());
        }
    }

    private static byte[] buildFlacPictureBlock(byte[] img, String mime) throws IOException {
        byte[] mimeBytes = (mime != null && !mime.isEmpty() ? mime : "image/jpeg").getBytes(StandardCharsets.US_ASCII);
        ByteArrayOutputStream out = new ByteArrayOutputStream(32 + mimeBytes.length + img.length);
        writeIntBE(out, 3); // Cover (front)
        writeIntBE(out, mimeBytes.length);
        out.write(mimeBytes);
        writeIntBE(out, 0); // description len
        writeIntBE(out, 0); // width
        writeIntBE(out, 0); // height
        writeIntBE(out, 24); // depth
        writeIntBE(out, 0); // colors
        writeIntBE(out, img.length);
        out.write(img);
        return out.toByteArray();
    }

    private static byte[] embedFlac(byte[] raw, TagMetadata meta) throws IOException {
        if (raw.length < 42 || raw[0] != 'f' || raw[1] != 'L' || raw[2] != 'a' || raw[3] != 'C') return raw;
        int pos = 4;
        byte[] streamInfo = null;
        while (pos + 4 <= raw.length) {
            int hdr = raw[pos] & 0xFF;
            boolean isLast = (hdr & 0x80) != 0;
            int type = hdr & 0x7F;
            int len = ((raw[pos + 1] & 0xFF) << 16) | ((raw[pos + 2] & 0xFF) << 8) | (raw[pos + 3] & 0xFF);
            pos += 4;
            if (pos + len > raw.length) break;
            if (type == 0 && streamInfo == null) {
                streamInfo = Arrays.copyOfRange(raw, pos, pos + len);
            }
            pos += len;
            if (isLast) break;
        }
        if (streamInfo == null) return raw;

        List<byte[]> blocks = new ArrayList<>();
        blocks.add(flacBlock(0, streamInfo));
        blocks.add(flacBlock(4, buildVorbisComments(meta, false)));
        if (meta.artworkBytes != null && meta.artworkBytes.length > 0) {
            blocks.add(flacBlock(6, buildFlacPictureBlock(meta.artworkBytes, meta.artworkMime)));
        }
        blocks.add(flacBlock(1, new byte[1024])); // PADDING

        ByteArrayOutputStream out = new ByteArrayOutputStream(raw.length + 65536);
        out.write("fLaC".getBytes(StandardCharsets.US_ASCII));
        for (int i = 0; i < blocks.size(); i++) {
            byte[] b = blocks.get(i);
            if (i == blocks.size() - 1) b[0] |= 0x80;
            else b[0] &= 0x7F;
            out.write(b);
        }
        out.write(raw, pos, raw.length - pos);
        return out.toByteArray();
    }

    private static byte[] flacBlock(int type, byte[] data) {
        byte[] out = new byte[4 + data.length];
        out[0] = (byte) (type & 0x7F);
        out[1] = (byte) ((data.length >> 16) & 0xFF);
        out[2] = (byte) ((data.length >> 8) & 0xFF);
        out[3] = (byte) (data.length & 0xFF);
        System.arraycopy(data, 0, out, 4, data.length);
        return out;
    }

    private static byte[] buildId3v23(TagMetadata meta) throws IOException {
        ByteArrayOutputStream frames = new ByteArrayOutputStream();
        writeId3TextFrame(frames, "TIT2", meta.title);
        writeId3TextFrame(frames, "TPE1", meta.artist);
        writeId3TextFrame(frames, "TALB", meta.album);
        writeId3TextFrame(frames, "TPE2", meta.albumArtist);
        writeId3TextFrame(frames, "TCON", meta.genre);
        String yStr = meta.year > 0 ? String.valueOf(meta.year)
                : (meta.releaseDate != null && meta.releaseDate.length() >= 4 ? meta.releaseDate.substring(0, 4) : "");
        writeId3TextFrame(frames, "TYER", yStr);
        if (meta.trackNumber > 0) {
            String tr = meta.trackTotal > 0 ? (meta.trackNumber + "/" + meta.trackTotal) : String.valueOf(meta.trackNumber);
            writeId3TextFrame(frames, "TRCK", tr);
        }
        if (meta.discNumber > 0) {
            String ds = meta.discTotal > 0 ? (meta.discNumber + "/" + meta.discTotal) : String.valueOf(meta.discNumber);
            writeId3TextFrame(frames, "TPOS", ds);
        }
        writeId3TextFrame(frames, "TSRC", meta.isrc);
        if (meta.lyrics != null && !meta.lyrics.trim().isEmpty()) {
            ByteArrayOutputStream uslt = new ByteArrayOutputStream();
            uslt.write(1); // UTF-16 BOM
            uslt.write("eng".getBytes(StandardCharsets.US_ASCII));
            uslt.write(new byte[]{(byte) 0xFF, (byte) 0xFE, 0, 0}); // empty UTF-16LE descriptor + null
            uslt.write(new byte[]{(byte) 0xFF, (byte) 0xFE});
            uslt.write(meta.lyrics.trim().getBytes(StandardCharsets.UTF_16LE));
            writeId3Frame(frames, "USLT", uslt.toByteArray());
        }
        if (meta.artworkBytes != null && meta.artworkBytes.length > 0) {
            ByteArrayOutputStream apic = new ByteArrayOutputStream();
            apic.write(0); // ISO-8859-1
            apic.write((meta.artworkMime != null ? meta.artworkMime : "image/jpeg").getBytes(StandardCharsets.US_ASCII));
            apic.write(0);
            apic.write(3); // front cover
            apic.write(0); // empty description
            apic.write(meta.artworkBytes);
            writeId3Frame(frames, "APIC", apic.toByteArray());
        }
        byte[] fb = frames.toByteArray();
        ByteArrayOutputStream tag = new ByteArrayOutputStream(10 + fb.length);
        tag.write("ID3".getBytes(StandardCharsets.US_ASCII));
        tag.write(3);
        tag.write(0);
        tag.write(0);
        int sz = fb.length;
        tag.write((sz >>> 21) & 0x7F);
        tag.write((sz >>> 14) & 0x7F);
        tag.write((sz >>> 7) & 0x7F);
        tag.write(sz & 0x7F);
        tag.write(fb);
        return tag.toByteArray();
    }

    private static void writeId3TextFrame(ByteArrayOutputStream out, String id, String val) throws IOException {
        if (val == null || val.trim().isEmpty()) return;
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        body.write(1); // UTF-16 with BOM
        body.write(0xFF);
        body.write(0xFE);
        body.write(val.trim().getBytes(StandardCharsets.UTF_16LE));
        writeId3Frame(out, id, body.toByteArray());
    }

    private static void writeId3Frame(ByteArrayOutputStream out, String id, byte[] body) throws IOException {
        out.write(id.getBytes(StandardCharsets.US_ASCII));
        writeIntBE(out, body.length);
        out.write(0);
        out.write(0);
        out.write(body);
    }

    private static byte[] embedMp3(byte[] raw, TagMetadata meta) throws IOException {
        int start = 0;
        if (raw.length >= 10 && raw[0] == 'I' && raw[1] == 'D' && raw[2] == '3') {
            int sz = ((raw[6] & 0x7F) << 21) | ((raw[7] & 0x7F) << 14) | ((raw[8] & 0x7F) << 7) | (raw[9] & 0x7F);
            if (10 + sz <= raw.length) start = 10 + sz;
        }
        byte[] id3 = buildId3v23(meta);
        ByteArrayOutputStream out = new ByteArrayOutputStream(id3.length + raw.length - start);
        out.write(id3);
        out.write(raw, start, raw.length - start);
        return out.toByteArray();
    }

    private static byte[] embedWav(byte[] raw, TagMetadata meta) throws IOException {
        if (raw.length < 12 || raw[0] != 'R' || raw[1] != 'I' || raw[2] != 'F' || raw[3] != 'F') return raw;
        int pos = 12;
        ByteArrayOutputStream kept = new ByteArrayOutputStream(raw.length);
        kept.write(raw, 0, 12);
        while (pos + 8 <= raw.length) {
            String cid = new String(raw, pos, 4, StandardCharsets.US_ASCII);
            int csz = readIntLE(raw, pos + 4);
            int padded = csz + (csz & 1);
            if (pos + 8 + csz > raw.length) break;
            if (!"LIST".equals(cid) && !"id3 ".equals(cid) && !"ID3 ".equals(cid)) {
                kept.write(raw, pos, Math.min(raw.length - pos, 8 + padded));
            }
            pos += 8 + padded;
        }
        ByteArrayOutputStream info = new ByteArrayOutputStream();
        info.write("INFO".getBytes(StandardCharsets.US_ASCII));
        writeInfoSubchunk(info, "INAM", meta.title);
        writeInfoSubchunk(info, "IART", meta.artist);
        writeInfoSubchunk(info, "IPRD", meta.album);
        writeInfoSubchunk(info, "IGNR", meta.genre);
        String dateVal = meta.releaseDate != null && !meta.releaseDate.isEmpty() ? meta.releaseDate : (meta.year > 0 ? String.valueOf(meta.year) : "");
        writeInfoSubchunk(info, "ICRD", dateVal);
        if (meta.trackNumber > 0) writeInfoSubchunk(info, "ITRK", String.valueOf(meta.trackNumber));
        byte[] infoBytes = info.toByteArray();
        if (infoBytes.length > 4) {
            kept.write("LIST".getBytes(StandardCharsets.US_ASCII));
            writeIntLE(kept, infoBytes.length);
            kept.write(infoBytes);
            if ((infoBytes.length & 1) == 1) kept.write(0);
        }
        byte[] id3 = buildId3v23(meta);
        kept.write("id3 ".getBytes(StandardCharsets.US_ASCII));
        writeIntLE(kept, id3.length);
        kept.write(id3);
        if ((id3.length & 1) == 1) kept.write(0);

        byte[] res = kept.toByteArray();
        int riffSz = res.length - 8;
        res[4] = (byte) (riffSz & 0xFF);
        res[5] = (byte) ((riffSz >> 8) & 0xFF);
        res[6] = (byte) ((riffSz >> 16) & 0xFF);
        res[7] = (byte) ((riffSz >> 24) & 0xFF);
        return res;
    }

    private static void writeInfoSubchunk(ByteArrayOutputStream out, String key, String val) throws IOException {
        if (val == null || val.trim().isEmpty()) return;
        byte[] b = (val.trim() + "\0").getBytes(StandardCharsets.UTF_8);
        out.write(key.getBytes(StandardCharsets.US_ASCII));
        writeIntLE(out, b.length);
        out.write(b);
        if ((b.length & 1) == 1) out.write(0);
    }

    private static byte[] embedOggOpus(byte[] raw, TagMetadata meta) throws IOException {
        if (raw.length < 28 || raw[0] != 'O' || raw[1] != 'g' || raw[2] != 'g' || raw[3] != 'S') return raw;
        int p1Len = oggPageLength(raw, 0);
        if (p1Len <= 0 || p1Len >= raw.length) return raw;
        int p2Off = p1Len;
        if (p2Off + 27 >= raw.length || raw[p2Off] != 'O') return raw;
        int p2Len = oggPageLength(raw, p2Off);
        if (p2Len <= 0 || p2Off + p2Len > raw.length) return raw;

        byte[] vc = buildVorbisComments(meta, true);
        byte[] tagPkt = concatBytes("OpusTags".getBytes(StandardCharsets.US_ASCII), vc);
        int serial = readIntLE(raw, 14);
        int pageSeq = readIntLE(raw, p2Off + 18);
        byte[] rebuiltTagPages = buildOggPages(tagPkt, serial, pageSeq, 0);

        ByteArrayOutputStream out = new ByteArrayOutputStream(raw.length + rebuiltTagPages.length);
        out.write(raw, 0, p1Len);
        out.write(rebuiltTagPages);
        // If tag page count changed, update subsequent page sequence numbers
        int extraPages = countOggPages(rebuiltTagPages) - 1;
        int restPos = p2Off + p2Len;
        while (restPos + 27 <= raw.length && raw[restPos] == 'O' && raw[restPos + 1] == 'g' && raw[restPos + 2] == 'g' && raw[restPos + 3] == 'S') {
            int len = oggPageLength(raw, restPos);
            if (len <= 0 || restPos + len > raw.length) break;
            byte[] page = Arrays.copyOfRange(raw, restPos, restPos + len);
            if (extraPages != 0) {
                int seq = readIntLE(page, 18) + extraPages;
                writeIntLEAt(page, 18, seq);
                updateOggCrc(page);
            }
            out.write(page);
            restPos += len;
        }
        return out.toByteArray();
    }

    private static int oggPageLength(byte[] buf, int off) {
        if (off + 27 > buf.length) return -1;
        int segs = buf[off + 26] & 0xFF;
        if (off + 27 + segs > buf.length) return -1;
        int body = 0;
        for (int i = 0; i < segs; i++) body += buf[off + 27 + i] & 0xFF;
        return 27 + segs + body;
    }

    private static int countOggPages(byte[] buf) {
        int c = 0, pos = 0;
        while (pos < buf.length) {
            int len = oggPageLength(buf, pos);
            if (len <= 0) break;
            c++;
            pos += len;
        }
        return c;
    }

    private static byte[] buildOggPages(byte[] packet, int serial, int startSeq, int hdrType) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int off = 0;
        int seq = startSeq;
        boolean cont = false;
        while (off < packet.length || !cont) {
            // Max 254 * 255 bytes per page so appending terminating (<255) lace never exceeds 255 segments
            int maxChunk = 254 * 255;
            int chunk = Math.min(maxChunk, packet.length - off);
            boolean finishes = (off + chunk >= packet.length);
            List<Integer> laces = new ArrayList<>();
            int rem = chunk;
            while (rem >= 255) {
                laces.add(255);
                rem -= 255;
            }
            if (finishes) laces.add(rem);
            byte[] page = new byte[27 + laces.size() + chunk];
            page[0] = 'O'; page[1] = 'g'; page[2] = 'g'; page[3] = 'S';
            page[4] = 0;
            page[5] = (byte) ((cont ? 1 : 0) | hdrType);
            // granule = 0 (bytes 6..13)
            writeIntLEAt(page, 14, serial);
            writeIntLEAt(page, 18, seq++);
            page[26] = (byte) laces.size();
            for (int i = 0; i < laces.size(); i++) page[27 + i] = (byte) (laces.get(i) & 0xFF);
            System.arraycopy(packet, off, page, 27 + laces.size(), chunk);
            updateOggCrc(page);
            out.write(page);
            off += chunk;
            cont = true;
            if (finishes) break;
        }
        return out.toByteArray();
    }

    private static void updateOggCrc(byte[] page) {
        page[22] = 0; page[23] = 0; page[24] = 0; page[25] = 0;
        int crc = 0;
        for (byte b : page) {
            crc ^= (b & 0xFF) << 24;
            for (int i = 0; i < 8; i++) {
                crc = (crc & 0x80000000) != 0 ? ((crc << 1) ^ 0x04c11db7) : (crc << 1);
            }
        }
        writeIntLEAt(page, 22, crc);
    }

    private static byte[] embedMp4(byte[] raw, TagMetadata meta) throws IOException {
        List<int[]> topAtoms = parseAtoms(raw, 0, raw.length);
        int moovIdx = -1, mdatIdx = -1;
        for (int i = 0; i < topAtoms.size(); i++) {
            String t = atomType(raw, topAtoms.get(i)[0]);
            if ("moov".equals(t)) moovIdx = i;
            if ("mdat".equals(t)) mdatIdx = i;
        }
        if (moovIdx < 0) return raw;
        int[] moovRange = topAtoms.get(moovIdx);
        byte[] newIlst = buildMp4Ilst(meta);
        byte[] udta = makeAtom("udta", makeFullAtom("meta", 0, 0, concatBytes(
                makeFullAtom("hdlr", 0, 0, concatBytes(int32BE(0), "mdirappl".getBytes(StandardCharsets.US_ASCII), new byte[9])),
                newIlst)));
        int mStart = moovRange[0], mEnd = moovRange[1];
        List<int[]> moovChildren = parseAtoms(raw, mStart + 8, mEnd);
        ByteArrayOutputStream newMoovBody = new ByteArrayOutputStream();
        for (int[] c : moovChildren) {
            if (!"udta".equals(atomType(raw, c[0]))) {
                newMoovBody.write(raw, c[0], c[1] - c[0]);
            }
        }
        newMoovBody.write(udta);
        byte[] rebuiltMoov = makeAtom("moov", newMoovBody.toByteArray());
        int delta = rebuiltMoov.length - (mEnd - mStart);
        if (mdatIdx >= 0 && moovIdx < mdatIdx && delta != 0) {
            shiftMp4ChunkOffsets(rebuiltMoov, 8, rebuiltMoov.length, delta);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(raw.length + Math.max(0, delta));
        out.write(raw, 0, mStart);
        out.write(rebuiltMoov);
        out.write(raw, mEnd, raw.length - mEnd);
        return out.toByteArray();
    }

    private static byte[] buildMp4Ilst(TagMetadata meta) throws IOException {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        writeMp4TextTag(body, "\u00A9nam", meta.title);
        writeMp4TextTag(body, "\u00A9ART", meta.artist);
        writeMp4TextTag(body, "\u00A9alb", meta.album);
        writeMp4TextTag(body, "aART", meta.albumArtist);
        writeMp4TextTag(body, "\u00A9gen", meta.genre);
        String dateVal = meta.releaseDate != null && !meta.releaseDate.isEmpty()
                ? meta.releaseDate
                : (meta.year > 0 ? String.valueOf(meta.year) : "");
        writeMp4TextTag(body, "\u00A9day", dateVal);
        writeMp4TextTag(body, "\u00A9lyr", meta.lyrics);
        if (meta.trackNumber > 0) {
            ByteArrayOutputStream tr = new ByteArrayOutputStream(8);
            tr.write(0); tr.write(0);
            writeShortBE(tr, meta.trackNumber);
            writeShortBE(tr, Math.max(0, meta.trackTotal));
            tr.write(0); tr.write(0);
            body.write(makeAtom("trkn", makeMp4DataAtom(0, tr.toByteArray())));
        }
        if (meta.discNumber > 0) {
            ByteArrayOutputStream ds = new ByteArrayOutputStream(6);
            ds.write(0); ds.write(0);
            writeShortBE(ds, meta.discNumber);
            writeShortBE(ds, Math.max(0, meta.discTotal));
            body.write(makeAtom("disk", makeMp4DataAtom(0, ds.toByteArray())));
        }
        if (meta.isrc != null && !meta.isrc.trim().isEmpty()) {
            byte[] mean = makeFullAtom("mean", 0, 0, "com.apple.iTunes".getBytes(StandardCharsets.US_ASCII));
            byte[] name = makeFullAtom("name", 0, 0, "ISRC".getBytes(StandardCharsets.US_ASCII));
            byte[] data = makeMp4DataAtom(1, meta.isrc.trim().getBytes(StandardCharsets.UTF_8));
            body.write(makeAtom("----", concatBytes(mean, name, data)));
        }
        if (meta.artworkBytes != null && meta.artworkBytes.length > 0) {
            int dataType = (meta.artworkMime != null && meta.artworkMime.contains("png")) ? 14 : 13;
            body.write(makeAtom("covr", makeMp4DataAtom(dataType, meta.artworkBytes)));
        }
        return makeAtom("ilst", body.toByteArray());
    }

    private static void writeMp4TextTag(ByteArrayOutputStream out, String key, String val) throws IOException {
        if (val == null || val.trim().isEmpty()) return;
        byte[] kBytes = key.getBytes(StandardCharsets.ISO_8859_1);
        byte[] inner = makeMp4DataAtom(1, val.trim().getBytes(StandardCharsets.UTF_8));
        byte[] atom = makeAtomBytes(kBytes, inner);
        out.write(atom);
    }

    private static byte[] makeMp4DataAtom(int typeIndicator, byte[] val) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(8 + val.length);
        writeIntBE(b, typeIndicator);
        writeIntBE(b, 0);
        b.write(val);
        return makeAtom("data", b.toByteArray());
    }

    private static void shiftMp4ChunkOffsets(byte[] buf, int start, int end, int delta) {
        int pos = start;
        while (pos + 8 <= end) {
            long sz = readUInt32BE(buf, pos);
            if (sz < 8 || pos + sz > end) break;
            int atomEnd = (int) (pos + sz);
            String type = atomType(buf, pos);
            if ("stco".equals(type) && atomEnd - pos >= 16) {
                int count = readIntBE(buf, pos + 12);
                for (int i = 0; i < count && (pos + 16 + i * 4 + 4) <= atomEnd; i++) {
                    int off = readIntBE(buf, pos + 16 + i * 4) + delta;
                    writeIntBEAt(buf, pos + 16 + i * 4, off);
                }
            } else if ("co64".equals(type) && atomEnd - pos >= 16) {
                int count = readIntBE(buf, pos + 12);
                for (int i = 0; i < count && (pos + 16 + i * 8 + 8) <= atomEnd; i++) {
                    long cur = readInt64BE(buf, pos + 16 + i * 8) + delta;
                    writeInt64BEAt(buf, pos + 16 + i * 8, cur);
                }
            } else if ("trak".equals(type) || "mdia".equals(type) || "minf".equals(type) || "stbl".equals(type)) {
                shiftMp4ChunkOffsets(buf, pos + 8, atomEnd, delta);
            }
            pos = atomEnd;
        }
    }

    private static List<int[]> parseAtoms(byte[] buf, int start, int end) {
        List<int[]> list = new ArrayList<>();
        int pos = start;
        while (pos + 8 <= end) {
            long sz = readUInt32BE(buf, pos);
            if (sz == 1 && pos + 16 <= end) sz = readInt64BE(buf, pos + 8);
            if (sz < 8 || pos + sz > end) break;
            list.add(new int[]{ pos, (int) (pos + sz) });
            pos += (int) sz;
        }
        return list;
    }

    private static String atomType(byte[] buf, int off) {
        return new String(buf, off + 4, 4, StandardCharsets.ISO_8859_1);
    }

    private static byte[] makeAtom(String type, byte[] body) throws IOException {
        return makeAtomBytes(type.getBytes(StandardCharsets.US_ASCII), body);
    }

    private static byte[] makeAtomBytes(byte[] type4, byte[] body) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(8 + body.length);
        writeIntBE(out, 8 + body.length);
        out.write(type4, 0, 4);
        out.write(body);
        return out.toByteArray();
    }

    private static byte[] makeFullAtom(String type, int version, int flags, byte[] body) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(4 + body.length);
        writeIntBE(b, ((version & 0xFF) << 24) | (flags & 0xFFFFFF));
        b.write(body);
        return makeAtom(type, b.toByteArray());
    }

    private static byte[] concatBytes(byte[]... parts) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] p : parts) if (p != null) out.write(p);
        return out.toByteArray();
    }

    private static byte[] int32BE(int v) {
        return new byte[] { (byte) (v >>> 24), (byte) (v >>> 16), (byte) (v >>> 8), (byte) v };
    }

    private static int writeBits(byte[] out, int bitPos, int val, int width) {
        for (int i = width - 1; i >= 0; i--) {
            if (((val >>> i) & 1) != 0) {
                out[bitPos >>> 3] |= (byte) (1 << (7 - (bitPos & 7)));
            }
            bitPos++;
        }
        return bitPos;
    }

    private static int readFully(InputStream in, byte[] buf, int len) throws IOException {
        int off = 0;
        while (off < len) {
            int r = in.read(buf, off, len - off);
            if (r < 0) break;
            off += r;
        }
        return off;
    }

    private static void writeUtf8Vint(OutputStream out, long v) throws IOException {
        if (v < 0x80) {
            out.write((int) v);
            return;
        }
        int len = 2;
        long max = 0x7FF;
        while (v > max && len < 7) {
            len++;
            max = (max << 5) | 0x1F;
        }
        int mask = (0xFF << (8 - len)) & 0xFF;
        out.write(mask | (int) (v >>> ((len - 1) * 6)));
        for (int i = len - 2; i >= 0; i--) {
            out.write(0x80 | (int) ((v >>> (i * 6)) & 0x3F));
        }
    }

    private static int flacSampleRateCode(int sr) {
        switch (sr) {
            case 88200: return 1;
            case 176400: return 2;
            case 192000: return 3;
            case 8000: return 4;
            case 16000: return 5;
            case 22050: return 6;
            case 24000: return 7;
            case 32000: return 8;
            case 44100: return 9;
            case 48000: return 10;
            case 96000: return 11;
            default: return 0;
        }
    }

    private static int crc8(byte[] data, int off, int len) {
        int crc = 0;
        for (int i = 0; i < len; i++) {
            crc ^= data[off + i] & 0xFF;
            for (int b = 0; b < 8; b++) {
                crc = ((crc & 0x80) != 0) ? (((crc << 1) ^ 0x07) & 0xFF) : ((crc << 1) & 0xFF);
            }
        }
        return crc & 0xFF;
    }

    private static int crc16(byte[] data, int off, int len) {
        int crc = 0;
        for (int i = 0; i < len; i++) {
            crc ^= (data[off + i] & 0xFF) << 8;
            for (int b = 0; b < 8; b++) {
                crc = ((crc & 0x8000) != 0) ? (((crc << 1) ^ 0x8005) & 0xFFFF) : ((crc << 1) & 0xFFFF);
            }
        }
        return crc & 0xFFFF;
    }

    private static void writeIntBE(OutputStream out, int v) throws IOException {
        out.write((v >>> 24) & 0xFF);
        out.write((v >>> 16) & 0xFF);
        out.write((v >>> 8) & 0xFF);
        out.write(v & 0xFF);
    }

    private static void writeShortBE(OutputStream out, int v) throws IOException {
        out.write((v >>> 8) & 0xFF);
        out.write(v & 0xFF);
    }

    private static void writeIntLE(OutputStream out, int v) throws IOException {
        out.write(v & 0xFF);
        out.write((v >>> 8) & 0xFF);
        out.write((v >>> 16) & 0xFF);
        out.write((v >>> 24) & 0xFF);
    }

    private static void writeShortLE(OutputStream out, int v) throws IOException {
        out.write(v & 0xFF);
        out.write((v >>> 8) & 0xFF);
    }

    private static void writeIntLEAt(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xFF);
        b[off + 1] = (byte) ((v >>> 8) & 0xFF);
        b[off + 2] = (byte) ((v >>> 16) & 0xFF);
        b[off + 3] = (byte) ((v >>> 24) & 0xFF);
    }

    private static void writeIntBEAt(byte[] b, int off, int v) {
        b[off] = (byte) ((v >>> 24) & 0xFF);
        b[off + 1] = (byte) ((v >>> 16) & 0xFF);
        b[off + 2] = (byte) ((v >>> 8) & 0xFF);
        b[off + 3] = (byte) (v & 0xFF);
    }

    private static void writeInt64BEAt(byte[] b, int off, long v) {
        for (int i = 0; i < 8; i++) b[off + i] = (byte) ((v >>> (56 - i * 8)) & 0xFF);
    }

    private static int readIntLE(byte[] b, int off) {
        return (b[off] & 0xFF) | ((b[off + 1] & 0xFF) << 8) | ((b[off + 2] & 0xFF) << 16) | ((b[off + 3] & 0xFF) << 24);
    }

    private static int readIntBE(byte[] b, int off) {
        return ((b[off] & 0xFF) << 24) | ((b[off + 1] & 0xFF) << 16) | ((b[off + 2] & 0xFF) << 8) | (b[off + 3] & 0xFF);
    }

    private static long readUInt32BE(byte[] b, int off) {
        return ((long) (b[off] & 0xFF) << 24) | ((long) (b[off + 1] & 0xFF) << 16) | ((long) (b[off + 2] & 0xFF) << 8) | (b[off + 3] & 0xFF);
    }

    private static long readInt64BE(byte[] b, int off) {
        long r = 0;
        for (int i = 0; i < 8; i++) r = (r << 8) | (b[off + i] & 0xFF);
        return r;
    }
}
