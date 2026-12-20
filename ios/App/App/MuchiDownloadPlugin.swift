import Capacitor
import Foundation
import UIKit
import AVFoundation
import AudioToolbox
import CryptoKit
import LAME

/**
 * MUCHI real-download bridge (iOS).
 *
 * Downloads a track to a REAL, user-visible audio file in the app's Documents
 * directory (Info.plist enables UIFileSharingEnabled so it appears in the
 * Files app). Supports true lossless (FLAC / WAV / ALAC), M4A AAC, MP3, and
 * Opus/WebM containers, AudioToolbox/pure-Swift format transcoding, full
 * container metadata + cover art + synced lyrics embedding across every
 * format, and optional `.lrc` sidecar output.
 *
 * JS API: startDownload({id,url,filename,title,artist,album,genre,artwork,artworkData,mime,
 *                        isrc,quality,targetFormat,trackNumber,trackTotal,discNumber,
 *                        discTotal,year,releaseDate,albumArtist,lyrics,embedMetadata,includeLyrics}),
 *         cancelDownload({id}), removeDownload({id}), getPath({id})
 * Events: progress {id,bytes,total,progress}, done {id,uri,mime,bytes,lrcUri}, error {id,message}
 */
@objc(MUCHI_MuchiDownloadPlugin)
public class MuchiDownloadPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MUCHI_MuchiDownloadPlugin"
    public let jsName = "MuchiDownload"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "startDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPath", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveBackupFile", returnType: CAPPluginReturnPromise)
    ]

    private var tasks: [String: URLSessionDownloadTask] = [:]
    private var activeDataTasks: [String: URLSessionDataTask] = [:]
    private var cancelledIds: Set<String> = []
    private let stateLock = NSLock()
    private var progressTimers: [String: Timer] = [:]
    private var savedURIs: [String: String] = [:]

    private func documentsDir() -> URL {
        let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Muchi", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    private func sanitize(_ s: String) -> String {
        let bad = CharacterSet(charactersIn: "\\/:*?\"<>|")
        let parts = s.components(separatedBy: bad)
        let joined = parts.joined(separator: " ").split(separator: " ").joined(separator: " ")
        return String(joined.prefix(120))
    }

    private static func extractQueryParam(_ url: String, _ key: String) -> String {
        guard let qIdx = url.firstIndex(of: "?") else { return "" }
        let qs = String(url[url.index(after: qIdx)...])
        for part in qs.components(separatedBy: "&") {
            let kv = part.components(separatedBy: "=")
            if kv.count >= 2 && kv[0] == key {
                return kv[1].removingPercentEncoding ?? kv[1]
            }
        }
        return ""
    }

    private func markCancelled(_ id: String, _ value: Bool) {
        stateLock.lock()
        if value { cancelledIds.insert(id) } else { cancelledIds.remove(id) }
        stateLock.unlock()
    }

    private func isCancelled(_ id: String) -> Bool {
        stateLock.lock()
        let res = cancelledIds.contains(id)
        stateLock.unlock()
        return res
    }

    private static func qualityTierFor(requestedQuality: String, targetFormat: String) -> String {
        switch targetFormat.lowercased() {
        case "flac", "wav", "alac": return "lossless"
        case "m4a", "aac": return "high_m4a"
        case "mp3": return "standard"
        case "opus", "ogg", "webm": return "data_saver"
        default: return requestedQuality
        }
    }

    @objc public func startDownload(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            call.reject("MuchiDownload: missing id")
            return
        }
        markCancelled(id, false)

        let urlStr = call.getString("url") ?? ""
        var vid = (call.getString("videoId") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if vid.isEmpty && id.hasPrefix("yt:") {
            vid = String(id.dropFirst(3)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if vid.isEmpty && urlStr.hasPrefix("yt:") {
            vid = String(urlStr.dropFirst(3)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if vid.isEmpty {
            vid = Self.extractQueryParam(urlStr, "v")
            if vid.isEmpty { vid = Self.extractQueryParam(urlStr, "videoId") }
        }
        let candidates = call.getString("candidates") ?? ""
        let rawName = call.getString("filename") ?? "track.m4a"
        let filename = sanitize(rawName)
        let title = call.getString("title") ?? ""
        let artist = call.getString("artist") ?? ""
        let album = call.getString("album") ?? ""
        let genre = call.getString("genre") ?? ""
        let isrc = (call.getString("isrc") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let reqQuality = (call.getString("quality") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let targetFormat = ((call.getString("targetFormat") ?? call.getString("format")) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let trackNumber = call.getInt("trackNumber") ?? call.getInt("track") ?? 0
        let trackTotal = call.getInt("trackTotal") ?? 0
        let discNumber = call.getInt("discNumber") ?? call.getInt("disc") ?? 0
        let discTotal = call.getInt("discTotal") ?? 0
        let releaseDate = (call.getString("releaseDate") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var year = (call.getString("year") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if year.isEmpty, let yInt = call.getInt("year"), yInt > 0 {
            year = String(yInt)
        }
        if year.isEmpty && releaseDate.count >= 4 {
            year = String(releaseDate.prefix(4))
        }
        let albumArtist = (call.getString("albumArtist") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let lyrics = (call.getString("lyrics") ?? call.getString("lrc") ?? "")
        let embedMeta = call.getBool("embedMetadata") ?? true
        let includeLyrics = call.getBool("includeLyrics") ?? true
        let artworkData = self.decodeArtwork(call.getString("artworkData") ?? "")
        let artworkURL = call.getString("artwork") ?? ""

        let dest0 = documentsDir().appendingPathComponent(filename)
        let effectiveQuality = Self.qualityTierFor(requestedQuality: reqQuality, targetFormat: targetFormat)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            var targetUrlStr = urlStr
            var userAgent = "Muchi/1.10.4"
            let isYtOrProxy = !vid.isEmpty
                || targetUrlStr.isEmpty
                || targetUrlStr.hasPrefix("yt:")
                || targetUrlStr.contains("/api/download")
                || targetUrlStr.contains("/api/stream")
                || targetUrlStr.contains("googlevideo.com")
                || !targetFormat.isEmpty
                || !effectiveQuality.isEmpty
            if isYtOrProxy && (!vid.isEmpty || !title.isEmpty || !isrc.isEmpty) {
                if let rs = MuchiAudioPlugin.resolveStreamForDownload(
                    videoId: vid,
                    candidates: candidates,
                    title: title,
                    artist: artist,
                    isrc: isrc,
                    qualityTier: effectiveQuality
                ), !rs.url.isEmpty {
                    targetUrlStr = rs.url
                    if !rs.userAgent.isEmpty { userAgent = rs.userAgent }
                }
            }
            guard !targetUrlStr.isEmpty, !targetUrlStr.hasPrefix("yt:") else {
                DispatchQueue.main.async {
                    let msg = "Could not resolve audio stream for download"
                    self.emitError(id, message: msg)
                    call.reject(msg)
                }
                return
            }

            DispatchQueue.global(qos: .utility).async {
                var finalURI = dest0.absoluteString
                var finalMime = "audio/mp4"
                var finalBytes: Int64 = 0
                var lrcURI = ""
                var doneError: String?
                let tempFile = self.documentsDir().appendingPathComponent(".tmp_\(UUID().uuidString)")
                defer { try? FileManager.default.removeItem(at: tempFile) }

                var dlResult = self.downloadChunkedOrDirect(id: id, urlStr: targetUrlStr, userAgent: userAgent, tempFile: tempFile)
                if !dlResult.ok, !self.isCancelled(id), !urlStr.isEmpty, !urlStr.hasPrefix("yt:"), urlStr != targetUrlStr {
                    try? FileManager.default.removeItem(at: tempFile)
                    dlResult = self.downloadChunkedOrDirect(id: id, urlStr: urlStr, userAgent: "Muchi/1.10.4", tempFile: tempFile)
                }

                if self.isCancelled(id) {
                    doneError = "download cancelled"
                } else if !dlResult.ok {
                    doneError = dlResult.error ?? "download failed"
                } else {
                    do {
                        let sourceFormat = Self.detectContainerFormat(at: tempFile, mimeHint: dlResult.mime ?? "")
                        let normalizedTarget = Self.normalizeTargetFormat(targetFormat)
                        var workFile = tempFile
                        var actualFormat = sourceFormat

                        // Perform real format transcoding when requested format differs from downloaded stream
                        let convertedFile = self.documentsDir().appendingPathComponent(".conv_\(UUID().uuidString)")
                        defer { try? FileManager.default.removeItem(at: convertedFile) }

                        let needsTranscode: Bool = {
                            if normalizedTarget.isEmpty { return false }
                            if normalizedTarget != sourceFormat { return true }
                            return false
                        }()

                        if needsTranscode {
                            let tr = self.transcodeIfNeeded(
                                src: tempFile,
                                sourceFormat: sourceFormat,
                                targetFormat: normalizedTarget,
                                outURL: convertedFile
                            )
                            guard let outFmt = tr.format else {
                                let detail = tr.reason ?? "Failed to transcode \(sourceFormat.uppercased()) to \(normalizedTarget.uppercased())"
                                throw NSError(
                                    domain: "MuchiDownload",
                                    code: 2,
                                    userInfo: [NSLocalizedDescriptionKey: detail]
                                )
                            }
                            let verifiedFmt = Self.detectContainerFormat(at: convertedFile, mimeHint: Self.mimeForFormat(outFmt))
                            guard verifiedFmt == normalizedTarget else {
                                throw NSError(
                                    domain: "MuchiDownload",
                                    code: 3,
                                    userInfo: [NSLocalizedDescriptionKey: "Transcoded output mismatch: expected \(normalizedTarget), got \(verifiedFmt)"]
                                )
                            }
                            workFile = convertedFile
                            actualFormat = verifiedFmt
                        } else if !normalizedTarget.isEmpty && actualFormat != normalizedTarget {
                            throw NSError(
                                domain: "MuchiDownload",
                                code: 3,
                                userInfo: [NSLocalizedDescriptionKey: "Container format mismatch: expected \(normalizedTarget), got \(actualFormat)"]
                            )
                        }

                        let realExt = Self.extensionForFormat(actualFormat)
                        finalMime = Self.mimeForFormat(actualFormat)

                        var dest = dest0
                        if !realExt.isEmpty && dest.pathExtension.lowercased() != realExt {
                            dest = dest.deletingPathExtension().appendingPathExtension(realExt)
                        }
                        try? FileManager.default.removeItem(at: dest)
                        try FileManager.default.moveItem(at: workFile, to: dest)

                        if embedMeta {
                            let resolvedArt = artworkData ?? self.fetchArtwork(artworkURL)
                            self.embedMetadata(
                                at: dest,
                                format: actualFormat,
                                title: title,
                                artist: artist,
                                album: album,
                                albumArtist: albumArtist,
                                genre: genre,
                                year: year,
                                releaseDate: releaseDate,
                                trackNumber: trackNumber,
                                trackTotal: trackTotal,
                                discNumber: discNumber,
                                discTotal: discTotal,
                                isrc: isrc,
                                lyrics: lyrics,
                                artwork: resolvedArt
                            )
                        }

                        let attrs = try? FileManager.default.attributesOfItem(atPath: dest.path)
                        finalBytes = (attrs?[.size] as? NSNumber)?.int64Value ?? 0

                        if includeLyrics && !lyrics.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            let lrcDest = dest.deletingPathExtension().appendingPathExtension("lrc")
                            let formattedLrc = Self.buildLrcText(
                                title: title,
                                artist: artist,
                                album: album,
                                lyrics: lyrics
                            )
                            if let lrcData = formattedLrc.data(using: .utf8) {
                                try? FileManager.default.removeItem(at: lrcDest)
                                try? lrcData.write(to: lrcDest, options: .atomic)
                                lrcURI = lrcDest.absoluteString
                            }
                        }

                        self.savedURIs[id] = dest.absoluteString
                        finalURI = dest.absoluteString
                    } catch {
                        doneError = error.localizedDescription
                    }
                }

                DispatchQueue.main.async {
                    self.stopProgress(id)
                    self.markCancelled(id, false)
                    if let e = doneError {
                        self.emitError(id, message: e)
                        call.reject(e)
                        return
                    }
                    var done: [String: Any] = [
                        "id": id,
                        "uri": finalURI,
                        "mime": finalMime,
                        "bytes": finalBytes
                    ]
                    if !lrcURI.isEmpty { done["lrcUri"] = lrcURI }
                    self.notifyListeners("done", data: done)
                    call.resolve(done)
                }
            }
        }
    }

    private func downloadChunkedOrDirect(id: String, urlStr: String, userAgent: String, tempFile: URL) -> (ok: Bool, mime: String?, error: String?) {
        guard URL(string: urlStr) != nil else {
            return (false, nil, "invalid download URL")
        }
        let chunkSize: Int64 = 983040 // 960 KB (< 1 MB Googlevideo IOS/ANDROID chunk ceiling)
        var clen: Int64 = -1
        let clenStr = Self.extractQueryParam(urlStr, "clen")
        if !clenStr.isEmpty, let parsed = Int64(clenStr), parsed > 0 {
            clen = parsed
        }
        FileManager.default.createFile(atPath: tempFile.path, contents: nil)
        guard let handle = try? FileHandle(forWritingTo: tempFile) else {
            return (false, nil, "could not open temporary file")
        }
        defer { try? handle.close() }

        var offset: Int64 = 0
        var detectedMime: String?
        let session = URLSession(configuration: .ephemeral)
        var chunkRn: Int = 1

        while true {
            if isCancelled(id) {
                return (false, nil, "download cancelled")
            }
            let end = clen > 0 ? min(clen - 1, offset + chunkSize - 1) : (offset + chunkSize - 1)
            var chunkData: Data?
            var httpResp: HTTPURLResponse?
            var lastErr: String?
            var usedQueryRange = false

            for attempt in 0..<3 {
                if isCancelled(id) {
                    return (false, nil, "download cancelled")
                }
                let useQueryRange = (attempt == 1 && urlStr.contains("googlevideo.com"))
                let sep = urlStr.contains("?") ? "&" : "?"
                let reqUrlStr = useQueryRange ? "\(urlStr)\(sep)range=\(offset)-\(end)&rn=\(chunkRn)" : urlStr
                guard let reqUrl = URL(string: reqUrlStr) else { continue }
                var req = URLRequest(url: reqUrl, timeoutInterval: 30.0)
                req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
                req.setValue("audio/*,*/*", forHTTPHeaderField: "Accept")
                if !useQueryRange {
                    req.setValue("bytes=\(offset)-\(end)", forHTTPHeaderField: "Range")
                }

                let sem = DispatchSemaphore(value: 0)
                var gotData: Data?
                var gotResp: HTTPURLResponse?
                var gotErr: Error?
                let task = session.dataTask(with: req) { d, r, e in
                    gotData = d
                    gotResp = r as? HTTPURLResponse
                    gotErr = e
                    sem.signal()
                }
                stateLock.lock()
                activeDataTasks[id] = task
                stateLock.unlock()
                task.resume()
                sem.wait()
                stateLock.lock()
                activeDataTasks.removeValue(forKey: id)
                stateLock.unlock()

                if let e = gotErr {
                    lastErr = e.localizedDescription
                    continue
                }
                guard let resp = gotResp else {
                    lastErr = "no response"
                    continue
                }
                if !(200..<300).contains(resp.statusCode) {
                    lastErr = "server responded \(resp.statusCode)"
                    continue
                }
                let ct = (resp.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
                if ct.contains("application/json") || ct.contains("text/html") {
                    lastErr = "refusing non-audio payload (\(ct))"
                    break
                }
                if let d = gotData, !d.isEmpty {
                    chunkData = d
                    httpResp = resp
                    usedQueryRange = useQueryRange
                    break
                }
            }

            guard let data = chunkData, let resp = httpResp else {
                return (false, nil, lastErr ?? "chunk download failed")
            }
            if offset == 0 {
                // Reject JSON ("{") or HTML ("<") error bodies
                let firstByte = data.first ?? 0
                if firstByte == 0x7b || firstByte == 0x3c {
                    return (false, nil, "server returned error payload instead of audio")
                }
                detectedMime = resp.value(forHTTPHeaderField: "Content-Type")
            }
            if clen <= 0 {
                if let cr = resp.value(forHTTPHeaderField: "Content-Range"),
                   let slash = cr.firstIndex(of: "/") {
                    let totStr = cr[cr.index(after: slash)...].trimmingCharacters(in: .whitespaces)
                    if let parsed = Int64(totStr), parsed > 0 { clen = parsed }
                }
                if clen <= 0, resp.statusCode == 200, !usedQueryRange, resp.expectedContentLength > 0 {
                    clen = resp.expectedContentLength
                }
            }
            handle.write(data)
            offset += Int64(data.count)
            chunkRn += 1
            let progress = clen > 0 ? Float(offset) / Float(clen) : 0
            DispatchQueue.main.async { [weak self] in
                self?.notifyListeners("progress", data: [
                    "id": id,
                    "bytes": offset,
                    "total": clen > 0 ? clen : offset,
                    "progress": progress
                ])
            }
            if resp.statusCode == 200 && !usedQueryRange { break }
            if clen > 0 && offset >= clen { break }
            if Int64(data.count) < (end - (offset - Int64(data.count)) + 1) { break }
        }

        if offset < 4096 || (clen > 0 && offset < clen) {
            return (false, nil, "downloaded file is incomplete (\(offset)/\(clen) bytes)")
        }
        return (true, detectedMime, nil)
    }

    @objc public func cancelDownload(_ call: CAPPluginCall) {
        if let id = call.getString("id") {
            markCancelled(id, true)
            if let task = tasks[id] {
                task.cancel()
                tasks[id] = nil
            }
            stateLock.lock()
            let dt = activeDataTasks.removeValue(forKey: id)
            stateLock.unlock()
            dt?.cancel()
            stopProgress(id)
        }
        call.resolve()
    }

    @objc public func removeDownload(_ call: CAPPluginCall) {
        if let id = call.getString("id") {
            if let uri = savedURIs[id], let u = URL(string: uri) {
                try? FileManager.default.removeItem(at: u)
                let lrcUrl = u.deletingPathExtension().appendingPathExtension("lrc")
                try? FileManager.default.removeItem(at: lrcUrl)
            }
            savedURIs[id] = nil
        }
        call.resolve()
    }

    @objc public func getPath(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        call.resolve(["uri": savedURIs[id] ?? ""])
    }

    private static func normalizeTargetFormat(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "", "auto": return ""
        case "flac": return "flac"
        case "wav", "wave": return "wav"
        case "alac": return "alac"
        case "mp3": return "mp3"
        case "m4a", "aac": return "m4a"
        case "opus", "ogg", "webm": return "opus"
        default: return ""
        }
    }

    private static func detectContainerFormat(at url: URL, mimeHint: String) -> String {
        if let fh = try? FileHandle(forReadingFrom: url) {
            let head = fh.readData(ofLength: 16384)
            try? fh.close()
            if head.count >= 4 {
                let b = [UInt8](head)
                // fLaC
                if b[0] == 0x66 && b[1] == 0x4C && b[2] == 0x61 && b[3] == 0x43 { return "flac" }
                // RIFF....WAVE
                if head.count >= 12 && b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46
                    && b[8] == 0x57 && b[9] == 0x41 && b[10] == 0x56 && b[11] == 0x45 { return "wav" }
                // OggS: differentiate OpusHead vs Vorbis
                if b[0] == 0x4F && b[1] == 0x67 && b[2] == 0x67 && b[3] == 0x53 {
                    if head.count >= 36 && b[26] > 0 {
                        let bodyOff = 27 + Int(b[26])
                        if bodyOff + 8 <= head.count && head.subdata(in: bodyOff..<(bodyOff + 8)) == Data("OpusHead".utf8) {
                            return "opus"
                        }
                        if bodyOff + 7 <= head.count && b[bodyOff] == 0x01 && head.subdata(in: (bodyOff + 1)..<(bodyOff + 7)) == Data("vorbis".utf8) {
                            return "ogg"
                        }
                    }
                    return "opus"
                }
                // EBML WebM
                if b[0] == 0x1A && b[1] == 0x45 && b[2] == 0xDF && b[3] == 0xA3 { return "webm" }
                // ID3 or MP3 frame sync
                if (b[0] == 0x49 && b[1] == 0x44 && b[2] == 0x33) || (b[0] == 0xFF && (b[1] & 0xE0) == 0xE0 && (b[1] & 0x06) != 0) {
                    return "mp3"
                }
                // MP4 ftyp box
                if head.count >= 8 && b[4] == 0x66 && b[5] == 0x74 && b[6] == 0x79 && b[7] == 0x70 {
                    if isMp4AlacFile(at: url, head: head) {
                        return "alac"
                    }
                    return "m4a"
                }
            }
        }
        return formatForMime(mimeHint) ?? "m4a"
    }

    private static func isMp4AlacFile(at url: URL, head: Data) -> Bool {
        if let s = String(data: head, encoding: .isoLatin1), s.contains("alac") {
            return true
        }
        // Check end of file too in case moov sits after mdat
        if let fh = try? FileHandle(forReadingFrom: url) {
            defer { try? fh.close() }
            if let endOffset = try? fh.seekToEnd(), endOffset > 16384 {
                let tailStart = endOffset > 65536 ? endOffset - 65536 : 0
                try? fh.seek(toOffset: tailStart)
                let tail = fh.readData(ofLength: 65536)
                if let s = String(data: tail, encoding: .isoLatin1), s.contains("alac") {
                    return true
                }
            }
        }
        return false
    }

    private static func formatForMime(_ mime: String) -> String? {
        let m = mime.lowercased()
        if m.contains("flac") { return "flac" }
        if m.contains("wav") { return "wav" }
        if m.contains("alac") { return "alac" }
        if m.contains("mpeg") || m.contains("mp3") { return "mp3" }
        if m.contains("opus") { return "opus" }
        if m.contains("ogg") { return "ogg" }
        if m.contains("webm") { return "webm" }
        if m.contains("mp4") || m.contains("m4a") || m.contains("aac") { return "m4a" }
        return nil
    }

    private static func extensionForFormat(_ fmt: String) -> String {
        switch fmt.lowercased() {
        case "flac": return "flac"
        case "wav": return "wav"
        case "alac", "m4a", "aac": return "m4a"
        case "mp3": return "mp3"
        case "opus", "ogg": return "opus"
        case "webm": return "webm"
        default: return "m4a"
        }
    }

    private static func mimeForFormat(_ fmt: String) -> String {
        switch fmt.lowercased() {
        case "flac": return "audio/flac"
        case "wav": return "audio/wav"
        case "alac": return "audio/mp4"
        case "m4a", "aac": return "audio/mp4"
        case "mp3": return "audio/mpeg"
        case "opus", "ogg": return "audio/ogg"
        case "webm": return "audio/webm"
        default: return "audio/mp4"
        }
    }

    // ── Native AudioToolbox / LAME / Opus Transcoding ────────────────────────

    private struct PcmTempAudio {
        let url: URL
        let sampleRate: Int
        let channels: Int
        let totalBytes: Int64
    }

    private func transcodeIfNeeded(src: URL, sourceFormat: String, targetFormat: String, outURL: URL) -> (format: String?, reason: String?) {
        let tf = Self.normalizeTargetFormat(targetFormat)
        let sf = sourceFormat.lowercased()
        if tf.isEmpty || tf == sf { return (nil, nil) }

        guard let pcm = decodeToTempPcmFile(src: src, sourceFormat: sf) else {
            return (nil, "Could not decode \(sf.uppercased()) audio stream for \(tf.uppercased()) transcoding")
        }
        defer { try? FileManager.default.removeItem(at: pcm.url) }
        guard pcm.totalBytes > 4096 else {
            return (nil, "Decoded PCM stream was empty for \(tf.uppercased())")
        }

        switch tf {
        case "wav":
            return writeWavFromPcmFile(pcm, outURL: outURL) ? ("wav", nil) : (nil, "Failed writing WAV container")
        case "flac":
            if transcodePcmFileViaExtAudioFile(pcm, fileType: kAudioFileFLACType, formatID: kAudioFormatFLAC, bitRate: nil, outURL: outURL) {
                return ("flac", nil)
            }
            return writeVerbatimFlacFromPcmFile(pcm, outURL: outURL) ? ("flac", nil) : (nil, "Failed writing FLAC container")
        case "alac":
            return transcodePcmFileViaExtAudioFile(pcm, fileType: kAudioFileM4AType, formatID: kAudioFormatAppleLossless, bitRate: nil, outURL: outURL)
                ? ("alac", nil)
                : (nil, "AudioToolbox ALAC encoder failed")
        case "m4a":
            return transcodePcmFileViaExtAudioFile(pcm, fileType: kAudioFileM4AType, formatID: kAudioFormatMPEG4AAC, bitRate: 256000, outURL: outURL)
                ? ("m4a", nil)
                : (nil, "AudioToolbox AAC encoder failed")
        case "mp3":
            return encodePcmFileToMp3(pcm, outURL: outURL) ? ("mp3", nil) : (nil, "LAME MP3 320 kbps encoder failed")
        case "opus":
            return encodePcmFileToOggOpus(pcm, outURL: outURL) ? ("opus", nil) : (nil, "Apple Opus 160 kbps encoder unavailable or failed on this device")
        default:
            return (nil, "Unsupported target audio format: \(tf)")
        }
    }

    private func decodeToTempPcmFile(src: URL, sourceFormat: String) -> PcmTempAudio? {
        // Primary: ExtAudioFile (handles AAC/M4A/ALAC/FLAC/WAV/MP3 natively)
        var extFile: ExtAudioFileRef?
        if ExtAudioFileOpenURL(src as CFURL, &extFile) == noErr, let inRef = extFile {
            defer { ExtAudioFileDispose(inRef) }
            var srcDesc = AudioStreamBasicDescription()
            var srcDescSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
            if ExtAudioFileGetProperty(inRef, kExtAudioFileProperty_FileDataFormat, &srcDescSize, &srcDesc) == noErr {
                let sampleRate = srcDesc.mSampleRate > 0 ? Int(srcDesc.mSampleRate.rounded()) : 44100
                let channels = max(1, min(2, Int(srcDesc.mChannelsPerFrame > 0 ? srcDesc.mChannelsPerFrame : 2)))
                var pcmDesc = AudioStreamBasicDescription(
                    mSampleRate: Double(sampleRate),
                    mFormatID: kAudioFormatLinearPCM,
                    mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
                    mBytesPerPacket: UInt32(2 * channels),
                    mFramesPerPacket: 1,
                    mBytesPerFrame: UInt32(2 * channels),
                    mChannelsPerFrame: UInt32(channels),
                    mBitsPerChannel: 16,
                    mReserved: 0
                )
                if ExtAudioFileSetProperty(inRef, kExtAudioFileProperty_ClientDataFormat, UInt32(MemoryLayout<AudioStreamBasicDescription>.size), &pcmDesc) == noErr {
                    let pcmURL = documentsDir().appendingPathComponent(".pcm_\(UUID().uuidString).raw")
                    FileManager.default.createFile(atPath: pcmURL.path, contents: nil)
                    if let fh = try? FileHandle(forWritingTo: pcmURL) {
                        var totalBytes: Int64 = 0
                        let framesPerChunk: UInt32 = 8192
                        let bytesPerFrame = 2 * channels
                        let byteSize = Int(framesPerChunk) * bytesPerFrame
                        let buf = UnsafeMutableRawPointer.allocate(byteCount: byteSize, alignment: 16)
                        defer { buf.deallocate() }
                        var readOk = true
                        while true {
                            var frameCount = framesPerChunk
                            var bufList = AudioBufferList(
                                mNumberBuffers: 1,
                                mBuffers: AudioBuffer(
                                    mNumberChannels: UInt32(channels),
                                    mDataByteSize: UInt32(byteSize),
                                    mData: buf
                                )
                            )
                            if ExtAudioFileRead(inRef, &frameCount, &bufList) != noErr {
                                readOk = false
                                break
                            }
                            if frameCount == 0 { break }
                            let nBytes = Int(frameCount) * bytesPerFrame
                            fh.write(Data(bytes: buf, count: nBytes))
                            totalBytes += Int64(nBytes)
                        }
                        try? fh.close()
                        if readOk && totalBytes > 4096 {
                            return PcmTempAudio(url: pcmURL, sampleRate: sampleRate, channels: channels, totalBytes: totalBytes)
                        }
                        try? FileManager.default.removeItem(at: pcmURL)
                    }
                }
            }
        }
        // Fallback: Ogg Opus or WebM Opus demux + Apple kAudioFormatOpus AVAudioConverter decoder
        if sourceFormat == "opus" || sourceFormat == "webm" {
            return decodeOpusContainerToTempPcm(src: src, isWebm: sourceFormat == "webm")
        }
        return nil
    }

    private func decodeOpusContainerToTempPcm(src: URL, isWebm: Bool) -> PcmTempAudio? {
        guard let raw = try? Data(contentsOf: src) else { return nil }
        var packets: [Data] = []
        var channels = 2
        var preSkip = 0

        if isWebm {
            packets = Self.extractWebmPackets(raw)
        } else {
            let parsed = Self.extractOggOpusPackets(raw)
            packets = parsed.packets
            channels = parsed.channels
            preSkip = parsed.preSkip
        }
        guard !packets.isEmpty else { return nil }

        var opusASBD = AudioStreamBasicDescription(
            mSampleRate: 48000.0,
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: 960,
            mBytesPerFrame: 0,
            mChannelsPerFrame: UInt32(channels),
            mBitsPerChannel: 0,
            mReserved: 0
        )
        guard let opusFmt = AVAudioFormat(streamDescription: &opusASBD),
              let pcmFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 48000.0, channels: AVAudioChannelCount(channels), interleaved: true),
              let converter = AVAudioConverter(from: opusFmt, to: pcmFmt) else {
            return nil
        }

        let pcmURL = documentsDir().appendingPathComponent(".pcm_opus_\(UUID().uuidString).raw")
        FileManager.default.createFile(atPath: pcmURL.path, contents: nil)
        guard let fh = try? FileHandle(forWritingTo: pcmURL) else {
            try? FileManager.default.removeItem(at: pcmURL)
            return nil
        }
        defer { try? fh.close() }

        var remainingSkip = preSkip
        var totalBytes: Int64 = 0
        let bytesPerFrame = channels * 2

        for pkt in packets where !pkt.isEmpty {
            guard let compBuf = AVAudioCompressedBuffer(format: opusFmt, packetCapacity: 1, maximumPacketSize: max(4096, pkt.count)) else {
                continue
            }
            compBuf.packetCount = 1
            compBuf.byteLength = UInt32(pkt.count)
            pkt.copyBytes(to: compBuf.data.assumingMemoryBound(to: UInt8.self), count: pkt.count)
            if let descs = compBuf.packetDescriptions {
                descs[0] = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 960, mDataByteSize: UInt32(pkt.count))
            }
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: pcmFmt, frameCapacity: 5760) else { continue }
            var fed = false
            var convErr: NSError?
            let status = converter.convert(to: outBuf, error: &convErr) { _, outStatus in
                if !fed {
                    fed = true
                    outStatus.pointee = .haveData
                    return compBuf
                }
                outStatus.pointee = .noDataNow
                return nil
            }
            if status == .error || convErr != nil || outBuf.frameLength == 0 { continue }
            let nFrames = Int(outBuf.frameLength)
            let skipNow = min(remainingSkip, nFrames)
            remainingSkip -= skipNow
            let emitFrames = nFrames - skipNow
            if emitFrames > 0, let int16Ptr = outBuf.int16ChannelData?[0] {
                let rawPtr = UnsafeRawPointer(int16Ptr.advanced(by: skipNow * channels))
                let byteLen = emitFrames * bytesPerFrame
                fh.write(Data(bytes: rawPtr, count: byteLen))
                totalBytes += Int64(byteLen)
            }
        }
        if totalBytes > 4096 {
            return PcmTempAudio(url: pcmURL, sampleRate: 48000, channels: channels, totalBytes: totalBytes)
        }
        try? FileManager.default.removeItem(at: pcmURL)
        return nil
    }

    private static func extractOggOpusPackets(_ data: Data) -> (packets: [Data], channels: Int, preSkip: Int) {
        var pos = 0
        var channels = 2
        var preSkip = 0
        var pktIdx = 0
        var currentPkt = Data()
        var out: [Data] = []
        while pos + 27 <= data.count {
            guard data[pos] == 0x4F && data[pos + 1] == 0x67 && data[pos + 2] == 0x67 && data[pos + 3] == 0x53 else { break }
            let segCount = Int(data[pos + 26])
            guard pos + 27 + segCount <= data.count else { break }
            var bodyOff = pos + 27 + segCount
            for i in 0..<segCount {
                let segLen = Int(data[pos + 27 + i])
                guard bodyOff + segLen <= data.count else { break }
                currentPkt.append(data.subdata(in: bodyOff..<(bodyOff + segLen)))
                bodyOff += segLen
                if segLen < 255 {
                    if pktIdx == 0 && currentPkt.count >= 19 && currentPkt.prefix(8) == Data("OpusHead".utf8) {
                        channels = max(1, min(2, Int(currentPkt[9])))
                        preSkip = Int(currentPkt[10]) | (Int(currentPkt[11]) << 8)
                    } else if pktIdx == 1 && currentPkt.count >= 8 && currentPkt.prefix(8) == Data("OpusTags".utf8) {
                        // skip OpusTags
                    } else if !currentPkt.isEmpty {
                        out.append(currentPkt)
                    }
                    pktIdx += 1
                    currentPkt = Data()
                }
            }
            pos = bodyOff
        }
        return (out, channels, preSkip)
    }

    private static func extractWebmPackets(_ data: Data) -> [Data] {
        // Scan WebM clusters for SimpleBlock (0xA3) / Block (0xA1) audio payloads
        var out: [Data] = []
        let count = data.count
        func readEbmlVint(_ idx: Int) -> (val: UInt64, len: Int)? {
            guard idx < count else { return nil }
            let b0 = data[idx]
            if b0 == 0 { return nil }
            var mask: UInt8 = 0x80
            var len = 1
            while len <= 8 && (b0 & mask) == 0 {
                mask >>= 1
                len += 1
            }
            guard len <= 8 && idx + len <= count else { return nil }
            var v = UInt64(b0 & ~mask)
            for i in 1..<len { v = (v << 8) | UInt64(data[idx + i]) }
            return (v, len)
        }
        func scanRange(_ start: Int, _ end: Int) {
            var p = start
            while p < end {
                var idLen = 1
                let b0 = data[p]
                if (b0 & 0x80) != 0 { idLen = 1 }
                else if (b0 & 0x40) != 0 { idLen = 2 }
                else if (b0 & 0x20) != 0 { idLen = 3 }
                else if (b0 & 0x10) != 0 { idLen = 4 }
                else { break }
                guard p + idLen <= end else { break }
                var idVal: UInt32 = 0
                for i in 0..<idLen { idVal = (idVal << 8) | UInt32(data[p + i]) }
                p += idLen
                guard let sz = readEbmlVint(p) else { break }
                p += sz.len
                let payloadEnd = min(end, p + Int(min(sz.val, UInt64(end - p))))
                // Segment (0x18538067), Cluster (0x1F43B675), BlockGroup (0xA0)
                if idVal == 0x18538067 || idVal == 0x1F43B675 || idVal == 0xA0 {
                    scanRange(p, payloadEnd)
                } else if (idVal == 0xA3 || idVal == 0xA1) && p < payloadEnd {
                    if let trkVint = readEbmlVint(p) {
                        let hdrEnd = p + trkVint.len + 3 // trackVint + int16 timecode + 1 byte flags
                        if hdrEnd < payloadEnd {
                            out.append(data.subdata(in: hdrEnd..<payloadEnd))
                        }
                    }
                }
                p = payloadEnd
            }
        }
        scanRange(0, count)
        return out
    }

    private func transcodePcmFileViaExtAudioFile(
        _ pcm: PcmTempAudio,
        fileType: AudioFileTypeID,
        formatID: AudioFormatID,
        bitRate: UInt32?,
        outURL: URL
    ) -> Bool {
        try? FileManager.default.removeItem(at: outURL)
        var clientFormat = AudioStreamBasicDescription(
            mSampleRate: Double(pcm.sampleRate),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: UInt32(pcm.channels * 2),
            mFramesPerPacket: 1,
            mBytesPerFrame: UInt32(pcm.channels * 2),
            mChannelsPerFrame: UInt32(pcm.channels),
            mBitsPerChannel: 16,
            mReserved: 0
        )
        var outDesc = AudioStreamBasicDescription(
            mSampleRate: Double(pcm.sampleRate),
            mFormatID: formatID,
            mFormatFlags: formatID == kAudioFormatAppleLossless ? 1 : 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: 0,
            mBytesPerFrame: 0,
            mChannelsPerFrame: UInt32(pcm.channels),
            mBitsPerChannel: 0,
            mReserved: 0
        )

        var outRefOpt: ExtAudioFileRef?
        let createSt = ExtAudioFileCreateWithURL(
            outURL as CFURL,
            fileType,
            &outDesc,
            nil,
            AudioFileFlags.eraseFile.rawValue,
            &outRefOpt
        )
        guard createSt == noErr, let outRef = outRefOpt else { return false }
        defer { ExtAudioFileDispose(outRef) }

        guard ExtAudioFileSetProperty(outRef, kExtAudioFileProperty_ClientDataFormat, UInt32(MemoryLayout<AudioStreamBasicDescription>.size), &clientFormat) == noErr else {
            return false
        }

        if let br = bitRate {
            var converterOpt: AudioConverterRef?
            var sz = UInt32(MemoryLayout<AudioConverterRef?>.size)
            if ExtAudioFileGetProperty(outRef, kExtAudioFileProperty_AudioConverter, &sz, &converterOpt) == noErr, let conv = converterOpt {
                var rate = br
                AudioConverterSetProperty(conv, kAudioConverterEncodeBitRate, UInt32(MemoryLayout<UInt32>.size), &rate)
            }
        }

        guard let fh = try? FileHandle(forReadingFrom: pcm.url) else { return false }
        defer { try? fh.close() }

        let bytesPerFrame = pcm.channels * 2
        let chunkBytes = 8192 * bytesPerFrame
        while true {
            let chunk = fh.readData(ofLength: chunkBytes)
            if chunk.isEmpty { break }
            let frameCount = UInt32(chunk.count / bytesPerFrame)
            guard frameCount > 0 else { break }
            let writeSt: OSStatus = chunk.withUnsafeBytes { rawBuf in
                var bufList = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: UInt32(pcm.channels),
                        mDataByteSize: UInt32(Int(frameCount) * bytesPerFrame),
                        mData: UnsafeMutableRawPointer(mutating: rawBuf.baseAddress)
                    )
                )
                return ExtAudioFileWrite(outRef, frameCount, &bufList)
            }
            if writeSt != noErr { return false }
        }
        return true
    }

    private func writeWavFromPcmFile(_ pcm: PcmTempAudio, outURL: URL) -> Bool {
        try? FileManager.default.removeItem(at: outURL)
        FileManager.default.createFile(atPath: outURL.path, contents: nil)
        guard let inFh = try? FileHandle(forReadingFrom: pcm.url),
              let outFh = try? FileHandle(forWritingTo: outURL) else { return false }
        defer { try? inFh.close(); try? outFh.close() }

        let channels = UInt16(pcm.channels)
        let sampleRate = UInt32(pcm.sampleRate)
        let totalDataBytes = UInt32(min(Int64(UInt32.max - 36), pcm.totalBytes))
        var riffSize = (totalDataBytes &+ 36).littleEndian
        var fmtSz: UInt32 = UInt32(16).littleEndian
        var audioFmt: UInt16 = UInt16(1).littleEndian
        var chLE = channels.littleEndian
        var srLE = sampleRate.littleEndian
        var byteRateLE = (sampleRate * UInt32(channels) * 2).littleEndian
        var blockAlignLE = (channels * 2).littleEndian
        var bpsLE: UInt16 = UInt16(16).littleEndian
        var dataSizeLE = totalDataBytes.littleEndian

        var hdr = Data(capacity: 44)
        hdr.append(Data("RIFF".utf8))
        hdr.append(withUnsafeBytes(of: &riffSize) { Data($0) })
        hdr.append(Data("WAVEfmt ".utf8))
        hdr.append(withUnsafeBytes(of: &fmtSz) { Data($0) })
        hdr.append(withUnsafeBytes(of: &audioFmt) { Data($0) })
        hdr.append(withUnsafeBytes(of: &chLE) { Data($0) })
        hdr.append(withUnsafeBytes(of: &srLE) { Data($0) })
        hdr.append(withUnsafeBytes(of: &byteRateLE) { Data($0) })
        hdr.append(withUnsafeBytes(of: &blockAlignLE) { Data($0) })
        hdr.append(withUnsafeBytes(of: &bpsLE) { Data($0) })
        hdr.append(Data("data".utf8))
        hdr.append(withUnsafeBytes(of: &dataSizeLE) { Data($0) })
        outFh.write(hdr)

        while true {
            let chunk = inFh.readData(ofLength: 65536)
            if chunk.isEmpty { break }
            outFh.write(chunk)
        }
        return totalDataBytes > 0
    }

    private func writeVerbatimFlacFromPcmFile(_ pcm: PcmTempAudio, outURL: URL) -> Bool {
        try? FileManager.default.removeItem(at: outURL)
        FileManager.default.createFile(atPath: outURL.path, contents: nil)
        guard let inFh = try? FileHandle(forReadingFrom: pcm.url),
              let fh = try? FileHandle(forWritingTo: outURL) else { return false }
        defer { try? inFh.close(); try? fh.close() }

        let blockSize: UInt32 = 4096
        let channels = UInt16(max(1, min(8, pcm.channels)))
        let sampleRate = UInt32(max(8000, pcm.sampleRate))

        fh.write(Data("fLaC".utf8))
        fh.write(Data([0x80, 0x00, 0x00, 0x22]))
        fh.write(Data(count: 34))

        let bytesPerFrame = Int(channels) * 2
        let byteSize = Int(blockSize) * bytesPerFrame
        var md5Hasher = Insecure.MD5()
        var totalSamples: UInt64 = 0
        var frameIdx: UInt32 = 0

        // RFC 9639 §9.1.5 sample rate code (0 => read from STREAMINFO, NO extra header bytes)
        let srCode: UInt8 = {
            switch sampleRate {
            case 88200: return 1
            case 176400: return 2
            case 192000: return 3
            case 8000: return 4
            case 16000: return 5
            case 22050: return 6
            case 24000: return 7
            case 32000: return 8
            case 44100: return 9
            case 48000: return 10
            case 96000: return 11
            default: return 0
            }
        }()

        while true {
            let chunk = inFh.readData(ofLength: byteSize)
            if chunk.isEmpty { break }
            let n = chunk.count / bytesPerFrame
            guard n > 0 else { break }
            let usedBytes = n * bytesPerFrame
            md5Hasher.update(data: chunk.prefix(usedBytes))

            var frameBytes = Data(capacity: 32 + usedBytes + Int(channels))
            frameBytes.append(0xFF)
            frameBytes.append(0xF8) // Fixed block size sync
            let bsNib: UInt8 = (n == 4096) ? 12 : 7 // 7 = 16-bit (blocksize - 1) follows
            frameBytes.append((bsNib << 4) | srCode)
            let chNib: UInt8 = UInt8((Int(channels) - 1) & 0x07)
            let ssNib: UInt8 = 4 // 16-bit
            frameBytes.append((chNib << 4) | (ssNib << 1))
            frameBytes.append(Self.encodeFlacUtf8Number(UInt64(frameIdx)))
            if bsNib == 7 {
                let bs1 = UInt16(n - 1)
                frameBytes.append(UInt8((bs1 >> 8) & 0xFF))
                frameBytes.append(UInt8(bs1 & 0xFF))
            }
            // Note: srCode == 0 reads sampleRate from STREAMINFO per RFC 9639 §9.1.5 (no extra bytes)
            frameBytes.append(Self.crc8Flac(frameBytes))

            chunk.withUnsafeBytes { rawBuf in
                let ptr = rawBuf.bindMemory(to: UInt8.self)
                for c in 0..<Int(channels) {
                    frameBytes.append(0x02) // VERBATIM subframe (0b000001 << 1), 0 wasted bits
                    for i in 0..<n {
                        let byteOff = (i * Int(channels) + c) * 2
                        // PCM is little-endian Int16; FLAC verbatim sample is big-endian Int16
                        frameBytes.append(ptr[byteOff + 1])
                        frameBytes.append(ptr[byteOff])
                    }
                }
            }
            let crc16 = Self.crc16Flac(frameBytes)
            frameBytes.append(UInt8((crc16 >> 8) & 0xFF))
            frameBytes.append(UInt8(crc16 & 0xFF))
            fh.write(frameBytes)

            totalSamples += UInt64(n)
            frameIdx += 1
        }

        let md5Digest = Data(md5Hasher.finalize())
        var si = Data(count: 34)
        let bsHi = UInt8((blockSize >> 8) & 0xFF)
        let bsLo = UInt8(blockSize & 0xFF)
        si[0] = bsHi; si[1] = bsLo
        si[2] = bsHi; si[3] = bsLo
        let sr20 = sampleRate & 0xFFFFF
        let ch3 = UInt32(channels - 1) & 0x07
        let bps5: UInt32 = 15 // 16 - 1
        let ts36 = totalSamples & 0xFFFFFFFFF
        si[10] = UInt8((sr20 >> 12) & 0xFF)
        si[11] = UInt8((sr20 >> 4) & 0xFF)
        si[12] = UInt8(((sr20 & 0x0F) << 4) | (ch3 << 1) | ((bps5 >> 4) & 0x01))
        si[13] = UInt8(((bps5 & 0x0F) << 4) | UInt32((ts36 >> 32) & 0x0F))
        si[14] = UInt8((ts36 >> 24) & 0xFF)
        si[15] = UInt8((ts36 >> 16) & 0xFF)
        si[16] = UInt8((ts36 >> 8) & 0xFF)
        si[17] = UInt8(ts36 & 0xFF)
        si.replaceSubrange(18..<34, with: md5Digest.prefix(16))
        try? fh.seek(toOffset: 8)
        fh.write(si)
        return totalSamples > 0
    }

    private func resamplePcmFile(_ src: PcmTempAudio, targetRate: Int, targetChannels: Int) -> PcmTempAudio? {
        let inCh = max(1, src.channels)
        let outCh = max(1, min(2, targetChannels))
        let inRate = max(8000, src.sampleRate)
        let outRate = max(8000, targetRate)
        let inFrameBytes = inCh * 2
        let inFramesTotal = Int(src.totalBytes) / inFrameBytes
        guard inFramesTotal > 1 else { return nil }

        guard let inFh = try? FileHandle(forReadingFrom: src.url) else { return nil }
        defer { try? inFh.close() }

        let outURL = documentsDir().appendingPathComponent(".rs_\(UUID().uuidString).raw")
        FileManager.default.createFile(atPath: outURL.path, contents: nil)
        guard let outFh = try? FileHandle(forWritingTo: outURL) else { return nil }
        defer { try? outFh.close() }

        let chunkInFrames = 16384
        var windowData = inFh.readData(ofLength: chunkInFrames * inFrameBytes)
        var validFrames = windowData.count / inFrameBytes
        guard validFrames > 0 else {
            try? FileManager.default.removeItem(at: outURL)
            return nil
        }
        var windowStartFrame = 0
        var eof = windowData.count < chunkInFrames * inFrameBytes

        let outFrames = max(1, Int((Double(inFramesTotal) * Double(outRate) / Double(inRate)).rounded()))
        let ratio = Double(inRate) / Double(outRate)
        var outChunk = Data(capacity: 8192 * outCh * 2)
        var outTotalBytes: Int64 = 0

        for i in 0..<outFrames {
            let pos = Double(i) * ratio
            let idx0 = min(inFramesTotal - 1, Int(pos))
            let idx1 = min(inFramesTotal - 1, idx0 + 1)
            let frac = pos - Double(Int(pos))

            while !eof && idx1 >= windowStartFrame + validFrames {
                let carryStart = (validFrames - 1) * inFrameBytes
                var nextWindow = Data(windowData[carryStart..<(validFrames * inFrameBytes)])
                let more = inFh.readData(ofLength: chunkInFrames * inFrameBytes)
                if more.count < chunkInFrames * inFrameBytes { eof = true }
                nextWindow.append(more)
                windowStartFrame += validFrames - 1
                windowData = nextWindow
                validFrames = windowData.count / inFrameBytes
            }

            let l0 = max(0, min(validFrames - 1, idx0 - windowStartFrame))
            let l1 = max(0, min(validFrames - 1, idx1 - windowStartFrame))
            windowData.withUnsafeBytes { rawBuf in
                let ptr = rawBuf.bindMemory(to: UInt8.self)
                for c in 0..<outCh {
                    let sc = (inCh == 1) ? 0 : c
                    let off0 = (l0 * inCh + sc) * 2
                    let off1 = (l1 * inCh + sc) * 2
                    let s0 = Int16(bitPattern: UInt16(ptr[off0]) | (UInt16(ptr[off0 + 1]) << 8))
                    let s1 = Int16(bitPattern: UInt16(ptr[off1]) | (UInt16(ptr[off1 + 1]) << 8))
                    let interp = Double(s0) + (Double(s1) - Double(s0)) * frac
                    let clamped = max(-32768, min(32767, Int(interp.rounded())))
                    let u16 = UInt16(bitPattern: Int16(clamped))
                    outChunk.append(UInt8(u16 & 0xFF))
                    outChunk.append(UInt8((u16 >> 8) & 0xFF))
                }
            }
            if outChunk.count >= 8192 * outCh * 2 {
                outFh.write(outChunk)
                outTotalBytes += Int64(outChunk.count)
                outChunk.removeAll(keepingCapacity: true)
            }
        }
        if !outChunk.isEmpty {
            outFh.write(outChunk)
            outTotalBytes += Int64(outChunk.count)
        }
        if outTotalBytes > 0 {
            return PcmTempAudio(url: outURL, sampleRate: outRate, channels: outCh, totalBytes: outTotalBytes)
        }
        try? FileManager.default.removeItem(at: outURL)
        return nil
    }

    private func encodePcmFileToMp3(_ pcm: PcmTempAudio, outURL: URL) -> Bool {
        var work = pcm
        var resampled: PcmTempAudio?
        if pcm.sampleRate > 48000 || pcm.channels > 2 {
            let targetSr = pcm.sampleRate > 48000 ? 48000 : pcm.sampleRate
            let targetCh = max(1, min(2, pcm.channels))
            guard let rs = resamplePcmFile(pcm, targetRate: targetSr, targetChannels: targetCh) else { return false }
            resampled = rs
            work = rs
        }
        defer {
            if let rs = resampled { try? FileManager.default.removeItem(at: rs.url) }
        }

        try? FileManager.default.removeItem(at: outURL)
        FileManager.default.createFile(atPath: outURL.path, contents: nil)
        guard let inFh = try? FileHandle(forReadingFrom: work.url),
              let outFh = try? FileHandle(forWritingTo: outURL),
              let lame = lame_init() else {
            return false
        }
        defer {
            lame_close(lame)
            try? inFh.close()
            try? outFh.close()
        }

        let sr = Int32(work.sampleRate)
        let ch = Int32(max(1, min(2, work.channels)))
        lame_set_in_samplerate(lame, sr)
        lame_set_out_samplerate(lame, sr)
        lame_set_num_channels(lame, ch)
        lame_set_mode(lame, ch == 1 ? MONO : STEREO)
        lame_set_VBR(lame, vbr_off)
        lame_set_brate(lame, 320)
        lame_set_quality(lame, 2)
        guard lame_init_params(lame) >= 0 else { return false }

        let chunkFrames = 4096
        let bytesPerFrame = Int(ch) * 2
        var mp3Buf = [UInt8](repeating: 0, count: Int(Double(chunkFrames) * 1.25) + 7200)
        var totalWritten: Int64 = 0

        while true {
            let chunk = inFh.readData(ofLength: chunkFrames * bytesPerFrame)
            if chunk.isEmpty { break }
            let nFrames = chunk.count / bytesPerFrame
            guard nFrames > 0 else { break }
            var shorts = [Int16](repeating: 0, count: nFrames * Int(ch))
            chunk.withUnsafeBytes { rawBuf in
                let ptr = rawBuf.bindMemory(to: UInt8.self)
                for i in 0..<(nFrames * Int(ch)) {
                    let lo = UInt16(ptr[i * 2])
                    let hi = UInt16(ptr[i * 2 + 1]) << 8
                    shorts[i] = Int16(bitPattern: lo | hi)
                }
            }
            let encoded: Int32
            if ch == 1 {
                encoded = lame_encode_buffer(lame, &shorts, nil, Int32(nFrames), &mp3Buf, Int32(mp3Buf.count))
            } else {
                encoded = lame_encode_buffer_interleaved(lame, &shorts, Int32(nFrames), &mp3Buf, Int32(mp3Buf.count))
            }
            if encoded < 0 { return false }
            if encoded > 0 {
                outFh.write(Data(mp3Buf.prefix(Int(encoded))))
                totalWritten += Int64(encoded)
            }
        }
        let flushed = lame_encode_flush(lame, &mp3Buf, Int32(mp3Buf.count))
        if flushed > 0 {
            outFh.write(Data(mp3Buf.prefix(Int(flushed))))
            totalWritten += Int64(flushed)
        }
        return totalWritten > 1024
    }

    private func encodePcmFileToOggOpus(_ pcm: PcmTempAudio, outURL: URL) -> Bool {
        let ch = max(1, min(2, pcm.channels))
        var work = pcm
        var resampled: PcmTempAudio?
        if pcm.sampleRate != 48000 || pcm.channels != ch {
            guard let rs = resamplePcmFile(pcm, targetRate: 48000, targetChannels: ch) else { return false }
            resampled = rs
            work = rs
        }
        defer {
            if let rs = resampled { try? FileManager.default.removeItem(at: rs.url) }
        }

        guard let inFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 48000.0, channels: AVAudioChannelCount(ch), interleaved: true) else {
            return false
        }
        var opusASBD = AudioStreamBasicDescription(
            mSampleRate: 48000.0,
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: 960, // 20 ms at 48 kHz
            mBytesPerFrame: 0,
            mChannelsPerFrame: UInt32(ch),
            mBitsPerChannel: 0,
            mReserved: 0
        )
        guard let opusFmt = AVAudioFormat(streamDescription: &opusASBD),
              let converter = AVAudioConverter(from: inFmt, to: opusFmt) else {
            return false
        }
        converter.bitRate = 160_000

        // Standard libopus encoder pre-skip (312 samples at 48 kHz, overridden if primeInfo available)
        let preSkip: UInt16 = 312
        let serial: UInt32 = 0x4D554348 // "MUCH"
        var pageSeq: UInt32 = 0

        try? FileManager.default.removeItem(at: outURL)
        FileManager.default.createFile(atPath: outURL.path, contents: nil)
        guard let inFh = try? FileHandle(forReadingFrom: work.url),
              let outFh = try? FileHandle(forWritingTo: outURL) else {
            return false
        }
        defer { try? inFh.close(); try? outFh.close() }

        // Page 0: OpusHead (RFC 7845 Section 5.1)
        var opusHead = Data("OpusHead".utf8)
        opusHead.append(1) // version
        opusHead.append(UInt8(ch))
        var preSkipLE = preSkip.littleEndian
        opusHead.append(withUnsafeBytes(of: &preSkipLE) { Data($0) })
        var origRateLE = UInt32(pcm.sampleRate).littleEndian
        opusHead.append(withUnsafeBytes(of: &origRateLE) { Data($0) })
        opusHead.append(Data([0x00, 0x00, 0x00])) // output gain 0, channel mapping 0
        outFh.write(Self.buildOggPacketPage(packets: [opusHead], serial: serial, seq: pageSeq, headerType: 0x02, granule: 0))
        pageSeq += 1

        // Page 1: OpusTags placeholder (updated by embedMetadata)
        var opusTags = Data("OpusTags".utf8)
        let vendor = Data("Muchi/1.10.4".utf8)
        var vLenLE = UInt32(vendor.count).littleEndian
        opusTags.append(withUnsafeBytes(of: &vLenLE) { Data($0) })
        opusTags.append(vendor)
        opusTags.append(Data([0, 0, 0, 0]))
        outFh.write(Self.buildOggPacketPage(packets: [opusTags], serial: serial, seq: pageSeq, headerType: 0x00, granule: 0))
        pageSeq += 1

        let frameSize = 960
        let bytesPerFrame = ch * 2
        let frameBytesLen = frameSize * bytesPerFrame
        let maxPktSize = max(4000, converter.maximumOutputPacketSize)
        let total48kSamples = UInt64(work.totalBytes) / UInt64(bytesPerFrame)
        var granule: UInt64 = 0
        var pagePackets: [Data] = []
        var eof = false
        var tailPadRemaining = Int(preSkip)

        while !eof || tailPadRemaining > 0 {
            let chunk = eof ? Data() : inFh.readData(ofLength: frameBytesLen)
            if chunk.count < frameBytesLen { eof = true }
            let nFramesRead = chunk.count / bytesPerFrame
            if nFramesRead == 0 && tailPadRemaining <= 0 { break }
            if nFramesRead < frameSize {
                tailPadRemaining = max(0, tailPadRemaining - (frameSize - nFramesRead))
            }
            guard let pcmBuf = AVAudioPCMBuffer(pcmFormat: inFmt, frameCapacity: AVAudioFrameCount(frameSize)),
                  let outBuf = AVAudioCompressedBuffer(format: opusFmt, packetCapacity: 2, maximumPacketSize: maxPktSize) else {
                return false
            }
            pcmBuf.frameLength = AVAudioFrameCount(frameSize)
            if let dst = pcmBuf.int16ChannelData?[0] {
                let dstRaw = UnsafeMutableRawPointer(dst)
                if !chunk.isEmpty {
                    let copyCount = min(frameBytesLen, chunk.count)
                    chunk.withUnsafeBytes { rawBuf in
                        if let base = rawBuf.baseAddress {
                            memcpy(dstRaw, base, copyCount)
                        }
                    }
                    if copyCount < frameBytesLen {
                        memset(dstRaw.advanced(by: copyCount), 0, frameBytesLen - copyCount)
                    }
                } else {
                    memset(dstRaw, 0, frameBytesLen)
                }
            }

            var provided = false
            var convErr: NSError?
            let status = converter.convert(to: outBuf, error: &convErr) { _, outStatus in
                if !provided {
                    provided = true
                    outStatus.pointee = .haveData
                    return pcmBuf
                }
                outStatus.pointee = .noDataNow
                return nil
            }
            if status == .error || convErr != nil { return false }

            let pktCount = Int(outBuf.packetCount)
            if pktCount > 0, let descs = outBuf.packetDescriptions {
                let basePtr = outBuf.data
                for pi in 0..<pktCount {
                    let d = descs[pi]
                    let pkt = Data(bytes: basePtr.advanced(by: Int(d.mStartOffset)), count: Int(d.mDataByteSize))
                    if !pkt.isEmpty {
                        pagePackets.append(pkt)
                        granule += UInt64(d.mVariableFramesInPacket > 0 ? d.mVariableFramesInPacket : 960)
                    }
                }
            } else if outBuf.byteLength > 0 {
                pagePackets.append(Data(bytes: outBuf.data, count: Int(outBuf.byteLength)))
                granule += UInt64(frameSize)
            }

            let isEnd = eof && tailPadRemaining <= 0
            let bufferedBytes = pagePackets.reduce(0) { $0 + $1.count }
            if pagePackets.count >= 25 || bufferedBytes >= 48000 || (isEnd && !pagePackets.isEmpty) {
                let pageGranule = isEnd ? min(granule, total48kSamples + UInt64(preSkip)) : granule
                let flags: UInt8 = isEnd ? 0x04 : 0x00
                outFh.write(Self.buildOggPacketPage(packets: pagePackets, serial: serial, seq: pageSeq, headerType: flags, granule: pageGranule))
                pageSeq += 1
                pagePackets.removeAll(keepingCapacity: true)
            }
        }
        if !pagePackets.isEmpty {
            let pageGranule = min(granule, total48kSamples + UInt64(preSkip))
            outFh.write(Self.buildOggPacketPage(packets: pagePackets, serial: serial, seq: pageSeq, headerType: 0x04, granule: pageGranule))
        }
        return granule > 0
    }

    private static func buildOggPacketPage(packets: [Data], serial: UInt32, seq: UInt32, headerType: UInt8, granule: UInt64) -> Data {
        var laces: [UInt8] = []
        var body = Data()
        for p in packets {
            var rem = p.count
            while rem >= 255 {
                laces.append(255)
                rem -= 255
            }
            laces.append(UInt8(rem))
            body.append(p)
        }
        var page = Data(capacity: 27 + laces.count + body.count)
        page.append(Data("OggS".utf8))
        page.append(0x00) // stream version
        page.append(headerType)
        var granLE = granule.littleEndian
        var serLE = serial.littleEndian
        var seqLE = seq.littleEndian
        page.append(withUnsafeBytes(of: &granLE) { Data($0) })
        page.append(withUnsafeBytes(of: &serLE) { Data($0) })
        page.append(withUnsafeBytes(of: &seqLE) { Data($0) })
        page.append(Data([0, 0, 0, 0]))
        page.append(UInt8(laces.count))
        page.append(contentsOf: laces)
        page.append(body)
        var crcLE = oggCrc32(page).littleEndian
        page.replaceSubrange(22..<26, with: withUnsafeBytes(of: &crcLE) { Data($0) })
        return page
    }

    private static func encodeFlacUtf8Number(_ v: UInt64) -> Data {
        if v < 0x80 { return Data([UInt8(v)]) }
        if v < 0x800 { return Data([UInt8(0xC0 | (v >> 6)), UInt8(0x80 | (v & 0x3F))]) }
        if v < 0x10000 { return Data([UInt8(0xE0 | (v >> 12)), UInt8(0x80 | ((v >> 6) & 0x3F)), UInt8(0x80 | (v & 0x3F))]) }
        if v < 0x200000 { return Data([UInt8(0xF0 | (v >> 18)), UInt8(0x80 | ((v >> 12) & 0x3F)), UInt8(0x80 | ((v >> 6) & 0x3F)), UInt8(0x80 | (v & 0x3F))]) }
        return Data([
            UInt8(0xF8 | (v >> 24)),
            UInt8(0x80 | ((v >> 18) & 0x3F)),
            UInt8(0x80 | ((v >> 12) & 0x3F)),
            UInt8(0x80 | ((v >> 6) & 0x3F)),
            UInt8(0x80 | (v & 0x3F))
        ])
    }

    private static func crc8Flac(_ data: Data) -> UInt8 {
        var crc: UInt8 = 0
        for b in data {
            crc ^= b
            for _ in 0..<8 {
                crc = (crc & 0x80) != 0 ? ((crc << 1) ^ 0x07) : (crc << 1)
            }
        }
        return crc
    }

    private static func crc16Flac(_ data: Data) -> UInt16 {
        var crc: UInt16 = 0
        for b in data {
            crc ^= UInt16(b) << 8
            for _ in 0..<8 {
                crc = (crc & 0x8000) != 0 ? ((crc << 1) ^ 0x8005) : (crc << 1)
            }
        }
        return crc
    }

    // ── Metadata embedding across ALL containers ─────────────────────────────

    private func embedMetadata(
        at url: URL,
        format: String,
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        year: String,
        releaseDate: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) {
        switch format.lowercased() {
        case "mp3", "mp2":
            writeId3v2File(
                to: url,
                title: title,
                artist: artist,
                album: album,
                albumArtist: albumArtist,
                genre: genre,
                year: year,
                trackNumber: trackNumber,
                trackTotal: trackTotal,
                discNumber: discNumber,
                discTotal: discTotal,
                isrc: isrc,
                lyrics: lyrics,
                artwork: artwork
            )
        case "m4a", "mp4", "aac", "alac", "m4b":
            applyMp4Metadata(
                to: url,
                title: title,
                artist: artist,
                album: album,
                albumArtist: albumArtist,
                genre: genre,
                date: !releaseDate.isEmpty ? releaseDate : year,
                trackNumber: trackNumber,
                trackTotal: trackTotal,
                discNumber: discNumber,
                discTotal: discTotal,
                isrc: isrc,
                lyrics: lyrics,
                artwork: artwork
            )
        case "flac":
            writeFlacMetadata(
                to: url,
                title: title,
                artist: artist,
                album: album,
                albumArtist: albumArtist,
                genre: genre,
                date: !releaseDate.isEmpty ? releaseDate : year,
                trackNumber: trackNumber,
                trackTotal: trackTotal,
                discNumber: discNumber,
                discTotal: discTotal,
                isrc: isrc,
                lyrics: lyrics,
                artwork: artwork
            )
        case "wav":
            writeWavMetadata(
                to: url,
                title: title,
                artist: artist,
                album: album,
                albumArtist: albumArtist,
                genre: genre,
                year: !releaseDate.isEmpty ? releaseDate : year,
                trackNumber: trackNumber,
                trackTotal: trackTotal,
                discNumber: discNumber,
                discTotal: discTotal,
                isrc: isrc,
                lyrics: lyrics,
                artwork: artwork
            )
        case "opus", "ogg":
            writeOpusMetadata(
                to: url,
                title: title,
                artist: artist,
                album: album,
                albumArtist: albumArtist,
                genre: genre,
                date: !releaseDate.isEmpty ? releaseDate : year,
                trackNumber: trackNumber,
                trackTotal: trackTotal,
                discNumber: discNumber,
                discTotal: discTotal,
                isrc: isrc,
                lyrics: lyrics,
                artwork: artwork
            )
        default:
            break
        }
    }

    private func decodeArtwork(_ dataURI: String) -> Data? {
        guard !dataURI.isEmpty else { return nil }
        guard let comma = dataURI.firstIndex(of: ",") else { return nil }
        let b64 = String(dataURI[dataURI.index(after: comma)...])
        return Data(base64Encoded: b64)
    }

    private func fetchArtwork(_ urlStr: String) -> Data? {
        guard !urlStr.isEmpty, let u = URL(string: urlStr) else { return nil }
        var req = URLRequest(url: u, timeoutInterval: 8.0)
        req.setValue("Muchi/1.10.4", forHTTPHeaderField: "User-Agent")
        let sem = DispatchSemaphore(value: 0)
        var out: Data?
        URLSession(configuration: .ephemeral).dataTask(with: req) { d, resp, _ in
            if let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode), let d = d, d.count > 256 {
                out = d
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 9.0)
        return out
    }

    // ── MP4 / M4A / ALAC Binary ilst + stco/co64 Updater ─────────────────────

    private func applyMp4Metadata(
        to src: URL,
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        date: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) {
        guard let raw = try? Data(contentsOf: src), raw.count >= 32 else { return }
        let topAtoms = Self.parseMp4Atoms(raw, start: 0, end: raw.count)
        guard let moovIdx = topAtoms.firstIndex(where: { Self.mp4AtomType(raw, $0.start) == "moov" }) else { return }
        let mdatIdx = topAtoms.firstIndex(where: { Self.mp4AtomType(raw, $0.start) == "mdat" })
        let moovRange = topAtoms[moovIdx]

        let ilst = Self.buildMp4Ilst(
            title: title, artist: artist, album: album, albumArtist: albumArtist,
            genre: genre, date: date, trackNumber: trackNumber, trackTotal: trackTotal,
            discNumber: discNumber, discTotal: discTotal, isrc: isrc, lyrics: lyrics, artwork: artwork
        )
        let hdlr = Self.makeMp4FullAtom("hdlr", version: 0, flags: 0, body: Self.mp4Int32BE(0) + Data("mdirappl".utf8) + Data(count: 9))
        let udta = Self.makeMp4Atom("udta", body: Self.makeMp4FullAtom("meta", version: 0, flags: 0, body: hdlr + ilst))

        let moovChildren = Self.parseMp4Atoms(raw, start: moovRange.start + 8, end: moovRange.end)
        var newMoovBody = Data()
        for child in moovChildren where Self.mp4AtomType(raw, child.start) != "udta" {
            newMoovBody.append(raw.subdata(in: child.start..<child.end))
        }
        newMoovBody.append(udta)
        var rebuiltMoov = Self.makeMp4Atom("moov", body: newMoovBody)
        let delta = rebuiltMoov.count - (moovRange.end - moovRange.start)
        if let mIdx = mdatIdx, moovIdx < mIdx, delta != 0 {
            Self.shiftMp4ChunkOffsets(&rebuiltMoov, start: 8, end: rebuiltMoov.count, delta: delta)
        }

        var out = Data(capacity: raw.count + max(0, delta))
        out.append(raw.subdata(in: 0..<moovRange.start))
        out.append(rebuiltMoov)
        out.append(raw.subdata(in: moovRange.end..<raw.count))
        try? out.write(to: src, options: .atomic)
    }

    private static func parseMp4Atoms(_ data: Data, start: Int, end: Int) -> [(start: Int, end: Int)] {
        var list: [(Int, Int)] = []
        var pos = start
        while pos + 8 <= end {
            var sz = Int(mp4UInt32BE(data, pos))
            if sz == 1 && pos + 16 <= end {
                sz = Int(mp4UInt64BE(data, pos + 8))
            }
            if sz < 8 || pos + sz > end { break }
            list.append((pos, pos + sz))
            pos += sz
        }
        return list
    }

    private static func mp4AtomType(_ data: Data, _ off: Int) -> String {
        String(data: data.subdata(in: (off + 4)..<(off + 8)), encoding: .isoLatin1) ?? ""
    }

    private static func mp4UInt32BE(_ data: Data, _ off: Int) -> UInt32 {
        (UInt32(data[off]) << 24) | (UInt32(data[off + 1]) << 16) | (UInt32(data[off + 2]) << 8) | UInt32(data[off + 3])
    }

    private static func mp4UInt64BE(_ data: Data, _ off: Int) -> UInt64 {
        var v: UInt64 = 0
        for i in 0..<8 { v = (v << 8) | UInt64(data[off + i]) }
        return v
    }

    private static func mp4Int32BE(_ v: Int) -> Data {
        var be = UInt32(bitPattern: Int32(v)).bigEndian
        return withUnsafeBytes(of: &be) { Data($0) }
    }

    private static func makeMp4Atom(_ type: String, body: Data) -> Data {
        makeMp4AtomBytes(Data(type.utf8.prefix(4)), body: body)
    }

    private static func makeMp4AtomBytes(_ type4: Data, body: Data) -> Data {
        var out = mp4Int32BE(8 + body.count)
        out.append(type4.prefix(4))
        out.append(body)
        return out
    }

    private static func makeMp4FullAtom(_ type: String, version: UInt8, flags: UInt32, body: Data) -> Data {
        let vf = (UInt32(version) << 24) | (flags & 0xFFFFFF)
        var b = mp4Int32BE(Int(bitPattern: vf))
        b.append(body)
        return makeMp4Atom(type, body: b)
    }

    private static func makeMp4DataAtom(typeIndicator: UInt32, payload: Data) -> Data {
        var b = mp4Int32BE(Int(bitPattern: typeIndicator))
        b.append(mp4Int32BE(0))
        b.append(payload)
        return makeMp4Atom("data", body: b)
    }

    private static func buildMp4Ilst(
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        date: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) -> Data {
        var body = Data()
        func appendText(_ latin1Key: [UInt8], _ val: String) {
            let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            let inner = makeMp4DataAtom(typeIndicator: 1, payload: Data(trimmed.utf8))
            body.append(makeMp4AtomBytes(Data(latin1Key), body: inner))
        }
        appendText([0xA9, 0x6E, 0x61, 0x6D], title)       // ©nam
        appendText([0xA9, 0x41, 0x52, 0x54], artist)      // ©ART
        appendText([0xA9, 0x61, 0x6C, 0x62], album)       // ©alb
        appendText([0x61, 0x41, 0x52, 0x54], albumArtist) // aART
        appendText([0xA9, 0x67, 0x65, 0x6E], genre)       // ©gen
        appendText([0xA9, 0x64, 0x61, 0x79], date)        // ©day
        appendText([0xA9, 0x6C, 0x79, 0x72], lyrics)      // ©lyr

        if trackNumber > 0 {
            var tr = Data([0x00, 0x00])
            var tn = UInt16(clamping: trackNumber).bigEndian
            var tt = UInt16(clamping: max(0, trackTotal)).bigEndian
            tr.append(withUnsafeBytes(of: &tn) { Data($0) })
            tr.append(withUnsafeBytes(of: &tt) { Data($0) })
            tr.append(Data([0x00, 0x00]))
            body.append(makeMp4Atom("trkn", body: makeMp4DataAtom(typeIndicator: 0, payload: tr)))
        }
        if discNumber > 0 {
            var ds = Data([0x00, 0x00])
            var dn = UInt16(clamping: discNumber).bigEndian
            var dt = UInt16(clamping: max(0, discTotal)).bigEndian
            ds.append(withUnsafeBytes(of: &dn) { Data($0) })
            ds.append(withUnsafeBytes(of: &dt) { Data($0) })
            body.append(makeMp4Atom("disk", body: makeMp4DataAtom(typeIndicator: 0, payload: ds)))
        }
        let cleanIsrc = isrc.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanIsrc.isEmpty {
            let mean = makeMp4FullAtom("mean", version: 0, flags: 0, body: Data("com.apple.iTunes".utf8))
            let name = makeMp4FullAtom("name", version: 0, flags: 0, body: Data("ISRC".utf8))
            let val = makeMp4DataAtom(typeIndicator: 1, payload: Data(cleanIsrc.utf8))
            body.append(makeMp4Atom("----", body: mean + name + val))
        }
        if let art = artwork, !art.isEmpty {
            let dataType: UInt32 = Self.isPng(art) ? 14 : 13
            body.append(makeMp4Atom("covr", body: makeMp4DataAtom(typeIndicator: dataType, payload: art)))
        }
        return makeMp4Atom("ilst", body: body)
    }

    private static func shiftMp4ChunkOffsets(_ buf: inout Data, start: Int, end: Int, delta: Int) {
        var pos = start
        while pos + 8 <= end {
            let sz = Int(mp4UInt32BE(buf, pos))
            if sz < 8 || pos + sz > end { break }
            let atomEnd = pos + sz
            let type = mp4AtomType(buf, pos)
            if type == "stco" && atomEnd - pos >= 16 {
                let count = Int(mp4UInt32BE(buf, pos + 12))
                for i in 0..<count {
                    let off = pos + 16 + i * 4
                    guard off + 4 <= atomEnd else { break }
                    let shifted = Int64(mp4UInt32BE(buf, off)) + Int64(delta)
                    var be = UInt32(clamping: max(0, shifted)).bigEndian
                    buf.replaceSubrange(off..<(off + 4), with: withUnsafeBytes(of: &be) { Data($0) })
                }
            } else if type == "co64" && atomEnd - pos >= 16 {
                let count = Int(mp4UInt32BE(buf, pos + 12))
                for i in 0..<count {
                    let off = pos + 16 + i * 8
                    guard off + 8 <= atomEnd else { break }
                    let shifted = Int64(bitPattern: mp4UInt64BE(buf, off)) + Int64(delta)
                    var be = UInt64(max(0, shifted)).bigEndian
                    buf.replaceSubrange(off..<(off + 8), with: withUnsafeBytes(of: &be) { Data($0) })
                }
            } else if type == "trak" || type == "mdia" || type == "minf" || type == "stbl" {
                shiftMp4ChunkOffsets(&buf, start: pos + 8, end: atomEnd, delta: delta)
            }
            pos = atomEnd
        }
    }

    private static func isPng(_ data: Data) -> Bool {
        data.count >= 4 && data[0] == 0x89 && data[1] == 0x50 && data[2] == 0x4E && data[3] == 0x47
    }

    // ── ID3v2.3 Builder (shared by MP3 & WAV) ───────────────────────────────

    private func buildId3v2Tag(
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        year: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) -> Data {
        var frames = Data()
        if !title.isEmpty { frames.append(id3Frame("TIT2", title)) }
        if !artist.isEmpty { frames.append(id3Frame("TPE1", artist)) }
        if !album.isEmpty { frames.append(id3Frame("TALB", album)) }
        if !albumArtist.isEmpty { frames.append(id3Frame("TPE2", albumArtist)) }
        if !genre.isEmpty { frames.append(id3Frame("TCON", genre)) }
        if !year.isEmpty { frames.append(id3Frame("TYER", String(year.prefix(4)))) }
        if trackNumber > 0 {
            let trk = trackTotal > 0 ? "\(trackNumber)/\(trackTotal)" : "\(trackNumber)"
            frames.append(id3Frame("TRCK", trk))
        }
        if discNumber > 0 {
            let dsk = discTotal > 0 ? "\(discNumber)/\(discTotal)" : "\(discNumber)"
            frames.append(id3Frame("TPOS", dsk))
        }
        if !isrc.isEmpty { frames.append(id3Frame("TSRC", isrc)) }
        if !lyrics.isEmpty { frames.append(usltFrame(lyrics)) }
        if let art = artwork { frames.append(apicFrame(art)) }

        var tag = Data()
        tag.append(Data("ID3".utf8))
        tag.append(Data([0x03, 0x00, 0x00]))
        tag.append(syncsafe(UInt32(frames.count)))
        tag.append(frames)
        return tag
    }

    private func writeId3v2File(
        to url: URL,
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        year: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) {
        guard let data = try? Data(contentsOf: url) else { return }
        var audio = data
        if data.count >= 10 && data.prefix(3) == Data([0x49, 0x44, 0x33]) {
            let sz = (Int(data[6] & 0x7f) << 21) | (Int(data[7] & 0x7f) << 14) | (Int(data[8] & 0x7f) << 7) | Int(data[9] & 0x7f)
            let total = 10 + sz
            if total <= data.count { audio = data.subdata(in: total..<data.count) }
        }
        let tag = buildId3v2Tag(
            title: title, artist: artist, album: album, albumArtist: albumArtist,
            genre: genre, year: year, trackNumber: trackNumber, trackTotal: trackTotal,
            discNumber: discNumber, discTotal: discTotal, isrc: isrc, lyrics: lyrics, artwork: artwork
        )
        var out = tag
        out.append(audio)
        try? out.write(to: url, options: .atomic)
    }

    private func id3Frame(_ id: String, _ value: String) -> Data {
        var payload = Data([0x01, 0xFF, 0xFE]) // UTF-16LE with BOM (ID3v2.3 compliant)
        if let u16 = value.data(using: .utf16LittleEndian) {
            payload.append(u16)
        }
        return wrapId3Frame(id, payload: payload)
    }

    private func usltFrame(_ lyrics: String) -> Data {
        var payload = Data([0x01]) // UTF-16LE with BOM
        payload.append(Data("eng".utf8))
        payload.append(Data([0xFF, 0xFE, 0x00, 0x00])) // empty UTF-16LE descriptor
        payload.append(Data([0xFF, 0xFE]))
        if let u16 = lyrics.data(using: .utf16LittleEndian) {
            payload.append(u16)
        }
        return wrapId3Frame("USLT", payload: payload)
    }

    private func apicFrame(_ image: Data) -> Data {
        let mimeStr = Self.isPng(image) ? "image/png" : "image/jpeg"
        var payload = Data()
        payload.append(0x00) // ISO-8859-1 (ID3v2.3 compliant)
        payload.append(Data((mimeStr + "\u{0}").utf8))
        payload.append(0x03) // front cover
        payload.append(Data("cover\u{0}".utf8))
        payload.append(image)
        return wrapId3Frame("APIC", payload: payload)
    }

    private func wrapId3Frame(_ id: String, payload: Data) -> Data {
        var frame = Data()
        frame.append(Data(id.utf8))
        var sz = UInt32(payload.count).bigEndian
        frame.append(withUnsafeBytes(of: &sz) { Data($0) })
        frame.append(Data([0x00, 0x00]))
        frame.append(payload)
        return frame
    }

    private func syncsafe(_ n: UInt32) -> Data {
        return Data([
            UInt8((n >> 21) & 0x7f),
            UInt8((n >> 14) & 0x7f),
            UInt8((n >> 7) & 0x7f),
            UInt8(n & 0x7f),
        ])
    }

    // ── FLAC VORBIS_COMMENT + METADATA_BLOCK_PICTURE ────────────────────────

    private func writeFlacMetadata(
        to url: URL,
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        date: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) {
        guard let data = try? Data(contentsOf: url),
              data.count >= 42,
              data.prefix(4) == Data("fLaC".utf8) else { return }

        var pos = 4
        var streamInfoPayload: Data?
        while pos + 4 <= data.count {
            let hdr = data[pos]
            let isLast = (hdr & 0x80) != 0
            let blockType = hdr & 0x7F
            let blockLen = (Int(data[pos + 1]) << 16) | (Int(data[pos + 2]) << 8) | Int(data[pos + 3])
            pos += 4
            guard pos + blockLen <= data.count else { return }
            if blockType == 0 && streamInfoPayload == nil {
                streamInfoPayload = data.subdata(in: pos..<(pos + blockLen))
            }
            pos += blockLen
            if isLast { break }
        }
        guard let streamInfo = streamInfoPayload else { return }
        let audioFrames = data.subdata(in: pos..<data.count)

        let vorbisPayload = buildVorbisCommentPayload(
            title: title, artist: artist, album: album, albumArtist: albumArtist,
            genre: genre, date: date, trackNumber: trackNumber, trackTotal: trackTotal,
            discNumber: discNumber, discTotal: discTotal, isrc: isrc, lyrics: lyrics, artwork: nil
        )
        let picturePayload = artwork.map { buildFlacPicturePayload($0) }

        var out = Data("fLaC".utf8)
        out.append(flacMetaHeader(isLast: false, type: 0, length: streamInfo.count))
        out.append(streamInfo)
        out.append(flacMetaHeader(isLast: picturePayload == nil, type: 4, length: vorbisPayload.count))
        out.append(vorbisPayload)
        if let pic = picturePayload {
            out.append(flacMetaHeader(isLast: true, type: 6, length: pic.count))
            out.append(pic)
        }
        out.append(audioFrames)
        try? out.write(to: url, options: .atomic)
    }

    private func flacMetaHeader(isLast: Bool, type: UInt8, length: Int) -> Data {
        return Data([
            (isLast ? 0x80 : 0x00) | (type & 0x7F),
            UInt8((length >> 16) & 0xFF),
            UInt8((length >> 8) & 0xFF),
            UInt8(length & 0xFF)
        ])
    }

    private func buildVorbisCommentPayload(
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        date: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) -> Data {
        var comments: [String] = []
        if !title.isEmpty { comments.append("TITLE=\(title)") }
        if !artist.isEmpty { comments.append("ARTIST=\(artist)") }
        if !album.isEmpty { comments.append("ALBUM=\(album)") }
        if !albumArtist.isEmpty { comments.append("ALBUMARTIST=\(albumArtist)") }
        if !genre.isEmpty { comments.append("GENRE=\(genre)") }
        if !date.isEmpty { comments.append("DATE=\(date)") }
        if trackNumber > 0 { comments.append("TRACKNUMBER=\(trackNumber)") }
        if trackTotal > 0 { comments.append("TRACKTOTAL=\(trackTotal)") }
        if discNumber > 0 { comments.append("DISCNUMBER=\(discNumber)") }
        if discTotal > 0 { comments.append("DISCTOTAL=\(discTotal)") }
        if !isrc.isEmpty { comments.append("ISRC=\(isrc)") }
        if !lyrics.isEmpty { comments.append("LYRICS=\(lyrics)") }
        if let art = artwork, !art.isEmpty {
            let picBlock = buildFlacPicturePayload(art)
            comments.append("METADATA_BLOCK_PICTURE=\(picBlock.base64EncodedString())")
        }

        var d = Data()
        let vendor = Data("Muchi/1.10.4".utf8)
        var vLen = UInt32(vendor.count).littleEndian
        d.append(withUnsafeBytes(of: &vLen) { Data($0) })
        d.append(vendor)
        var cCount = UInt32(comments.count).littleEndian
        d.append(withUnsafeBytes(of: &cCount) { Data($0) })
        for c in comments {
            let cb = Data(c.utf8)
            var cl = UInt32(cb.count).littleEndian
            d.append(withUnsafeBytes(of: &cl) { Data($0) })
            d.append(cb)
        }
        return d
    }

    private func buildFlacPicturePayload(_ img: Data) -> Data {
        let mime = Data((Self.isPng(img) ? "image/png" : "image/jpeg").utf8)
        var d = Data()
        var pType = UInt32(3).bigEndian
        var mimeLen = UInt32(mime.count).bigEndian
        var zero = UInt32(0).bigEndian
        var imgLen = UInt32(img.count).bigEndian
        d.append(withUnsafeBytes(of: &pType) { Data($0) })
        d.append(withUnsafeBytes(of: &mimeLen) { Data($0) })
        d.append(mime)
        d.append(withUnsafeBytes(of: &zero) { Data($0) }) // desc len
        d.append(withUnsafeBytes(of: &zero) { Data($0) }) // width
        d.append(withUnsafeBytes(of: &zero) { Data($0) }) // height
        d.append(withUnsafeBytes(of: &zero) { Data($0) }) // bpp
        d.append(withUnsafeBytes(of: &zero) { Data($0) }) // colors
        d.append(withUnsafeBytes(of: &imgLen) { Data($0) })
        d.append(img)
        return d
    }

    // ── WAV LIST/INFO + id3 Chunk Tagger ────────────────────────────────────

    private func writeWavMetadata(
        to url: URL,
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        year: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) {
        guard var data = try? Data(contentsOf: url),
              data.count >= 12,
              data.prefix(4) == Data("RIFF".utf8),
              data.subdata(in: 8..<12) == Data("WAVE".utf8) else { return }

        // Strip trailing LIST or id3  chunks if present so metadata stays clean
        var pos = 12
        var kept = data.subdata(in: 0..<12)
        while pos + 8 <= data.count {
            let cid = String(data: data.subdata(in: pos..<(pos + 4)), encoding: .isoLatin1) ?? ""
            let cSize = Int(data[pos + 4]) | (Int(data[pos + 5]) << 8) | (Int(data[pos + 6]) << 16) | (Int(data[pos + 7]) << 24)
            let padded = cSize + (cSize & 1)
            let end = min(data.count, pos + 8 + padded)
            if cid != "LIST" && cid != "id3 " && cid != "ID3 " {
                kept.append(data.subdata(in: pos..<end))
            }
            pos = pos + 8 + padded
        }
        data = kept

        var infoItems = Data()
        func appendInfo(_ fourCC: String, _ val: String) {
            guard !val.isEmpty else { return }
            var vb = Data(val.utf8)
            vb.append(0x00)
            infoItems.append(Data(fourCC.utf8))
            var len = UInt32(vb.count).littleEndian
            infoItems.append(withUnsafeBytes(of: &len) { Data($0) })
            infoItems.append(vb)
            if (vb.count & 1) != 0 { infoItems.append(0x00) }
        }
        appendInfo("INAM", title)
        appendInfo("IART", artist)
        appendInfo("IPRD", album)
        appendInfo("IGNR", genre)
        appendInfo("ICRD", year)
        if trackNumber > 0 { appendInfo("ITRK", "\(trackNumber)") }
        if !isrc.isEmpty { appendInfo("ISRC", isrc) }

        if !infoItems.isEmpty {
            var listPayload = Data("INFO".utf8)
            listPayload.append(infoItems)
            data.append(Data("LIST".utf8))
            var lSize = UInt32(listPayload.count).littleEndian
            data.append(withUnsafeBytes(of: &lSize) { Data($0) })
            data.append(listPayload)
            if (listPayload.count & 1) != 0 { data.append(0x00) }
        }

        let id3 = buildId3v2Tag(
            title: title, artist: artist, album: album, albumArtist: albumArtist,
            genre: genre, year: year, trackNumber: trackNumber, trackTotal: trackTotal,
            discNumber: discNumber, discTotal: discTotal, isrc: isrc, lyrics: lyrics, artwork: artwork
        )
        data.append(Data("id3 ".utf8))
        var iSize = UInt32(id3.count).littleEndian
        data.append(withUnsafeBytes(of: &iSize) { Data($0) })
        data.append(id3)
        if (id3.count & 1) != 0 { data.append(0x00) }

        var riffSize = UInt32(max(0, data.count - 8)).littleEndian
        data.replaceSubrange(4..<8, with: withUnsafeBytes(of: &riffSize) { Data($0) })
        try? data.write(to: url, options: .atomic)
    }

    // ── Ogg Opus Multi-Page Comment + Picture Header Writer ────────────────

    private func writeOpusMetadata(
        to url: URL,
        title: String,
        artist: String,
        album: String,
        albumArtist: String,
        genre: String,
        date: String,
        trackNumber: Int,
        trackTotal: Int,
        discNumber: Int,
        discTotal: Int,
        isrc: String,
        lyrics: String,
        artwork: Data?
    ) {
        guard let data = try? Data(contentsOf: url),
              data.count >= 56,
              data.prefix(4) == Data("OggS".utf8) else { return }

        // Page 0: OpusHead
        let p0SegCount = Int(data[26])
        guard 27 + p0SegCount <= data.count else { return }
        var p0BodyLen = 0
        for i in 0..<p0SegCount { p0BodyLen += Int(data[27 + i]) }
        let p1Start = 27 + p0SegCount + p0BodyLen
        guard p1Start + 27 <= data.count,
              data.subdata(in: p1Start..<(p1Start + 4)) == Data("OggS".utf8) else { return }

        // Collect all pages belonging to the initial OpusTags packet (usually 1 page, may span >1)
        var p2Start = p1Start
        var p1HeaderFound = false
        var oldTagPageCount = 0
        while p2Start + 27 <= data.count && data.subdata(in: p2Start..<(p2Start + 4)) == Data("OggS".utf8) {
            let segCount = Int(data[p2Start + 26])
            guard p2Start + 27 + segCount <= data.count else { return }
            var bodyLen = 0
            for i in 0..<segCount { bodyLen += Int(data[p2Start + 27 + i]) }
            let bodyStart = p2Start + 27 + segCount
            guard bodyStart + bodyLen <= data.count else { return }
            if !p1HeaderFound {
                guard bodyLen >= 8 && data.subdata(in: bodyStart..<(bodyStart + 8)) == Data("OpusTags".utf8) else { return }
                p1HeaderFound = true
            }
            oldTagPageCount += 1
            let finishesPacket = segCount == 0 || data[p2Start + 27 + segCount - 1] < 255
            p2Start = bodyStart + bodyLen
            if finishesPacket { break }
        }
        guard p1HeaderFound else { return }

        var newPacket = Data("OpusTags".utf8)
        newPacket.append(buildVorbisCommentPayload(
            title: title, artist: artist, album: album, albumArtist: albumArtist,
            genre: genre, date: date, trackNumber: trackNumber, trackTotal: trackTotal,
            discNumber: discNumber, discTotal: discTotal, isrc: isrc, lyrics: lyrics, artwork: artwork
        ))

        let serial = Self.readUInt32LE(data, p1Start + 14)
        let startSeq = Self.readUInt32LE(data, p1Start + 18)

        // Split packet across Ogg pages (max 254 * 255 = 64770 bytes per page so segment count <= 255)
        var builtTagPages = Data()
        var newTagPageCount = 0
        var off = 0
        var seq = startSeq
        var cont = false
        while off < newPacket.count || !cont {
            let maxChunk = 254 * 255
            let chunk = min(maxChunk, newPacket.count - off)
            let finishes = (off + chunk >= newPacket.count)
            var laces: [UInt8] = []
            var rem = chunk
            while rem >= 255 {
                laces.append(255)
                rem -= 255
            }
            if finishes { laces.append(UInt8(rem)) }

            var page = Data(capacity: 27 + laces.count + chunk)
            page.append(Data("OggS".utf8))
            page.append(0x00) // stream version
            page.append(cont ? 0x01 : 0x00) // continuation flag for multi-page OpusTags
            page.append(Data(count: 8)) // granule = 0 for header pages per RFC 7845
            var serLE = serial.littleEndian
            var seqLE = seq.littleEndian
            page.append(withUnsafeBytes(of: &serLE) { Data($0) })
            page.append(withUnsafeBytes(of: &seqLE) { Data($0) })
            page.append(Data([0, 0, 0, 0]))
            page.append(UInt8(laces.count))
            page.append(contentsOf: laces)
            page.append(newPacket.subdata(in: off..<(off + chunk)))
            var crcLE = Self.oggCrc32(page).littleEndian
            page.replaceSubrange(22..<26, with: withUnsafeBytes(of: &crcLE) { Data($0) })
            builtTagPages.append(page)

            seq += 1
            newTagPageCount += 1
            off += chunk
            cont = true
            if finishes { break }
        }

        var out = Data(capacity: p1Start + builtTagPages.count + (data.count - p2Start))
        out.append(data.subdata(in: 0..<p1Start))
        out.append(builtTagPages)

        let seqDelta = newTagPageCount - oldTagPageCount
        var restPos = p2Start
        while restPos + 27 <= data.count && data.subdata(in: restPos..<(restPos + 4)) == Data("OggS".utf8) {
            let segs = Int(data[restPos + 26])
            guard restPos + 27 + segs <= data.count else { break }
            var bLen = 0
            for i in 0..<segs { bLen += Int(data[restPos + 27 + i]) }
            let pageEnd = restPos + 27 + segs + bLen
            guard pageEnd <= data.count else { break }
            if seqDelta == 0 {
                out.append(data.subdata(in: restPos..<pageEnd))
            } else {
                var page = data.subdata(in: restPos..<pageEnd)
                let newPageSeq = UInt32(max(0, Int64(Self.readUInt32LE(page, 18)) + Int64(seqDelta)))
                var nSeqLE = newPageSeq.littleEndian
                page.replaceSubrange(18..<22, with: withUnsafeBytes(of: &nSeqLE) { Data($0) })
                page.replaceSubrange(22..<26, with: Data([0, 0, 0, 0]))
                var crcLE = Self.oggCrc32(page).littleEndian
                page.replaceSubrange(22..<26, with: withUnsafeBytes(of: &crcLE) { Data($0) })
                out.append(page)
            }
            restPos = pageEnd
        }
        try? out.write(to: url, options: .atomic)
    }

    private static func readUInt32LE(_ data: Data, _ off: Int) -> UInt32 {
        UInt32(data[off]) | (UInt32(data[off + 1]) << 8) | (UInt32(data[off + 2]) << 16) | (UInt32(data[off + 3]) << 24)
    }

    private static func oggCrc32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0
        for b in data {
            crc ^= UInt32(b) << 24
            for _ in 0..<8 {
                crc = (crc & 0x80000000) != 0 ? ((crc << 1) ^ 0x04C11DB7) : (crc << 1)
            }
        }
        return crc
    }

    private static func buildLrcText(title: String, artist: String, album: String, lyrics: String) -> String {
        let trimmed = lyrics.trimmingCharacters(in: .whitespacesAndNewlines)
        var lines: [String] = []
        if !title.isEmpty && !trimmed.contains("[ti:") { lines.append("[ti:\(title)]") }
        if !artist.isEmpty && !trimmed.contains("[ar:") { lines.append("[ar:\(artist)]") }
        if !album.isEmpty && !trimmed.contains("[al:") { lines.append("[al:\(album)]") }
        if !lines.isEmpty { lines.append("") }
        lines.append(trimmed)
        return lines.joined(separator: "\n") + "\n"
    }

    private func stopProgress(_ id: String) {
        if let t = progressTimers.removeValue(forKey: id) {
            t.invalidate()
        }
    }

    private func emitError(_ id: String, message: String) {
        self.notifyListeners("error", data: ["id": id, "message": message])
    }

    @objc public func saveBackupFile(_ call: CAPPluginCall) {
        let rawName = call.getString("filename") ?? "muchi-backup.json"
        let illegal = CharacterSet(charactersIn: "<>:\"/\\|?*")
        var safeName = rawName.components(separatedBy: illegal).joined(separator: "_").trimmingCharacters(in: .whitespacesAndNewlines)
        if safeName.isEmpty || safeName == "." || safeName == ".." {
            safeName = "muchi-backup.json"
        }
        guard let b64 = call.getString("base64"), !b64.isEmpty,
              let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else {
            call.reject("Backup payload is empty or invalid base64")
            return
        }
        let shareAfter = call.getBool("share") ?? false
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            do {
                let docs = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                let backupDir = docs.appendingPathComponent("Muchi/Backups", isDirectory: true)
                try FileManager.default.createDirectory(at: backupDir, withIntermediateDirectories: true, attributes: nil)
                let targetUrl = backupDir.appendingPathComponent(safeName)
                try data.write(to: targetUrl, options: .atomic)
                if shareAfter {
                    DispatchQueue.main.async {
                        guard let vc = self?.bridge?.viewController else { return }
                        let ac = UIActivityViewController(activityItems: [targetUrl], applicationActivities: nil)
                        if let pop = ac.popoverPresentationController {
                            pop.sourceView = vc.view
                            pop.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 1, height: 1)
                            pop.permittedArrowDirections = []
                        }
                        vc.present(ac, animated: true, completion: nil)
                    }
                }
                call.resolve([
                    "ok": true,
                    "uri": targetUrl.absoluteString,
                    "path": "On My iPhone/Muchi/Muchi/Backups/\(safeName)",
                    "bytes": data.count
                ])
            } catch {
                call.reject("Backup save failed: \(error.localizedDescription)")
            }
        }
    }
}
