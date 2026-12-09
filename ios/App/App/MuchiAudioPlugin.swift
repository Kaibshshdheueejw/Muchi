import Capacitor
import AVFoundation
import MediaPlayer
import MediaToolbox
import Accelerate
import Network
import UIKit

/**
 * MUCHI native background audio (iOS).
 *
 * AVPlayer renders the stream so the music keeps playing when the app is in
 * the background (Info.plist already declares UIBackgroundModes: audio).
 * MPRemoteCommandCenter + MPNowPlayingInfoCenter provide the lock-screen
 * controls and now-playing artwork.
 *
 * Mirrors the Android MuchiAudioService contract: the web layer
 * (public/app.js) owns the playlist — next/previous/ended/error are echoed
 * back as `muchiControls` events and the web layer answers by calling
 * `play` with the next track. No auto-advance here.
 *
 * JS API: play({url,title,artist,artwork,duration}), pause(), resume(),
 *         stop(), seekTo({position}), emit({action,...})
 * Events: muchiControls {message, position}, muchiProgress {positionMs, durationMs, playing}
 */
@objc(MUCHI_MuchiAudioPlugin)
public class MuchiAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MUCHI_MuchiAudioPlugin"
    public let jsName = "MuchiAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "preload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setNextTrack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setQueue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateQueuePrefs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPlaybackSnapshot", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seekTo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "emit", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAudioPrefs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAppIcon", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAppIcon", returnType: CAPPluginReturnPromise)
    ]

    private struct NextTrackInfo {
        let url: String
        let videoId: String
        let candidates: String
        let title: String
        let artist: String
        let artwork: String
        let durationMs: Double
        let isrc: String
        let sequence: Int64

        init(url: String, videoId: String, candidates: String, title: String, artist: String, artwork: String, durationMs: Double, isrc: String = "", sequence: Int64 = 0) {
            self.url = url
            self.videoId = videoId
            self.candidates = candidates
            self.title = title
            self.artist = artist
            self.artwork = artwork
            self.durationMs = durationMs
            self.isrc = isrc
            self.sequence = max(0, sequence)
        }
    }
    private struct NativeQueueTrack: Codable {
        var id: String
        var title: String
        var artist: String
        var artwork: String
        var videoId: String
        var candidates: String
        var isrc: String
        var source: String
        var url: String
        var trackId: String
        var stationId: String
        var durationMs: Double

        func canonicalKey() -> String {
            let cleanTitle = title.lowercased()
                .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanArtist = artist.lowercased()
                .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanTitle.isEmpty {
                let firstArtist = cleanArtist.components(separatedBy: .whitespaces).first ?? ""
                return firstArtist.isEmpty ? cleanTitle : "\(cleanTitle)::\(firstArtist)"
            }
            if !videoId.isEmpty { return "vid:\(videoId)" }
            return id
        }

        func sameAs(_ other: NativeQueueTrack) -> Bool {
            if !id.isEmpty && !other.id.isEmpty && id == other.id { return true }
            if !videoId.isEmpty && !other.videoId.isEmpty && videoId == other.videoId { return true }
            let k1 = canonicalKey()
            let k2 = other.canonicalKey()
            return !k1.isEmpty && k1 == k2
        }

        func matches(videoId v: String, title t: String, artist a: String) -> Bool {
            if !v.isEmpty && !videoId.isEmpty && videoId == v { return true }
            let nt = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let wt = t.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if nt.isEmpty || wt.isEmpty || nt != wt { return false }
            let na = artist.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let wa = a.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if wa.isEmpty || na.isEmpty { return true }
            return na == wa || na.contains(wa) || wa.contains(na)
        }

        func toDict() -> [String: Any] {
            return [
                "id": id,
                "title": title,
                "artist": artist,
                "artwork": artwork,
                "videoId": videoId,
                "candidates": candidates,
                "isrc": isrc,
                "source": source,
                "url": url,
                "trackId": trackId,
                "stationId": stationId,
                "duration": durationMs > 0 ? Int(round(durationMs / 1000.0)) : 0,
                "durationMs": Int64(max(0, durationMs))
            ]
        }

        static func fromDict(_ d: [String: Any]) -> NativeQueueTrack? {
            let vid = (d["videoId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawTitle = (d["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawUrl = (d["url"] as? String ?? d["streamUrl"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawId = (d["id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if vid.isEmpty && rawTitle.isEmpty && rawUrl.isEmpty && rawId.isEmpty {
                return nil
            }
            var candsStr = ""
            if let s = d["candidates"] as? String {
                candsStr = s
            } else if let arr = d["candidates"] as? [Any] {
                candsStr = arr.compactMap { $0 as? String }.prefix(5).joined(separator: ",")
            } else if let arr = d["_ytCandidates"] as? [Any] {
                candsStr = arr.compactMap { $0 as? String }.prefix(5).joined(separator: ",")
            }
            var durMs = (d["durationMs"] as? Double) ?? Double((d["durationMs"] as? Int) ?? 0)
            if durMs <= 0 {
                let durSec = (d["duration"] as? Double) ?? Double((d["duration"] as? Int) ?? 0)
                if durSec > 0 { durMs = durSec * 1000.0 }
            }
            return NativeQueueTrack(
                id: rawId,
                title: rawTitle.isEmpty ? "Muchi" : rawTitle,
                artist: (d["artist"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                artwork: (d["artwork"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                videoId: vid,
                candidates: candsStr,
                isrc: (d["isrc"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                source: (d["source"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                url: rawUrl,
                trackId: (d["trackId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                stationId: (d["stationId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                durationMs: max(0, durMs)
            )
        }
    }

    private struct PersistedQueueSnapshot: Codable {
        let queue: [NativeQueueTrack]
        let index: Int
        let shuffle: Bool
        let repeatMode: String
        let positionMs: Int64
        let playing: Bool
        let version: Int64
    }

    private let queueLock = NSLock()
    private var nativeQueue: [NativeQueueTrack] = []
    private var nativeQueueIndex: Int = -1
    private var pendingNextQueueIndex: Int = -1
    private var shuffleEnabled: Bool = false
    private var repeatMode: String = "off"
    private var shuffleVisitedKeys = Set<String>()
    private var queueSequence: Int64 = 0
    private var queueStateVersion: Int64 = 0
    private var queueRefillInFlight = false
    private var lastPersistedAt: CFAbsoluteTime = 0
    private static let queueSnapshotFileName = "muchi_native_queue.json"

    private var queuedNextTrack: NextTrackInfo?
    // Matches the web bridge token so delayed next-track updates cannot replace
    // a newer queue snapshot on the main thread.
    private var nextTrackSequence: Int64 = 0
    private var currentIsrc: String = ""
    private var currentArtwork: String = ""
    private var currentSource: String = ""

    private var player: AVQueuePlayer?
    private var currentItem: AVPlayerItem?
    private var queuedAVNextItem: AVPlayerItem?
    private var queuedAVNextTrack: NativeQueueTrack?
    private var queuedAVNextFallback: NextTrackInfo?
    private var queuedAVNextUrl: String = ""
    private var activeStreamingUrl: String = ""
    // Main-thread handle/token for the delayed cache start. This makes the
    // six-second guard explicitly cancellable on replacement, pause, and stop.
    private var pendingCacheStart: DispatchWorkItem?
    private var cacheStartToken: Int = 0
    private var ticker: Timer?
    private var errorSent = false
    private var fallbackDurationMs: Double = 0
    private var prefSpeed: Float = 1.0
    private var prefVolume: Float = 1.0
    private var prefSpatial: String = "phone"
    private var loadSeq: Int = 0
    private var currentVideoId: String = ""
    private var currentCandidates: String = ""
    private var currentTitle: String = ""
    private var currentArtist: String = ""
    private var currentUrl: String = ""
    private var triedOnDeviceResolve = false
    private var resolvingOnDevice = false
    private var midSongRecoveryCount: Int = 0
    private var failedVideoIds = Set<String>()
    private var pendingSeekMs: Double = 0
    private var pendingSeekSetAt: CFAbsoluteTime = 0
    private var lastKnownPositionMs: Double = 0
    private var artworkLoadSeq: Int = 0
    private var bgTask: UIBackgroundTaskIdentifier = .invalid

    private func beginAudioBackgroundTask() {
        let acquire = { [weak self] in
            guard let self = self else { return }
            if self.bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(self.bgTask)
                self.bgTask = .invalid
            }
            self.bgTask = UIApplication.shared.beginBackgroundTask(withName: "MuchiAudioTransition") { [weak self] in
                guard let self = self else { return }
                if self.bgTask != .invalid {
                    UIApplication.shared.endBackgroundTask(self.bgTask)
                    self.bgTask = .invalid
                }
            }
        }
        if Thread.isMainThread {
            acquire()
        } else {
            DispatchQueue.main.async(execute: acquire)
        }
    }

    private func endAudioBackgroundTask() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(self.bgTask)
                self.bgTask = .invalid
            }
        }
    }

    private func emitControls(_ message: String, positionMs: Int = 0) {
        self.beginAudioBackgroundTask()
        self.notifyListeners("muchiControls", data: ["message": message, "position": positionMs])
        let safeMsg = message.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
        DispatchQueue.main.async { [weak self] in
            self?.bridge?.webView?.evaluateJavaScript(
                "try{if(window._onMuchiNativeControls)window._onMuchiNativeControls({message:'\(safeMsg)',position:\(positionMs)});}catch(e){}",
                completionHandler: { _, _ in
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
                        self?.endAudioBackgroundTask()
                    }
                }
            )
        }
    }

    private static let defaultUA =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1"

    /* ── lifecycle ─────────────────────────────────────────────────── */

    public static weak var sharedInstance: MuchiAudioPlugin?

    override public func load() {
        Self.sharedInstance = self
        MuchiLocalRangeProxy.shared.startIfNeeded()
        setupRemoteCommands()
        setupSessionObservers()
        // Phase 3C: route startup cleanup through the same serialized cache
        // initialization used by reads and URLSession publication.
        DispatchQueue.global(qos: .utility).async { [weak self] in
            _ = Self.getAudioCacheDir()
            self?.restoreQueueFromDisk()
        }
    }

    /* ── system audio events ─────────────────────────────────────────
     * Official Apple pattern (AVAudioSession docs): listen for
     * interruptions (phone calls, Siri, other apps grabbing audio) and
     * route changes (headphones unplugged/plugged in) so the app's UI
     * state stays in sync with what the OS does to the player.
     */
    private func setupSessionObservers() {
        let session = AVAudioSession.sharedInstance()
        let center = NotificationCenter.default

        center.addObserver(forName: AVAudioSession.interruptionNotification,
                           object: session, queue: .main) { [weak self] note in
            guard let self = self else { return }
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            switch type {
            case .began:
                // The system took the audio (call/Siri). Pause and tell the
                // web layer so its UI no longer claims "playing".
                    if self.player?.rate ?? 0 > 0 {
                        self.cancelPendingCacheStart()
                        self.player?.pause()
                        self.updateRate()
                        self.emitControls("pause", positionMs: 0)
                        self.emitStateSync()
                        self.persistQueueSnapshotAsync()
                    }
                case .ended:
                    let optsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                    let options = AVAudioSession.InterruptionOptions(rawValue: optsRaw)
                    if options.contains(.shouldResume) && self.currentItem != nil {
                        self.player?.play()
                        self.updateRate()
                        self.emitControls("play", positionMs: 0)
                        self.emitStateSync()
                        self.persistQueueSnapshotAsync()
                    }
                @unknown default:
                    break
                }
            }

        center.addObserver(forName: AVAudioSession.routeChangeNotification,
                           object: session, queue: .main) { [weak self] note in
            guard let self = self else { return }
            guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
            if reason == .oldDeviceUnavailable, self.player?.rate ?? 0 > 0 {
                // Headphones unplugged (or Bluetooth device lost) — the iOS
                // convention is to stop audio, not blast it into the speaker.
                self.cancelPendingCacheStart()
                self.player?.pause()
                self.updateRate()
                self.emitControls("pause", positionMs: 0)
                self.emitStateSync()
                self.persistQueueSnapshotAsync()
            }
        }

        center.addObserver(forName: UIApplication.willResignActiveNotification,
                           object: nil, queue: .main) { [weak self] _ in
            guard let self = self else { return }
            if self.currentItem != nil || (self.player?.rate ?? 0) > 0 {
                self.configureAudioSession()
                if (self.player?.rate ?? 0) == 0 {
                    self.beginAudioBackgroundTask()
                }
            }
            self.persistQueueSnapshotAsync()
        }

        center.addObserver(forName: UIApplication.didEnterBackgroundNotification,
                           object: nil, queue: .main) { [weak self] _ in
            guard let self = self else { return }
            if self.currentItem != nil || (self.player?.rate ?? 0) > 0 {
                self.configureAudioSession()
                if (self.player?.rate ?? 0) == 0 {
                    self.beginAudioBackgroundTask()
                }
            }
            self.persistQueueSnapshotAsync()
        }

        center.addObserver(forName: UIApplication.willTerminateNotification,
                           object: nil, queue: .main) { [weak self] _ in
            guard let self = self else { return }
            if self.hasActivePlayback() {
                self.persistQueueSnapshotSync()
            } else {
                self.doStop(notifyJs: false)
            }
        }
    }

    /* ── JS → native ───────────────────────────────────────────────── */

    @objc public func preload(_ call: CAPPluginCall) {
        let videoId = call.getString("videoId") ?? ""
        let candidates = call.getString("candidates") ?? ""
        let title = call.getString("title") ?? ""
        let artist = call.getString("artist") ?? ""
        let isrc = call.getString("isrc") ?? ""
        Self.preloadStream(videoId: videoId, candidates: candidates, title: title, artist: artist, isrc: isrc)
        call.resolve()
    }

    @objc public func setNextTrack(_ call: CAPPluginCall) {
        let url = call.getString("url") ?? ""
        let videoId = call.getString("videoId") ?? ""
        let title = call.getString("title") ?? ""
        let artist = call.getString("artist") ?? ""
        let artwork = call.getString("artwork") ?? ""
        let candidates = call.getString("candidates") ?? ""
        let duration = call.getDouble("duration") ?? 0
        let isrc = call.getString("isrc") ?? ""
        let sequence = max(0, Int64(call.getDouble("sequence") ?? 0))
        let shouldPreload = call.getBool("preload") ?? true
        if sequence > 0 {
            if sequence <= nextTrackSequence {
                call.resolve()
                return
            }
            nextTrackSequence = sequence
        } else if nextTrackSequence > 0 {
            // Ignore legacy/unsequenced deliveries after the tokenized bridge
            // has started; they may be delayed copies of an older queue state.
            call.resolve()
            return
        }
        if url.isEmpty && videoId.isEmpty && title.isEmpty {
            queuedNextTrack = nil
        } else {
            queuedNextTrack = NextTrackInfo(url: url, videoId: videoId, candidates: candidates, title: title, artist: artist, artwork: artwork, durationMs: duration, isrc: isrc, sequence: sequence)
            if shouldPreload && !videoId.isEmpty {
                Self.preloadStream(videoId: videoId, candidates: candidates, title: title, artist: artist, isrc: isrc)
            } else if shouldPreload && !title.isEmpty {
                Self.preloadStream(videoId: "", candidates: candidates, title: title, artist: artist, isrc: isrc)
            }
        }
        DispatchQueue.main.async { [weak self] in
            self?.syncAVQueueNextItem()
        }
        call.resolve()
    }

    @objc public func setQueue(_ call: CAPPluginCall) {
        let rawTracks = (call.getArray("tracks") as? [[String: Any]]) ?? []
        let requestedIndex = call.getInt("index") ?? -1
        let shuffle = call.getBool("shuffle") ?? false
        let rep = call.getString("repeat") ?? "off"
        let seq = max(0, Int64(call.getDouble("sequence") ?? 0))

        var parsed: [NativeQueueTrack] = []
        parsed.reserveCapacity(rawTracks.count)
        for item in rawTracks {
            if let t = NativeQueueTrack.fromDict(item) {
                parsed.append(t)
            }
        }

        queueLock.lock()
        if seq > 0 && seq < queueSequence {
            queueLock.unlock()
            call.resolve()
            return
        }
        if seq > 0 { queueSequence = seq }
        let queueChanged = parsed.count != nativeQueue.count || zip(parsed, nativeQueue).contains { !$0.sameAs($1) }
        nativeQueue = parsed
        nativeQueueIndex = parsed.isEmpty ? -1 : min(max(-1, requestedIndex), parsed.count - 1)
        pendingNextQueueIndex = -1
        shuffleEnabled = shuffle
        repeatMode = (rep == "all" || rep == "one") ? rep : "off"
        if queueChanged {
            shuffleVisitedKeys.removeAll()
        }
        if nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count {
            shuffleVisitedKeys.insert(nativeQueue[nativeQueueIndex].canonicalKey())
        }
        queueStateVersion += 1
        queueLock.unlock()

        preloadUpcomingFromQueue()
        DispatchQueue.main.async { [weak self] in
            self?.syncAVQueueNextItem()
        }
        persistQueueSnapshotAsync()
        emitStateSync()
        call.resolve()
    }

    @objc public func updateQueuePrefs(_ call: CAPPluginCall) {
        let shuffle = call.getBool("shuffle") ?? false
        let rep = call.getString("repeat") ?? "off"
        queueLock.lock()
        shuffleEnabled = shuffle
        repeatMode = (rep == "all" || rep == "one") ? rep : "off"
        pendingNextQueueIndex = -1
        if nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count {
            shuffleVisitedKeys.insert(nativeQueue[nativeQueueIndex].canonicalKey())
        }
        queueStateVersion += 1
        queueLock.unlock()

        preloadUpcomingFromQueue()
        DispatchQueue.main.async { [weak self] in
            self?.syncAVQueueNextItem()
        }
        persistQueueSnapshotAsync()
        emitStateSync()
        call.resolve()
    }

    @objc public func getPlaybackSnapshot(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve([:])
                return
            }
            self.queueLock.lock()
            let emptyQueue = self.nativeQueue.isEmpty
            self.queueLock.unlock()
            if emptyQueue {
                self.restoreQueueFromDisk()
            }
            call.resolve(self.buildSnapshotDict())
        }
    }

    @objc public func play(_ call: CAPPluginCall) {
        var url = call.getString("url") ?? ""
        var videoId = call.getString("videoId") ?? ""
        let rawTitle = call.getString("title") ?? ""
        if url.isEmpty && (!videoId.isEmpty || !rawTitle.isEmpty) {
            url = "yt:" + videoId
        }
        if videoId.isEmpty && url.lowercased().hasPrefix("yt:") {
            videoId = String(url.dropFirst(3)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if videoId.isEmpty {
            videoId = Self.extractVideoIdFromUrl(url)
        }
        guard !url.isEmpty else {
            call.reject("MuchiAudio: missing url")
            return
        }

        if let spd = call.getDouble("speed"), spd >= 0.25 && spd <= 3.0 {
            prefSpeed = Float(spd)
        }
        if let sp = call.getString("spatial"), !sp.isEmpty {
            prefSpatial = sp
        }

        let volPct = call.getDouble("volume") ?? 100.0
        let normalize = call.getBool("normalize") ?? false
        let normGain = normalize ? 0.86 : 1.0
        let spatialBoost: Double = (prefSpatial == "phone") ? 1.0 : 0.96
        prefVolume = Float(min(1.0, max(0.0, (volPct / 100.0) * normGain * spatialBoost)))

        let isrc = call.getString("isrc") ?? ""
        playTrackDirect(
            url: url,
            videoId: videoId,
            candidates: call.getString("candidates") ?? "",
            title: call.getString("title") ?? "Muchi",
            artist: call.getString("artist") ?? "",
            artwork: call.getString("artwork") ?? "",
            durationMs: call.getDouble("duration") ?? 0,
            startPosMs: max(0, call.getDouble("position") ?? 0),
            isrc: isrc
        )
        call.resolve()
    }

    private func playTrackDirect(url: String, videoId: String, candidates: String, title: String, artist: String, artwork: String, durationMs: Double, startPosMs: Double, isrc: String = "") {
        // A replacement invalidates the previous stream's delayed cache start
        // and any stale replacement state before its new load sequence is published.
        cancelPendingCacheStart()
        MuchiLocalRangeProxy.shared.startIfNeeded()
        configureAudioSession()
        beginAudioBackgroundTask()

        currentVideoId = videoId
        currentCandidates = candidates
        currentTitle = title
        currentArtist = artist
        currentIsrc = isrc
        currentArtwork = artwork
        currentSource = url.lowercased().hasPrefix("http") && url.contains("/api/radio") ? "radio" : ""

        queueLock.lock()
        if !nativeQueue.isEmpty {
            let curTrackValid = nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count && nativeQueue[nativeQueueIndex].matches(videoId: videoId, title: title, artist: artist)
            if !curTrackValid {
                if let foundIdx = nativeQueue.firstIndex(where: { $0.matches(videoId: videoId, title: title, artist: artist) }) {
                    nativeQueueIndex = foundIdx
                }
            }
            if nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count {
                currentSource = nativeQueue[nativeQueueIndex].source
                shuffleVisitedKeys.insert(nativeQueue[nativeQueueIndex].canonicalKey())
            }
            queueStateVersion += 1
        }
        queueLock.unlock()

        var durMs = durationMs
        if durMs <= 0 {
            durMs = Self.extractDurationMsFromUrl(url)
        }
        fallbackDurationMs = max(0, durMs)
        pendingSeekMs = startPosMs
        pendingSeekSetAt = startPosMs > 0 ? CFAbsoluteTimeGetCurrent() : 0
        lastKnownPositionMs = startPosMs

        loadSeq += 1
        let seq = loadSeq
        errorSent = false
        midSongRecoveryCount = 0
        failedVideoIds.removeAll()
        currentUrl = url

        // Update Lock Screen / Dynamic Island metadata immediately on tap
        updateNowPlaying(
            title: title,
            artist: artist,
            artwork: artwork,
            durationMs: fallbackDurationMs,
            elapsedMs: startPosMs
        )

        let initialLowUrl = url.lowercased()
        // Instant App Audio Cache Hit: If this song has already been played and cached in
        // muchi_audio_cache on disk, play the local cached audio file immediately in 0ms
        // with zero backend or network load!
        if !initialLowUrl.hasPrefix("file:") {
            if let cachedFileUrl = Self.getCachedAudioFile(videoId: currentVideoId, title: currentTitle, artist: currentArtist, isrc: currentIsrc) {
                let minFullSongBytes: Int64 = fallbackDurationMs >= 90000
                    ? Int64((fallbackDurationMs / 1000.0) * 9500.0)
                    : Self.minUncappedAudioCacheBytes
                let fileSize = ((try? FileManager.default.attributesOfItem(atPath: cachedFileUrl.path)[.size] as? NSNumber)?.int64Value) ?? 0
                if fileSize >= minFullSongBytes {
                    resolvingOnDevice = false
                    triedOnDeviceResolve = false
                    currentUrl = cachedFileUrl.absoluteString
                    startPlayer(with: cachedFileUrl, rawUrl: cachedFileUrl.absoluteString, userAgent: "")
                    return
                } else {
                    Self.evictCachedAudioFile(videoId: currentVideoId, title: currentTitle, artist: currentArtist, isrc: currentIsrc)
                }
            }
        }

        var effectiveUrl = url
        let lowUrl = effectiveUrl.lowercased()

        // Check if the provided URL is an expired googlevideo stream URL before attempting playback.
        // A near-expiry URL is not safe to hand to AVPlayer: invalidate all matching resolver
        // entries and force a fresh on-device resolution instead of starting a stream that dies
        // during startup or shortly after backgrounding.
        if lowUrl.contains("googlevideo.com") || lowUrl.contains("expire=") {
            var urlExpireSec: Double = 0
            if let regex = try? NSRegularExpression(pattern: "(?:[?&]|%26)expire(?:=|%3D)([0-9]+)"),
               let match = regex.firstMatch(in: effectiveUrl, range: NSRange(effectiveUrl.startIndex..., in: effectiveUrl)),
               let r = Range(match.range(at: 1), in: effectiveUrl),
               let parsed = Double(effectiveUrl[r]) {
                urlExpireSec = parsed
            }
            if urlExpireSec > 0 && (urlExpireSec * 1000.0) <= (Date().timeIntervalSince1970 * 1000.0 + 15000.0) {
                Self.invalidateResolvedCacheForTrack(videoId: currentVideoId, title: currentTitle, artist: currentArtist, failedUrl: effectiveUrl)
                effectiveUrl = !currentVideoId.isEmpty ? ("yt:" + currentVideoId) : "yt:"
                currentUrl = effectiveUrl
            }
        }

        let effectiveLowUrl = effectiveUrl.lowercased()
        let isUnsupportedWebm = effectiveLowUrl.contains("mime=audio%2fwebm") || effectiveLowUrl.contains("mime=audio/webm") || effectiveLowUrl.contains(" codecs=\"opus\"") || effectiveLowUrl.hasSuffix(".webm") || effectiveLowUrl.contains("format=opus")
        if effectiveLowUrl.hasPrefix("yt:") || (isUnsupportedWebm && !currentVideoId.isEmpty) {
            let syncQKey = Self.queryCacheKey(title: currentTitle, artist: currentArtist)
            let syncHit = (!currentVideoId.isEmpty ? Self.getCachedStream(currentVideoId) : nil)
                ?? (!syncQKey.isEmpty ? Self.getCachedStream(syncQKey) : nil)
            if let hit = syncHit, !hit.url.isEmpty,
               Self.isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: fallbackDurationMs),
               let hitUrl = URL(string: hit.url) {
                triedOnDeviceResolve = true
                resolvingOnDevice = false
                currentUrl = hit.url
                if !hit.videoId.isEmpty && currentVideoId.isEmpty {
                    currentVideoId = hit.videoId
                }
                if hit.durationMs > 0 && fallbackDurationMs <= 0 {
                    fallbackDurationMs = hit.durationMs
                }
                startPlayer(with: hitUrl, rawUrl: hit.url, userAgent: hit.userAgent)
                return
            }
            triedOnDeviceResolve = true
            resolvingOnDevice = true
            stopTicker()
            cancelPendingCacheStart()
            player?.pause()
            player?.replaceCurrentItem(with: nil)
            currentItem = nil
            let vid = currentVideoId
            let cands = currentCandidates
            let tTitle = currentTitle
            let tArtist = currentArtist
            let tIsrc = currentIsrc
            let tSource = currentSource
            let expDur = fallbackDurationMs
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                var rs = Self.resolveStreamForDownload(videoId: vid, candidates: cands, title: tTitle, artist: tArtist, expectedDurationMs: expDur, isrc: tIsrc)
                if rs == nil && tSource != "radio" && !tTitle.isEmpty {
                    rs = Self.probeAudiusForTitle(title: tTitle, artist: tArtist)
                }
                DispatchQueue.main.async {
                    guard let self = self, seq == self.loadSeq else { return }
                    self.resolvingOnDevice = false
                    if let rs = rs, !rs.url.isEmpty, let streamUrl = URL(string: rs.url) {
                        self.currentUrl = rs.url
                        if !rs.videoId.isEmpty && self.currentVideoId.isEmpty {
                            self.currentVideoId = rs.videoId
                        }
                        if rs.durationMs > 0 && self.fallbackDurationMs <= 0 {
                            self.fallbackDurationMs = rs.durationMs
                        }
                        self.startPlayer(with: streamUrl, rawUrl: rs.url, userAgent: rs.userAgent)
                    } else {
                        self.errorSent = true
                        self.emitControls("error", positionMs: Int(self.lastKnownPositionMs))
                    }
                }
            }
            return
        }

        guard let streamUrl = URL(string: effectiveUrl) ?? effectiveUrl.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed).flatMap({ URL(string: $0) }) else {
            resolvingOnDevice = false
            triedOnDeviceResolve = false
            errorSent = true
            emitControls("error", positionMs: Int(lastKnownPositionMs))
            return
        }
        resolvingOnDevice = false
        triedOnDeviceResolve = false
        startPlayer(with: streamUrl, rawUrl: effectiveUrl, userAgent: Self.userAgentForStreamUrl(effectiveUrl))
    }

    private func clearQueuedNextAVItems() {
        if let p = player {
            for existing in p.items() where existing !== currentItem {
                p.remove(existing)
            }
        }
        queuedAVNextItem = nil
        queuedAVNextTrack = nil
        queuedAVNextFallback = nil
        queuedAVNextUrl = ""
    }

    private func buildAVPlayerItem(streamUrl: URL, rawUrl: String, userAgent: String) -> (item: AVPlayerItem, asset: AVURLAsset, ua: String) {
        var headers: [String: String] = [:]
        let ua = userAgent.isEmpty ? Self.userAgentForStreamUrl(rawUrl) : userAgent
        if !ua.isEmpty {
            headers["User-Agent"] = ua
        }
        if rawUrl.contains("googlevideo.com") && !rawUrl.contains("c=ANDROID") && !rawUrl.contains("c=IOS") {
            headers["Origin"] = "https://www.youtube.com"
            headers["Referer"] = "https://www.youtube.com/"
        }
        let targetUrl = (!streamUrl.isFileURL && Self.hasHeadBufferEntry(for: rawUrl))
            ? (MuchiLocalRangeProxy.shared.proxyURL(for: rawUrl, headers: headers) ?? streamUrl)
            : streamUrl
        let asset = AVURLAsset(url: targetUrl, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 180.0
        item.audioTimePitchAlgorithm = .spectral
        attachPhoneSpeakerDspIfAvailable(to: item, asset: asset)
        return (item, asset, ua)
    }

    private func observeEndOfPlayerItem(_ item: AVPlayerItem) {
        NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            self.beginAudioBackgroundTask()
            self.configureAudioSession()
            let curMs: Double = {
                if let cur = self.player?.currentTime(), cur.isNumeric, cur.seconds.isFinite, cur.seconds > 0 {
                    return cur.seconds * 1000.0
                }
                return 0
            }()
            let posNowMs = max(self.lastKnownPositionMs, curMs)
            if self.fallbackDurationMs >= 90000 && posNowMs > 15000 && posNowMs < (self.fallbackDurationMs - 25000)
                && self.midSongRecoveryCount < 2 && (!self.currentVideoId.isEmpty || !self.currentTitle.isEmpty) {
                self.recoverMidSongStream(resumeMs: posNowMs)
                return
            }
            if let nextAV = self.queuedAVNextItem, self.player?.currentItem === nextAV {
                self.commitAVQueueAutoAdvance(nextAV)
                return
            }
            self.queueLock.lock()
            let hasNativeQueue = !self.nativeQueue.isEmpty
            self.queueLock.unlock()
            if hasNativeQueue {
                self.advanceQueueNative(userSkip: false)
            } else if let next = self.queuedNextTrack {
                self.queuedNextTrack = nil
                self.emitControls("auto-advance", positionMs: 0)
                self.playTrackDirect(
                    url: next.url,
                    videoId: next.videoId,
                    candidates: next.candidates,
                    title: next.title,
                    artist: next.artist,
                    artwork: next.artwork,
                    durationMs: next.durationMs,
                    startPosMs: 0,
                    isrc: next.isrc
                )
            } else {
                self.emitControls("ended", positionMs: 0)
            }
        }
    }

    private func scheduleDelayedAudioCache(streamUrl: URL, rawUrl: String, ua: String) {
        if !streamUrl.isFileURL && (rawUrl.hasPrefix("http://") || rawUrl.hasPrefix("https://")) {
            let expectedSeq = loadSeq
            let vid = currentVideoId
            let tTitle = currentTitle
            let tArtist = currentArtist
            let tIsrc = currentIsrc
            let expectedDurationForCache = fallbackDurationMs
            cacheStartToken += 1
            let expectedCacheToken = cacheStartToken
            let work = DispatchWorkItem { [weak self] in
                guard let self = self, self.cacheStartToken == expectedCacheToken else { return }
                self.pendingCacheStart = nil
                guard self.loadSeq == expectedSeq,
                      !self.resolvingOnDevice,
                      let p = self.player,
                      let item = self.currentItem,
                      item.status == .readyToPlay,
                      p.rate > 0,
                      p.timeControlStatus == .playing else { return }
                Self.cacheStreamToDiskAsync(
                    streamUrl: streamUrl,
                    rawUrl: rawUrl,
                    userAgent: ua,
                    videoId: vid,
                    title: tTitle,
                    artist: tArtist,
                    isrc: tIsrc,
                    expectedDurationMs: expectedDurationForCache
                )
            }
            pendingCacheStart = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0, execute: work)
        }
    }

    private func startPlayer(with streamUrl: URL, rawUrl: String, userAgent: String) {
        // Also covers mid-song recovery: never let the previous URL's delayed
        // cache start run against this replacement player item.
        cancelPendingCacheStart()
        let p: AVQueuePlayer
        if let existing = player { p = existing } else { p = AVQueuePlayer() }
        p.automaticallyWaitsToMinimizeStalling = false
        p.volume = prefVolume
        player = p
        clearQueuedNextAVItems()

        let built = buildAVPlayerItem(streamUrl: streamUrl, rawUrl: rawUrl, userAgent: userAgent)
        let item = built.item
        let ua = built.ua
        currentItem = item
        currentUrl = rawUrl
        activeStreamingUrl = rawUrl
        errorSent = false
        observeEndOfPlayerItem(item)

        p.replaceCurrentItem(with: item)
        let startAtMs = max(0, pendingSeekMs)
        if startAtMs > 0 {
            lastKnownPositionMs = startAtMs
            let targetTime = CMTime(seconds: startAtMs / 1000.0, preferredTimescale: 600)
            item.seek(to: targetTime, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
                if finished {
                    self?.pendingSeekMs = 0
                }
            }
        }
        p.playImmediately(atRate: prefSpeed)
        // The ramp begins from the ready/playing ticker state, not while AVPlayer
        // is still resolving or buffering the replacement stream.
        scheduleDelayedAudioCache(streamUrl: streamUrl, rawUrl: rawUrl, ua: ua)
        syncAVQueueNextItem()
        startTicker()
    }

    private func syncAVQueueNextItem() {
        guard !resolvingOnDevice, let p = player, let curItem = currentItem else { return }
        if repeatMode == "one" {
            clearQueuedNextAVItems()
            return
        }
        var nextTrack: NativeQueueTrack? = nil
        queueLock.lock()
        if !nativeQueue.isEmpty {
            let idx = pickNextQueueIndexLocked(advance: false)
            if idx >= 0 && idx < nativeQueue.count && idx != nativeQueueIndex {
                nextTrack = nativeQueue[idx]
            }
        }
        queueLock.unlock()

        let fallbackInfo = (nextTrack == nil) ? queuedNextTrack : nil
        let vid = nextTrack?.videoId ?? fallbackInfo?.videoId ?? ""
        let title = nextTrack?.title ?? fallbackInfo?.title ?? ""
        let artist = nextTrack?.artist ?? fallbackInfo?.artist ?? ""
        let isrc = nextTrack?.isrc ?? fallbackInfo?.isrc ?? ""
        let rawUrl = nextTrack.map { resolveStreamUrlForTrack($0) } ?? (fallbackInfo?.url ?? "")
        let expDurMs = nextTrack?.durationMs ?? fallbackInfo?.durationMs ?? 0

        var resolvedUrlStr = ""
        var resolvedUa = Self.defaultUA
        if !title.isEmpty || !vid.isEmpty {
            if let cachedFile = Self.getCachedAudioFile(videoId: vid, title: title, artist: artist, isrc: isrc) {
                let minFullSongBytes: Int64 = expDurMs >= 90000
                    ? Int64((expDurMs / 1000.0) * 9500.0)
                    : Self.minUncappedAudioCacheBytes
                let fileSize = ((try? FileManager.default.attributesOfItem(atPath: cachedFile.path)[.size] as? NSNumber)?.int64Value) ?? 0
                if fileSize >= minFullSongBytes {
                    resolvedUrlStr = cachedFile.absoluteString
                }
            }
        }
        if resolvedUrlStr.isEmpty && !rawUrl.isEmpty && !rawUrl.lowercased().hasPrefix("yt:") {
            if Self.isStreamUrlNearExpiry(rawUrl) {
                Self.invalidateResolvedCacheForTrack(videoId: vid, title: title, artist: artist, failedUrl: rawUrl)
            } else {
                resolvedUrlStr = rawUrl
                resolvedUa = Self.userAgentForStreamUrl(rawUrl)
            }
        }
        if resolvedUrlStr.isEmpty {
            let syncQKey = Self.queryCacheKey(title: title, artist: artist)
            if let hit = (!vid.isEmpty ? Self.getCachedStream(vid) : nil) ?? (!syncQKey.isEmpty ? Self.getCachedStream(syncQKey) : nil),
               !hit.url.isEmpty,
               Self.isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expDurMs) {
                resolvedUrlStr = hit.url
                resolvedUa = hit.userAgent.isEmpty ? Self.userAgentForStreamUrl(hit.url) : hit.userAgent
            }
        }
        guard !resolvedUrlStr.isEmpty, let targetUrl = URL(string: resolvedUrlStr) else { return }

        if resolvedUrlStr != activeStreamingUrl && (resolvedUrlStr.hasPrefix("http://") || resolvedUrlStr.hasPrefix("https://")) {
            Self.prefetchHeadBytes(url: resolvedUrlStr, userAgent: resolvedUa)
        }
        if queuedAVNextUrl == resolvedUrlStr && queuedAVNextItem != nil {
            return
        }
        clearQueuedNextAVItems()
        let built = buildAVPlayerItem(streamUrl: targetUrl, rawUrl: resolvedUrlStr, userAgent: resolvedUa)
        observeEndOfPlayerItem(built.item)
        queuedAVNextItem = built.item
        queuedAVNextTrack = nextTrack
        queuedAVNextFallback = fallbackInfo
        queuedAVNextUrl = resolvedUrlStr
        if p.canInsert(built.item, after: curItem) {
            p.insert(built.item, after: curItem)
        }
    }

    private func commitAVQueueAutoAdvance(_ nextAV: AVPlayerItem) {
        cancelPendingCacheStart()
        let chosen = queuedAVNextTrack
        let fallbackInfo = queuedAVNextFallback
        let newUrl = queuedAVNextUrl
        queuedAVNextItem = nil
        queuedAVNextTrack = nil
        queuedAVNextFallback = nil
        queuedAVNextUrl = ""

        currentItem = nextAV
        loadSeq += 1
        errorSent = false
        midSongRecoveryCount = 0
        pendingSeekMs = 0
        lastKnownPositionMs = 0

        if let chosen = chosen {
            queueLock.lock()
            var matchedIdx = -1
            if pendingNextQueueIndex >= 0 && pendingNextQueueIndex < nativeQueue.count && nativeQueue[pendingNextQueueIndex].sameAs(chosen) {
                matchedIdx = pendingNextQueueIndex
            } else if let found = nativeQueue.firstIndex(where: { $0.sameAs(chosen) }) {
                matchedIdx = found
            }
            if matchedIdx >= 0 {
                nativeQueueIndex = matchedIdx
                if shuffleVisitedKeys.contains(chosen.canonicalKey()) {
                    shuffleVisitedKeys.removeAll()
                }
                shuffleVisitedKeys.insert(chosen.canonicalKey())
                queueStateVersion += 1
            }
            pendingNextQueueIndex = -1
            queueLock.unlock()

            currentVideoId = chosen.videoId
            currentCandidates = chosen.candidates
            currentTitle = chosen.title
            currentArtist = chosen.artist
            currentIsrc = chosen.isrc
            currentArtwork = chosen.artwork
            currentSource = chosen.source
            fallbackDurationMs = max(0, chosen.durationMs)
        } else if let next = fallbackInfo {
            queuedNextTrack = nil
            currentVideoId = next.videoId
            currentCandidates = next.candidates
            currentTitle = next.title
            currentArtist = next.artist
            currentIsrc = next.isrc
            currentArtwork = next.artwork
            fallbackDurationMs = max(0, next.durationMs)
        }
        if fallbackDurationMs <= 0 && !newUrl.isEmpty {
            fallbackDurationMs = Self.extractDurationMsFromUrl(newUrl)
        }
        if !newUrl.isEmpty {
            currentUrl = newUrl
            activeStreamingUrl = newUrl
        }
        updateNowPlaying(
            title: currentTitle.isEmpty ? "Muchi" : currentTitle,
            artist: currentArtist,
            artwork: currentArtwork,
            durationMs: fallbackDurationMs,
            elapsedMs: 0
        )
        player?.playImmediately(atRate: prefSpeed)
        updateRate()
        if let rawUrlObj = URL(string: newUrl) {
            scheduleDelayedAudioCache(streamUrl: rawUrlObj, rawUrl: newUrl, ua: Self.userAgentForStreamUrl(newUrl))
        }
        preloadUpcomingFromQueue()
        emitStateSync()
        emitControls("auto-advance", positionMs: 0)
        persistQueueSnapshotAsync()
        syncAVQueueNextItem()
    }

    private static func userAgentForStreamUrl(_ url: String) -> String {
        if url.contains("c=ANDROID_VR") {
            return url.contains("cver=1.61")
                ? "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
                : "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
        }
        if url.contains("c=ANDROID_TESTSUITE") {
            return "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip"
        }
        if url.contains("c=ANDROID") {
            return "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip"
        }
        if url.contains("c=IOS") {
            return "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)"
        }
        return defaultUA
    }

    private static func extractVideoIdFromUrl(_ rawUrl: String) -> String {
        if let range = rawUrl.range(of: "v=") {
            let sub = String(rawUrl[range.upperBound...])
            let part = sub.components(separatedBy: "&").first ?? sub
            return part.removingPercentEncoding ?? part
        }
        return ""
    }

    private static func extractDurationMsFromUrl(_ rawUrl: String) -> Double {
        var target = rawUrl
        if let uRange = target.range(of: "url=") ?? target.range(of: "?u=") ?? target.range(of: "&u=") {
            let sub = String(target[uRange.upperBound...])
            let part = sub.components(separatedBy: "&").first ?? sub
            if let decoded = part.removingPercentEncoding {
                target = decoded
            }
        }
        if let regex = try? NSRegularExpression(pattern: "(?:[?&]|%26)dur(?:=|%3D)([0-9]+(?:\\.[0-9]+)?)"),
           let match = regex.firstMatch(in: target, range: NSRange(target.startIndex..., in: target)),
           let r = Range(match.range(at: 1), in: target),
           let sec = Double(target[r]), sec > 0 && sec < 86400 {
            return sec * 1000.0
        }
        return 0
    }

    @objc public func pause(_ call: CAPPluginCall) {
        cancelPendingCacheStart()
        player?.pause()
        updateRate()
        persistQueueSnapshotAsync()
        emitStateSync()
        call.resolve()
    }

    @objc public func resume(_ call: CAPPluginCall) {
        configureAudioSession()
        if !resolvingOnDevice, currentItem != nil {
            player?.playImmediately(atRate: prefSpeed)
        }
        updateRate()
        persistQueueSnapshotAsync()
        emitStateSync()
        call.resolve()
    }

    @objc public func stop(_ call: CAPPluginCall) {
        doStop(notifyJs: false)
        call.resolve()
    }

    @objc public func seekTo(_ call: CAPPluginCall) {
        let ms = max(0, call.getDouble("position") ?? 0)
        lastKnownPositionMs = ms
        pendingSeekMs = ms
        pendingSeekSetAt = CFAbsoluteTimeGetCurrent()
        if !resolvingOnDevice, let p = player {
            let target = CMTime(seconds: ms / 1000.0, preferredTimescale: 600)
            let tol = CMTime(seconds: 0.3, preferredTimescale: 600)
            p.seek(to: target, toleranceBefore: tol, toleranceAfter: tol) { [weak self] _ in
                guard let self = self else { return }
                self.pendingSeekMs = 0
                if (self.player?.rate ?? 0) == 0 {
                    self.player?.playImmediately(atRate: self.prefSpeed)
                }
            }
        }
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = ms / 1000.0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        call.resolve()
    }

    @objc public func emit(_ call: CAPPluginCall) {
        let action = call.getString("action") ?? ""
        if action == "stop" { doStop(notifyJs: false) }
        call.resolve()
    }

    @objc public func syncSession(_ call: CAPPluginCall) {
        configureAudioSession()
        let title = call.getString("title") ?? "Muchi"
        let artist = call.getString("artist") ?? ""
        let artwork = call.getString("artwork") ?? ""
        let durationMs = call.getDouble("duration") ?? 0
        let positionMs = call.getDouble("position") ?? 0
        let playing = call.getBool("playing") ?? true
        updateNowPlaying(title: title, artist: artist, artwork: artwork, durationMs: durationMs)
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = positionMs / 1000.0
        info[MPNowPlayingInfoPropertyPlaybackRate] = playing ? 1 : 0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        call.resolve()
    }

    @objc public func setAudioPrefs(_ call: CAPPluginCall) {
        let volPct = call.getDouble("volume") ?? 100.0
        let normalize = call.getBool("normalize") ?? false
        let prevSpatial = prefSpatial
        if let sp = call.getString("spatial"), !sp.isEmpty {
            prefSpatial = sp
        }
        let normGain = normalize ? 0.86 : 1.0
        let spatialBoost: Double = (prefSpatial == "phone") ? 1.0 : 0.96
        let targetVol = Float(min(1.0, max(0.0, (volPct / 100.0) * normGain * spatialBoost)))
        prefVolume = targetVol
        player?.volume = targetVol
        if let spd = call.getDouble("speed"), spd >= 0.25 && spd <= 3.0 {
            prefSpeed = Float(spd)
            if (player?.rate ?? 0) > 0 {
                player?.rate = prefSpeed
            }
        }
        if prevSpatial != prefSpatial, let item = currentItem {
            if prefSpatial == "off" {
                item.audioMix = nil
            } else if item.audioMix == nil {
                attachPhoneSpeakerDspIfAvailable(to: item, asset: item.asset)
            }
        }
        call.resolve()
    }

    private final class BiquadStage {
        var b0: Float = 1.0, b1: Float = 0.0, b2: Float = 0.0
        var a1: Float = 0.0, a2: Float = 0.0
        var x1L: Float = 0.0, x2L: Float = 0.0, y1L: Float = 0.0, y2L: Float = 0.0
        var x1R: Float = 0.0, x2R: Float = 0.0, y1R: Float = 0.0, y2R: Float = 0.0

        func configure(type: String, f0: Double, sampleRate: Double, q: Double, dbGain: Double) {
            let fs = max(8000.0, sampleRate)
            let a = pow(10.0, dbGain / 40.0)
            let w0 = 2.0 * Double.pi * f0 / fs
            let cosw0 = cos(w0)
            let sinw0 = sin(w0)
            let alpha = sinw0 / (2.0 * max(0.1, q))
            var cb0 = 1.0, cb1 = 0.0, cb2 = 0.0, ca0 = 1.0, ca1 = 0.0, ca2 = 0.0
            if type == "highpass" {
                cb0 = (1.0 + cosw0) / 2.0
                cb1 = -(1.0 + cosw0)
                cb2 = (1.0 + cosw0) / 2.0
                ca0 = 1.0 + alpha
                ca1 = -2.0 * cosw0
                ca2 = 1.0 - alpha
            } else if type == "highshelf" {
                let sqA = sqrt(a)
                let alphaS = (sinw0 / 2.0) * sqrt(2.0)
                cb0 = a * ((a + 1.0) + (a - 1.0) * cosw0 + 2.0 * sqA * alphaS)
                cb1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cosw0)
                cb2 = a * ((a + 1.0) + (a - 1.0) * cosw0 - 2.0 * sqA * alphaS)
                ca0 = (a + 1.0) - (a - 1.0) * cosw0 + 2.0 * sqA * alphaS
                ca1 = 2.0 * ((a - 1.0) - (a + 1.0) * cosw0)
                ca2 = (a + 1.0) - (a - 1.0) * cosw0 - 2.0 * sqA * alphaS
            } else {
                cb0 = 1.0 + alpha * a
                cb1 = -2.0 * cosw0
                cb2 = 1.0 - alpha * a
                ca0 = 1.0 + alpha / a
                ca1 = -2.0 * cosw0
                ca2 = 1.0 - alpha / a
            }
            b0 = Float(cb0 / ca0)
            b1 = Float(cb1 / ca0)
            b2 = Float(cb2 / ca0)
            a1 = Float(ca1 / ca0)
            a2 = Float(ca2 / ca0)
        }

        @inline(__always) func stepL(_ x: Float) -> Float {
            let y = b0 * x + b1 * x1L + b2 * x2L - a1 * y1L - a2 * y2L
            x2L = x1L; x1L = x; y2L = y1L; y1L = y
            return y
        }

        @inline(__always) func stepR(_ x: Float) -> Float {
            let y = b0 * x + b1 * x1R + b2 * x2R - a1 * y1R - a2 * y2R
            x2R = x1R; x1R = x; y2R = y1R; y1R = y
            return y
        }
    }

    private final class PhoneSpeakerDspTapState {
        weak var plugin: MuchiAudioPlugin?
        var stages: [BiquadStage] = (0..<7).map { _ in BiquadStage() }
        var sampleRate: Double = 48000.0
        var configuredMode: String = ""

        init(plugin: MuchiAudioPlugin) {
            self.plugin = plugin
            rebuildStages(sampleRate: 48000.0, mode: plugin.prefSpatial)
        }

        func rebuildStages(sampleRate: Double, mode: String) {
            self.sampleRate = sampleRate > 0 ? sampleRate : 48000.0
            self.configuredMode = mode
            let fs = self.sampleRate
            if mode == "bass" {
                stages[0].configure(type: "highpass", f0: 38.0, sampleRate: fs, q: 0.707, dbGain: 0.0)
                stages[1].configure(type: "peaking", f0: 92.0, sampleRate: fs, q: 0.80, dbGain: 6.2)
                stages[2].configure(type: "peaking", f0: 175.0, sampleRate: fs, q: 0.88, dbGain: 2.4)
                stages[3].configure(type: "peaking", f0: 400.0, sampleRate: fs, q: 1.00, dbGain: -2.4)
                stages[4].configure(type: "peaking", f0: 1200.0, sampleRate: fs, q: 1.10, dbGain: -0.6)
                stages[5].configure(type: "peaking", f0: 3100.0, sampleRate: fs, q: 0.85, dbGain: 1.4)
                stages[6].configure(type: "highshelf", f0: 8800.0, sampleRate: fs, q: 0.707, dbGain: 1.2)
            } else if mode == "spatial" {
                stages[0].configure(type: "highpass", f0: 42.0, sampleRate: fs, q: 0.707, dbGain: 0.0)
                stages[1].configure(type: "peaking", f0: 105.0, sampleRate: fs, q: 0.85, dbGain: 2.8)
                stages[2].configure(type: "peaking", f0: 195.0, sampleRate: fs, q: 0.90, dbGain: 1.2)
                stages[3].configure(type: "peaking", f0: 415.0, sampleRate: fs, q: 1.00, dbGain: -1.8)
                stages[4].configure(type: "peaking", f0: 1200.0, sampleRate: fs, q: 1.10, dbGain: -0.5)
                stages[5].configure(type: "peaking", f0: 3200.0, sampleRate: fs, q: 0.80, dbGain: 2.6)
                stages[6].configure(type: "highshelf", f0: 8600.0, sampleRate: fs, q: 0.707, dbGain: 3.0)
            } else {
                // 1.9.8 Super-Bass Phone Speaker Acoustic Calibration:
                // Dual punch & body (98Hz & 180Hz) + mud scoop (415Hz) + vocal clarity (3000Hz) + silk air (8800Hz)
                stages[0].configure(type: "highpass", f0: 44.0, sampleRate: fs, q: 0.707, dbGain: 0.0)
                stages[1].configure(type: "peaking", f0: 98.0, sampleRate: fs, q: 0.82, dbGain: 6.4)
                stages[2].configure(type: "peaking", f0: 180.0, sampleRate: fs, q: 0.88, dbGain: 2.4)
                stages[3].configure(type: "peaking", f0: 415.0, sampleRate: fs, q: 1.05, dbGain: -2.8)
                stages[4].configure(type: "peaking", f0: 1200.0, sampleRate: fs, q: 1.10, dbGain: -0.9)
                stages[5].configure(type: "peaking", f0: 3000.0, sampleRate: fs, q: 0.82, dbGain: 2.8)
                stages[6].configure(type: "highshelf", f0: 8800.0, sampleRate: fs, q: 0.707, dbGain: 3.0)
            }
        }
    }

    // ── 1.9.4 Native iOS Phone Speaker 7-Stage Biquad DSP + C2-Continuous Soft-Knee Limiter ──
    //   1. Sub-Rumble High-Pass: 48 Hz (Q = 0.707)
    //   2. Upper-Bass Punch Peak: 112 Hz, Q = 0.82, Gain = +4.6 dB
    //   3. Warmth Body Peak: 195 Hz, Q = 0.90, Gain = +1.8 dB
    //   4. Boxiness / Mud Cut: 415 Hz, Q = 1.05, Gain = -2.8 dB
    //   5. Anti-Tinny / Horn Control: 1200 Hz, Q = 1.10, Gain = -0.9 dB
    //   6. Vocal Presence Peak: 3050 Hz, Q = 0.82, Gain = +2.4 dB
    //   7. Silk Air High-Shelf: 8600 Hz, Q = 0.707, Gain = +2.4 dB
    //   8. Pre-EQ Headroom (0.82x) + Makeup Gain (1.22x) + C2-Continuous Soft-Knee Limiter (-0.31 dBFS ceiling)
    private func attachPhoneSpeakerDspIfAvailable(to item: AVPlayerItem, asset: AVAsset) {
        guard prefSpatial != "off" else { return }
        asset.loadValuesAsynchronously(forKeys: ["tracks"]) { [weak self, weak item] in
            guard let self = self, let item = item, self.prefSpatial != "off" else { return }
            guard let audioTrack = asset.tracks(withMediaType: .audio).first else { return }
            let stateBox = Unmanaged.passRetained(PhoneSpeakerDspTapState(plugin: self)).toOpaque()
            var callbacks = MTAudioProcessingTapCallbacks(
                version: kMTAudioProcessingTapCallbacksVersion_0,
                clientInfo: stateBox,
                init: { (_, clientInfo, tapStorageOut) in
                    tapStorageOut.pointee = clientInfo
                },
                finalize: { tap in
                    let storage = MTAudioProcessingTapGetStorage(tap)
                    Unmanaged<PhoneSpeakerDspTapState>.fromOpaque(storage).release()
                },
                prepare: { (tap, _, processingFormat) in
                    let storage = MTAudioProcessingTapGetStorage(tap)
                    let dsp = Unmanaged<PhoneSpeakerDspTapState>.fromOpaque(storage).takeUnretainedValue()
                    let sr = processingFormat.pointee.mSampleRate
                    let mode = dsp.plugin?.prefSpatial ?? "phone"
                    dsp.rebuildStages(sampleRate: sr > 0 ? sr : 48000.0, mode: mode)
                },
                unprepare: { _ in },
                process: { (tap, numberFrames, flags, bufferListInOut, numberFramesOut, flagsOut) in
                    let status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, nil, numberFramesOut)
                    guard status == noErr else { return }
                    let storage = MTAudioProcessingTapGetStorage(tap)
                    let dsp = Unmanaged<PhoneSpeakerDspTapState>.fromOpaque(storage).takeUnretainedValue()
                    let mode = dsp.plugin?.prefSpatial ?? "phone"
                    if mode == "off" { return }
                    if dsp.configuredMode != mode {
                        dsp.rebuildStages(sampleRate: dsp.sampleRate, mode: mode)
                    }
                    let bl = UnsafeMutableAudioBufferListPointer(bufferListInOut)
                    let preTrim: Float = 0.82
                    let postMakeup: Float = 1.22
                    let threshold: Float = 0.68
                    let ceiling: Float = 0.965
                    let span: Float = ceiling - threshold
                    let stages = dsp.stages
                    let numBufs = bl.count
                    for (bufIdx, buf) in bl.enumerated() {
                        guard let data = buf.mData else { continue }
                        let count = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
                        guard count > 0 else { continue }
                        let samples = data.assumingMemoryBound(to: Float.self)
                        let isInterleavedStereo = (numBufs == 1 && buf.mNumberChannels == 2)
                        for i in 0..<count {
                            let useRight = isInterleavedStereo ? ((i & 1) == 1) : (bufIdx > 0)
                            var s = samples[i] * preTrim
                            if useRight {
                                s = stages[0].stepR(s)
                                s = stages[1].stepR(s)
                                s = stages[2].stepR(s)
                                s = stages[3].stepR(s)
                                s = stages[4].stepR(s)
                                s = stages[5].stepR(s)
                                s = stages[6].stepR(s)
                            } else {
                                s = stages[0].stepL(s)
                                s = stages[1].stepL(s)
                                s = stages[2].stepL(s)
                                s = stages[3].stepL(s)
                                s = stages[4].stepL(s)
                                s = stages[5].stepL(s)
                                s = stages[6].stepL(s)
                            }
                            let x = s * postMakeup
                            let ax = abs(x)
                            if ax > threshold {
                                let lim = threshold + span * Float(tanh(Double((ax - threshold) / span)))
                                samples[i] = x < 0 ? -lim : lim
                            } else {
                                samples[i] = x
                            }
                        }
                    }
                }
            )
            var tap: Unmanaged<MTAudioProcessingTap>?
            let err = MTAudioProcessingTapCreate(kCFAllocatorDefault, &callbacks, kMTAudioProcessingTapCreationFlag_PostEffects, &tap)
            if err == noErr, let createdTap = tap {
                let params = AVMutableAudioMixInputParameters(track: audioTrack)
                params.audioTapProcessor = createdTap.takeRetainedValue()
                let mix = AVMutableAudioMix()
                mix.inputParameters = [params]
                DispatchQueue.main.async {
                    item.audioMix = mix
                }
            } else {
                Unmanaged<PhoneSpeakerDspTapState>.fromOpaque(stateBox).release()
            }
        }
    }

    @objc public func getStatus(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["positionMs": 0, "durationMs": 0, "playing": false])
                return
            }
            guard let p = self.player, let item = self.currentItem else {
                call.resolve([
                    "positionMs": Int(max(self.pendingSeekMs, self.lastKnownPositionMs)),
                    "durationMs": Int(max(0, self.fallbackDurationMs)),
                    "playing": self.resolvingOnDevice
                ])
                return
            }
            let pos = p.currentTime()
            var posSec = pos.isNumeric && pos.seconds.isFinite && pos.seconds >= 0 ? pos.seconds : 0
            if self.pendingSeekMs > 0 && item.status != .readyToPlay {
                posSec = self.pendingSeekMs / 1000.0
            }
            let rawDurMs = (item.duration.isNumeric && item.duration.seconds.isFinite && item.duration.seconds > 0)
                ? (item.duration.seconds * 1000.0)
                : self.fallbackDurationMs
            let isPlayingNow = self.resolvingOnDevice || p.rate > 0 || p.timeControlStatus == .waitingToPlayAtSpecifiedRate || self.pendingSeekMs > 0
            call.resolve([
                "positionMs": Int(posSec * 1000.0),
                "durationMs": Int(max(0, rawDurMs)),
                "playing": isPlayingNow
            ])
        }
    }

    @objc public func setAppIcon(_ call: CAPPluginCall) {
        let requested = call.getString("icon") ?? "default"
        UserDefaults.standard.set(requested, forKey: "muchi.app_icon")
        DispatchQueue.main.async {
            guard UIApplication.shared.supportsAlternateIcons else {
                call.resolve(["ok": false, "icon": requested, "error": "Alternate icons not supported"])
                return
            }
            let targetName: String? = (requested == "default" || requested.isEmpty) ? nil : requested
            if UIApplication.shared.alternateIconName == targetName {
                call.resolve(["ok": true, "icon": requested])
                return
            }
            UIApplication.shared.setAlternateIconName(targetName) { error in
                if let error = error {
                    call.resolve(["ok": false, "icon": requested, "error": error.localizedDescription])
                } else {
                    call.resolve(["ok": true, "icon": requested])
                }
            }
        }
    }

    @objc public func getAppIcon(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let current = UIApplication.shared.alternateIconName ?? UserDefaults.standard.string(forKey: "muchi.app_icon") ?? "default"
            call.resolve(["icon": current])
        }
    }

    /* ── internals ─────────────────────────────────────────────────── */

    public func hasActivePlayback() -> Bool {
        if resolvingOnDevice || pendingSeekMs > 0 { return true }
        guard let p = player, currentItem != nil else { return false }
        return p.rate > 0 || p.timeControlStatus == .waitingToPlayAtSpecifiedRate
    }

    public func stopOnAppClose() {
        if hasActivePlayback() {
            persistQueueSnapshotSync()
            return
        }
        doStop(notifyJs: false)
    }

    private func cancelPendingCacheStart() {
        cacheStartToken += 1
        pendingCacheStart?.cancel()
        pendingCacheStart = nil
        // Phase 3B: cancel an already-running cache task as well; the
        // URLSession completion path never publishes its temporary file.
        Self.cancelAudioCacheDownload(videoId: currentVideoId, title: currentTitle, artist: currentArtist, isrc: currentIsrc)
    }

    private func doStop(notifyJs: Bool = false) {
        cancelPendingCacheStart()
        stopTicker()
        endAudioBackgroundTask()
        clearQueuedNextAVItems()
        activeStreamingUrl = ""
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        currentItem = nil
        resolvingOnDevice = false
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        emitStateSync()
        persistQueueSnapshotAsync()
        if notifyJs {
            notifyListeners("muchiControls", data: ["message": "stop", "position": 0])
        }
    }

    private func configureAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default,
                                    options: [.allowBluetooth, .allowBluetoothA2DP, .allowAirPlay])
            try? session.setPreferredSampleRate(48000.0)
            try session.setActive(true)
        } catch {
            // Foreground playback still works if session config fails.
        }
    }

    private func recoverMidSongStream(resumeMs: Double) {
        cancelPendingCacheStart()
        triedOnDeviceResolve = true
        midSongRecoveryCount += 1
        resolvingOnDevice = true
        errorSent = false
        if !currentVideoId.isEmpty && midSongRecoveryCount > 1 {
            failedVideoIds.insert(currentVideoId)
        }
        Self.invalidateResolvedCacheForTrack(videoId: currentVideoId, title: currentTitle, artist: currentArtist, failedUrl: currentUrl)
        Self.evictCachedAudioFile(videoId: currentVideoId, title: currentTitle, artist: currentArtist, isrc: currentIsrc)
        pendingSeekMs = max(0, resumeMs)
        pendingSeekSetAt = CFAbsoluteTimeGetCurrent()
        lastKnownPositionMs = pendingSeekMs
        stopTicker()
        beginAudioBackgroundTask()
        let seq = loadSeq
        let vid = failedVideoIds.contains(currentVideoId) ? "" : currentVideoId
        let cands = currentCandidates
        let tTitle = currentTitle
        let tArtist = currentArtist
        let tIsrc = currentIsrc
        let tSource = currentSource
        let expDur = fallbackDurationMs
        let excl = failedVideoIds
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var rs = Self.resolveStreamForDownload(videoId: vid, candidates: cands, title: tTitle, artist: tArtist, expectedDurationMs: expDur, excludedVids: excl, isrc: tIsrc)
            if rs == nil && tSource != "radio" && !tTitle.isEmpty {
                rs = Self.probeAudiusForTitle(title: tTitle, artist: tArtist)
            }
            DispatchQueue.main.async {
                guard let self = self, seq == self.loadSeq else { return }
                self.resolvingOnDevice = false
                if let rs = rs, !rs.url.isEmpty, let streamUrl = URL(string: rs.url) {
                    self.currentUrl = rs.url
                    if !rs.videoId.isEmpty {
                        self.currentVideoId = rs.videoId
                    }
                    if rs.durationMs > 0 && self.fallbackDurationMs <= 0 {
                        self.fallbackDurationMs = rs.durationMs
                    }
                    if self.pendingSeekMs <= 0 && resumeMs > 0 {
                        self.pendingSeekMs = resumeMs
                        self.pendingSeekSetAt = CFAbsoluteTimeGetCurrent()
                    }
                    self.startPlayer(with: streamUrl, rawUrl: rs.url, userAgent: rs.userAgent)
                } else {
                    self.errorSent = true
                    self.emitControls("error", positionMs: Int(resumeMs))
                }
            }
        }
    }

    private func startTicker() {
        stopTicker()
        let t = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
            guard let self = self, let p = self.player, let item = self.currentItem else { return }
            if item.status == .failed && !self.errorSent {
                var errPosMs = max(self.pendingSeekMs, self.lastKnownPositionMs)
                let cur = p.currentTime()
                if cur.isNumeric && cur.seconds.isFinite && cur.seconds > 0 {
                    errPosMs = max(errPosMs, cur.seconds * 1000.0)
                }
                Self.invalidateResolvedCacheForTrack(videoId: self.currentVideoId, title: self.currentTitle, artist: self.currentArtist, failedUrl: self.currentUrl)
                if let urlAsset = item.asset as? AVURLAsset, urlAsset.url.isFileURL {
                    Self.evictCachedAudioFile(videoId: self.currentVideoId, title: self.currentTitle, artist: self.currentArtist, isrc: self.currentIsrc)
                    self.triedOnDeviceResolve = false
                }
                if (!self.triedOnDeviceResolve || (errPosMs > 1500 && self.midSongRecoveryCount < 2))
                    && (!self.currentVideoId.isEmpty || !self.currentTitle.isEmpty) {
                    self.recoverMidSongStream(resumeMs: errPosMs)
                    return
                }
                self.errorSent = true
                self.emitControls("error", positionMs: Int(errPosMs))
                return
            }
            if p.rate > 0 && item.status == .readyToPlay {
                self.endAudioBackgroundTask()
            }
            let pos = p.currentTime()
            var posSec = pos.isNumeric && pos.seconds.isFinite && pos.seconds >= 0 ? pos.seconds : 0
            let seekElapsed = CFAbsoluteTimeGetCurrent() - self.pendingSeekSetAt
            if self.pendingSeekMs > 0 && (item.status != .readyToPlay || (abs(posSec * 1000.0 - self.pendingSeekMs) >= 4000.0 && seekElapsed < 2.2)) {
                posSec = self.pendingSeekMs / 1000.0
            } else if posSec > 0 {
                self.lastKnownPositionMs = posSec * 1000.0
                if self.pendingSeekMs > 0 && (abs(posSec * 1000.0 - self.pendingSeekMs) < 4000.0 || seekElapsed >= 2.2) {
                    self.pendingSeekMs = 0
                }
            }
            let rawDurMs = (item.duration.isNumeric && item.duration.seconds.isFinite && item.duration.seconds > 0)
                ? (item.duration.seconds * 1000.0)
                : self.fallbackDurationMs
            let isPlayingNow = self.resolvingOnDevice || p.rate > 0 || p.timeControlStatus == .waitingToPlayAtSpecifiedRate || self.pendingSeekMs > 0
            let posMsInt = Int(posSec * 1000.0)
            let durMsInt = Int(max(0, rawDurMs))
            self.notifyListeners("muchiProgress", data: [
                "positionMs": posMsInt,
                "durationMs": durMsInt,
                "playing": isPlayingNow
            ])
            self.bridge?.webView?.evaluateJavaScript(
                "window._onMuchiNativeProgress&&window._onMuchiNativeProgress({positionMs:\(posMsInt),durationMs:\(durMsInt),playing:\(isPlayingNow ? "true" : "false")});",
                completionHandler: nil
            )
            var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
            info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = posSec
            if rawDurMs > 0 {
                info[MPMediaItemPropertyPlaybackDuration] = rawDurMs / 1000.0
            }
            MPNowPlayingInfoCenter.default().nowPlayingInfo = info
            if isPlayingNow {
                let nowT = CFAbsoluteTimeGetCurrent()
                if nowT - self.lastPersistedAt >= 5.0 {
                    self.lastPersistedAt = nowT
                    self.persistQueueSnapshotAsync()
                }
            }
        }
        RunLoop.main.add(t, forMode: .common)
        ticker = t
    }

    private func stopTicker() {
        ticker?.invalidate()
        ticker = nil
    }

    private func updateRate() {
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPNowPlayingInfoPropertyPlaybackRate] = (resolvingOnDevice || (player?.rate ?? 0) > 0) ? 1 : 0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func updateNowPlaying(title: String, artist: String, artwork: String, durationMs: Double, elapsedMs: Double = 0) {
        artworkLoadSeq += 1
        let artSeq = artworkLoadSeq
        var info: [String: Any] = [:]
        info[MPMediaItemPropertyTitle] = title
        if !artist.isEmpty { info[MPMediaItemPropertyArtist] = artist }
        if durationMs > 0 { info[MPMediaItemPropertyPlaybackDuration] = durationMs / 1000.0 }
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(0, elapsedMs) / 1000.0
        info[MPNowPlayingInfoPropertyPlaybackRate] = 1
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info

        func applyDefaultArtworkFallback() {
            if let path = Bundle.main.path(forResource: "cover-default", ofType: "jpg", inDirectory: "public") ??
                          Bundle.main.path(forResource: "cover-default", ofType: "jpg") {
                if let img = UIImage(contentsOfFile: path) {
                    DispatchQueue.main.async { [weak self] in
                        guard let self = self, self.artworkLoadSeq == artSeq else { return }
                        self.updateArtwork(img)
                    }
                }
            }
        }

        let trimmedArt = artwork.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedArt = trimmedArt.hasPrefix("/api/") ? "\(Self.cloudflareBackendBase)\(trimmedArt)" : trimmedArt
        if !normalizedArt.isEmpty,
           !normalizedArt.contains("localhost"),
           !normalizedArt.contains("cover-default"),
           let artUrl = URL(string: normalizedArt),
           artUrl.scheme == "http" || artUrl.scheme == "https" {
            URLSession.shared.dataTask(with: artUrl) { [weak self] data, _, _ in
                if let data = data, let img = UIImage(data: data) {
                    DispatchQueue.main.async {
                        guard let self = self, self.artworkLoadSeq == artSeq else { return }
                        self.updateArtwork(img)
                    }
                } else {
                    applyDefaultArtworkFallback()
                }
            }.resume()
        } else {
            applyDefaultArtworkFallback()
        }
    }

    private func updateArtwork(_ img: UIImage) {
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func setupRemoteCommands() {
        let cc = MPRemoteCommandCenter.shared()
        cc.playCommand.isEnabled = true
        cc.pauseCommand.isEnabled = true
        cc.togglePlayPauseCommand.isEnabled = true
        cc.nextTrackCommand.isEnabled = true
        cc.previousTrackCommand.isEnabled = true
        cc.changePlaybackPositionCommand.isEnabled = true

        cc.playCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            self.beginAudioBackgroundTask()
            self.configureAudioSession()
            self.emitControls("play", positionMs: 0)
            if !self.resolvingOnDevice, self.currentItem != nil {
                self.player?.playImmediately(atRate: self.prefSpeed)
            }
            self.updateRate()
            return .success
        }
        cc.pauseCommand.addTarget { [weak self] _ in
            self?.cancelPendingCacheStart()
            self?.emitControls("pause", positionMs: 0)
            self?.player?.pause()
            self?.updateRate()
            return .success
        }
        cc.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            if self.player?.rate ?? 0 > 0 {
                self.cancelPendingCacheStart()
                self.emitControls("pause", positionMs: 0)
                self.player?.pause()
            } else {
                self.beginAudioBackgroundTask()
                self.configureAudioSession()
                self.emitControls("play", positionMs: 0)
                if !self.resolvingOnDevice, self.currentItem != nil {
                    self.player?.playImmediately(atRate: self.prefSpeed)
                }
            }
            self.updateRate()
            return .success
        }
        cc.nextTrackCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            self.beginAudioBackgroundTask()
            self.configureAudioSession()
            self.queueLock.lock()
            let hasNativeQueue = !self.nativeQueue.isEmpty
            self.queueLock.unlock()
            if hasNativeQueue {
                self.advanceQueueNative(userSkip: true)
            } else if let next = self.queuedNextTrack {
                self.queuedNextTrack = nil
                self.emitControls("auto-advance", positionMs: 0)
                self.playTrackDirect(
                    url: next.url,
                    videoId: next.videoId,
                    candidates: next.candidates,
                    title: next.title,
                    artist: next.artist,
                    artwork: next.artwork,
                    durationMs: next.durationMs,
                    startPosMs: 0,
                    isrc: next.isrc
                )
            } else {
                self.emitControls("next", positionMs: 0)
            }
            return .success
        }
        cc.previousTrackCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            self.beginAudioBackgroundTask()
            self.configureAudioSession()
            self.queueLock.lock()
            let hasNativeQueue = !self.nativeQueue.isEmpty
            self.queueLock.unlock()
            if hasNativeQueue {
                self.previousQueueNative()
            } else {
                self.emitControls("previous", positionMs: 0)
            }
            return .success
        }
        cc.changePlaybackPositionCommand.addTarget { [weak self] event in
            if let posEvent = event as? MPChangePlaybackPositionCommandEvent {
                let ms = max(0, posEvent.positionTime * 1000.0)
                self?.lastKnownPositionMs = ms
                self?.pendingSeekMs = ms
                let target = CMTime(seconds: posEvent.positionTime, preferredTimescale: 600)
                self?.player?.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { finished in
                    if finished {
                        self?.pendingSeekMs = 0
                    }
                }
                return .success
            }
            return .commandFailed
        }
    }

    /* ── Native Queue Progression, Preloading & Disk Persistence (iOS) ─── */

    private func pickNextQueueIndexLocked(advance: Bool) -> Int {
        if nativeQueue.isEmpty { return -1 }
        if repeatMode == "one" && !advance && nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count {
            return nativeQueueIndex
        }
        if shuffleEnabled && nativeQueue.count > 1 {
            if pendingNextQueueIndex >= 0 && pendingNextQueueIndex < nativeQueue.count && pendingNextQueueIndex != nativeQueueIndex {
                return pendingNextQueueIndex
            }
            let curTrack: NativeQueueTrack? = (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count) ? nativeQueue[nativeQueueIndex] : nil
            for (i, cand) in nativeQueue.enumerated() {
                if i == nativeQueueIndex { continue }
                if let cur = curTrack, cur.sameAs(cand) { continue }
                if !shuffleVisitedKeys.contains(cand.canonicalKey()) {
                    pendingNextQueueIndex = i
                    return i
                }
            }
            if repeatMode == "all" {
                for (i, cand) in nativeQueue.enumerated() {
                    if i != nativeQueueIndex && !(curTrack?.sameAs(cand) ?? false) {
                        pendingNextQueueIndex = i
                        return i
                    }
                }
            }
            return -1
        }
        if nativeQueueIndex + 1 < nativeQueue.count {
            return nativeQueueIndex + 1
        }
        if repeatMode == "all" && !nativeQueue.isEmpty {
            return 0
        }
        return -1
    }

    private func resolveStreamUrlForTrack(_ t: NativeQueueTrack) -> String {
        if !t.url.isEmpty {
            return t.url.hasPrefix("/") ? "\(Self.cloudflareBackendBase)\(t.url)" : t.url
        }
        if t.source == "audius" && !t.trackId.isEmpty {
            let enc = t.trackId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? t.trackId
            return "https://discoveryprovider.audius.co/v1/tracks/\(enc)/stream?app_name=MUCHI"
        }
        if !t.videoId.isEmpty || !t.title.isEmpty {
            return "yt:\(t.videoId)"
        }
        return ""
    }

    private func preloadUpcomingFromQueue() {
        var targets: [NativeQueueTrack] = []
        queueLock.lock()
        let nextIdx = pickNextQueueIndexLocked(advance: true)
        if nextIdx >= 0 && nextIdx < nativeQueue.count {
            let nt = nativeQueue[nextIdx]
            targets.append(nt)
            let url = resolveStreamUrlForTrack(nt)
            if !url.isEmpty {
                queuedNextTrack = NextTrackInfo(
                    url: url,
                    videoId: nt.videoId,
                    candidates: nt.candidates,
                    title: nt.title,
                    artist: nt.artist,
                    artwork: nt.artwork,
                    durationMs: nt.durationMs,
                    isrc: nt.isrc,
                    sequence: max(nextTrackSequence + 1, queueSequence)
                )
            } else {
                queuedNextTrack = nil
            }
            let secondIdx = nextIdx + 1
            if secondIdx >= 0 && secondIdx < nativeQueue.count && secondIdx != nextIdx {
                targets.append(nativeQueue[secondIdx])
            }
        } else {
            queuedNextTrack = nil
        }
        queueLock.unlock()

        for nt in targets {
            Self.preloadStream(videoId: nt.videoId, candidates: nt.candidates, title: nt.title, artist: nt.artist, isrc: nt.isrc)
        }
    }

    private func advanceQueueNative(userSkip: Bool) {
        var target: NativeQueueTrack?
        var needRefill = false
        var shouldResetRepeatOne = false

        queueLock.lock()
        if repeatMode == "one" && !userSkip && nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count {
            target = nativeQueue[nativeQueueIndex]
            shouldResetRepeatOne = true
        } else {
            let nextIdx = pickNextQueueIndexLocked(advance: true)
            pendingNextQueueIndex = -1
            if nextIdx >= 0 && nextIdx < nativeQueue.count {
                nativeQueueIndex = nextIdx
                let t = nativeQueue[nextIdx]
                if shuffleVisitedKeys.contains(t.canonicalKey()) {
                    shuffleVisitedKeys.removeAll()
                }
                shuffleVisitedKeys.insert(t.canonicalKey())
                target = t
                if (nativeQueue.count - 1 - nextIdx) <= 2 {
                    needRefill = true
                }
            } else if !nativeQueue.isEmpty {
                needRefill = true
            }
        }
        queueStateVersion += 1
        queueLock.unlock()

        if let target = target {
            if shouldResetRepeatOne {
                lastKnownPositionMs = 0
                pendingSeekMs = 0
                player?.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
                player?.playImmediately(atRate: prefSpeed)
                updateRate()
                emitStateSync()
                emitControls("auto-advance", positionMs: 0)
                persistQueueSnapshotAsync()
                return
            }
            let url = resolveStreamUrlForTrack(target)
            if !url.isEmpty {
                playTrackDirect(
                    url: url,
                    videoId: target.videoId,
                    candidates: target.candidates,
                    title: target.title,
                    artist: target.artist,
                    artwork: target.artwork,
                    durationMs: target.durationMs,
                    startPosMs: 0,
                    isrc: target.isrc
                )
            }
            preloadUpcomingFromQueue()
            emitStateSync()
            emitControls("auto-advance", positionMs: 0)
            persistQueueSnapshotAsync()
            if needRefill {
                maybeRefillQueueNatively(advanceAfter: false)
            }
        } else if needRefill {
            maybeRefillQueueNatively(advanceAfter: true)
        } else {
            emitControls(userSkip ? "next" : "ended", positionMs: 0)
        }
    }

    private func previousQueueNative() {
        let curMs: Double = {
            if let curTime = player?.currentTime(), curTime.isNumeric, curTime.seconds.isFinite {
                return curTime.seconds * 1000.0
            }
            return lastKnownPositionMs
        }()
        if curMs > 3000.0 && currentItem != nil {
            lastKnownPositionMs = 0
            pendingSeekMs = 0
            player?.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
            player?.playImmediately(atRate: prefSpeed)
            updateRate()
            emitStateSync()
            return
        }

        var target: NativeQueueTrack?
        queueLock.lock()
        pendingNextQueueIndex = -1
        if !nativeQueue.isEmpty {
            if nativeQueueIndex > 0 {
                nativeQueueIndex -= 1
            } else if repeatMode == "all" {
                nativeQueueIndex = nativeQueue.count - 1
            } else {
                nativeQueueIndex = 0
            }
            target = nativeQueue[nativeQueueIndex]
            queueStateVersion += 1
        }
        queueLock.unlock()

        if let target = target {
            let url = resolveStreamUrlForTrack(target)
            if !url.isEmpty {
                playTrackDirect(
                    url: url,
                    videoId: target.videoId,
                    candidates: target.candidates,
                    title: target.title,
                    artist: target.artist,
                    artwork: target.artwork,
                    durationMs: target.durationMs,
                    startPosMs: 0,
                    isrc: target.isrc
                )
            }
            preloadUpcomingFromQueue()
            emitStateSync()
            emitControls("auto-advance", positionMs: 0)
            persistQueueSnapshotAsync()
        } else {
            emitControls("previous", positionMs: 0)
        }
    }

    private func maybeRefillQueueNatively(advanceAfter: Bool) {
        var seed: NativeQueueTrack?
        queueLock.lock()
        if queueRefillInFlight || nativeQueue.isEmpty {
            queueLock.unlock()
            if advanceAfter {
                DispatchQueue.main.async { [weak self] in
                    self?.emitControls("ended", positionMs: 0)
                }
            }
            return
        }
        queueRefillInFlight = true
        let idx = (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count) ? nativeQueueIndex : (nativeQueue.count - 1)
        seed = nativeQueue[idx]
        queueLock.unlock()

        guard let s = seed else {
            queueLock.lock()
            queueRefillInFlight = false
            queueLock.unlock()
            return
        }
        var comps = URLComponents(string: "\(Self.cloudflareBackendBase)/api/related")
        var items: [URLQueryItem] = []
        if !s.artist.isEmpty { items.append(URLQueryItem(name: "artist", value: s.artist)) }
        if !s.title.isEmpty { items.append(URLQueryItem(name: "title", value: s.title)) }
        if !s.videoId.isEmpty { items.append(URLQueryItem(name: "videoId", value: s.videoId)) }
        if !s.trackId.isEmpty { items.append(URLQueryItem(name: "trackId", value: s.trackId)) }
        if !s.stationId.isEmpty { items.append(URLQueryItem(name: "stationId", value: s.stationId)) }
        if !s.source.isEmpty { items.append(URLQueryItem(name: "source", value: s.source)) }
        comps?.queryItems = items
        guard let reqUrl = comps?.url else {
            queueLock.lock()
            queueRefillInFlight = false
            queueLock.unlock()
            return
        }
        var req = URLRequest(url: reqUrl, timeoutInterval: 6.0)
        req.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: req) { [weak self] data, response, _ in
            guard let self = self else { return }
            var addedCount = 0
            if let http = response as? HTTPURLResponse, http.statusCode == 200,
               let data = data,
               let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               let related = root["tracks"] as? [[String: Any]] {
                self.queueLock.lock()
                for rawItem in related {
                    if let cand = NativeQueueTrack.fromDict(rawItem) {
                        if !self.nativeQueue.contains(where: { $0.sameAs(cand) }) {
                            self.nativeQueue.append(cand)
                            addedCount += 1
                            if addedCount >= 15 { break }
                        }
                    }
                }
                if addedCount > 0 {
                    self.queueStateVersion += 1
                }
                self.queueRefillInFlight = false
                self.queueLock.unlock()
            } else {
                self.queueLock.lock()
                self.queueRefillInFlight = false
                self.queueLock.unlock()
            }

            if addedCount > 0 {
                self.preloadUpcomingFromQueue()
                self.persistQueueSnapshotAsync()
                self.emitStateSync()
                if advanceAfter {
                    DispatchQueue.main.async {
                        self.advanceQueueNative(userSkip: false)
                    }
                }
            } else if advanceAfter {
                DispatchQueue.main.async {
                    self.emitControls("ended", positionMs: 0)
                }
            }
        }.resume()
    }

    private func buildSnapshotDict() -> [String: Any] {
        var queueDicts: [[String: Any]] = []
        var idx = -1
        var shuf = false
        var rep = "off"
        var ver: Int64 = 0

        queueLock.lock()
        queueDicts = nativeQueue.map { $0.toDict() }
        idx = nativeQueueIndex
        shuf = shuffleEnabled
        rep = repeatMode
        ver = queueStateVersion
        queueLock.unlock()

        var posMs = max(pendingSeekMs, lastKnownPositionMs)
        var durMs = fallbackDurationMs
        var isPlaying = resolvingOnDevice || pendingSeekMs > 0
        if let p = player, let item = currentItem {
            let cur = p.currentTime()
            if cur.isNumeric && cur.seconds.isFinite && cur.seconds >= 0 {
                posMs = max(posMs, cur.seconds * 1000.0)
            }
            if item.duration.isNumeric && item.duration.seconds.isFinite && item.duration.seconds > 0 {
                durMs = item.duration.seconds * 1000.0
            }
            isPlaying = isPlaying || p.rate > 0 || p.timeControlStatus == .waitingToPlayAtSpecifiedRate
        }
        var currentTrackDict: [String: Any]? = nil
        if idx >= 0 && idx < queueDicts.count {
            currentTrackDict = queueDicts[idx]
        } else if !currentTitle.isEmpty || !currentVideoId.isEmpty {
            currentTrackDict = [
                "id": !currentVideoId.isEmpty ? "yt:\(currentVideoId)" : currentTitle,
                "title": currentTitle,
                "artist": currentArtist,
                "artwork": currentArtwork,
                "videoId": currentVideoId,
                "candidates": currentCandidates,
                "isrc": currentIsrc,
                "url": currentUrl,
                "source": currentSource,
                "duration": durMs > 0 ? Int(round(durMs / 1000.0)) : 0,
                "durationMs": Int64(max(0, durMs))
            ]
        }

        var result: [String: Any] = [
            "queue": queueDicts,
            "index": idx,
            "shuffle": shuf,
            "repeat": rep,
            "playing": isPlaying,
            "resolving": resolvingOnDevice,
            "active": currentItem != nil || resolvingOnDevice || !currentTitle.isEmpty,
            "positionMs": Int64(max(0, posMs)),
            "durationMs": Int64(max(0, durMs)),
            "version": ver
        ]
        if let cur = currentTrackDict {
            result["currentTrack"] = cur
        }
        return result
    }

    private func emitStateSync() {
        let payload = buildSnapshotDict()
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.notifyListeners("muchiState", data: payload)
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8) {
                self.bridge?.webView?.evaluateJavaScript(
                    "try{if(window._onMuchiNativeState)window._onMuchiNativeState(\(json));}catch(e){}",
                    completionHandler: nil
                )
            }
        }
    }

    private static func queueSnapshotFileUrl() -> URL? {
        guard let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(queueSnapshotFileName)
    }

    private func persistQueueSnapshotAsync() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            self?.persistQueueSnapshotSync()
        }
    }

    public func persistQueueSnapshotSync() {
        guard let targetUrl = Self.queueSnapshotFileUrl() else { return }
        queueLock.lock()
        let snapshot = PersistedQueueSnapshot(
            queue: nativeQueue,
            index: nativeQueueIndex,
            shuffle: shuffleEnabled,
            repeatMode: repeatMode,
            positionMs: Int64(max(0, lastKnownPositionMs)),
            playing: hasActivePlayback(),
            version: queueStateVersion
        )
        queueLock.unlock()

        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        let tmpUrl = targetUrl.appendingPathExtension("tmp")
        do {
            try data.write(to: tmpUrl, options: .atomic)
            if FileManager.default.fileExists(atPath: targetUrl.path) {
                _ = try? FileManager.default.replaceItemAt(targetUrl, withItemAt: tmpUrl)
            } else {
                try FileManager.default.moveItem(at: tmpUrl, to: targetUrl)
            }
        } catch {
            try? FileManager.default.removeItem(at: tmpUrl)
        }
    }

    private func restoreQueueFromDisk() {
        guard let targetUrl = Self.queueSnapshotFileUrl(),
              let data = try? Data(contentsOf: targetUrl),
              let saved = try? JSONDecoder().decode(PersistedQueueSnapshot.self, from: data),
              !saved.queue.isEmpty else { return }
        queueLock.lock()
        if nativeQueue.isEmpty {
            nativeQueue = saved.queue
            nativeQueueIndex = min(max(-1, saved.index), saved.queue.count - 1)
            shuffleEnabled = saved.shuffle
            repeatMode = (saved.repeatMode == "all" || saved.repeatMode == "one") ? saved.repeatMode : "off"
            if nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.count {
                shuffleVisitedKeys.insert(nativeQueue[nativeQueueIndex].canonicalKey())
            }
            if saved.positionMs > 0 && lastKnownPositionMs <= 0 {
                lastKnownPositionMs = Double(saved.positionMs)
            }
            queueStateVersion = max(queueStateVersion + 1, saved.version)
        }
        queueLock.unlock()
    }

    deinit {
        stopTicker()
    }

    /* ── On-device YouTube InnerTube + Piped m4a resolver (iOS) ────── */

    public struct ResolvedStream {
        public let url: String
        public let userAgent: String
        public let durationMs: Double
        public let mimeType: String
        public let videoId: String
        public init(url: String, userAgent: String, durationMs: Double, mimeType: String, videoId: String = "") {
            self.url = url
            self.userAgent = userAgent
            self.durationMs = durationMs
            self.mimeType = mimeType
            self.videoId = videoId
        }
    }

    private static func isDurationAcceptable(gotDurationMs: Double, expectedDurationMs: Double) -> Bool {
        if gotDurationMs > 0 && gotDurationMs < 45000 {
            return false
        }
        if expectedDurationMs >= 65000 && gotDurationMs > 0 {
            let minAllowed = expectedDurationMs * 0.60
            let maxAllowed = expectedDurationMs * 1.65 + 45000
            if gotDurationMs < minAllowed || gotDurationMs > maxAllowed {
                return false
            }
        }
        return true
    }

    private static func isVideoTitleAcceptable(gotTitle: String?, expectedTitle: String?) -> Bool {
        return isVideoMetadataAcceptable(gotTitle: gotTitle, gotAuthor: "", gotShortDesc: "", expectedTitle: expectedTitle, expectedArtist: "")
    }

    private static func isVideoMetadataAcceptable(gotTitle: String?, gotAuthor: String?, gotShortDesc: String?, expectedTitle: String?, expectedArtist: String?) -> Bool {
        guard let gotRaw = gotTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !gotRaw.isEmpty else {
            return true
        }
        let wantTitleRaw = (expectedTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let wantArtistRaw = (expectedArtist ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let gotT = gotRaw.lowercased()
        let gotA = (gotAuthor ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let gotD = (gotShortDesc ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let combinedMeta = "\(gotT) \(gotA) \(gotD)"
            .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let wantIsRemix = "\(wantTitleRaw) \(wantArtistRaw)".range(of: "\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|edit|remake|karaoke|instrumental|live|acoustic|lullaby|8-bit|orchestra|symphony|piano)\\b", options: .regularExpression) != nil
        if !wantIsRemix {
            if "\(gotT) \(gotA)".range(of: "\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|bass\\s*boosted|karaoke|instrumental|tribute|parody|reaction|ringtone|lullaby|8-bit|bardcore|medieval|symphony|orchestra)\\b", options: .regularExpression) != nil {
                return false
            }
        }

        if !wantTitleRaw.isEmpty {
            let foldedWant = wantTitleRaw
                .folding(options: .diacriticInsensitive, locale: Locale(identifier: "en_US_POSIX"))
                .lowercased()
                .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "\\b(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remastered|version)\\b.*$", with: " ", options: .regularExpression)
            let coreWantTitle = foldedWant
                .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let foldedGot = gotT
                .folding(options: .diacriticInsensitive, locale: Locale(identifier: "en_US_POSIX"))
                .lowercased()
            let gotTitleFullClean = foldedGot
                .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let gotTitleCoreClean = foldedGot
                .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remaster(?:ed)?|version)[^)\\]]*[)\\]]", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "\\b(?:feat\\.?|ft\\.?|featuring)\\b.*$", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !coreWantTitle.isEmpty && !gotTitleFullClean.isEmpty {
                var gotWords = Set(gotTitleFullClean.components(separatedBy: .whitespaces).filter { !$0.isEmpty })
                if !gotTitleCoreClean.isEmpty {
                    gotWords.formUnion(gotTitleCoreClean.components(separatedBy: .whitespaces).filter { !$0.isEmpty })
                }
                let rawWords = coreWantTitle.components(separatedBy: .whitespaces).filter { !$0.isEmpty }
                var words = rawWords.filter { !["the", "and", "for", "with", "from"].contains($0) }
                if words.isEmpty { words = rawWords }
                if !words.isEmpty {
                    var matched = 0
                    for w in words {
                        if w.count <= 3 ? gotWords.contains(w) : (gotWords.contains(w) || gotTitleFullClean.contains(w)) {
                            matched += 1
                        }
                    }
                    let required = words.count <= 2 ? words.count : max(2, (words.count + 1) / 2)
                    if matched < required {
                        return false
                    }
                }
            }
        }

        if !wantArtistRaw.isEmpty && !["youtube", "unknown", "various artists", "artist", "muchi"].contains(wantArtistRaw) {
            let cleanedWant = wantArtistRaw
                .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "(?i)\\b(feat\\.?|ft\\.?|featuring|with)\\b", with: ",", options: .regularExpression)
            let artistCandidates = cleanedWant.components(separatedBy: CharacterSet(charactersIn: ",&/"))
            var anyArtistChecked = false
            var anyArtistMatched = false
            let combinedNoSpace = combinedMeta.replacingOccurrences(of: " ", with: "")
            for rawCand in artistCandidates {
                let candArtist = rawCand
                    .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if candArtist.count < 2 { continue }
                anyArtistChecked = true
                let candNoSpace = candArtist.replacingOccurrences(of: " ", with: "")
                if combinedMeta.contains(candArtist) || (!candNoSpace.isEmpty && combinedNoSpace.contains(candNoSpace)) {
                    anyArtistMatched = true
                    break
                }
                let artTokens = candArtist.components(separatedBy: .whitespaces).filter { $0.count >= 3 && !["the", "and", "band", "dj", "mc", "lil", "young"].contains($0) }
                if !artTokens.isEmpty && artTokens.allSatisfy({ combinedMeta.contains($0) }) {
                    anyArtistMatched = true
                    break
                }
            }
            if anyArtistChecked && !anyArtistMatched {
                return false
            }
        }
        return true
    }

    private struct CachedStream {
        let stream: ResolvedStream
        let expiresAt: Date
    }

    private static let cacheLock = NSLock()
    private static var resolvedCache: [String: CachedStream] = [:]
    private static let cacheTTL: TimeInterval = 20 * 60
    private static let minUncappedAudioCacheBytes: Int64 = 1150000
    private static let maxAudioCacheBytes: Int64 = 250 * 1024 * 1024
    private static var cacheCleanChecked = false

    private final class AudioCacheDownload {
        let canonicalKey: String
        let keys: Set<String>
        var cancelled = false
        var task: URLSessionDownloadTask?

        init(canonicalKey: String, keys: Set<String>) {
            self.canonicalKey = canonicalKey
            self.keys = keys
        }
    }
    private static var activeAudioCacheDownloads: [String: AudioCacheDownload] = [:]

    private static func getAudioCacheDir() -> URL? {
        guard let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        let dir = base.appendingPathComponent("muchi_audio_cache", isDirectory: true)
        let fm = FileManager.default
        cacheLock.lock()
        defer { cacheLock.unlock() }
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        if !cacheCleanChecked {
            cleanAudioCacheDirOnStartup(dir)
            cacheCleanChecked = true
        }
        return dir
    }

    private static func cleanAudioCacheDirOnStartup(_ dir: URL) {
        let fm = FileManager.default
        let marker = dir.appendingPathComponent(".v193_clean")
        let wipeAll = !fm.fileExists(atPath: marker.path)
        guard let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil, options: []) else { return }
        if wipeAll {
            for item in items where item != marker {
                try? fm.removeItem(at: item)
            }
            try? Data().write(to: marker)
            return
        }

        var validCanonicalKeys = Set<String>()
        for item in items where item.pathExtension == "m4a" {
            let key = item.deletingPathExtension().lastPathComponent
            if key.isEmpty || key != sanitizeAudioCacheKey(key) || !isCompleteAudioCacheFile(item) {
                try? fm.removeItem(at: item)
            } else {
                validCanonicalKeys.insert(key)
            }
        }
        for item in items where item != marker {
            let ext = item.pathExtension
            if ext == "meta" {
                let key = item.deletingPathExtension().lastPathComponent
                if !validCanonicalKeys.contains(key) { try? fm.removeItem(at: item) }
            } else if ext == "alias" {
                let canonicalKey = readAudioCacheAlias(item)
                if !validCanonicalKeys.contains(canonicalKey) { try? fm.removeItem(at: item) }
            } else if ext != "m4a" {
                // Temporary downloads and unknown cache debris are never reusable after restart.
                try? fm.removeItem(at: item)
            }
        }
    }

    private static func sanitizeAudioCacheKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "" }
        let cleaned = trimmed.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
        if cleaned.count > 96 {
            let prefix = String(cleaned.prefix(64))
            return "\(prefix)_\(abs(trimmed.hashValue))"
        }
        return cleaned
    }

    private static func audioCacheVideoKey(_ videoId: String) -> String {
        let clean = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty ? "" : sanitizeAudioCacheKey("vid_\(clean)")
    }

    private static func audioCacheQueryKey(_ title: String, _ artist: String) -> String {
        let query = queryCacheKey(title: title, artist: artist)
        return query.isEmpty ? "" : sanitizeAudioCacheKey(query)
    }

    private static func audioCacheIsrcKey(_ isrc: String) -> String {
        let clean = isrc.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty ? "" : sanitizeAudioCacheKey("isrc_\(clean.uppercased())")
    }

    private static func stripCacheDecorations(_ raw: String) -> String {
        let norm = raw
            .folding(options: .diacriticInsensitive, locale: Locale(identifier: "en_US_POSIX"))
            .lowercased()
            .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remaster(?:ed)?|version)[^)\\]]*[)\\]]", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "[^a-z0-9]+", with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        return norm
    }

    private static func audioCacheCanonicalSongKey(_ title: String, _ artist: String) -> String {
        let coreTitle = stripCacheDecorations(title)
        guard !coreTitle.isEmpty else { return "" }
        let strippedArtist = artist.replacingOccurrences(
            of: "\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b)\\s*.*$",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        let coreArtist = stripCacheDecorations(strippedArtist)
        return sanitizeAudioCacheKey("song_\(coreTitle)_\(coreArtist)")
    }

    private static func audioCacheKeys(videoId: String, title: String, artist: String, isrc: String) -> Set<String> {
        var keys = Set<String>()
        let vidKey = audioCacheVideoKey(videoId)
        let queryKey = audioCacheQueryKey(title, artist)
        let isrcKey = audioCacheIsrcKey(isrc)
        let songKey = audioCacheCanonicalSongKey(title, artist)
        if !vidKey.isEmpty { keys.insert(vidKey) }
        if !queryKey.isEmpty { keys.insert(queryKey) }
        if !isrcKey.isEmpty { keys.insert(isrcKey) }
        if !songKey.isEmpty { keys.insert(songKey) }
        return keys
    }

    private static func canonicalAudioCacheKey(videoId: String, title: String, artist: String, isrc: String) -> String {
        let vidKey = audioCacheVideoKey(videoId)
        if !vidKey.isEmpty { return vidKey }
        let queryKey = audioCacheQueryKey(title, artist)
        if !queryKey.isEmpty { return queryKey }
        let isrcKey = audioCacheIsrcKey(isrc)
        if !isrcKey.isEmpty { return isrcKey }
        return audioCacheCanonicalSongKey(title, artist)
    }

    private static func audioCacheFile(_ dir: URL, _ key: String) -> URL? {
        key.isEmpty ? nil : dir.appendingPathComponent("\(key).m4a")
    }

    private static func isCompleteAudioCacheFile(_ file: URL) -> Bool {
        let fm = FileManager.default
        guard fm.fileExists(atPath: file.path),
              let attrs = try? fm.attributesOfItem(atPath: file.path),
              let size = attrs[.size] as? NSNumber else { return false }
        let bytes = size.int64Value
        return bytes >= minUncappedAudioCacheBytes
            && bytes != 983040
    }

    private static func validAudioCacheFile(_ file: URL?) -> URL? {
        guard let file = file else { return nil }
        let fm = FileManager.default
        if isCompleteAudioCacheFile(file) {
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
            return file
        }
        if fm.fileExists(atPath: file.path) { try? fm.removeItem(at: file) }
        return nil
    }

    private static func readAudioCacheAlias(_ alias: URL) -> String {
        guard let raw = try? String(contentsOf: alias, encoding: .utf8) else { return "" }
        return sanitizeAudioCacheKey(raw.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private static func resolveAudioCacheFile(_ dir: URL, _ key: String) -> URL? {
        guard !key.isEmpty else { return nil }
        if let direct = validAudioCacheFile(audioCacheFile(dir, key)) { return direct }
        let alias = dir.appendingPathComponent("\(key).alias")
        let canonicalKey = readAudioCacheAlias(alias)
        if !canonicalKey.isEmpty {
            if let aliased = validAudioCacheFile(audioCacheFile(dir, canonicalKey)) {
                return aliased
            }
            deleteAudioCacheArtifact(dir, canonicalKey)
        } else if FileManager.default.fileExists(atPath: alias.path) {
            try? FileManager.default.removeItem(at: alias)
        }
        return nil
    }

    public static func getCachedAudioFile(videoId: String, title: String, artist: String, isrc: String = "") -> URL? {
        guard let dir = getAudioCacheDir() else { return nil }
        let keys = [
            audioCacheVideoKey(videoId),
            audioCacheQueryKey(title, artist),
            audioCacheIsrcKey(isrc),
            audioCacheCanonicalSongKey(title, artist)
        ]
        cacheLock.lock()
        defer { cacheLock.unlock() }
        for key in keys {
            if let hit = resolveAudioCacheFile(dir, key) { return hit }
        }
        return nil
    }

    private static func removeAliasesForCanonical(_ dir: URL, _ canonicalKey: String) {
        guard !canonicalKey.isEmpty,
              let items = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for item in items where item.pathExtension == "alias" {
            if readAudioCacheAlias(item) == canonicalKey { try? FileManager.default.removeItem(at: item) }
        }
    }

    private static func deleteAudioCacheKey(_ dir: URL, _ key: String, _ removed: inout Set<String>) {
        guard !key.isEmpty else { return }
        let fm = FileManager.default
        let alias = dir.appendingPathComponent("\(key).alias")
        let canonicalKey = readAudioCacheAlias(alias).isEmpty ? key : readAudioCacheAlias(alias)
        if removed.insert(canonicalKey).inserted {
            if let target = audioCacheFile(dir, canonicalKey) { try? fm.removeItem(at: target) }
            try? fm.removeItem(at: dir.appendingPathComponent("\(canonicalKey).meta"))
            removeAliasesForCanonical(dir, canonicalKey)
        }
        try? fm.removeItem(at: alias)
    }

    public static func evictCachedAudioFile(videoId: String, title: String, artist: String, isrc: String = "") {
        // Invalidation is also a cancellation boundary: a stale URLSession task
        // must not publish a replacement after this method removes the artifact.
        cancelAudioCacheDownload(videoId: videoId, title: title, artist: artist, isrc: isrc)
        guard let dir = getAudioCacheDir() else { return }
        cacheLock.lock()
        var removed = Set<String>()
        deleteAudioCacheKey(dir, audioCacheVideoKey(videoId), &removed)
        deleteAudioCacheKey(dir, audioCacheQueryKey(title, artist), &removed)
        deleteAudioCacheKey(dir, audioCacheIsrcKey(isrc), &removed)
        deleteAudioCacheKey(dir, audioCacheCanonicalSongKey(title, artist), &removed)
        cacheLock.unlock()
    }

    private static func deleteAudioCacheArtifact(_ dir: URL, _ canonicalKey: String) {
        guard !canonicalKey.isEmpty else { return }
        let fm = FileManager.default
        if let target = audioCacheFile(dir, canonicalKey) { try? fm.removeItem(at: target) }
        try? fm.removeItem(at: dir.appendingPathComponent("\(canonicalKey).meta"))
        removeAliasesForCanonical(dir, canonicalKey)
    }

    private static func isAudioCacheCanonicalActive(_ canonicalKey: String) -> Bool {
        guard !canonicalKey.isEmpty else { return false }
        return activeAudioCacheDownloads.values.contains { $0.canonicalKey == canonicalKey }
    }

    private static func pruneAudioCacheDir(_ dir: URL) {
        let fm = FileManager.default
        cacheLock.lock()
        defer { cacheLock.unlock() }
        guard let urls = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey], options: []) else { return }
        var audioFiles: [(url: URL, key: String, size: Int64, date: Date)] = []
        var total: Int64 = 0
        for url in urls where url.pathExtension == "m4a" {
            let key = url.deletingPathExtension().lastPathComponent
            if !isCompleteAudioCacheFile(url) {
                if !isAudioCacheCanonicalActive(key) { deleteAudioCacheArtifact(dir, key) }
                continue
            }
            let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
            let size = Int64(values?.fileSize ?? 0)
            let date = values?.contentModificationDate ?? Date.distantPast
            total += size
            audioFiles.append((url, key, size, date))
        }
        guard total > maxAudioCacheBytes else { return }
        audioFiles.sort { $0.date < $1.date }
        for entry in audioFiles {
            if isAudioCacheCanonicalActive(entry.key) { continue }
            deleteAudioCacheArtifact(dir, entry.key)
            total -= entry.size
            if total <= (maxAudioCacheBytes * 80) / 100 { break }
        }
    }

    private static func writeAudioCacheTextAtomically(_ target: URL, _ text: String) {
        let fm = FileManager.default
        let tmp = target.deletingLastPathComponent()
            .appendingPathComponent("\(target.lastPathComponent).\(UUID().uuidString).tmp")
        guard let data = text.data(using: .utf8) else { return }
        do {
            try data.write(to: tmp, options: .atomic)
            if fm.fileExists(atPath: target.path) { try fm.removeItem(at: target) }
            try fm.moveItem(at: tmp, to: target)
        } catch {
            try? fm.removeItem(at: tmp)
        }
    }

    private static func writeAudioCacheMetadata(_ dir: URL, _ canonicalKey: String, _ keys: Set<String>,
                                                videoId: String, title: String, artist: String, isrc: String,
                                                expectedDurationMs: Double) {
        let metadata: [String: Any] = [
            "version": 1,
            "canonicalKey": canonicalKey,
            "videoId": videoId.trimmingCharacters(in: .whitespacesAndNewlines),
            "queryKey": queryCacheKey(title: title, artist: artist),
            "isrc": isrc.trimmingCharacters(in: .whitespacesAndNewlines),
            "title": title,
            "artist": artist,
            "expectedDurationMs": max(0, expectedDurationMs)
        ]
        if let data = try? JSONSerialization.data(withJSONObject: metadata),
           let text = String(data: data, encoding: .utf8) {
            writeAudioCacheTextAtomically(dir.appendingPathComponent("\(canonicalKey).meta"), text)
        }
        for key in keys where !key.isEmpty && key != canonicalKey {
            writeAudioCacheTextAtomically(dir.appendingPathComponent("\(key).alias"), canonicalKey)
        }
    }

    private static func claimAudioCacheDownload(_ canonicalKey: String, _ keys: Set<String>) -> AudioCacheDownload? {
        cacheLock.lock()
        defer { cacheLock.unlock() }
        for key in keys where activeAudioCacheDownloads[key] != nil { return nil }
        let state = AudioCacheDownload(canonicalKey: canonicalKey, keys: keys)
        for key in keys { activeAudioCacheDownloads[key] = state }
        return state
    }

    private static func releaseAudioCacheDownload(_ state: AudioCacheDownload) {
        cacheLock.lock()
        for key in state.keys where activeAudioCacheDownloads[key] === state {
            activeAudioCacheDownloads.removeValue(forKey: key)
        }
        cacheLock.unlock()
    }

    private static func cancelAudioCacheDownload(videoId: String, title: String, artist: String, isrc: String) {
        cacheLock.lock()
        var seen = Set<ObjectIdentifier>()
        var states = [AudioCacheDownload]()
        for key in audioCacheKeys(videoId: videoId, title: title, artist: artist, isrc: isrc) {
            if let state = activeAudioCacheDownloads[key], seen.insert(ObjectIdentifier(state)).inserted {
                states.append(state)
            }
        }
        cacheLock.unlock()
        for state in states {
            cacheLock.lock()
            state.cancelled = true
            let task = state.task
            cacheLock.unlock()
            task?.cancel()
        }
    }

    private static func isAudioCacheDownloadCancelled(_ state: AudioCacheDownload) -> Bool {
        cacheLock.lock()
        let cancelled = state.cancelled
        cacheLock.unlock()
        return cancelled
    }

    private static func downloadAudioCacheCandidate(remoteUrl: URL, rawTargetUrl: String, userAgent: String,
                                                    state: AudioCacheDownload, primaryKey: String, cacheKeys: Set<String>,
                                                    videoId: String, title: String, artist: String,
                                                    isrc: String, expectedDurationMs: Double,
                                                    completion: @escaping (Bool) -> Void) {
        if isAudioCacheDownloadCancelled(state) {
            completion(false)
            return
        }
        var urlClen: Int64 = 0
        if let regex = try? NSRegularExpression(pattern: "(?:[?&]|%26)clen(?:=|%3D)([0-9]+)"),
           let match = regex.firstMatch(in: rawTargetUrl, range: NSRange(rawTargetUrl.startIndex..., in: rawTargetUrl)),
           let r = Range(match.range(at: 1), in: rawTargetUrl),
           let parsed = Int64(rawTargetUrl[r]) {
            urlClen = parsed
        }
        var req = URLRequest(url: remoteUrl, timeoutInterval: 28.0)
        let ua = userAgent.isEmpty ? userAgentForStreamUrl(rawTargetUrl) : userAgent
        if !ua.isEmpty { req.setValue(ua, forHTTPHeaderField: "User-Agent") }
        if rawTargetUrl.contains("googlevideo.com") && !rawTargetUrl.contains("c=ANDROID") && !rawTargetUrl.contains("c=IOS") {
            req.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
            req.setValue("https://www.youtube.com/", forHTTPHeaderField: "Referer")
        }
        let task = URLSession.shared.downloadTask(with: req) { tempUrl, response, _ in
            var published = false
            defer { completion(published) }
            guard !isAudioCacheDownloadCancelled(state),
                  let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let tempUrl = tempUrl,
                  let dir = getAudioCacheDir() else { return }
            let fm = FileManager.default
            let expectedBytes = http.expectedContentLength > 0 ? http.expectedContentLength : urlClen
            guard let attrs = try? fm.attributesOfItem(atPath: tempUrl.path),
                  let size = attrs[.size] as? NSNumber else { return }
            let written = size.int64Value
            let completeEnough = written >= minUncappedAudioCacheBytes
                && written < 45 * 1024 * 1024
                && written != 983040
                && (expectedBytes <= 0 || written >= (expectedBytes * 98) / 100)
            guard completeEnough, !isAudioCacheDownloadCancelled(state) else { return }
            let targetUrl = dir.appendingPathComponent("\(primaryKey).m4a")
            cacheLock.lock()
            if !state.cancelled && !isCompleteAudioCacheFile(targetUrl) {
                if fm.fileExists(atPath: targetUrl.path) { try? fm.removeItem(at: targetUrl) }
                // URLSession's temporary file and this same-directory move ensure no partial
                // file is visible under the final .m4a name. The lock serializes
                // cancellation with the publication decision.
                do {
                    try fm.moveItem(at: tempUrl, to: targetUrl)
                    published = true
                } catch {
                    try? fm.removeItem(at: targetUrl)
                }
            }
            cacheLock.unlock()
            if published {
                writeAudioCacheMetadata(dir, primaryKey, cacheKeys, videoId: videoId, title: title, artist: artist, isrc: isrc, expectedDurationMs: expectedDurationMs)
                pruneAudioCacheDir(dir)
            }
        }
        cacheLock.lock()
        state.task = task
        let cancelledBeforeResume = state.cancelled
        cacheLock.unlock()
        if cancelledBeforeResume {
            task.cancel()
            completion(false)
            return
        }
        task.resume()
    }

    private static func cacheStreamToDiskAsync(streamUrl: URL, rawUrl: String, userAgent: String,
                                               videoId: String, title: String, artist: String,
                                               isrc: String = "", expectedDurationMs: Double = 0) {
        // Never attempt to cache infinite live radio streams or playlist manifests.
        // Decode proxy query URLs first so /api/stream?url=...radio... is covered too.
        let decodedRawUrl = rawUrl.removingPercentEncoding ?? rawUrl
        let lowerRawUrl = decodedRawUrl.lowercased()
        if lowerRawUrl.contains("/radio/") || lowerRawUrl.contains(":8000/") || lowerRawUrl.contains(":8080/")
            || lowerRawUrl.contains(".pls") || lowerRawUrl.contains(".m3u") {
            return
        }
        if getCachedAudioFile(videoId: videoId, title: title, artist: artist, isrc: isrc) != nil { return }
        let primaryKey = canonicalAudioCacheKey(videoId: videoId, title: title, artist: artist, isrc: isrc)
        let cacheKeys = audioCacheKeys(videoId: videoId, title: title, artist: artist, isrc: isrc)
        guard !primaryKey.isEmpty, !cacheKeys.isEmpty,
              let state = claimAudioCacheDownload(primaryKey, cacheKeys) else { return }

        // Never open a second competing HTTP download connection to googlevideo.com while
        // AVPlayer is actively streaming that single-session token (prevents ~1-minute stream cutoffs).
        // Instead, fetch a non-competing audio copy through Cloudflare edge or an independent source.
        let isGoogleStream = rawUrl.contains("googlevideo.com") || lowerRawUrl.contains("googlevideo.com")
            || rawUrl.contains("c=IOS") || rawUrl.contains("c=ANDROID&")
        if isGoogleStream {
            var comps = URLComponents(string: "\(cloudflareBackendBase)/api/download")
            var items: [URLQueryItem] = [URLQueryItem(name: "allowPreview", value: "0")]
            let vid = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanIsrc = isrc.trimmingCharacters(in: .whitespacesAndNewlines)
            if !vid.isEmpty { items.append(URLQueryItem(name: "v", value: vid)) }
            if !cleanTitle.isEmpty { items.append(URLQueryItem(name: "title", value: cleanTitle)) }
            if !cleanArtist.isEmpty { items.append(URLQueryItem(name: "artist", value: cleanArtist)) }
            if !cleanIsrc.isEmpty { items.append(URLQueryItem(name: "isrc", value: cleanIsrc)) }
            comps?.queryItems = items
            guard let edgeUrl = comps?.url else {
                releaseAudioCacheDownload(state)
                return
            }
            downloadAudioCacheCandidate(
                remoteUrl: edgeUrl,
                rawTargetUrl: edgeUrl.absoluteString,
                userAgent: defaultUA,
                state: state,
                primaryKey: primaryKey,
                cacheKeys: cacheKeys,
                videoId: videoId,
                title: title,
                artist: artist,
                isrc: isrc,
                expectedDurationMs: expectedDurationMs
            ) { published in
                if published || isAudioCacheDownloadCancelled(state) {
                    releaseAudioCacheDownload(state)
                    return
                }
                DispatchQueue.global(qos: .utility).async {
                    guard !isAudioCacheDownloadCancelled(state),
                          let alt = resolveStreamForDownload(videoId: vid, candidates: "", title: cleanTitle, artist: cleanArtist, expectedDurationMs: expectedDurationMs, isrc: cleanIsrc),
                          !alt.url.isEmpty,
                          alt.url != rawUrl,
                          !alt.url.lowercased().contains("googlevideo.com"),
                          let altUrl = URL(string: alt.url) else {
                        releaseAudioCacheDownload(state)
                        return
                    }
                    downloadAudioCacheCandidate(
                        remoteUrl: altUrl,
                        rawTargetUrl: alt.url,
                        userAgent: alt.userAgent,
                        state: state,
                        primaryKey: primaryKey,
                        cacheKeys: cacheKeys,
                        videoId: videoId,
                        title: title,
                        artist: artist,
                        isrc: isrc,
                        expectedDurationMs: expectedDurationMs
                    ) { _ in
                        releaseAudioCacheDownload(state)
                    }
                }
            }
            return
        }

        downloadAudioCacheCandidate(
            remoteUrl: streamUrl,
            rawTargetUrl: rawUrl,
            userAgent: userAgent,
            state: state,
            primaryKey: primaryKey,
            cacheKeys: cacheKeys,
            videoId: videoId,
            title: title,
            artist: artist,
            isrc: isrc,
            expectedDurationMs: expectedDurationMs
        ) { _ in
            releaseAudioCacheDownload(state)
        }
    }

    public static func invalidateResolvedCache(_ videoId: String) {
        let key = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return }
        cacheLock.lock()
        resolvedCache.removeValue(forKey: key)
        cacheLock.unlock()
    }

    public static func invalidateResolvedCacheForTrack(videoId: String, title: String, artist: String, failedUrl: String) {
        let vid = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        let qKey = queryCacheKey(title: title, artist: artist)
        cacheLock.lock()
        if !vid.isEmpty {
            resolvedCache.removeValue(forKey: vid)
        }
        if !qKey.isEmpty {
            resolvedCache.removeValue(forKey: qKey)
        }
        if !failedUrl.isEmpty {
            let matchingKeys = resolvedCache.compactMap { (k, v) in v.stream.url == failedUrl ? k : nil }
            for k in matchingKeys {
                resolvedCache.removeValue(forKey: k)
            }
        }
        cacheLock.unlock()
    }

    private static func isStreamUrlNearExpiry(_ url: String) -> Bool {
        let low = url.lowercased()
        if !low.contains("googlevideo.com") && !low.contains("expire=") { return false }
        if let regex = try? NSRegularExpression(pattern: "(?:[?&]|%26)expire(?:=|%3D)([0-9]+)"),
           let match = regex.firstMatch(in: url, range: NSRange(url.startIndex..., in: url)),
           let r = Range(match.range(at: 1), in: url),
           let urlExpireSec = Double(url[r]) {
            return urlExpireSec > 0 && (urlExpireSec * 1000.0) <= (Date().timeIntervalSince1970 * 1000.0 + 30000.0)
        }
        return false
    }

    private static func getCachedStream(_ videoId: String) -> ResolvedStream? {
        let key = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return nil }
        cacheLock.lock()
        defer { cacheLock.unlock() }
        guard let hit = resolvedCache[key] else { return nil }
        if hit.expiresAt <= Date() || isStreamUrlNearExpiry(hit.stream.url) {
            resolvedCache.removeValue(forKey: key)
            return nil
        }
        return hit.stream
    }

    private static func putCachedStream(_ videoId: String, _ stream: ResolvedStream) {
        let key = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty, !stream.url.isEmpty else { return }
        cacheLock.lock()
        if resolvedCache.count > 200 {
            resolvedCache.removeAll()
        }
        resolvedCache[key] = CachedStream(stream: stream, expiresAt: Date().addingTimeInterval(cacheTTL))
        cacheLock.unlock()
    }

    private static func queryCacheKey(title: String, artist: String) -> String {
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if t.isEmpty { return "" }
        let a = artist.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return "q:\(t)|\(a)"
    }

    fileprivate struct HeadBufferEntry {
        let data: Data
        let totalLength: Int64
        let contentType: String
        let expiresAt: Date
    }

    private static let headPrebufferBytes = 512 * 1024
    private static let headPrebufferTTL: TimeInterval = 10 * 60
    private static let headPrebufferMaxEntries = 10
    private static let headCacheLock = NSLock()
    private static var headPrebufferCache: [String: HeadBufferEntry] = [:]
    private static var headPrebufferOrder: [String] = []
    private static var headPrefetchInFlight = Set<String>()

    fileprivate static func getHeadBufferEntry(for url: String) -> HeadBufferEntry? {
        guard !url.isEmpty else { return nil }
        headCacheLock.lock()
        defer { headCacheLock.unlock() }
        guard let entry = headPrebufferCache[url] else { return nil }
        if entry.expiresAt <= Date() {
            headPrebufferCache.removeValue(forKey: url)
            headPrebufferOrder.removeAll { $0 == url }
            return nil
        }
        return entry
    }

    private static func hasHeadBufferEntry(for url: String) -> Bool {
        return getHeadBufferEntry(for: url) != nil
    }

    private static func prefetchHeadBytes(url rawUrl: String, userAgent: String) {
        let lower = rawUrl.lowercased()
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else { return }
        if lower.contains("/radio/") || lower.contains(":8000/") || lower.contains(":8080/")
            || lower.contains(".pls") || lower.contains(".m3u") {
            return
        }
        if let active = sharedInstance, active.activeStreamingUrl == rawUrl {
            return
        }
        if getHeadBufferEntry(for: rawUrl) != nil {
            return
        }
        headCacheLock.lock()
        if headPrefetchInFlight.contains(rawUrl) {
            headCacheLock.unlock()
            return
        }
        headPrefetchInFlight.insert(rawUrl)
        headCacheLock.unlock()

        guard let targetUrl = URL(string: rawUrl) else {
            headCacheLock.lock()
            headPrefetchInFlight.remove(rawUrl)
            headCacheLock.unlock()
            return
        }
        let ua = userAgent.isEmpty ? userAgentForStreamUrl(rawUrl) : userAgent
        var req = URLRequest(url: targetUrl, timeoutInterval: 5.5)
        req.setValue(ua, forHTTPHeaderField: "User-Agent")
        req.setValue("bytes=0-\(headPrebufferBytes - 1)", forHTTPHeaderField: "Range")
        if rawUrl.contains("googlevideo.com") && !rawUrl.contains("c=ANDROID") && !rawUrl.contains("c=IOS") {
            req.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
            req.setValue("https://www.youtube.com/", forHTTPHeaderField: "Referer")
        }
        URLSession.shared.dataTask(with: req) { data, response, _ in
            defer {
                headCacheLock.lock()
                headPrefetchInFlight.remove(rawUrl)
                headCacheLock.unlock()
            }
            guard let http = response as? HTTPURLResponse, (http.statusCode == 200 || http.statusCode == 206),
                  let data = data, !data.isEmpty else { return }
            let trimmed = data.count > headPrebufferBytes ? data.prefix(headPrebufferBytes) : data
            var totalLen: Int64 = -1
            if let cr = http.value(forHTTPHeaderField: "Content-Range"), let slash = cr.lastIndex(of: "/") {
                let tail = String(cr[cr.index(after: slash)...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if let parsed = Int64(tail) { totalLen = parsed }
            }
            if totalLen <= 0 && http.statusCode == 200 {
                totalLen = http.expectedContentLength
            }
            let mime = http.value(forHTTPHeaderField: "Content-Type") ?? "audio/mp4"
            let entry = HeadBufferEntry(
                data: Data(trimmed),
                totalLength: totalLen,
                contentType: mime,
                expiresAt: Date().addingTimeInterval(headPrebufferTTL)
            )
            headCacheLock.lock()
            headPrebufferCache[rawUrl] = entry
            headPrebufferOrder.removeAll { $0 == rawUrl }
            headPrebufferOrder.append(rawUrl)
            while headPrebufferOrder.count > headPrebufferMaxEntries {
                let oldest = headPrebufferOrder.removeFirst()
                headPrebufferCache.removeValue(forKey: oldest)
            }
            headCacheLock.unlock()
        }.resume()
    }

    public static func preloadStream(videoId: String, candidates: String, title: String, artist: String, isrc: String = "") {
        let vid = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        if vid.isEmpty && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return }
        if !vid.isEmpty, let existing = getCachedStream(vid) {
            prefetchHeadBytes(url: existing.url, userAgent: existing.userAgent)
            DispatchQueue.main.async {
                sharedInstance?.syncAVQueueNextItem()
            }
            return
        }
        let qKey = queryCacheKey(title: title, artist: artist)
        if !qKey.isEmpty, let existing = getCachedStream(qKey) {
            prefetchHeadBytes(url: existing.url, userAgent: existing.userAgent)
            DispatchQueue.main.async {
                sharedInstance?.syncAVQueueNextItem()
            }
            return
        }
        DispatchQueue.global(qos: .utility).async {
            if let rs = resolveStreamForDownload(videoId: vid, candidates: candidates, title: title, artist: artist, isrc: isrc) {
                prefetchHeadBytes(url: rs.url, userAgent: rs.userAgent)
                DispatchQueue.main.async {
                    sharedInstance?.syncAVQueueNextItem()
                }
            }
        }
    }

    public static func resolveStreamFast(videoId: String, candidates: String) -> ResolvedStream? {
        return resolveStreamForDownload(videoId: videoId, candidates: candidates, title: "", artist: "")
    }

    public static func resolveStreamForDownload(videoId: String, candidates: String, title: String, artist: String, expectedDurationMs: Double = 0, excludedVids: Set<String> = [], isrc: String = "") -> ResolvedStream? {
        let primary = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        let qKey = queryCacheKey(title: title, artist: artist)
        let hasExclusions = !excludedVids.isEmpty
        if !primary.isEmpty && (!hasExclusions || !excludedVids.contains(primary)), let hit = getCachedStream(primary), isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expectedDurationMs) {
            return hit
        }
        if !qKey.isEmpty && !hasExclusions, let hit = getCachedStream(qKey), isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expectedDurationMs) {
            return hit
        }
        var vids: [String] = []
        if !primary.isEmpty && (!hasExclusions || !excludedVids.contains(primary)) { vids.append(primary) }
        for part in candidates.components(separatedBy: ",") {
            let c = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if !c.isEmpty && !vids.contains(c) && (!hasExclusions || !excludedVids.contains(c)) { vids.append(c) }
        }
        for vid in vids {
            if let hit = getCachedStream(vid), isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expectedDurationMs) {
                if !primary.isEmpty { putCachedStream(primary, hit) }
                if !qKey.isEmpty { putCachedStream(qKey, hit) }
                return hit
            }
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanIsrc = isrc.trimmingCharacters(in: .whitespacesAndNewlines)

        // Parallelize Cloudflare edge stream probing immediately alongside candidate probing
        var earlyCfHit: ResolvedStream?
        let cfSem = DispatchSemaphore(value: 0)
        let earlyCfVid = vids.first ?? primary
        let earlyCands = !candidates.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? candidates
            : Array(vids.prefix(6)).joined(separator: ",")
        DispatchQueue.global(qos: .userInitiated).async {
            earlyCfHit = probeCloudflareBackend(videoId: earlyCfVid, candidates: earlyCands, title: cleanTitle, artist: cleanArtist, expectedDurationMs: expectedDurationMs, isrc: cleanIsrc)
            cfSem.signal()
        }

        var searchedVids: [String] = []
        let searchSem = DispatchSemaphore(value: 0)
        let startConcurrentSearch = !cleanTitle.isEmpty
        if startConcurrentSearch {
            let q = "\(cleanTitle) \(cleanArtist)".trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.global(qos: .userInitiated).async {
                searchedVids = searchInnertubeVideoIds(q)
                searchSem.signal()
            }
        }
        if !vids.isEmpty {
            if let rs = probeMultipleVideosParallel(Array(vids.prefix(5)), expectedDurationMs: expectedDurationMs, expectedTitle: cleanTitle, expectedArtist: cleanArtist) {
                if !primary.isEmpty { putCachedStream(primary, rs) }
                if !qKey.isEmpty { putCachedStream(qKey, rs) }
                return rs
            }
        }
        // Check if parallel Cloudflare probe finished before waiting on long search
        if cfSem.wait(timeout: .now() + 0.16) == .success, let cfHit = earlyCfHit {
            if !earlyCfVid.isEmpty { putCachedStream(earlyCfVid, cfHit) }
            if !primary.isEmpty { putCachedStream(primary, cfHit) }
            if !qKey.isEmpty { putCachedStream(qKey, cfHit) }
            return cfHit
        }
        if !cleanTitle.isEmpty {
            if startConcurrentSearch {
                _ = searchSem.wait(timeout: .now() + 2.5)
            }
            if searchedVids.isEmpty {
                let q = "\(cleanTitle) \(cleanArtist)".trimmingCharacters(in: .whitespacesAndNewlines)
                searchedVids = searchInnertubeVideoIds(q)
            }
            if let cfReady = earlyCfHit {
                if !earlyCfVid.isEmpty { putCachedStream(earlyCfVid, cfReady) }
                if !primary.isEmpty { putCachedStream(primary, cfReady) }
                if !qKey.isEmpty { putCachedStream(qKey, cfReady) }
                return cfReady
            }
            let freshSearch = searchedVids.filter { !$0.isEmpty && !vids.contains($0) && (!hasExclusions || !excludedVids.contains($0)) }
            for sv in freshSearch where !vids.contains(sv) { vids.append(sv) }
            if !freshSearch.isEmpty, let rs = probeMultipleVideosParallel(Array(freshSearch.prefix(8)), expectedDurationMs: expectedDurationMs, expectedTitle: cleanTitle, expectedArtist: cleanArtist) {
                if !primary.isEmpty { putCachedStream(primary, rs) }
                if !qKey.isEmpty { putCachedStream(qKey, rs) }
                return rs
            }
        }
        if earlyCfHit == nil {
            _ = cfSem.wait(timeout: .now() + 0.9)
        }
        if let cfReady = earlyCfHit {
            if !earlyCfVid.isEmpty { putCachedStream(earlyCfVid, cfReady) }
            if !primary.isEmpty { putCachedStream(primary, cfReady) }
            if !qKey.isEmpty { putCachedStream(qKey, cfReady) }
            return cfReady
        }
        let cfVid = vids.first ?? primary
        let effectiveCands = !candidates.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? candidates
            : Array(vids.prefix(6)).joined(separator: ",")
        if let cfHit = probeCloudflareBackend(videoId: cfVid, candidates: effectiveCands, title: cleanTitle, artist: cleanArtist, expectedDurationMs: expectedDurationMs, isrc: cleanIsrc) {
            if !cfVid.isEmpty { putCachedStream(cfVid, cfHit) }
            if !primary.isEmpty { putCachedStream(primary, cfHit) }
            if !qKey.isEmpty { putCachedStream(qKey, cfHit) }
            return cfHit
        }
        for vid in vids.prefix(3) {
            if let rs = probePipedForVideo(vid, expectedDurationMs: expectedDurationMs, expectedTitle: cleanTitle, expectedArtist: cleanArtist) {
                putCachedStream(vid, rs)
                if !primary.isEmpty { putCachedStream(primary, rs) }
                if !qKey.isEmpty { putCachedStream(qKey, rs) }
                return rs
            }
        }
        return nil
    }

    private static func probeMultipleVideosParallel(_ videoIds: [String], expectedDurationMs: Double = 0, expectedTitle: String = "", expectedArtist: String = "") -> ResolvedStream? {
        guard !videoIds.isEmpty else { return nil }
        if videoIds.count == 1 {
            let vid = videoIds[0]
            if let hit = getCachedStream(vid), isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expectedDurationMs) { return hit }
            if let rs = probeInnertubeForVideo(vid, expectedDurationMs: expectedDurationMs, expectedTitle: expectedTitle, expectedArtist: expectedArtist) {
                putCachedStream(vid, rs)
                return rs
            }
            return nil
        }
        let lock = NSLock()
        var winner: ResolvedStream?
        let sem = DispatchSemaphore(value: 0)
        var remaining = videoIds.count
        for vid in videoIds {
            DispatchQueue.global(qos: .userInitiated).async {
                var found: ResolvedStream? = nil
                if let cached = getCachedStream(vid), isDurationAcceptable(gotDurationMs: cached.durationMs, expectedDurationMs: expectedDurationMs) {
                    found = cached
                } else if let r = probeInnertubeForVideo(vid, expectedDurationMs: expectedDurationMs, expectedTitle: expectedTitle, expectedArtist: expectedArtist) {
                    putCachedStream(vid, r)
                    found = r
                }
                lock.lock()
                if let f = found, winner == nil {
                    winner = f
                    lock.unlock()
                    sem.signal()
                    return
                }
                remaining -= 1
                let done = (remaining <= 0 && winner == nil)
                lock.unlock()
                if done { sem.signal() }
            }
        }
        _ = sem.wait(timeout: .now() + 2.8)
        lock.lock()
        let res = winner
        lock.unlock()
        return res
    }

    private static func probeInnertubeForVideo(_ videoId: String, expectedDurationMs: Double = 0, expectedTitle: String = "", expectedArtist: String = "") -> ResolvedStream? {
        guard !videoId.isEmpty, let endpoint = URL(string: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false") else { return nil }
        let primaryProfiles: [(id: String, ver: String, ua: String, body: String)] = [
            (
                "28",
                "1.61.48",
                "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
                "{\"context\":{\"client\":{\"clientName\":\"ANDROID_VR\",\"clientVersion\":\"1.61.48\",\"androidSdkVersion\":32,\"osName\":\"Android\",\"osVersion\":\"12L\",\"deviceMake\":\"Oculus\",\"deviceModel\":\"Quest 3\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            ),
            (
                "28",
                "1.60.19",
                "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
                "{\"context\":{\"client\":{\"clientName\":\"ANDROID_VR\",\"clientVersion\":\"1.60.19\",\"androidSdkVersion\":32,\"osName\":\"Android\",\"osVersion\":\"12L\",\"deviceMake\":\"Oculus\",\"deviceModel\":\"Quest 3\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            ),
            (
                "30",
                "1.9",
                "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip",
                "{\"context\":{\"client\":{\"clientName\":\"ANDROID_TESTSUITE\",\"clientVersion\":\"1.9\",\"androidSdkVersion\":30,\"osName\":\"Android\",\"osVersion\":\"11\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            )
        ]
        if let hit = probeInnertubeBatch(videoId: videoId, profiles: primaryProfiles, endpoint: endpoint, expectedDurationMs: expectedDurationMs, expectedTitle: expectedTitle, expectedArtist: expectedArtist) {
            return hit
        }
        return nil
    }

    private static func probeInnertubeBatch(videoId: String, profiles: [(id: String, ver: String, ua: String, body: String)], endpoint: URL, expectedDurationMs: Double = 0, expectedTitle: String = "", expectedArtist: String = "") -> ResolvedStream? {
        let lock = NSLock()
        var winner: ResolvedStream?
        let doneSem = DispatchSemaphore(value: 0)
        var remaining = profiles.count

        for prof in profiles {
            var req = URLRequest(url: endpoint, timeoutInterval: 3.2)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(prof.id, forHTTPHeaderField: "X-YouTube-Client-Name")
            req.setValue(prof.ver, forHTTPHeaderField: "X-YouTube-Client-Version")
            req.setValue(prof.ua, forHTTPHeaderField: "User-Agent")
            req.httpBody = prof.body.data(using: .utf8)

            URLSession.shared.dataTask(with: req) { data, response, _ in
                var found: ResolvedStream?
                if let http = response as? HTTPURLResponse, http.statusCode == 200,
                   let data = data,
                   let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                    let playability = root["playabilityStatus"] as? [String: Any]
                    let status = (playability?["status"] as? String) ?? "OK"
                    if status == "OK", let streaming = root["streamingData"] as? [String: Any] {
                        let adaptive = (streaming["adaptiveFormats"] as? [[String: Any]]) ?? []
                        let formats = (streaming["formats"] as? [[String: Any]]) ?? []
                        var bestM4aUrl = ""
                        var bestM4aBr = -1
                        for fmt in (adaptive + formats) {
                            guard let u = fmt["url"] as? String, !u.isEmpty,
                                  let mime = (fmt["mimeType"] as? String)?.lowercased(),
                                  mime.hasPrefix("audio/") else { continue }
                            // iOS AVPlayer + AVAssetReader require MP4/M4A/AAC/MP3 (WebM/Opus is not supported by AVFoundation)
                            if mime.contains("mp4") || mime.contains("m4a") || mime.contains("aac") || mime.contains("mpeg") || mime.contains("mp3") {
                                let br = (fmt["bitrate"] as? Int) ?? 0
                                if br > bestM4aBr {
                                    bestM4aBr = br
                                    bestM4aUrl = u
                                }
                            }
                        }
                        if !bestM4aUrl.isEmpty {
                            var durMs: Double = 0
                            var vidTitle = ""
                            var vidAuthor = ""
                            var vidShortDesc = ""
                            if let vd = root["videoDetails"] as? [String: Any] {
                                vidTitle = (vd["title"] as? String) ?? ""
                                vidAuthor = (vd["author"] as? String) ?? ""
                                vidShortDesc = (vd["shortDescription"] as? String) ?? ""
                                if let lenStr = vd["lengthSeconds"] as? String,
                                   let sec = Double(lenStr), sec > 0 {
                                    durMs = sec * 1000.0
                                }
                            }
                            if durMs <= 0 {
                                durMs = extractDurationMsFromUrl(bestM4aUrl)
                            }
                            if isDurationAcceptable(gotDurationMs: durMs, expectedDurationMs: expectedDurationMs)
                                && isVideoMetadataAcceptable(gotTitle: vidTitle, gotAuthor: vidAuthor, gotShortDesc: vidShortDesc, expectedTitle: expectedTitle, expectedArtist: expectedArtist) {
                                found = ResolvedStream(url: bestM4aUrl, userAgent: prof.ua, durationMs: durMs, mimeType: "audio/mp4", videoId: videoId)
                            }
                        }
                    }
                }
                lock.lock()
                if let f = found, winner == nil {
                    winner = f
                    lock.unlock()
                    doneSem.signal()
                    return
                }
                remaining -= 1
                let allDone = (remaining <= 0 && winner == nil)
                lock.unlock()
                if allDone {
                    doneSem.signal()
                }
            }.resume()
        }

        _ = doneSem.wait(timeout: .now() + 3.5)
        lock.lock()
        let result = winner
        lock.unlock()
        return result
    }

    private static func searchInnertubeVideoIds(_ query: String) -> [String] {
        let cleanQ = query.replacingOccurrences(of: "\\bofficial\\s+audio\\b", with: "", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let effCleanQ = cleanQ.isEmpty ? query.trimmingCharacters(in: .whitespacesAndNewlines) : cleanQ
        let safeCleanQ = effCleanQ.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        let safeRawQ = "\(effCleanQ) official audio".replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        var out: [String] = []

        // 1. Primary: run YouTube WEB searches ("<cleanQ> official audio" + "<cleanQ> lyrics") concurrently
        let qTokens = effCleanQ
            .folding(options: .diacriticInsensitive, locale: Locale(identifier: "en_US_POSIX"))
            .lowercased()
            .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
            .components(separatedBy: .whitespaces)
            .filter { !$0.isEmpty && !["the", "and", "for", "with", "from", "official", "audio", "lyric", "lyrics"].contains($0) }
        let safeLyricQ = "\(effCleanQ) lyrics".replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        let webQueries = (safeRawQ == safeCleanQ) ? [safeRawQ, safeLyricQ] : [safeRawQ, safeLyricQ, safeCleanQ]
        let webGroup = DispatchGroup()
        let webLock = NSLock()
        var webBuckets: [Int: [String]] = [:]
        for (qIdx, webQuery) in webQueries.enumerated() {
            guard let url = URL(string: "https://www.youtube.com/youtubei/v1/search?prettyPrint=false") else { continue }
            var req = URLRequest(url: url, timeoutInterval: 2.2)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
            req.setValue("https://www.youtube.com/", forHTTPHeaderField: "Referer")
            req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
            let payload = "{\"context\":{\"client\":{\"clientName\":\"WEB\",\"clientVersion\":\"2.20240815.00.00\",\"hl\":\"en\",\"gl\":\"US\"}},\"query\":\"\(webQuery)\"}"
            req.httpBody = payload.data(using: .utf8)

            webGroup.enter()
            URLSession.shared.dataTask(with: req) { data, response, _ in
                defer { webGroup.leave() }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let data = data, let text = String(data: data, encoding: .utf8),
                      let vrRegex = try? NSRegularExpression(pattern: "\"videoRenderer\"\\s*:\\s*\\{\\s*\"videoId\"\\s*:\\s*\"([A-Za-z0-9_-]{11})\"") else { return }
                let nsText = text as NSString
                let matches = vrRegex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
                var scoredHigh: [String] = []
                var scoredLow: [String] = []
                for m in matches {
                    let vid = nsText.substring(with: m.range(at: 1))
                    if scoredHigh.contains(vid) || scoredLow.contains(vid) { continue }
                    let startLoc = m.range.location + m.range.length
                    let snipLen = min(700, max(0, nsText.length - startLoc))
                    let snippet = nsText.substring(with: NSRange(location: startLoc, length: snipLen))
                        .lowercased()
                        .replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                    let snipWords = Set(snippet.components(separatedBy: .whitespaces).filter { !$0.isEmpty })
                    var hits = 0
                    for qt in qTokens where snipWords.contains(qt) {
                        hits += 1
                    }
                    if qTokens.isEmpty || hits >= min(2, qTokens.count) {
                        scoredHigh.append(vid)
                    } else {
                        scoredLow.append(vid)
                    }
                    if scoredHigh.count + scoredLow.count >= 10 { break }
                }
                var chunk = Array((scoredHigh + scoredLow).prefix(6))
                if chunk.isEmpty, let anyRegex = try? NSRegularExpression(pattern: "\"videoId\"\\s*:\\s*\"([A-Za-z0-9_-]{11})\"") {
                    let anyMatches = anyRegex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
                    for m in anyMatches {
                        let vid = nsText.substring(with: m.range(at: 1))
                        if !chunk.contains(vid) {
                            chunk.append(vid)
                            if chunk.count >= 4 { break }
                        }
                    }
                }
                webLock.lock()
                webBuckets[qIdx] = chunk
                webLock.unlock()
            }.resume()
        }
        _ = webGroup.wait(timeout: .now() + 2.4)
        for qIdx in 0..<webQueries.count {
            if let chunk = webBuckets[qIdx] {
                for vid in chunk where !out.contains(vid) && out.count < 8 {
                    out.append(vid)
                }
            }
        }
        if out.count >= 4 { return out }

        // 2. Secondary: YouTube Music WEB_REMIX Songs-shelf search
        if let musicUrl = URL(string: "https://music.youtube.com/youtubei/v1/search?prettyPrint=false") {
            var req = URLRequest(url: musicUrl, timeoutInterval: 2.6)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("https://music.youtube.com", forHTTPHeaderField: "Origin")
            req.setValue("https://music.youtube.com/", forHTTPHeaderField: "Referer")
            req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
            let payload = "{\"context\":{\"client\":{\"clientName\":\"WEB_REMIX\",\"clientVersion\":\"1.20240814.01.00\",\"hl\":\"en\",\"gl\":\"US\"}},\"query\":\"\(safeCleanQ)\",\"params\":\"EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D\"}"
            req.httpBody = payload.data(using: .utf8)

            let sem = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: req) { data, response, _ in
                defer { sem.signal() }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let data = data, let text = String(data: data, encoding: .utf8),
                      let regex = try? NSRegularExpression(pattern: "\"videoId\"\\s*:\\s*\"([A-Za-z0-9_-]{11})\"") else { return }
                let matches = regex.matches(in: text, range: NSRange(text.startIndex..., in: text))
                for m in matches {
                    if let r = Range(m.range(at: 1), in: text) {
                        let vid = String(text[r])
                        if !out.contains(vid) {
                            out.append(vid)
                            if out.count >= 6 { break }
                        }
                    }
                }
            }.resume()
            _ = sem.wait(timeout: .now() + 2.8)
        }
        return out
    }

    private static let cloudflareBackendBase = "https://muchi.twiarimascord.workers.dev"

    private static func probeCloudflareBackend(videoId: String, candidates: String, title: String, artist: String, expectedDurationMs: Double = 0, isrc: String = "") -> ResolvedStream? {
        let vid = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanIsrc = isrc.trimmingCharacters(in: .whitespacesAndNewlines)
        if vid.isEmpty && cleanTitle.isEmpty && cleanIsrc.isEmpty { return nil }
        var comps = URLComponents(string: "\(cloudflareBackendBase)/api/yt/stream")
        var items: [URLQueryItem] = [URLQueryItem(name: "allowPreview", value: "0")]
        if !vid.isEmpty { items.append(URLQueryItem(name: "v", value: vid)) }
        if !cleanTitle.isEmpty { items.append(URLQueryItem(name: "title", value: cleanTitle)) }
        if !cleanArtist.isEmpty { items.append(URLQueryItem(name: "artist", value: cleanArtist)) }
        if !cleanIsrc.isEmpty { items.append(URLQueryItem(name: "isrc", value: cleanIsrc)) }
        let cands = candidates.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cands.isEmpty { items.append(URLQueryItem(name: "candidates", value: cands)) }
        comps?.queryItems = items
        guard let url = comps?.url else { return nil }
        var req = URLRequest(url: url, timeoutInterval: 5.0)
        req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
        var found: ResolvedStream?
        let sem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { data, response, _ in
            defer { sem.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
            if (root["isPreview"] as? Bool) == true { return }
            let srcProvider = ((root["source"] as? String) ?? "").lowercased()
            if srcProvider == "audius" || srcProvider == "soundcloud" { return }
            guard let rawUrl = (root["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !rawUrl.isEmpty else { return }
            let fullUrl = rawUrl.hasPrefix("/") ? "\(cloudflareBackendBase)\(rawUrl)" : rawUrl
            let decodedFull = fullUrl.removingPercentEncoding ?? fullUrl
            let lowDecoded = decodedFull.lowercased()
            if lowDecoded.contains("sndcdn.com") || lowDecoded.contains("audius.co") || lowDecoded.contains("open-audio-validator") {
                return
            }
            if decodedFull.contains("googlevideo.com") && (decodedFull.contains("c=IOS&") || decodedFull.contains("c=ANDROID&")) {
                return
            }
            let durSec = (root["duration"] as? Double) ?? Double((root["duration"] as? Int) ?? 0)
            var durMs = durSec > 0 ? durSec * 1000.0 : 0
            if durMs <= 0 {
                durMs = extractDurationMsFromUrl(fullUrl)
            }
            guard isDurationAcceptable(gotDurationMs: durMs, expectedDurationMs: expectedDurationMs) else { return }
            let mime = (root["mimeType"] as? String) ?? "audio/mp4"
            let resolvedVid = (root["videoId"] as? String) ?? vid
            found = ResolvedStream(url: fullUrl, userAgent: userAgentForStreamUrl(fullUrl), durationMs: durMs, mimeType: mime, videoId: resolvedVid)
        }.resume()
        _ = sem.wait(timeout: .now() + 5.2)
        return found
    }

    private static func probePipedForVideo(_ videoId: String, expectedDurationMs: Double = 0, expectedTitle: String = "", expectedArtist: String = "") -> ResolvedStream? {
        let hosts = [
            "https://api.piped.private.coffee",
            "https://pipedapi.kavin.rocks",
            "https://pipedapi.adminforge.de"
        ]
        for h in hosts {
            guard let url = URL(string: "\(h)/streams/\(videoId)") else { continue }
            var req = URLRequest(url: url, timeoutInterval: 4.0)
            req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
            var found: ResolvedStream?
            let sem = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: req) { data, response, _ in
                defer { sem.signal() }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let data = data,
                      let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                      let streams = root["audioStreams"] as? [[String: Any]] else { return }
                let pipedTitle = (root["title"] as? String) ?? ""
                let pipedUploader = (root["uploader"] as? String) ?? ""
                guard isVideoMetadataAcceptable(gotTitle: pipedTitle, gotAuthor: pipedUploader, gotShortDesc: "", expectedTitle: expectedTitle, expectedArtist: expectedArtist) else { return }
                var bestUrl = ""
                var bestBr = -1
                for s in streams {
                    guard let u = s["url"] as? String, !u.isEmpty else { continue }
                    let mime = ((s["mimeType"] as? String) ?? "").lowercased()
                    let fmt = ((s["format"] as? String) ?? "").lowercased()
                    if mime.contains("mp4") || mime.contains("m4a") || mime.contains("aac") || fmt.contains("m4a") || mime.contains("mpeg") {
                        let br = (s["bitrate"] as? Int) ?? 0
                        if br > bestBr {
                            bestBr = br
                            bestUrl = u
                        }
                    }
                }
                if !bestUrl.isEmpty {
                    let durSec = (root["duration"] as? Double) ?? 0
                    let durMs = durSec * 1000.0
                    if isDurationAcceptable(gotDurationMs: durMs, expectedDurationMs: expectedDurationMs) {
                        found = ResolvedStream(url: bestUrl, userAgent: defaultUA, durationMs: durMs, mimeType: "audio/mp4", videoId: videoId)
                    }
                }
            }.resume()
            _ = sem.wait(timeout: .now() + 4.2)
            if let f = found { return f }
        }
        return nil
    }

    private static func probeAudiusForTitle(title: String, artist: String) -> ResolvedStream? {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else { return nil }
        var coreTitle = cleanTitle.replacingOccurrences(
            of: "\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|from\\b|official|video|audio|lyric|remaster|version)[^)\\]]*[)\\]]",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        coreTitle = coreTitle.replacingOccurrences(
            of: "\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        if coreTitle.isEmpty { coreTitle = cleanTitle }
        let strippedArtist = cleanArtist.replacingOccurrences(
            of: "\\s*[\\[(]?\\s*(?:feat\\.?|ft\\.?|featuring)\\s+.*$",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        let rawArtistParts = strippedArtist
            .components(separatedBy: CharacterSet(charactersIn: ",&/"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let coreArtist = rawArtistParts.first ?? cleanArtist
        let artistTokens = rawArtistParts
            .map { $0.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.count >= 2 }
        var queries: [String] = []
        if !coreArtist.isEmpty { queries.append("\(coreTitle) \(coreArtist)") }
        if rawArtistParts.count > 1 {
            let qSecond = "\(coreTitle) \(rawArtistParts[1])"
            if !queries.contains(qSecond) { queries.append(qSecond) }
        }
        if !queries.contains(coreTitle) { queries.append(coreTitle) }
        if !cleanArtist.isEmpty {
            let fullQ = "\(cleanTitle) \(cleanArtist)"
            if !queries.contains(fullQ) { queries.append(fullQ) }
        }
        let wantTitle = cleanTitle.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
        let wantCore = coreTitle.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
        let audiusHosts = ["https://discoveryprovider.audius.co", "https://api.audius.co"]
        for q in queries {
            guard let encodedQ = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else {
                continue
            }
            for audiusHost in audiusHosts {
                guard let url = URL(string: "\(audiusHost)/v1/tracks/search?query=\(encodedQ)&app_name=MUCHI") else {
                    continue
                }
                var req = URLRequest(url: url, timeoutInterval: 3.5)
                req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
                var found: ResolvedStream?
                var gotHttp200 = false
                let sem = DispatchSemaphore(value: 0)
                URLSession.shared.dataTask(with: req) { data, response, _ in
                    defer { sem.signal() }
                    guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                          let data = data,
                          let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                          let items = root["data"] as? [[String: Any]] else { return }
                    gotHttp200 = true
                    for item in items {
                        if (item["is_delete"] as? Bool) == true || (item["is_streamable"] as? Bool) == false { continue }
                        if let access = item["access"] as? [String: Any], (access["stream"] as? Bool) == false { continue }
                        guard let id = item["id"] as? String, !id.isEmpty else { continue }
                        let durSec = (item["duration"] as? Double) ?? Double((item["duration"] as? Int) ?? 0)
                        if durSec < 45 { continue }
                        let rawItemTitle = (item["title"] as? String) ?? ""
                        let gotTitle = rawItemTitle.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
                        let strippedTitle = rawItemTitle.replacingOccurrences(
                            of: "\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|from\\b|official|video|audio|lyric|remaster|version|hd|hq|4k|\\d+kbps|[A-Za-z0-9_-]{11})[^)\\]]*[)\\]]",
                            with: "",
                            options: [.regularExpression, .caseInsensitive]
                        ).replacingOccurrences(
                            of: "\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$",
                            with: "",
                            options: [.regularExpression, .caseInsensitive]
                        ).trimmingCharacters(in: .whitespacesAndNewlines)
                        let gotCore = strippedTitle.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
                        let dashSegments = strippedTitle.components(separatedBy: " - ")
                        let userDict = item["user"] as? [String: Any]
                        let rawArtist = "\((userDict?["name"] as? String) ?? "") \((userDict?["handle"] as? String) ?? "")"
                        let gotArtist = rawArtist.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
                        let combinedArtistText = "\(gotArtist) \(gotTitle)".trimmingCharacters(in: .whitespacesAndNewlines)
                        var titleMatch = (!wantTitle.isEmpty && !gotTitle.isEmpty && (gotTitle == wantTitle || gotTitle.hasPrefix(wantTitle + " ")))
                            || (!wantCore.isEmpty && !gotCore.isEmpty && (gotCore == wantCore || gotCore.hasPrefix(wantCore + " ")))
                        if !titleMatch {
                            for seg in dashSegments {
                                let cleanSeg = seg.replacingOccurrences(of: "\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", with: "", options: [.regularExpression, .caseInsensitive])
                                    .lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
                                if !cleanSeg.isEmpty && ((!wantTitle.isEmpty && (cleanSeg == wantTitle || cleanSeg.hasPrefix(wantTitle + " ")))
                                    || (!wantCore.isEmpty && (cleanSeg == wantCore || cleanSeg.hasPrefix(wantCore + " ")))) {
                                    titleMatch = true
                                    break
                                }
                            }
                        }
                        let wantIsRemix = wantTitle.range(of: "\\b(remix|bootleg|flip|mashup|cover|sped up|slowed|edit)\\b", options: .regularExpression) != nil
                        let gotIsRemix = gotTitle.range(of: "\\b(remix|bootleg|flip|mashup|cover|sped up|slowed|edit|karaoke|instrumental)\\b", options: .regularExpression) != nil
                        if !wantIsRemix && gotIsRemix { continue }
                        let artistMatch = artistTokens.isEmpty || artistTokens.contains(where: { combinedArtistText.contains($0) || (!gotArtist.isEmpty && $0.contains(gotArtist)) })
                        if titleMatch && artistMatch && durSec >= 60 {
                            if let encId = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) {
                                let streamUrl = "\(audiusHost)/v1/tracks/\(encId)/stream?app_name=MUCHI"
                                found = ResolvedStream(url: streamUrl, userAgent: defaultUA, durationMs: durSec * 1000.0, mimeType: "audio/mpeg")
                                break
                            }
                        }
                    }
                }.resume()
                _ = sem.wait(timeout: .now() + 3.8)
                if let f = found { return f }
                if gotHttp200 { break }
            }
        }
        return nil
    }
}

private final class MuchiLocalRangeProxy {
    static let shared = MuchiLocalRangeProxy()

    private struct TargetInfo {
        let rawUrl: String
        let headers: [String: String]
    }

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "muchi.local.range.proxy", attributes: .concurrent)
    private var listener: NWListener?
    private var port: UInt16 = 0
    private var targets: [String: TargetInfo] = [:]

    func startIfNeeded() {
        lock.lock()
        if listener != nil {
            lock.unlock()
            return
        }
        do {
            let l = try NWListener(using: .tcp, on: .any)
            l.stateUpdateHandler = { [weak self] state in
                if case .ready = state, let boundPort = l.port?.rawValue {
                    self?.lock.lock()
                    self?.port = boundPort
                    self?.lock.unlock()
                }
            }
            l.newConnectionHandler = { [weak self] conn in
                self?.handleConnection(conn)
            }
            l.start(queue: queue)
            listener = l
        } catch {
            listener = nil
        }
        lock.unlock()
    }

    func proxyURL(for rawUrl: String, headers: [String: String]) -> URL? {
        startIfNeeded()
        lock.lock()
        let activePort = port
        if activePort == 0 {
            lock.unlock()
            return nil
        }
        let token = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        targets[token] = TargetInfo(rawUrl: rawUrl, headers: headers)
        if targets.count > 48 {
            let overflow = targets.count - 32
            for k in Array(targets.keys).prefix(overflow) {
                targets.removeValue(forKey: k)
            }
        }
        lock.unlock()
        return URL(string: "http://127.0.0.1:\(activePort)/stream?t=\(token)")
    }

    private func handleConnection(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16384) { [weak self] data, _, _, err in
            guard let self = self, err == nil, let reqData = data,
                  let reqText = String(data: reqData, encoding: .utf8) else {
                conn.cancel()
                return
            }
            let lines = reqText.components(separatedBy: "\r\n")
            guard let requestLine = lines.first else {
                conn.cancel()
                return
            }
            let parts = requestLine.split(separator: " ")
            guard parts.count >= 2 else {
                conn.cancel()
                return
            }
            let method = String(parts[0]).uppercased()
            let path = String(parts[1])
            let comps = URLComponents(string: "http://127.0.0.1\(path)")
            let token = comps?.queryItems?.first(where: { $0.name == "t" })?.value ?? ""
            self.lock.lock()
            let target = self.targets[token]
            self.lock.unlock()
            guard let info = target, let entry = MuchiAudioPlugin.getHeadBufferEntry(for: info.rawUrl),
                  let upstreamUrl = URL(string: info.rawUrl) else {
                let notFound = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                conn.send(content: notFound.data(using: .utf8), completion: .contentProcessed({ _ in conn.cancel() }))
                return
            }

            var reqStart: Int64 = 0
            var reqEnd: Int64 = -1
            var hasRange = false
            for line in lines.dropFirst() {
                if line.lowercased().hasPrefix("range:") {
                    let val = line.dropFirst(6).trimmingCharacters(in: .whitespacesAndNewlines)
                    if val.lowercased().hasPrefix("bytes=") {
                        hasRange = true
                        let span = String(val.dropFirst(6)).split(separator: "-", omittingEmptySubsequences: false)
                        if span.count >= 1, let s = Int64(span[0]) {
                            reqStart = max(0, s)
                        }
                        if span.count >= 2, let e = Int64(span[1]) {
                            reqEnd = e
                        }
                    }
                }
            }

            let headCount = Int64(entry.data.count)
            let knownTotal = entry.totalLength
            if reqStart < headCount {
                let sliceEnd = min(headCount - 1, reqEnd >= reqStart ? reqEnd : (headCount - 1))
                let headChunk = entry.data[Int(reqStart)...Int(sliceEnd)]
                let respTotalStr = knownTotal > 0 ? String(knownTotal) : "*"
                let contentLen: Int64 = (reqEnd >= reqStart)
                    ? ((knownTotal > 0 ? min(reqEnd, knownTotal - 1) : reqEnd) - reqStart + 1)
                    : (knownTotal > 0 ? (knownTotal - reqStart) : -1)
                let statusLine = hasRange ? "HTTP/1.1 206 Partial Content" : "HTTP/1.1 200 OK"
                var headerText = "\(statusLine)\r\nContent-Type: \(entry.contentType)\r\nAccept-Ranges: bytes\r\nConnection: close\r\n"
                if hasRange && knownTotal > 0 {
                    let lastByte = (reqEnd >= reqStart) ? min(reqEnd, knownTotal - 1) : (knownTotal - 1)
                    headerText += "Content-Range: bytes \(reqStart)-\(lastByte)/\(respTotalStr)\r\n"
                } else if hasRange {
                    headerText += "Content-Range: bytes \(reqStart)-\(sliceEnd)/\(respTotalStr)\r\n"
                }
                if contentLen > 0 {
                    headerText += "Content-Length: \(contentLen)\r\n"
                }
                headerText += "\r\n"
                var outPayload = headerText.data(using: .utf8) ?? Data()
                if method != "HEAD" {
                    outPayload.append(headChunk)
                }
                let needTail = method != "HEAD" && (sliceEnd + 1) > headCount - 1
                    && (reqEnd < 0 || reqEnd > sliceEnd)
                    && (knownTotal <= 0 || headCount < knownTotal)
                conn.send(content: outPayload, completion: .contentProcessed { sendErr in
                    if sendErr != nil || !needTail {
                        conn.cancel()
                        return
                    }
                    var upReq = URLRequest(url: upstreamUrl, timeoutInterval: 60.0)
                    for (k, v) in info.headers { upReq.setValue(v, forHTTPHeaderField: k) }
                    let tailRange = reqEnd >= headCount ? "bytes=\(headCount)-\(reqEnd)" : "bytes=\(headCount)-"
                    upReq.setValue(tailRange, forHTTPHeaderField: "Range")
                    StreamingRangeRelay.stream(request: upReq, to: conn, sendResponseHeaders: false, contentType: entry.contentType, isHead: false)
                })
                return
            }

            var upReq = URLRequest(url: upstreamUrl, timeoutInterval: 60.0)
            upReq.httpMethod = method == "HEAD" ? "HEAD" : "GET"
            for (k, v) in info.headers { upReq.setValue(v, forHTTPHeaderField: k) }
            if hasRange {
                let rangeStr = reqEnd >= reqStart ? "bytes=\(reqStart)-\(reqEnd)" : "bytes=\(reqStart)-"
                upReq.setValue(rangeStr, forHTTPHeaderField: "Range")
            }
            StreamingRangeRelay.stream(request: upReq, to: conn, sendResponseHeaders: true, contentType: entry.contentType, isHead: method == "HEAD")
        }
    }
}

private final class StreamingRangeRelay: NSObject, URLSessionDataDelegate {
    private let conn: NWConnection
    private let sendResponseHeaders: Bool
    private let contentType: String
    private let isHead: Bool
    private let relayQueue = DispatchQueue(label: "muchi.local.range.relay")
    private var session: URLSession?
    private var headersSent = false
    private var cancelled = false

    private init(conn: NWConnection, sendResponseHeaders: Bool, contentType: String, isHead: Bool) {
        self.conn = conn
        self.sendResponseHeaders = sendResponseHeaders
        self.contentType = contentType
        self.isHead = isHead
    }

    static func stream(request: URLRequest, to conn: NWConnection, sendResponseHeaders: Bool, contentType: String, isHead: Bool) {
        let relay = StreamingRangeRelay(conn: conn, sendResponseHeaders: sendResponseHeaders, contentType: contentType, isHead: isHead)
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 60.0
        cfg.timeoutIntervalForResource = 300.0
        let delegateQueue = OperationQueue()
        delegateQueue.underlyingQueue = relay.relayQueue
        delegateQueue.maxConcurrentOperationCount = 1
        let sess = URLSession(configuration: cfg, delegate: relay, delegateQueue: delegateQueue)
        relay.session = sess
        conn.stateUpdateHandler = { state in
            if case .cancelled = state {
                relay.abort()
            } else if case .failed(_) = state {
                relay.abort()
            }
        }
        sess.dataTask(with: request).resume()
    }

    private func abort() {
        relayQueue.async { [weak self] in
            guard let self = self, !self.cancelled else { return }
            self.cancelled = true
            self.session?.invalidateAndCancel()
            self.session = nil
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard !cancelled else {
            completionHandler(.cancel)
            return
        }
        guard let http = response as? HTTPURLResponse else {
            cancelled = true
            conn.cancel()
            session.invalidateAndCancel()
            self.session = nil
            completionHandler(.cancel)
            return
        }
        if sendResponseHeaders && !headersSent {
            headersSent = true
            let statusLine = http.statusCode == 206 ? "HTTP/1.1 206 Partial Content" : "HTTP/1.1 \(http.statusCode) OK"
            let mime = http.value(forHTTPHeaderField: "Content-Type") ?? contentType
            var hdr = "\(statusLine)\r\nContent-Type: \(mime)\r\nAccept-Ranges: bytes\r\nConnection: close\r\n"
            if let cr = http.value(forHTTPHeaderField: "Content-Range") {
                hdr += "Content-Range: \(cr)\r\n"
            }
            if http.expectedContentLength > 0 {
                hdr += "Content-Length: \(http.expectedContentLength)\r\n"
            } else if let cl = http.value(forHTTPHeaderField: "Content-Length") {
                hdr += "Content-Length: \(cl)\r\n"
            }
            hdr += "\r\n"
            conn.send(content: hdr.data(using: .utf8), completion: .contentProcessed { [weak self] err in
                if err != nil {
                    self?.abort()
                    self?.conn.cancel()
                }
            })
        }
        if isHead {
            completionHandler(.cancel)
            return
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !cancelled, !isHead, !data.isEmpty else { return }
        conn.send(content: data, completion: .contentProcessed { [weak self] err in
            if err != nil {
                self?.abort()
                self?.conn.cancel()
            }
        })
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        session.finishTasksAndInvalidate()
        self.session = nil
        if cancelled {
            conn.cancel()
            return
        }
        conn.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.conn.cancel()
        })
    }
}
