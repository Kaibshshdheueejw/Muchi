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
        CAPPluginMethod(name: "setQuality", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "switchQuality", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nextTrack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prevTrack", returnType: CAPPluginReturnPromise),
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
            let normTitle = title.precomposedStringWithCompatibilityMapping
                .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .lowercased()
                .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression)
            let cleanTitle = MuchiAudioPlugin.stripNonWordUnicode(normTitle)
            let normArtist = artist.precomposedStringWithCompatibilityMapping
                .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .lowercased()
            let cleanArtist = MuchiAudioPlugin.stripNonWordUnicode(normArtist)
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
    private var shadowPlayer: AVQueuePlayer?
    private var shadowItem: AVPlayerItem?
    private var shadowStatusObserver: NSKeyValueObservation?
    private var shadowSwitchSeq: Int = 0
    private var shadowSwitchTimeoutWork: DispatchWorkItem?
    private var losslessPrewarmWork: DispatchWorkItem?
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
    private var prefQuality: String = "auto"
    private static var sharedPrefQuality: String = "auto"
    private var currentStreamLossless: Bool = false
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
    private var pendingSeekReadyAt: CFAbsoluteTime = 0
    private var lastKnownPositionMs: Double = 0
    private var artworkLoadSeq: Int = 0
    private var bgTask: UIBackgroundTaskIdentifier = .invalid
    private var appInForeground: Bool = true
    private var lastNpElapsedUpdatedAt: CFAbsoluteTime = 0
    private var lastNpDurationSec: Double = -1
    private var lastNpElapsedSec: Double = -1
    private var lastNpPlaying: Bool? = nil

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
        emitControlsWithExtra(message, positionMs: positionMs, extra: nil)
    }

    private func emitControlsWithExtra(_ message: String, positionMs: Int = 0, extra: [String: Any]? = nil) {
        self.beginAudioBackgroundTask()
        var payload: [String: Any] = ["message": message, "position": positionMs]
        var extraJs = ""
        if let extra = extra {
            for (k, v) in extra {
                payload[k] = v
                if let b = v as? Bool {
                    extraJs += ",\(k):\(b ? "true" : "false")"
                } else if let n = v as? NSNumber {
                    extraJs += ",\(k):\(n)"
                } else {
                    let s = String(describing: v).replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
                    extraJs += ",\(k):'\(s)'"
                }
            }
        }
        self.notifyListeners("muchiControls", data: payload)
        let safeMsg = message.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if !self.appInForeground {
                DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
                    self.endAudioBackgroundTask()
                }
                return
            }
            self.bridge?.webView?.evaluateJavaScript(
                "try{if(window._onMuchiNativeControls)window._onMuchiNativeControls({message:'\(safeMsg)',position:\(positionMs)\(extraJs)});}catch(e){}",
                completionHandler: { _, _ in
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
                        self.endAudioBackgroundTask()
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
        MuchiFaradayCipher.shared.prewarmAsync()
        setupRemoteCommands()
        setupSessionObservers()
        DispatchQueue.main.async { [weak self] in
            self?.appInForeground = (UIApplication.shared.applicationState != .background)
        }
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
            self.appInForeground = false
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
            self.appInForeground = false
            if self.currentItem != nil || (self.player?.rate ?? 0) > 0 {
                self.configureAudioSession()
                if (self.player?.rate ?? 0) == 0 {
                    self.beginAudioBackgroundTask()
                }
            }
            self.persistQueueSnapshotAsync()
        }

        center.addObserver(forName: UIApplication.willEnterForegroundNotification,
                           object: nil, queue: .main) { [weak self] _ in
            self?.appInForeground = true
            self?.emitStateSync()
        }

        center.addObserver(forName: UIApplication.didBecomeActiveNotification,
                           object: nil, queue: .main) { [weak self] _ in
            self?.appInForeground = true
            self?.emitStateSync()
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
        let rawQ = call.getString("quality") ?? ""
        if !rawQ.isEmpty {
            prefQuality = Self.normalizeQualityTier(rawQ)
            Self.sharedPrefQuality = prefQuality
        }
        Self.preloadStream(videoId: videoId, candidates: candidates, title: title, artist: artist, isrc: isrc, qualityTier: prefQuality)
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
        let rawQ = call.getString("quality") ?? ""
        if !rawQ.isEmpty {
            prefQuality = Self.normalizeQualityTier(rawQ)
            Self.sharedPrefQuality = prefQuality
        }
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
                Self.preloadStream(videoId: videoId, candidates: candidates, title: title, artist: artist, isrc: isrc, qualityTier: prefQuality)
            } else if shouldPreload && !title.isEmpty {
                Self.preloadStream(videoId: "", candidates: candidates, title: title, artist: artist, isrc: isrc, qualityTier: prefQuality)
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
        if let qStr = call.getString("quality"), !qStr.isEmpty {
            prefQuality = Self.normalizeQualityTier(qStr)
            Self.sharedPrefQuality = prefQuality
        }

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
        cancelBackgroundLosslessPrewarm()
        cancelShadowQualitySwitch()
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
        pendingSeekReadyAt = 0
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
            if let cachedFileUrl = Self.getCachedAudioFile(videoId: currentVideoId, title: currentTitle, artist: currentArtist, isrc: currentIsrc, qualityTier: prefQuality) {
                let minFullSongBytes: Int64 = fallbackDurationMs >= 90000
                    ? Int64((fallbackDurationMs / 1000.0) * 6500.0)
                    : Self.minUncappedAudioCacheBytes
                let fileSize = ((try? FileManager.default.attributesOfItem(atPath: cachedFileUrl.path)[.size] as? NSNumber)?.int64Value) ?? 0
                if fileSize >= minFullSongBytes {
                    resolvingOnDevice = false
                    triedOnDeviceResolve = false
                    currentUrl = cachedFileUrl.absoluteString
                    let cachedExt = cachedFileUrl.pathExtension.lowercased()
                    let isCachedLossless = (cachedExt == "flac" || cachedExt == "wav")
                    startPlayer(with: cachedFileUrl, rawUrl: cachedFileUrl.absoluteString, userAgent: "", isLossless: isCachedLossless)
                    return
                } else {
                    Self.evictCachedAudioFile(videoId: currentVideoId, title: currentTitle, artist: currentArtist, isrc: currentIsrc, qualityTier: prefQuality)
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
        let forceTierResolve = (prefQuality == "lossless" || prefQuality == "high_m4a" || prefQuality == "standard" || prefQuality == "data_saver")
            && !effectiveLowUrl.hasPrefix("file:")
            && !effectiveLowUrl.hasPrefix("yt:")
            && currentSource != "radio"
            && !Self.isLosslessUrlOrMime(effectiveLowUrl, mime: "")
            && (!currentVideoId.isEmpty || !currentTitle.isEmpty)
        if effectiveLowUrl.hasPrefix("yt:") || (isUnsupportedWebm && !currentVideoId.isEmpty) || forceTierResolve {
            let tierKeySuffix = Self.qualityCacheKeySuffix(prefQuality)
            let syncQKey = Self.queryCacheKey(title: currentTitle, artist: currentArtist)
            let vidHitKey = currentVideoId.isEmpty ? "" : "\(currentVideoId)\(tierKeySuffix)"
            let qHitKey = syncQKey.isEmpty ? "" : "\(syncQKey)\(tierKeySuffix)"
            var syncHit = (!vidHitKey.isEmpty ? Self.getCachedStream(vidHitKey) : nil)
                ?? (!qHitKey.isEmpty ? Self.getCachedStream(qHitKey) : nil)
            if syncHit == nil && prefQuality == "lossless" && !currentIsrc.isEmpty {
                syncHit = Self.getCachedLosslessByIsrc(currentIsrc)
            }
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
                startPlayer(with: hitUrl, rawUrl: hit.url, userAgent: hit.userAgent, isLossless: Self.isLosslessUrlOrMime(hit.url, mime: hit.mimeType))
                return
            }
            triedOnDeviceResolve = true
            resolvingOnDevice = true
            cancelPendingCacheStart()
            player?.pause()
            player?.replaceCurrentItem(with: nil)
            currentItem = nil
            startTicker()
            let vid = currentVideoId
            let cands = currentCandidates
            let tTitle = currentTitle
            let tArtist = currentArtist
            let tIsrc = currentIsrc
            let tSource = currentSource
            let expDur = fallbackDurationMs
            let qTier = prefQuality
            if qTier == "lossless" && tSource != "radio" {
                let llSem = DispatchSemaphore(value: 0)
                let llLock = NSLock()
                var llResult: ResolvedStream? = nil
                var llFinished = false
                DispatchQueue.global(qos: .userInitiated).async {
                    var foundLl = Self.probeLosslessStream(isrc: tIsrc, title: tTitle, artist: tArtist, expectedDurationMs: expDur)
                    if foundLl == nil || !Self.isLosslessUrlOrMime(foundLl?.url ?? "", mime: foundLl?.mimeType ?? "") {
                        foundLl = nil
                    }
                    if let validLl = foundLl {
                        let suffix = Self.qualityCacheKeySuffix("lossless")
                        if !vid.isEmpty { Self.putCachedStream("\(vid)\(suffix)", validLl) }
                        if !syncQKey.isEmpty { Self.putCachedStream("\(syncQKey)\(suffix)", validLl) }
                    }
                    llLock.lock()
                    llResult = foundLl
                    llFinished = true
                    llLock.unlock()
                    llSem.signal()
                }
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    let fastRs = Self.resolveStreamForPlayback(videoId: vid, candidates: cands, title: tTitle, artist: tArtist, expectedDurationMs: expDur, isrc: tIsrc, qualityTier: "high_m4a")
                    var chosenInitial: ResolvedStream? = nil
                    var spawnShadow = false
                    llLock.lock()
                    let alreadyDone = llFinished
                    let readyLl = llResult
                    llLock.unlock()
                    if alreadyDone, let ll = readyLl, !ll.url.isEmpty {
                        chosenInitial = ll
                    } else if fastRs == nil {
                        _ = llSem.wait(timeout: .now() + 2.2)
                        llLock.lock()
                        let llAfter = llResult
                        llLock.unlock()
                        chosenInitial = llAfter
                    } else {
                        if llSem.wait(timeout: .now() + 0.18) == .success {
                            llLock.lock()
                            let llQuick = llResult
                            llLock.unlock()
                            if let ll = llQuick, !ll.url.isEmpty {
                                chosenInitial = ll
                            } else {
                                chosenInitial = fastRs
                            }
                        } else {
                            chosenInitial = fastRs
                            spawnShadow = true
                        }
                    }
                    if chosenInitial == nil {
                        chosenInitial = fastRs
                    }
                    DispatchQueue.main.async {
                        guard let self = self, seq == self.loadSeq else { return }
                        self.resolvingOnDevice = false
                        if let rs = chosenInitial, !rs.url.isEmpty, let streamUrl = URL(string: rs.url) {
                            self.currentUrl = rs.url
                            if !rs.videoId.isEmpty && self.currentVideoId.isEmpty {
                                self.currentVideoId = rs.videoId
                            }
                            if rs.durationMs > 0 && self.fallbackDurationMs <= 0 {
                                self.fallbackDurationMs = rs.durationMs
                            }
                            self.startPlayer(with: streamUrl, rawUrl: rs.url, userAgent: rs.userAgent, isLossless: Self.isLosslessUrlOrMime(rs.url, mime: rs.mimeType))
                            if spawnShadow {
                                let swSeq = self.shadowSwitchSeq
                                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                                    llLock.lock()
                                    let doneNow = llFinished
                                    var llFinal = llResult
                                    llLock.unlock()
                                    if !doneNow {
                                        _ = llSem.wait(timeout: .now() + 4.5)
                                        llLock.lock()
                                        llFinal = llResult
                                        llLock.unlock()
                                    }
                                    guard let ll = llFinal, !ll.url.isEmpty else { return }
                                    let upUa = ll.userAgent.isEmpty ? Self.userAgentForStreamUrl(ll.url) : ll.userAgent
                                    let upLossless = Self.isLosslessUrlOrMime(ll.url, mime: ll.mimeType)
                                    DispatchQueue.main.async {
                                        guard let self = self,
                                              seq == self.loadSeq,
                                              Self.normalizeQualityTier(self.prefQuality) == "lossless" else { return }
                                        self.performShadowDeckSwap(
                                            finalUrl: ll.url,
                                            finalUa: upUa,
                                            finalLossless: upLossless,
                                            tier: "lossless",
                                            expDurMs: expDur,
                                            swSeq: swSeq,
                                            activeLoadSeq: seq,
                                            emitFailureEvent: false
                                        )
                                    }
                                }
                            }
                        } else {
                            self.errorSent = true
                            self.emitControls("error", positionMs: Int(self.lastKnownPositionMs))
                        }
                    }
                }
                return
            }
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let rs = Self.resolveStreamForPlayback(videoId: vid, candidates: cands, title: tTitle, artist: tArtist, expectedDurationMs: expDur, isrc: tIsrc, qualityTier: qTier)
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
                        self.startPlayer(with: streamUrl, rawUrl: rs.url, userAgent: rs.userAgent, isLossless: Self.isLosslessUrlOrMime(rs.url, mime: rs.mimeType))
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
        startPlayer(with: streamUrl, rawUrl: effectiveUrl, userAgent: Self.userAgentForStreamUrl(effectiveUrl), isLossless: Self.isLosslessUrlOrMime(effectiveUrl, mime: ""))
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

    private func buildAVPlayerItem(streamUrl: URL, rawUrl: String, userAgent: String, isLossless: Bool = false) -> (item: AVPlayerItem, asset: AVURLAsset, ua: String) {
        var headers: [String: String] = [:]
        let ua = userAgent.isEmpty ? Self.userAgentForStreamUrl(rawUrl) : userAgent
        if !ua.isEmpty {
            headers["User-Agent"] = ua
        }
        if rawUrl.contains("googlevideo.com") && !rawUrl.contains("c=ANDROID") && !rawUrl.contains("c=IOS") {
            headers["Origin"] = "https://www.youtube.com"
            headers["Referer"] = "https://www.youtube.com/"
        }
        let isHls = rawUrl.lowercased().contains(".m3u8")
        let targetUrl = (!streamUrl.isFileURL && !isHls && Self.hasHeadBufferEntry(for: rawUrl))
            ? (MuchiLocalRangeProxy.shared.proxyURL(for: rawUrl, headers: headers) ?? streamUrl)
            : streamUrl
        let asset = AVURLAsset(url: targetUrl, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 180.0
        item.audioTimePitchAlgorithm = .spectral
        if !isLossless && !Self.isLosslessUrlOrMime(rawUrl, mime: "") {
            attachPhoneSpeakerDspIfAvailable(to: item, asset: asset)
        } else {
            item.audioMix = nil
        }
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

    private func scheduleDelayedAudioCache(streamUrl: URL, rawUrl: String, ua: String, mimeHint: String = "") {
        if !streamUrl.isFileURL && (rawUrl.hasPrefix("http://") || rawUrl.hasPrefix("https://")) {
            let expectedSeq = loadSeq
            let vid = currentVideoId
            let tTitle = currentTitle
            let tArtist = currentArtist
            let tIsrc = currentIsrc
            let expectedDurationForCache = fallbackDurationMs
            let tier = prefQuality
            let losslessFlag = currentStreamLossless || Self.isLosslessUrlOrMime(rawUrl, mime: mimeHint)
            let resolvedMime = !mimeHint.isEmpty ? mimeHint : (losslessFlag ? "audio/flac" : "audio/mp4")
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
                    expectedDurationMs: expectedDurationForCache,
                    qualityTier: tier,
                    mimeType: resolvedMime
                )
            }
            pendingCacheStart = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0, execute: work)
        }
    }

    private func startPlayer(with streamUrl: URL, rawUrl: String, userAgent: String, isLossless: Bool = false) {
        // Also covers mid-song recovery: never let the previous URL's delayed
        // cache start run against this replacement player item.
        cancelPendingCacheStart()
        currentStreamLossless = isLossless || Self.isLosslessUrlOrMime(rawUrl, mime: "")
        let p: AVQueuePlayer
        if let existing = player { p = existing } else { p = AVQueuePlayer() }
        p.automaticallyWaitsToMinimizeStalling = false
        p.volume = currentStreamLossless ? 1.0 : prefVolume
        player = p
        clearQueuedNextAVItems()

        let built = buildAVPlayerItem(streamUrl: streamUrl, rawUrl: rawUrl, userAgent: userAgent, isLossless: currentStreamLossless)
        let item = built.item
        let ua = built.ua
        currentItem = item
        currentUrl = rawUrl
        activeStreamingUrl = rawUrl
        errorSent = false
        observeEndOfPlayerItem(item)

        p.replaceCurrentItem(with: item)
        let startAtMs = max(0, pendingSeekMs)
        pendingSeekReadyAt = 0
        if startAtMs > 0 {
            pendingSeekSetAt = CFAbsoluteTimeGetCurrent()
            lastKnownPositionMs = startAtMs
            let targetTime = CMTime(seconds: startAtMs / 1000.0, preferredTimescale: 600)
            item.seek(to: targetTime, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
                guard let self = self else { return }
                if finished {
                    self.pendingSeekMs = 0
                    self.pendingSeekReadyAt = 0
                } else {
                    self.pendingSeekSetAt = CFAbsoluteTimeGetCurrent()
                }
            }
        }
        p.playImmediately(atRate: prefSpeed)
        // The ramp begins from the ready/playing ticker state, not while AVPlayer
        // is still resolving or buffering the replacement stream.
        scheduleDelayedAudioCache(streamUrl: streamUrl, rawUrl: rawUrl, ua: ua, mimeHint: currentStreamLossless ? "audio/flac" : "")
        scheduleBackgroundLosslessPrewarm()
        syncAVQueueNextItem()
        preloadUpcomingFromQueue()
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
        var nextIsLossless = false
        if !title.isEmpty || !vid.isEmpty {
            if let cachedFile = Self.getCachedAudioFile(videoId: vid, title: title, artist: artist, isrc: isrc, qualityTier: prefQuality) {
                let minFullSongBytes: Int64 = expDurMs >= 90000
                    ? Int64((expDurMs / 1000.0) * 6500.0)
                    : Self.minUncappedAudioCacheBytes
                let fileSize = ((try? FileManager.default.attributesOfItem(atPath: cachedFile.path)[.size] as? NSNumber)?.int64Value) ?? 0
                if fileSize >= minFullSongBytes {
                    resolvedUrlStr = cachedFile.absoluteString
                    let cExt = cachedFile.pathExtension.lowercased()
                    nextIsLossless = (cExt == "flac" || cExt == "wav")
                }
            }
        }
        if resolvedUrlStr.isEmpty && !rawUrl.isEmpty && !rawUrl.lowercased().hasPrefix("yt:") {
            if Self.isStreamUrlNearExpiry(rawUrl) {
                Self.invalidateResolvedCacheForTrack(videoId: vid, title: title, artist: artist, failedUrl: rawUrl)
            } else {
                resolvedUrlStr = rawUrl
                resolvedUa = Self.userAgentForStreamUrl(rawUrl)
                nextIsLossless = Self.isLosslessUrlOrMime(rawUrl, mime: "")
            }
        }
        if resolvedUrlStr.isEmpty {
            let tierSuffix = Self.qualityCacheKeySuffix(prefQuality)
            let syncQKey = Self.queryCacheKey(title: title, artist: artist)
            let vidHitKey = vid.isEmpty ? "" : "\(vid)\(tierSuffix)"
            let qHitKey = syncQKey.isEmpty ? "" : "\(syncQKey)\(tierSuffix)"
            if let hit = (!vidHitKey.isEmpty ? Self.getCachedStream(vidHitKey) : nil) ?? (!qHitKey.isEmpty ? Self.getCachedStream(qHitKey) : nil),
               !hit.url.isEmpty,
               Self.isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expDurMs) {
                resolvedUrlStr = hit.url
                resolvedUa = hit.userAgent.isEmpty ? Self.userAgentForStreamUrl(hit.url) : hit.userAgent
                nextIsLossless = Self.isLosslessUrlOrMime(hit.url, mime: hit.mimeType)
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
        let built = buildAVPlayerItem(streamUrl: targetUrl, rawUrl: resolvedUrlStr, userAgent: resolvedUa, isLossless: nextIsLossless)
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
                if matchedIdx != nativeQueueIndex {
                    nativeQueueIndex = matchedIdx
                    if shuffleVisitedKeys.contains(chosen.canonicalKey()) {
                        shuffleVisitedKeys.removeAll()
                    }
                    shuffleVisitedKeys.insert(chosen.canonicalKey())
                }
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
        currentStreamLossless = Self.isLosslessUrlOrMime(newUrl, mime: "")
        updateNowPlaying(
            title: currentTitle.isEmpty ? "Muchi" : currentTitle,
            artist: currentArtist,
            artwork: currentArtwork,
            durationMs: fallbackDurationMs,
            elapsedMs: 0
        )
        player?.volume = currentStreamLossless ? 1.0 : prefVolume
        player?.playImmediately(atRate: prefSpeed)
        updateRate()
        if let rawUrlObj = URL(string: newUrl) {
            scheduleDelayedAudioCache(streamUrl: rawUrlObj, rawUrl: newUrl, ua: Self.userAgentForStreamUrl(newUrl), mimeHint: currentStreamLossless ? "audio/flac" : "")
        }
        preloadUpcomingFromQueue()
        emitStateSync()
        emitControls("auto-advance", positionMs: 0)
        persistQueueSnapshotAsync()
        syncAVQueueNextItem()
    }

    private static func userAgentForStreamUrl(_ url: String) -> String {
        if url.contains("c=ANDROID_VR") {
            if url.contains("cver=1.65") {
                return "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 14; eureka-user Build/UP1A.231005.007) gzip"
            }
            return url.contains("cver=1.61")
                ? "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
                : "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
        }
        if url.contains("c=ANDROID") {
            return "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip"
        }
        if url.contains("c=IOS") {
            return "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)"
        }
        if url.contains("c=TVHTML5") {
            return "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version"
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

    @objc public func nextTrack(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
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
            call.resolve()
        }
    }

    @objc public func prevTrack(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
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
            call.resolve()
        }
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
        player?.volume = currentStreamLossless ? 1.0 : targetVol
        if let spd = call.getDouble("speed"), spd >= 0.25 && spd <= 3.0 {
            prefSpeed = Float(spd)
            if (player?.rate ?? 0) > 0 {
                player?.rate = prefSpeed
            }
        }
        if let qStr = call.getString("quality"), !qStr.isEmpty {
            prefQuality = Self.normalizeQualityTier(qStr)
            Self.sharedPrefQuality = prefQuality
        }
        if currentStreamLossless {
            currentItem?.audioMix = nil
        } else if prevSpatial != prefSpatial, let item = currentItem {
            if prefSpatial == "off" {
                item.audioMix = nil
            } else if item.audioMix == nil {
                attachPhoneSpeakerDspIfAvailable(to: item, asset: item.asset)
            }
        }
        call.resolve()
    }

    @objc public func setQuality(_ call: CAPPluginCall) {
        let rawQ = call.getString("quality") ?? "auto"
        let tier = Self.normalizeQualityTier(rawQ)
        prefQuality = tier
        Self.sharedPrefQuality = tier
        preloadUpcomingFromQueue()
        call.resolve(["quality": tier])
    }

    private func cancelBackgroundLosslessPrewarm() {
        losslessPrewarmWork?.cancel()
        losslessPrewarmWork = nil
    }

    private func scheduleBackgroundLosslessPrewarm() {
        cancelBackgroundLosslessPrewarm()
        guard currentSource != "radio" else { return }
        guard Self.normalizeQualityTier(prefQuality) != "lossless" else { return }
        guard !currentVideoId.isEmpty || !currentTitle.isEmpty || !currentIsrc.isEmpty else { return }
        let expectedSeq = loadSeq
        let vid = currentVideoId
        let cands = currentCandidates
        let tTitle = currentTitle
        let tArtist = currentArtist
        let tIsrc = currentIsrc
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.losslessPrewarmWork = nil
            guard self.loadSeq == expectedSeq,
                  self.player != nil,
                  Self.normalizeQualityTier(self.prefQuality) != "lossless" else { return }
            Self.preloadStream(videoId: vid, candidates: cands, title: tTitle, artist: tArtist, isrc: tIsrc, qualityTier: "lossless")
        }
        losslessPrewarmWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
    }

    private func cancelShadowQualitySwitch() {
        shadowSwitchSeq += 1
        shadowSwitchTimeoutWork?.cancel()
        shadowSwitchTimeoutWork = nil
        shadowStatusObserver?.invalidate()
        shadowStatusObserver = nil
        if let sp = shadowPlayer {
            sp.pause()
            sp.replaceCurrentItem(with: nil)
        }
        shadowPlayer = nil
        shadowItem = nil
    }

    private static func formatLabelForUrl(_ url: String, lossless: Bool) -> String {
        let low = url.lowercased()
        if low.contains(".wav") || low.contains("audio/wav") { return "WAV" }
        if low.contains(".alac") || low.contains("audio/alac") { return "ALAC" }
        if low.contains(".flac") || low.contains("audio/flac") { return "FLAC" }
        if low.contains(".mp3") || low.contains("audio/mpeg") { return "MP3" }
        if low.contains(".webm") || low.contains("opus") { return "OPUS" }
        return lossless ? "FLAC" : "M4A"
    }

    @objc public func switchQuality(_ call: CAPPluginCall) {
        let rawQ = call.getString("quality") ?? "auto"
        let tier = Self.normalizeQualityTier(rawQ)
        prefQuality = tier
        Self.sharedPrefQuality = tier

        let vid = !(call.getString("videoId") ?? "").isEmpty ? (call.getString("videoId") ?? "") : currentVideoId
        let cands = !(call.getString("candidates") ?? "").isEmpty ? (call.getString("candidates") ?? "") : currentCandidates
        let tTitle = !(call.getString("title") ?? "").isEmpty ? (call.getString("title") ?? "") : currentTitle
        let tArtist = !(call.getString("artist") ?? "").isEmpty ? (call.getString("artist") ?? "") : currentArtist
        let tIsrc = !(call.getString("isrc") ?? "").isEmpty ? (call.getString("isrc") ?? "") : currentIsrc
        let expDurMs = max(fallbackDurationMs, call.getDouble("duration") ?? 0)

        guard let deckA = player, currentItem != nil, currentSource != "radio", !resolvingOnDevice else {
            preloadUpcomingFromQueue()
            call.resolve(["ok": true, "quality": tier, "deferred": true])
            return
        }

        cancelShadowQualitySwitch()
        let swSeq = shadowSwitchSeq
        let activeLoadSeq = loadSeq
        let tSource = currentSource
        call.resolve(["ok": true, "quality": tier])

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            var resolvedUrl = ""
            var resolvedUa = Self.defaultUA
            var resolvedLossless = (tier == "lossless")

            if let cachedFileUrl = Self.getCachedAudioFile(videoId: vid, title: tTitle, artist: tArtist, isrc: tIsrc, qualityTier: tier) {
                let minBytes: Int64 = expDurMs >= 90000
                    ? Int64((expDurMs / 1000.0) * 6500.0)
                    : Self.minUncappedAudioCacheBytes
                let fileSize = ((try? FileManager.default.attributesOfItem(atPath: cachedFileUrl.path)[.size] as? NSNumber)?.int64Value) ?? 0
                if fileSize >= minBytes {
                    resolvedUrl = cachedFileUrl.absoluteString
                    let cExt = cachedFileUrl.pathExtension.lowercased()
                    resolvedLossless = (cExt == "flac" || cExt == "wav" || cExt == "alac")
                }
            }
            if resolvedUrl.isEmpty {
                let tierSuffix = Self.qualityCacheKeySuffix(tier)
                let syncQKey = Self.queryCacheKey(title: tTitle, artist: tArtist)
                let vidHitKey = vid.isEmpty ? "" : "\(vid)\(tierSuffix)"
                let qHitKey = syncQKey.isEmpty ? "" : "\(syncQKey)\(tierSuffix)"
                if let hit = (!vidHitKey.isEmpty ? Self.getCachedStream(vidHitKey) : nil) ?? (!qHitKey.isEmpty ? Self.getCachedStream(qHitKey) : nil),
                   !hit.url.isEmpty,
                   Self.isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expDurMs) {
                    resolvedUrl = hit.url
                    resolvedUa = hit.userAgent.isEmpty ? Self.userAgentForStreamUrl(hit.url) : hit.userAgent
                    resolvedLossless = Self.isLosslessUrlOrMime(hit.url, mime: hit.mimeType)
                }
            }
            if resolvedUrl.isEmpty {
                if let rs = Self.resolveStreamForPlayback(videoId: vid, candidates: cands, title: tTitle, artist: tArtist, expectedDurationMs: expDurMs, isrc: tIsrc, qualityTier: tier),
                   !rs.url.isEmpty {
                    resolvedUrl = rs.url
                    resolvedUa = rs.userAgent.isEmpty ? Self.userAgentForStreamUrl(rs.url) : rs.userAgent
                    resolvedLossless = Self.isLosslessUrlOrMime(rs.url, mime: rs.mimeType)
                }
            }

            let finalUrl = resolvedUrl
            let finalUa = resolvedUa
            let finalLossless = resolvedLossless || Self.isLosslessUrlOrMime(finalUrl, mime: "")

            DispatchQueue.main.async {
                self.performShadowDeckSwap(
                    finalUrl: finalUrl,
                    finalUa: finalUa,
                    finalLossless: finalLossless,
                    tier: tier,
                    expDurMs: expDurMs,
                    swSeq: swSeq,
                    activeLoadSeq: activeLoadSeq,
                    emitFailureEvent: true
                )
            }
        }
    }

    private func performShadowDeckSwap(finalUrl: String,
                                       finalUa: String,
                                       finalLossless: Bool,
                                       tier: String,
                                       expDurMs: Double,
                                       swSeq: Int,
                                       activeLoadSeq: Int,
                                       emitFailureEvent: Bool) {
        guard swSeq == self.shadowSwitchSeq,
              activeLoadSeq == self.loadSeq,
              let activeDeck = self.player,
              !self.resolvingOnDevice else { return }
        let livePosMs = Int(max(self.lastKnownPositionMs, activeDeck.currentTime().seconds.isFinite ? activeDeck.currentTime().seconds * 1000.0 : 0))
        guard !finalUrl.isEmpty,
              let streamUrl = URL(string: finalUrl) ?? finalUrl.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed).flatMap({ URL(string: $0) }) else {
            if emitFailureEvent {
                self.emitControlsWithExtra("quality-switch-failed", positionMs: livePosMs, extra: ["quality": tier])
            }
            return
        }
        if finalUrl == self.currentUrl {
            if emitFailureEvent {
                self.emitControlsWithExtra(
                    "quality-switched",
                    positionMs: livePosMs,
                    extra: [
                        "quality": tier,
                        "lossless": finalLossless,
                        "format": Self.formatLabelForUrl(finalUrl, lossless: finalLossless)
                    ]
                )
            }
            return
        }

        let built = self.buildAVPlayerItem(streamUrl: streamUrl, rawUrl: finalUrl, userAgent: finalUa, isLossless: finalLossless)
        let deckBItem = built.item
        let deckB = AVQueuePlayer(playerItem: deckBItem)
        deckB.automaticallyWaitsToMinimizeStalling = false
        deckB.volume = 0
        self.shadowPlayer = deckB
        self.shadowItem = deckBItem

        let timeoutWork = DispatchWorkItem { [weak self] in
            guard let self = self, swSeq == self.shadowSwitchSeq else { return }
            let sec = self.player?.currentTime().seconds ?? 0
            let curMs = Int(max(self.lastKnownPositionMs, sec.isFinite ? sec * 1000.0 : 0))
            self.cancelShadowQualitySwitch()
            if emitFailureEvent {
                self.emitControlsWithExtra("quality-switch-failed", positionMs: curMs, extra: ["quality": tier])
            }
        }
        self.shadowSwitchTimeoutWork = timeoutWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 10.0, execute: timeoutWork)

        self.shadowStatusObserver = deckBItem.observe(\.status, options: [.new, .initial]) { [weak self] item, _ in
            DispatchQueue.main.async {
                guard let self = self,
                      swSeq == self.shadowSwitchSeq,
                      activeLoadSeq == self.loadSeq,
                      self.shadowItem === item,
                      let sp = self.shadowPlayer,
                      let curDeckA = self.player else { return }

                if item.status == .failed {
                    let curMs = Int(max(self.lastKnownPositionMs, curDeckA.currentTime().seconds.isFinite ? curDeckA.currentTime().seconds * 1000.0 : 0))
                    self.cancelShadowQualitySwitch()
                    if emitFailureEvent {
                        self.emitControlsWithExtra("quality-switch-failed", positionMs: curMs, extra: ["quality": tier])
                    }
                    return
                }
                guard item.status == .readyToPlay else { return }
                self.shadowStatusObserver?.invalidate()
                self.shadowStatusObserver = nil

                let curSec = curDeckA.currentTime().isNumeric && curDeckA.currentTime().seconds.isFinite ? max(0, curDeckA.currentTime().seconds) : (self.lastKnownPositionMs / 1000.0)
                let seekSec = expDurMs > 1500 ? min((expDurMs / 1000.0) - 0.5, curSec + 0.14) : (curSec + 0.14)
                let targetTime = CMTime(seconds: max(0, seekSec), preferredTimescale: 600)

                item.seek(to: targetTime, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
                    DispatchQueue.main.async {
                        guard let self = self,
                              finished,
                              swSeq == self.shadowSwitchSeq,
                              activeLoadSeq == self.loadSeq,
                              self.shadowPlayer === sp,
                              self.shadowItem === item else { return }
                        self.shadowSwitchTimeoutWork?.cancel()
                        self.shadowSwitchTimeoutWork = nil
                        self.shadowPlayer = nil
                        self.shadowItem = nil

                        let liveSec = self.player?.currentTime().isNumeric == true && self.player?.currentTime().seconds.isFinite == true
                            ? max(0, self.player!.currentTime().seconds)
                            : curSec
                        let oldPlayer = self.player
                        let oldStartVol = oldPlayer?.volume ?? self.prefVolume
                        sp.volume = 0
                        sp.playImmediately(atRate: self.prefSpeed)

                        self.cancelPendingCacheStart()
                        self.clearQueuedNextAVItems()
                        self.player = sp
                        self.currentItem = item
                        self.currentUrl = finalUrl
                        self.activeStreamingUrl = finalUrl
                        self.currentStreamLossless = finalLossless
                        self.pendingSeekMs = 0
                        self.pendingSeekReadyAt = 0
                        self.lastKnownPositionMs = max(self.lastKnownPositionMs, liveSec * 1000.0)
                        self.observeEndOfPlayerItem(item)

                        let targetVol: Float = finalLossless ? 1.0 : self.prefVolume
                        let fadeStart = CFAbsoluteTimeGetCurrent()
                        let fadeTimer = Timer.scheduledTimer(withTimeInterval: 0.015, repeats: true) { tmr in
                            let u = Float(min(1.0, (CFAbsoluteTimeGetCurrent() - fadeStart) / 0.06))
                            sp.volume = targetVol * u
                            oldPlayer?.volume = oldStartVol * (1.0 - u)
                            if u >= 1.0 || self.player !== sp {
                                tmr.invalidate()
                                sp.volume = targetVol
                                oldPlayer?.pause()
                                oldPlayer?.replaceCurrentItem(with: nil)
                            }
                        }
                        RunLoop.main.add(fadeTimer, forMode: .common)

                        self.scheduleDelayedAudioCache(streamUrl: streamUrl, rawUrl: finalUrl, ua: built.ua, mimeHint: finalLossless ? "audio/flac" : "")
                        self.syncAVQueueNextItem()
                        self.preloadUpcomingFromQueue()
                        self.emitControlsWithExtra(
                            "quality-switched",
                            positionMs: Int(liveSec * 1000.0),
                            extra: [
                                "quality": tier,
                                "lossless": finalLossless,
                                "format": Self.formatLabelForUrl(finalUrl, lossless: finalLossless)
                            ]
                        )
                        self.emitStateSync()
                    }
                }
            }
        }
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
        cancelBackgroundLosslessPrewarm()
        cancelShadowQualitySwitch()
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
        cancelBackgroundLosslessPrewarm()
        cancelShadowQualitySwitch()
        triedOnDeviceResolve = true
        midSongRecoveryCount += 1
        resolvingOnDevice = true
        errorSent = false
        if !currentVideoId.isEmpty && midSongRecoveryCount > 1 {
            failedVideoIds.insert(currentVideoId)
        }
        Self.invalidateResolvedCacheForTrack(videoId: currentVideoId, title: currentTitle, artist: currentArtist, failedUrl: currentUrl)
        Self.evictCachedAudioFile(videoId: currentVideoId, title: currentTitle, artist: currentArtist, isrc: currentIsrc, qualityTier: prefQuality)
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
        let qTier = prefQuality
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let rs = Self.resolveStreamForPlayback(videoId: vid, candidates: cands, title: tTitle, artist: tArtist, expectedDurationMs: expDur, excludedVids: excl, isrc: tIsrc, qualityTier: qTier)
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
                    self.startPlayer(with: streamUrl, rawUrl: rs.url, userAgent: rs.userAgent, isLossless: Self.isLosslessUrlOrMime(rs.url, mime: rs.mimeType))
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
            guard let self = self else { return }
            if self.resolvingOnDevice {
                let posMsInt = Int(max(0, max(self.pendingSeekMs, self.lastKnownPositionMs)))
                let durMsInt = Int(max(0, self.fallbackDurationMs))
                self.notifyListeners("muchiProgress", data: [
                    "positionMs": posMsInt,
                    "durationMs": durMsInt,
                    "playing": true
                ])
                if self.appInForeground {
                    self.bridge?.webView?.evaluateJavaScript(
                        "window._onMuchiNativeProgress&&window._onMuchiNativeProgress({positionMs:\(posMsInt),durationMs:\(durMsInt),playing:true});",
                        completionHandler: nil
                    )
                }
                return
            }
            guard let p = self.player, let item = self.currentItem else { return }
            if item.status == .failed && !self.errorSent {
                var errPosMs = max(self.pendingSeekMs, self.lastKnownPositionMs)
                let cur = p.currentTime()
                if cur.isNumeric && cur.seconds.isFinite && cur.seconds > 0 {
                    errPosMs = max(errPosMs, cur.seconds * 1000.0)
                }
                Self.invalidateResolvedCacheForTrack(videoId: self.currentVideoId, title: self.currentTitle, artist: self.currentArtist, failedUrl: self.currentUrl)
                if let urlAsset = item.asset as? AVURLAsset, urlAsset.url.isFileURL {
                    Self.evictCachedAudioFile(videoId: self.currentVideoId, title: self.currentTitle, artist: self.currentArtist, isrc: self.currentIsrc, qualityTier: self.prefQuality)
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
            let nowCfa = CFAbsoluteTimeGetCurrent()
            if item.status == .readyToPlay && self.pendingSeekMs > 0 && self.pendingSeekReadyAt <= 0 {
                self.pendingSeekReadyAt = nowCfa
            }
            let seekElapsed = self.pendingSeekReadyAt > 0 ? (nowCfa - self.pendingSeekReadyAt) : 0
            let totalWaitElapsed = self.pendingSeekSetAt > 0 ? (nowCfa - self.pendingSeekSetAt) : 0
            let waitingForSeek = self.pendingSeekMs > 0 && (
                item.status != .readyToPlay
                || (posSec < 0.5 && self.pendingSeekMs >= 1000.0 && seekElapsed < 3.5)
                || (abs(posSec * 1000.0 - self.pendingSeekMs) >= 4000.0 && seekElapsed < 2.2)
            ) && totalWaitElapsed < 10.0
            if waitingForSeek {
                posSec = self.pendingSeekMs / 1000.0
            } else if posSec > 0 {
                self.lastKnownPositionMs = posSec * 1000.0
                if self.pendingSeekMs > 0 && (abs(posSec * 1000.0 - self.pendingSeekMs) < 4000.0 || seekElapsed >= 2.2 || totalWaitElapsed >= 10.0) {
                    self.pendingSeekMs = 0
                    self.pendingSeekReadyAt = 0
                }
            } else if self.pendingSeekMs > 0 && (seekElapsed >= 3.5 || totalWaitElapsed >= 10.0) {
                self.pendingSeekMs = 0
                self.pendingSeekReadyAt = 0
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
            if self.appInForeground {
                self.bridge?.webView?.evaluateJavaScript(
                    "window._onMuchiNativeProgress&&window._onMuchiNativeProgress({positionMs:\(posMsInt),durationMs:\(durMsInt),playing:\(isPlayingNow ? "true" : "false")});",
                    completionHandler: nil
                )
            }
            let durSec = rawDurMs > 0 ? (rawDurMs / 1000.0) : 0
            let npPlayingChanged = (self.lastNpPlaying != isPlayingNow)
            let npDurChanged = (durSec > 0 && abs(durSec - self.lastNpDurationSec) >= 2.0)
            let npJump = (abs(posSec - self.lastNpElapsedSec) >= 15.0)
            let npTimeDue = (nowCfa - self.lastNpElapsedUpdatedAt >= 15.0)
            if npPlayingChanged || npDurChanged || npJump || npTimeDue {
                var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
                info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = posSec
                info[MPNowPlayingInfoPropertyPlaybackRate] = isPlayingNow ? 1 : 0
                if durSec > 0 {
                    info[MPMediaItemPropertyPlaybackDuration] = durSec
                    self.lastNpDurationSec = durSec
                }
                MPNowPlayingInfoCenter.default().nowPlayingInfo = info
                self.lastNpElapsedUpdatedAt = nowCfa
                self.lastNpElapsedSec = posSec
                self.lastNpPlaying = isPlayingNow
            }
            if isPlayingNow {
                if nowCfa - self.lastPersistedAt >= 5.0 {
                    self.lastPersistedAt = nowCfa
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
            Self.preloadStream(videoId: nt.videoId, candidates: nt.candidates, title: nt.title, artist: nt.artist, isrc: nt.isrc, qualityTier: prefQuality)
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
            if let nextAV = queuedAVNextItem,
               let queuedT = queuedAVNextTrack,
               queuedT.sameAs(target),
               let p = player,
               p.items().contains(nextAV) {
                p.advanceToNextItem()
                if p.currentItem === nextAV {
                    commitAVQueueAutoAdvance(nextAV)
                    if needRefill {
                        maybeRefillQueueNatively(advanceAfter: false)
                    }
                    return
                }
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

    private static func parseDurationTextMs(_ rawText: String) -> Double {
        let parts = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: ":")
            .compactMap { Double($0) }
        guard !parts.isEmpty else { return 0 }
        var totalSec: Double = 0
        for val in parts {
            totalSec = totalSec * 60.0 + val
        }
        return totalSec > 0 ? totalSec * 1000.0 : 0
    }

    private static func extractInnertubeText(_ node: Any?) -> String {
        guard let dict = node as? [String: Any] else { return "" }
        if let simple = dict["simpleText"] as? String, !simple.isEmpty {
            return simple
        }
        if let runs = dict["runs"] as? [[String: Any]] {
            return runs.compactMap { $0["text"] as? String }.joined()
        }
        if let content = dict["content"] as? String, !content.isEmpty {
            return content
        }
        return ""
    }

    private static func collectInnertubeNextTracks(_ node: Any, into out: inout [NativeQueueTrack], seenVids: inout Set<String>, limit: Int) {
        if out.count >= limit { return }
        if let arr = node as? [Any] {
            for item in arr {
                if out.count >= limit { break }
                collectInnertubeNextTracks(item, into: &out, seenVids: &seenVids, limit: limit)
            }
            return
        }
        guard let dict = node as? [String: Any] else { return }
        if let panel = dict["playlistPanelVideoRenderer"] as? [String: Any],
           let vid = (panel["videoId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           vid.count == 11,
           !seenVids.contains(vid) {
            let title = extractInnertubeText(panel["title"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let artistRaw = extractInnertubeText(panel["longBylineText"]).isEmpty
                ? extractInnertubeText(panel["shortBylineText"])
                : extractInnertubeText(panel["longBylineText"])
            let artist = artistRaw.components(separatedBy: "•").first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let durMs = parseDurationTextMs(extractInnertubeText(panel["lengthText"]))
            var artUrl = "https://i.ytimg.com/vi/\(vid)/hqdefault.jpg"
            if let thumbObj = panel["thumbnail"] as? [String: Any],
               let thumbs = thumbObj["thumbnails"] as? [[String: Any]],
               let lastU = thumbs.last?["url"] as? String, lastU.hasPrefix("http") {
                artUrl = lastU
            }
            if !title.isEmpty && (durMs <= 0 || (durMs >= 45000 && durMs <= 900000)) {
                seenVids.insert(vid)
                out.append(NativeQueueTrack(
                    id: "yt:\(vid)",
                    title: title,
                    artist: artist,
                    artwork: artUrl,
                    videoId: vid,
                    candidates: "",
                    isrc: "",
                    source: "youtube",
                    url: "yt:\(vid)",
                    trackId: "",
                    stationId: "",
                    durationMs: durMs
                ))
            }
        }
        for val in dict.values {
            if out.count >= limit { break }
            if val is [String: Any] || val is [Any] {
                collectInnertubeNextTracks(val, into: &out, seenVids: &seenVids, limit: limit)
            }
        }
    }

    private static func fetchOnDeviceRelatedTracks(seed: NativeQueueTrack) -> [NativeQueueTrack] {
        var vid = seed.videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        if vid.isEmpty {
            let q = "\(seed.title) \(seed.artist)".trimmingCharacters(in: .whitespacesAndNewlines)
            if !q.isEmpty {
                vid = searchInnertubeVideoIds(q).first ?? ""
            }
        }
        guard !vid.isEmpty else { return [] }
        var collected: [NativeQueueTrack] = []
        var seenVids: Set<String> = [vid]

        let attempts: [(urlStr: String, clientName: String, clientVer: String, origin: String, playlistId: String)] = [
            ("https://music.youtube.com/youtubei/v1/next?prettyPrint=false", "WEB_REMIX", "1.20250310.01.00", "https://music.youtube.com", "RDAMVM\(vid)"),
            ("https://www.youtube.com/youtubei/v1/next?prettyPrint=false", "WEB", "2.20250310.01.00", "https://www.youtube.com", "RD\(vid)")
        ]
        for att in attempts {
            guard collected.count < 10, let url = URL(string: att.urlStr) else { continue }
            var req = URLRequest(url: url, timeoutInterval: 4.5)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(att.origin, forHTTPHeaderField: "Origin")
            req.setValue("\(att.origin)/", forHTTPHeaderField: "Referer")
            req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
            let bodyObj: [String: Any] = [
                "context": [
                    "client": [
                        "clientName": att.clientName,
                        "clientVersion": att.clientVer,
                        "hl": "en",
                        "gl": "US"
                    ]
                ],
                "videoId": vid,
                "playlistId": att.playlistId,
                "enablePersistentPlaylistPanel": true,
                "isAudioOnly": true
            ]
            req.httpBody = try? JSONSerialization.data(withJSONObject: bodyObj)
            let sem = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: req) { data, response, _ in
                defer { sem.signal() }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let data = data,
                      let root = try? JSONSerialization.jsonObject(with: data) else { return }
                collectInnertubeNextTracks(root, into: &collected, seenVids: &seenVids, limit: 15)
            }.resume()
            _ = sem.wait(timeout: .now() + 4.8)
        }
        return collected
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

        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self = self else { return }
            let related = Self.fetchOnDeviceRelatedTracks(seed: s)
            var addedCount = 0
            self.queueLock.lock()
            for cand in related {
                if !self.nativeQueue.contains(where: { $0.sameAs(cand) }) && !s.sameAs(cand) {
                    self.nativeQueue.append(cand)
                    addedCount += 1
                    if addedCount >= 15 { break }
                }
            }
            if addedCount > 0 {
                self.queueStateVersion += 1
            }
            self.queueRefillInFlight = false
            self.queueLock.unlock()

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
        }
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
            guard self.appInForeground else { return }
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

    /* ── On-device YouTube InnerTube + Faraday m4a resolver (iOS) ──── */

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

    private static func stripNonWordUnicode(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        let scalars = raw.unicodeScalars.map { s -> UnicodeScalar in
            if CharacterSet.alphanumerics.contains(s) {
                return s
            }
            return UnicodeScalar(32)
        }
        return String(String.UnicodeScalarView(scalars))
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func normalizeUnicodeForMatch(_ raw: String) -> String {
        let pre = raw.precomposedStringWithCompatibilityMapping
            .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
            .lowercased()
        return stripNonWordUnicode(pre)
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
        let combinedMeta = normalizeUnicodeForMatch("\(gotT) \(gotA) \(gotD)")

        let wantIsRemix = "\(wantTitleRaw) \(wantArtistRaw)".range(of: "\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|edit|remake|karaoke|instrumental|live|acoustic|lullaby|8-bit|orchestra|symphony|piano)\\b", options: .regularExpression) != nil
        if !wantIsRemix {
            if "\(gotT) \(gotA)".range(of: "\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|bass\\s*boosted|karaoke|instrumental|tribute|parody|reaction|ringtone|lullaby|8-bit|bardcore|medieval|symphony|orchestra)\\b", options: .regularExpression) != nil {
                return false
            }
        }

        if !wantTitleRaw.isEmpty {
            let foldedWant = wantTitleRaw
                .precomposedStringWithCompatibilityMapping
                .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .lowercased()
                .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "\\b(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remastered|version)\\b.*$", with: " ", options: .regularExpression)
            let coreWantTitle = stripNonWordUnicode(foldedWant)
            let foldedGot = gotT
                .precomposedStringWithCompatibilityMapping
                .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .lowercased()
            let gotTitleFullClean = stripNonWordUnicode(foldedGot)
            let gotTitleCoreClean = stripNonWordUnicode(
                foldedGot
                    .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remaster(?:ed)?|version)[^)\\]]*[)\\]]", with: " ", options: .regularExpression)
                    .replacingOccurrences(of: "\\b(?:feat\\.?|ft\\.?|featuring)\\b.*$", with: " ", options: .regularExpression)
            )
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
            let cleanGotAuthor = gotA.replacingOccurrences(of: "(?:vevo|\\s*-\\s*topic|\\bofficial\\b|\\bmusic\\b|\\brecords\\b)", with: "", options: [.regularExpression, .caseInsensitive])
            let combinedWithCleanAuthor = "\(combinedMeta) \(normalizeUnicodeForMatch(cleanGotAuthor))"
            let cleanedWant = wantArtistRaw
                .replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "(?i)\\b(feat\\.?|ft\\.?|featuring|with)\\b", with: ",", options: .regularExpression)
            let artistCandidates = cleanedWant.components(separatedBy: CharacterSet(charactersIn: ",&/"))
            var anyArtistChecked = false
            var anyArtistMatched = false
            let combinedNoSpace = combinedWithCleanAuthor.replacingOccurrences(of: " ", with: "")
            for rawCand in artistCandidates {
                let candArtist = normalizeUnicodeForMatch(rawCand)
                if candArtist.count < 2 { continue }
                anyArtistChecked = true
                let candNoSpace = candArtist.replacingOccurrences(of: " ", with: "")
                if combinedWithCleanAuthor.contains(candArtist) || (!candNoSpace.isEmpty && combinedNoSpace.contains(candNoSpace)) {
                    anyArtistMatched = true
                    break
                }
                let artTokens = candArtist.components(separatedBy: .whitespaces).filter { $0.count >= 2 && !["the", "and", "band", "dj", "mc", "lil", "young"].contains($0) }
                if !artTokens.isEmpty && artTokens.allSatisfy({ combinedWithCleanAuthor.contains($0) }) {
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
    private static var isrcLosslessCache: [String: CachedStream] = [:]
    private static let cacheTTL: TimeInterval = 20 * 60
    private static let isrcLosslessTTL: TimeInterval = 25 * 60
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

    private static let cachedAudioExts = ["flac", "wav", "mp3", "m4a"]

    public static func normalizeQualityTier(_ raw: String?) -> String {
        let q = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q == "lossless" || q == "flac" || q == "hires" || q == "hi_res" { return "lossless" }
        if q == "high" || q == "high_m4a" || q == "m4a" || q == "aac" { return "high_m4a" }
        if q == "standard" || q == "mp3" { return "standard" }
        if q == "data_saver" || q == "low" || q == "opus" { return "data_saver" }
        return "auto"
    }

    private static func qualityCacheKeySuffix(_ tier: String) -> String {
        let norm = normalizeQualityTier(tier)
        return (norm == "auto" || norm == "high_m4a") ? "" : "::q_\(norm)"
    }

    private static func qualityCachePrefix(_ tier: String) -> String {
        let norm = normalizeQualityTier(tier)
        return (norm == "auto" || norm == "high_m4a") ? "" : "q_\(norm)_"
    }

    private static func isLosslessUrlOrMime(_ urlStr: String, mime: String) -> Bool {
        let lowU = urlStr.lowercased()
        let lowM = mime.lowercased()
        if lowM.contains("flac") || lowM.contains("wav") || lowM.contains("wave") || lowM.contains("alac") || lowM.contains("lossless") {
            return true
        }
        return lowU.contains(".flac") || lowU.contains(".wav") || lowU.contains("audio/flac") || lowU.contains("audio/wav") || lowU.contains("quality=lossless")
    }

    private static func cacheExtensionForMime(_ mime: String, rawUrl: String) -> String {
        let lowM = mime.lowercased()
        let lowU = rawUrl.lowercased()
        if lowM.contains("flac") || lowU.contains(".flac") { return "flac" }
        if lowM.contains("wav") || lowM.contains("wave") || lowU.contains(".wav") { return "wav" }
        if lowM.contains("mpeg") || lowM.contains("mp3") || lowU.contains(".mp3") { return "mp3" }
        return "m4a"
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
        for item in items where cachedAudioExts.contains(item.pathExtension.lowercased()) {
            let key = item.deletingPathExtension().lastPathComponent
            if key.isEmpty || key != sanitizeAudioCacheKey(key) || !isCompleteAudioCacheFile(item) {
                try? fm.removeItem(at: item)
            } else {
                validCanonicalKeys.insert(key)
            }
        }
        for item in items where item != marker {
            let ext = item.pathExtension.lowercased()
            if ext == "meta" {
                let key = item.deletingPathExtension().lastPathComponent
                if !validCanonicalKeys.contains(key) { try? fm.removeItem(at: item) }
            } else if ext == "alias" {
                let canonicalKey = readAudioCacheAlias(item)
                if !validCanonicalKeys.contains(canonicalKey) { try? fm.removeItem(at: item) }
            } else if !cachedAudioExts.contains(ext) {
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

    private static func audioCacheVideoKey(_ videoId: String, _ qualityTier: String = "auto") -> String {
        let clean = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        let qPref = qualityCachePrefix(qualityTier)
        return clean.isEmpty ? "" : sanitizeAudioCacheKey("\(qPref)vid_\(clean)")
    }

    private static func audioCacheQueryKey(_ title: String, _ artist: String, _ qualityTier: String = "auto") -> String {
        let query = queryCacheKey(title: title, artist: artist)
        let qPref = qualityCachePrefix(qualityTier)
        return query.isEmpty ? "" : sanitizeAudioCacheKey("\(qPref)\(query)")
    }

    private static func audioCacheIsrcKey(_ isrc: String, _ qualityTier: String = "auto") -> String {
        let clean = isrc.trimmingCharacters(in: .whitespacesAndNewlines)
        let qPref = qualityCachePrefix(qualityTier)
        return clean.isEmpty ? "" : sanitizeAudioCacheKey("\(qPref)isrc_\(clean.uppercased())")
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
        return audioCacheCanonicalSongKey(title, artist, "auto")
    }

    private static func audioCacheCanonicalSongKey(_ title: String, _ artist: String, _ qualityTier: String) -> String {
        let coreTitle = stripCacheDecorations(title)
        guard !coreTitle.isEmpty else { return "" }
        let strippedArtist = artist.replacingOccurrences(
            of: "\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b)\\s*.*$",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        let coreArtist = stripCacheDecorations(strippedArtist)
        let qPref = qualityCachePrefix(qualityTier)
        return sanitizeAudioCacheKey("\(qPref)song_\(coreTitle)_\(coreArtist)")
    }

    private static func audioCacheKeys(videoId: String, title: String, artist: String, isrc: String, qualityTier: String = "auto") -> Set<String> {
        var keys = Set<String>()
        let vidKey = audioCacheVideoKey(videoId, qualityTier)
        let queryKey = audioCacheQueryKey(title, artist, qualityTier)
        let isrcKey = audioCacheIsrcKey(isrc, qualityTier)
        let songKey = audioCacheCanonicalSongKey(title, artist, qualityTier)
        if !vidKey.isEmpty { keys.insert(vidKey) }
        if !queryKey.isEmpty { keys.insert(queryKey) }
        if !isrcKey.isEmpty { keys.insert(isrcKey) }
        if !songKey.isEmpty { keys.insert(songKey) }
        return keys
    }

    private static func canonicalAudioCacheKey(videoId: String, title: String, artist: String, isrc: String, qualityTier: String = "auto") -> String {
        let vidKey = audioCacheVideoKey(videoId, qualityTier)
        if !vidKey.isEmpty { return vidKey }
        let queryKey = audioCacheQueryKey(title, artist, qualityTier)
        if !queryKey.isEmpty { return queryKey }
        let isrcKey = audioCacheIsrcKey(isrc, qualityTier)
        if !isrcKey.isEmpty { return isrcKey }
        return audioCacheCanonicalSongKey(title, artist, qualityTier)
    }

    private static func audioCacheFile(_ dir: URL, _ key: String) -> URL? {
        guard !key.isEmpty else { return nil }
        for ext in cachedAudioExts {
            let cand = dir.appendingPathComponent("\(key).\(ext)")
            if FileManager.default.fileExists(atPath: cand.path) {
                return cand
            }
        }
        return nil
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

    public static func getCachedAudioFile(videoId: String, title: String, artist: String, isrc: String = "", qualityTier: String = "") -> URL? {
        guard let dir = getAudioCacheDir() else { return nil }
        let tier = normalizeQualityTier(qualityTier.isEmpty ? sharedPrefQuality : qualityTier)
        let keys = [
            audioCacheVideoKey(videoId, tier),
            audioCacheQueryKey(title, artist, tier),
            audioCacheIsrcKey(isrc, tier),
            audioCacheCanonicalSongKey(title, artist, tier)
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
            for ext in cachedAudioExts {
                try? fm.removeItem(at: dir.appendingPathComponent("\(canonicalKey).\(ext)"))
            }
            try? fm.removeItem(at: dir.appendingPathComponent("\(canonicalKey).meta"))
            removeAliasesForCanonical(dir, canonicalKey)
        }
        try? fm.removeItem(at: alias)
    }

    public static func evictCachedAudioFile(videoId: String, title: String, artist: String, isrc: String = "", qualityTier: String = "auto") {
        // Invalidation is also a cancellation boundary: a stale URLSession task
        // must not publish a replacement after this method removes the artifact.
        cancelAudioCacheDownload(videoId: videoId, title: title, artist: artist, isrc: isrc)
        guard let dir = getAudioCacheDir() else { return }
        cacheLock.lock()
        var removed = Set<String>()
        deleteAudioCacheKey(dir, audioCacheVideoKey(videoId, qualityTier), &removed)
        deleteAudioCacheKey(dir, audioCacheQueryKey(title, artist, qualityTier), &removed)
        deleteAudioCacheKey(dir, audioCacheIsrcKey(isrc, qualityTier), &removed)
        deleteAudioCacheKey(dir, audioCacheCanonicalSongKey(title, artist, qualityTier), &removed)
        cacheLock.unlock()
    }

    private static func deleteAudioCacheArtifact(_ dir: URL, _ canonicalKey: String) {
        guard !canonicalKey.isEmpty else { return }
        let fm = FileManager.default
        for ext in cachedAudioExts {
            try? fm.removeItem(at: dir.appendingPathComponent("\(canonicalKey).\(ext)"))
        }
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
        for url in urls where cachedAudioExts.contains(url.pathExtension.lowercased()) {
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
            if fm.fileExists(atPath: target.path) { try? fm.removeItem(at: target) }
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
        let tiers = ["auto", "lossless", "standard", "data_saver"]
        for t in tiers {
            for key in audioCacheKeys(videoId: videoId, title: title, artist: artist, isrc: isrc, qualityTier: t) {
                if let state = activeAudioCacheDownloads[key], seen.insert(ObjectIdentifier(state)).inserted {
                    states.append(state)
                }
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
                                                    isrc: String, expectedDurationMs: Double, mimeHint: String = "",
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
            let respMime = (http.value(forHTTPHeaderField: "Content-Type") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let effMime = !respMime.isEmpty ? respMime : mimeHint
            let cacheExt = cacheExtensionForMime(effMime, rawUrl: rawTargetUrl)
            let isLosslessCache = (cacheExt == "flac" || cacheExt == "wav")
            let completeEnough = written >= minUncappedAudioCacheBytes
                && (isLosslessCache ? written < 120 * 1024 * 1024 : written < 45 * 1024 * 1024)
                && written != 983040
                && (expectedBytes <= 0 || written >= (expectedBytes * 98) / 100)
            guard completeEnough, !isAudioCacheDownloadCancelled(state) else { return }
            let targetUrl = dir.appendingPathComponent("\(primaryKey).\(cacheExt)")
            cacheLock.lock()
            if !state.cancelled && !isCompleteAudioCacheFile(targetUrl) {
                for ext in cachedAudioExts {
                    let oldCand = dir.appendingPathComponent("\(primaryKey).\(ext)")
                    if fm.fileExists(atPath: oldCand.path) { try? fm.removeItem(at: oldCand) }
                }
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
                                               isrc: String = "", expectedDurationMs: Double = 0,
                                               qualityTier: String = "auto", mimeType: String = "") {
        // Never attempt to cache infinite live radio streams or non-HLS M3U radio playlists.
        let decodedRawUrl = rawUrl.removingPercentEncoding ?? rawUrl
        let lowerRawUrl = decodedRawUrl.lowercased()
        let isHls = lowerRawUrl.contains(".m3u8") || mimeType.lowercased().contains("mpegurl")
        if lowerRawUrl.contains("/radio/") || lowerRawUrl.contains(":8000/") || lowerRawUrl.contains(":8080/")
            || lowerRawUrl.contains(".pls") || (lowerRawUrl.contains(".m3u") && !isHls) {
            return
        }
        let tier = normalizeQualityTier(qualityTier)
        if getCachedAudioFile(videoId: videoId, title: title, artist: artist, isrc: isrc, qualityTier: tier) != nil { return }
        let primaryKey = canonicalAudioCacheKey(videoId: videoId, title: title, artist: artist, isrc: isrc, qualityTier: tier)
        let cacheKeys = audioCacheKeys(videoId: videoId, title: title, artist: artist, isrc: isrc, qualityTier: tier)
        guard !primaryKey.isEmpty, !cacheKeys.isEmpty,
              let state = claimAudioCacheDownload(primaryKey, cacheKeys) else { return }

        let vid = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanIsrc = isrc.trimmingCharacters(in: .whitespacesAndNewlines)
        let isGoogleStream = rawUrl.contains("googlevideo.com") || lowerRawUrl.contains("googlevideo.com")
            || rawUrl.contains("c=IOS") || rawUrl.contains("c=ANDROID")

        if isHls || isGoogleStream {
            // Resolve a non-competing progressive CDN sibling directly on-device (zero backend proxy).
            DispatchQueue.global(qos: .utility).async {
                guard !isAudioCacheDownloadCancelled(state) else {
                    releaseAudioCacheDownload(state)
                    return
                }
                let alt = resolveStreamForDownload(
                    videoId: vid,
                    candidates: "",
                    title: cleanTitle,
                    artist: cleanArtist,
                    expectedDurationMs: expectedDurationMs,
                    isrc: cleanIsrc,
                    qualityTier: tier
                )
                if let alt = alt,
                   !alt.url.isEmpty,
                   !alt.url.lowercased().contains(".m3u8"),
                   let altUrl = URL(string: alt.url) {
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
                        expectedDurationMs: expectedDurationMs,
                        mimeHint: alt.mimeType
                    ) { published in
                        if published || isAudioCacheDownloadCancelled(state) || isHls {
                            releaseAudioCacheDownload(state)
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
                            expectedDurationMs: expectedDurationMs,
                            mimeHint: mimeType
                        ) { _ in
                            releaseAudioCacheDownload(state)
                        }
                    }
                } else if !isHls {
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
                        expectedDurationMs: expectedDurationMs,
                        mimeHint: mimeType
                    ) { _ in
                        releaseAudioCacheDownload(state)
                    }
                } else {
                    releaseAudioCacheDownload(state)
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
            expectedDurationMs: expectedDurationMs,
            mimeHint: mimeType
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

    private static func normalizeIsrcKey(_ raw: String) -> String {
        let norm = raw.replacingOccurrences(of: "[^A-Za-z0-9]", with: "", options: .regularExpression).uppercased()
        return norm.count >= 10 ? norm : ""
    }

    private static func getCachedLosslessByIsrc(_ isrc: String) -> ResolvedStream? {
        let key = normalizeIsrcKey(isrc)
        guard !key.isEmpty else { return nil }
        cacheLock.lock()
        defer { cacheLock.unlock() }
        guard let hit = isrcLosslessCache[key] else { return nil }
        if hit.expiresAt <= Date() {
            isrcLosslessCache.removeValue(forKey: key)
            return nil
        }
        return hit.stream
    }

    private static func putCachedLosslessByIsrc(_ isrc: String, _ stream: ResolvedStream) {
        let key = normalizeIsrcKey(isrc)
        guard !key.isEmpty, !stream.url.isEmpty else { return }
        cacheLock.lock()
        if isrcLosslessCache.count >= 500 {
            isrcLosslessCache.removeAll()
        }
        isrcLosslessCache[key] = CachedStream(stream: stream, expiresAt: Date().addingTimeInterval(isrcLosslessTTL))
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
            let matchingIsrcKeys = isrcLosslessCache.compactMap { (k, v) in v.stream.url == failedUrl ? k : nil }
            for k in matchingIsrcKeys {
                isrcLosslessCache.removeValue(forKey: k)
            }
        }
        cacheLock.unlock()
    }

    public static func invalidateResolvedCacheForFailedUrl(_ failedUrl: String) {
        let trimmed = failedUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        cacheLock.lock()
        let matchingKeys = resolvedCache.compactMap { (k, v) in v.stream.url == trimmed ? k : nil }
        for k in matchingKeys {
            resolvedCache.removeValue(forKey: k)
        }
        let matchingIsrcKeys = isrcLosslessCache.compactMap { (k, v) in v.stream.url == trimmed ? k : nil }
        for k in matchingIsrcKeys {
            isrcLosslessCache.removeValue(forKey: k)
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

    public static func preloadStream(videoId: String, candidates: String, title: String, artist: String, isrc: String = "", qualityTier: String = "") {
        let tier = normalizeQualityTier(qualityTier.isEmpty ? sharedPrefQuality : qualityTier)
        let suffix = qualityCacheKeySuffix(tier)
        let vid = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        if vid.isEmpty && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return }
        if !vid.isEmpty, let existing = getCachedStream("\(vid)\(suffix)") {
            prefetchHeadBytes(url: existing.url, userAgent: existing.userAgent)
            DispatchQueue.main.async {
                sharedInstance?.syncAVQueueNextItem()
            }
            return
        }
        let qKey = queryCacheKey(title: title, artist: artist)
        if !qKey.isEmpty, let existing = getCachedStream("\(qKey)\(suffix)") {
            prefetchHeadBytes(url: existing.url, userAgent: existing.userAgent)
            DispatchQueue.main.async {
                sharedInstance?.syncAVQueueNextItem()
            }
            return
        }
        DispatchQueue.global(qos: .utility).async {
            if let rs = resolveStreamForPlayback(videoId: vid, candidates: candidates, title: title, artist: artist, isrc: isrc, qualityTier: tier) {
                prefetchHeadBytes(url: rs.url, userAgent: rs.userAgent)
                DispatchQueue.main.async {
                    sharedInstance?.syncAVQueueNextItem()
                }
            }
        }
    }

    public static func resolveStreamFast(videoId: String, candidates: String) -> ResolvedStream? {
        return resolveStreamForPlayback(videoId: videoId, candidates: candidates, title: "", artist: "", qualityTier: sharedPrefQuality)
    }

    private static let losslessCooldownLock = NSLock()
    private static var losslessHostCooldownUntil: [String: Date] = [:]

    private static func isLosslessHostCooledDown(_ host: String) -> Bool {
        losslessCooldownLock.lock()
        defer { losslessCooldownLock.unlock() }
        guard let until = losslessHostCooldownUntil[host] else { return false }
        if until <= Date() {
            losslessHostCooldownUntil.removeValue(forKey: host)
            return false
        }
        return true
    }

    private static func markLosslessHostCooldown(_ host: String) {
        losslessCooldownLock.lock()
        losslessHostCooldownUntil[host] = Date().addingTimeInterval(5 * 60)
        losslessCooldownLock.unlock()
    }

    private static func losslessCandidateMatches(candTitle: String, candArtist: String, candIsrc: String, candDurSec: Double,
                                                 wantIsrc: String, wantTitle: String, wantArtist: String, wantDurSec: Double, allowRemix: Bool) -> Bool {
        if candDurSec > 0 && candDurSec < 45 { return false }
        if wantDurSec > 45 && candDurSec > 0 && abs(candDurSec - wantDurSec) > 6.0 { return false }
        let normCandIsrc = candIsrc.replacingOccurrences(of: "[^A-Za-z0-9]", with: "", options: .regularExpression).uppercased()
        if !wantIsrc.isEmpty && !normCandIsrc.isEmpty {
            return wantIsrc == normCandIsrc
        }
        let gotT = normalizeUnicodeForMatch(candTitle)
        if gotT.isEmpty { return false }
        if !allowRemix && candTitle.lowercased().range(of: "\\b(remix|slowed|reverb|sped\\s*up|nightcore|cover|karaoke|instrumental|8d)\\b", options: .regularExpression) != nil {
            return false
        }
        let gotA = normalizeUnicodeForMatch(candArtist)
        if !wantTitle.isEmpty {
            let coreWant = normalizeUnicodeForMatch(
                wantTitle.replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression)
            )
            if !coreWant.isEmpty {
                let words = coreWant.components(separatedBy: .whitespaces).filter { $0.count >= 2 && !["the", "and", "for", "with"].contains($0) }
                let matched = words.filter { gotT.contains($0) }.count
                let req = max(1, min(words.count, (words.count + 1) / 2))
                if matched < req { return false }
            }
        }
        if !wantArtist.isEmpty && !["various artists", "unknown", "muchi"].contains(wantArtist.lowercased()) {
            let cleanArt = normalizeUnicodeForMatch(wantArtist)
            let tokens = cleanArt.components(separatedBy: .whitespaces).filter { $0.count >= 2 && !["the", "and", "feat", "ft"].contains($0) }
            if !tokens.isEmpty && !tokens.contains(where: { gotA.contains($0) || gotT.contains($0) }) {
                return false
            }
        }
        return true
    }

    private static func probeLosslessStream(isrc: String, title: String, artist: String, expectedDurationMs: Double) -> ResolvedStream? {
        let wantIsrc = normalizeIsrcKey(isrc)
        if !wantIsrc.isEmpty, let cachedIsrc = getCachedLosslessByIsrc(wantIsrc) {
            return cachedIsrc
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        if wantIsrc.isEmpty && cleanTitle.isEmpty { return nil }
        let wantDurSec = expectedDurationMs > 0 ? (expectedDurationMs / 1000.0) : 0
        let allowRemix = cleanTitle.lowercased().range(of: "\\b(remix|slowed|reverb|sped\\s*up|nightcore|cover|karaoke|instrumental)\\b", options: .regularExpression) != nil
        let coreQuery = "\(cleanTitle) \(cleanArtist)".replacingOccurrences(of: "\\s*[\\[(][^)\\]]*[)\\]]", with: " ", options: .regularExpression).replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)

        let lock = NSLock()
        var winner: ResolvedStream?
        var raceAborted = false
        var activeTasks: [URLSessionDataTask] = []
        let doneSem = DispatchSemaphore(value: 0)
        var pending = 0

        let trackTask: (URLSessionDataTask) -> Bool = { t in
            lock.lock()
            let aborted = raceAborted || (winner != nil)
            if !aborted {
                activeTasks.append(t)
            }
            lock.unlock()
            if aborted {
                t.cancel()
                return false
            }
            return true
        }

        let finishTask: () -> Void = {
            lock.lock()
            pending -= 1
            let allDone = pending <= 0
            lock.unlock()
            if allDone { doneSem.signal() }
        }

        let publishWinner: (ResolvedStream) -> Void = { rs in
            lock.lock()
            let first = (winner == nil && !raceAborted)
            if first {
                winner = rs
                raceAborted = true
                let toCancel = activeTasks
                activeTasks.removeAll()
                lock.unlock()
                for t in toCancel { t.cancel() }
                doneSem.signal()
            } else {
                lock.unlock()
            }
        }

        let hifiHosts = [
            "https://tidal.kinoplus.online",
            "https://triton.squid.wtf",
            "https://hifi-one.spotisaver.net",
            "https://hifi-two.spotisaver.net"
        ].filter { !isLosslessHostCooledDown($0) }
        for host in hifiHosts {
            lock.lock()
            pending += 1
            lock.unlock()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { finishTask() }
                let sQ = !wantIsrc.isEmpty ? wantIsrc : coreQuery
                guard let qEnc = sQ.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed), !sQ.isEmpty,
                      let searchUrl = URL(string: "\(host)/search/?s=\(qEnc)") else { return }
                var sReq = URLRequest(url: searchUrl, timeoutInterval: 1.8)
                sReq.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
                sReq.setValue("application/json", forHTTPHeaderField: "Accept")
                let sSem = DispatchSemaphore(value: 0)
                var items: [[String: Any]] = []
                let sTask = URLSession.shared.dataTask(with: sReq) { d, r, err in
                    defer { sSem.signal() }
                    if let http = r as? HTTPURLResponse {
                        if http.statusCode == 403 || http.statusCode == 429 || http.statusCode >= 500 {
                            markLosslessHostCooldown(host)
                        }
                        guard http.statusCode == 200, let d = d,
                              let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return }
                        let dataObj = root["data"] as? [String: Any]
                        items = (dataObj?["items"] as? [[String: Any]]) ?? (root["items"] as? [[String: Any]]) ?? []
                    } else if err != nil {
                        markLosslessHostCooldown(host)
                    }
                }
                if trackTask(sTask) {
                    sTask.resume()
                    _ = sSem.wait(timeout: .now() + 1.85)
                }

                var chosenId = ""
                var chosenDurSec: Double = 0
                for item in items.prefix(12) {
                    let tIdStr = (item["id"] as? Int).map { String($0) } ?? (item["id"] as? String ?? "")
                    if tIdStr.isEmpty { continue }
                    let tTitle = (item["title"] as? String) ?? ""
                    let artObj = item["artist"] as? [String: Any]
                    let artArr = item["artists"] as? [[String: Any]]
                    let tArt = (artObj?["name"] as? String) ?? (artArr?.first?["name"] as? String) ?? ""
                    let tIsrc = (item["isrc"] as? String) ?? ""
                    let tDur = (item["duration"] as? Double) ?? Double((item["duration"] as? Int) ?? 0)
                    if losslessCandidateMatches(candTitle: tTitle, candArtist: tArt, candIsrc: tIsrc, candDurSec: tDur,
                                              wantIsrc: wantIsrc, wantTitle: cleanTitle, wantArtist: cleanArtist,
                                              wantDurSec: wantDurSec, allowRemix: allowRemix) {
                        chosenId = tIdStr
                        chosenDurSec = tDur
                        break
                    }
                }
                if chosenId.isEmpty { return }

                // Parallel HI_RES_LOSSLESS + LOSSLESS racing on this mirror
                let qGroup = DispatchGroup()
                for qParam in ["HI_RES_LOSSLESS", "LOSSLESS"] {
                    lock.lock()
                    let alreadyAborted = raceAborted || (winner != nil)
                    lock.unlock()
                    if alreadyAborted { break }
                    guard let trackUrl = URL(string: "\(host)/track/?id=\(chosenId)&quality=\(qParam)") else { continue }
                    qGroup.enter()
                    DispatchQueue.global(qos: .userInitiated).async {
                        defer { qGroup.leave() }
                        var tReq = URLRequest(url: trackUrl, timeoutInterval: 1.8)
                        tReq.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
                        let tSem = DispatchSemaphore(value: 0)
                        var resolvedStreamUrl = ""
                        var resolvedMime = "audio/flac"
                        let tTask = URLSession.shared.dataTask(with: tReq) { d, r, err in
                            defer { tSem.signal() }
                            if let http = r as? HTTPURLResponse {
                                if http.statusCode == 403 || http.statusCode == 429 || http.statusCode >= 500 {
                                    markLosslessHostCooldown(host)
                                }
                                guard http.statusCode == 200, let d = d,
                                      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return }
                                let dataObj = root["data"] as? [String: Any]
                                if let u = (dataObj?["url"] as? String) ?? (root["OriginalTrackUrl"] as? String) ?? (root["url"] as? String), u.hasPrefix("http") {
                                    resolvedStreamUrl = u
                                } else if let mB64 = (dataObj?["manifest"] as? String) ?? (root["manifest"] as? String),
                                          let mData = Data(base64Encoded: mB64) {
                                    if let mJson = (try? JSONSerialization.jsonObject(with: mData)) as? [String: Any] {
                                        if let urls = mJson["urls"] as? [String], let firstU = urls.first, firstU.hasPrefix("http") {
                                            resolvedStreamUrl = firstU
                                        }
                                        if let mMime = mJson["mimeType"] as? String, !mMime.isEmpty {
                                            resolvedMime = mMime
                                        }
                                    }
                                }
                            } else if err != nil {
                                markLosslessHostCooldown(host)
                            }
                        }
                        if trackTask(tTask) {
                            tTask.resume()
                            _ = tSem.wait(timeout: .now() + 1.85)
                        }
                        if !resolvedStreamUrl.isEmpty {
                            let rs = ResolvedStream(url: resolvedStreamUrl, userAgent: defaultUA, durationMs: chosenDurSec * 1000.0, mimeType: resolvedMime, videoId: "")
                            publishWinner(rs)
                        }
                    }
                }
                _ = qGroup.wait(timeout: .now() + 1.9)
            }
        }

        let dabHosts = ["https://dabmusic.xyz", "https://dab.yeet.su"].filter { !isLosslessHostCooledDown($0) }
        for dHost in dabHosts {
            lock.lock()
            pending += 1
            lock.unlock()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { finishTask() }
                let qStr = !wantIsrc.isEmpty ? wantIsrc : coreQuery
                guard !qStr.isEmpty,
                      let qEnc = qStr.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
                      let sUrl = URL(string: "\(dHost)/api/search?q=\(qEnc)&type=track") else { return }
                var sReq = URLRequest(url: sUrl, timeoutInterval: 1.8)
                sReq.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
                let sSem = DispatchSemaphore(value: 0)
                var items: [[String: Any]] = []
                let sTask = URLSession.shared.dataTask(with: sReq) { d, r, err in
                    defer { sSem.signal() }
                    if let http = r as? HTTPURLResponse {
                        if http.statusCode == 403 || http.statusCode == 429 || http.statusCode >= 500 {
                            markLosslessHostCooldown(dHost)
                        }
                        guard http.statusCode == 200, let d = d,
                              let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return }
                        items = (root["tracks"] as? [[String: Any]]) ?? []
                    } else if err != nil {
                        markLosslessHostCooldown(dHost)
                    }
                }
                if trackTask(sTask) {
                    sTask.resume()
                    _ = sSem.wait(timeout: .now() + 1.85)
                }

                var chosenId = ""
                var chosenDurSec: Double = 0
                for item in items.prefix(12) {
                    let tIdStr = (item["id"] as? Int).map { String($0) } ?? (item["id"] as? String ?? "")
                    if tIdStr.isEmpty { continue }
                    let tTitle = (item["title"] as? String) ?? ""
                    let tArt = (item["artist"] as? String) ?? ""
                    let tIsrc = (item["isrc"] as? String) ?? ""
                    let tDur = (item["duration"] as? Double) ?? Double((item["duration"] as? Int) ?? 0)
                    if losslessCandidateMatches(candTitle: tTitle, candArtist: tArt, candIsrc: tIsrc, candDurSec: tDur,
                                              wantIsrc: wantIsrc, wantTitle: cleanTitle, wantArtist: cleanArtist,
                                              wantDurSec: wantDurSec, allowRemix: allowRemix) {
                        chosenId = tIdStr
                        chosenDurSec = tDur
                        break
                    }
                }
                if chosenId.isEmpty { return }
                guard let encId = chosenId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
                      let stUrl = URL(string: "\(dHost)/api/stream?trackId=\(encId)&quality=27") else { return }
                var tReq = URLRequest(url: stUrl, timeoutInterval: 1.8)
                tReq.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
                let tSem = DispatchSemaphore(value: 0)
                var directStreamUrl = ""
                let tTask = URLSession.shared.dataTask(with: tReq) { d, r, err in
                    defer { tSem.signal() }
                    if let http = r as? HTTPURLResponse {
                        if http.statusCode == 403 || http.statusCode == 429 || http.statusCode >= 500 {
                            markLosslessHostCooldown(dHost)
                        }
                        guard http.statusCode == 200, let d = d,
                              let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return }
                        if let u = root["url"] as? String, u.hasPrefix("http") {
                            directStreamUrl = u
                        }
                    } else if err != nil {
                        markLosslessHostCooldown(dHost)
                    }
                }
                if trackTask(tTask) {
                    tTask.resume()
                    _ = tSem.wait(timeout: .now() + 1.85)
                }
                if !directStreamUrl.isEmpty {
                    let rs = ResolvedStream(url: directStreamUrl, userAgent: defaultUA, durationMs: chosenDurSec * 1000.0, mimeType: "audio/flac", videoId: "")
                    publishWinner(rs)
                }
            }
        }

        _ = doneSem.wait(timeout: .now() + 2.0)
        lock.lock()
        raceAborted = true
        let toCancel = activeTasks
        activeTasks.removeAll()
        let out = winner
        lock.unlock()
        for t in toCancel { t.cancel() }
        if let hit = out, !wantIsrc.isEmpty {
            putCachedLosslessByIsrc(wantIsrc, hit)
        }
        return out
    }

    public static func resolveStreamForPlayback(videoId: String, candidates: String, title: String, artist: String, expectedDurationMs: Double = 0, excludedVids: Set<String> = [], isrc: String = "", qualityTier: String = "") -> ResolvedStream? {
        return resolveStreamInternal(
            videoId: videoId,
            candidates: candidates,
            title: title,
            artist: artist,
            expectedDurationMs: expectedDurationMs,
            excludedVids: excludedVids,
            isrc: isrc,
            qualityTier: qualityTier,
            allowProgressiveOnly: false
        )
    }

    public static func resolveStreamForDownload(videoId: String, candidates: String, title: String, artist: String, expectedDurationMs: Double = 0, excludedVids: Set<String> = [], isrc: String = "", qualityTier: String = "") -> ResolvedStream? {
        return resolveStreamInternal(
            videoId: videoId,
            candidates: candidates,
            title: title,
            artist: artist,
            expectedDurationMs: expectedDurationMs,
            excludedVids: excludedVids,
            isrc: isrc,
            qualityTier: qualityTier,
            allowProgressiveOnly: true
        )
    }

    private static func isStreamHitUsable(_ hit: ResolvedStream, expectedDurationMs: Double, allowProgressiveOnly: Bool) -> Bool {
        if hit.url.isEmpty { return false }
        if !isDurationAcceptable(gotDurationMs: hit.durationMs, expectedDurationMs: expectedDurationMs) { return false }
        if allowProgressiveOnly {
            let lowU = hit.url.lowercased()
            let lowM = hit.mimeType.lowercased()
            if lowU.contains(".m3u8") || lowM.contains("mpegurl") {
                return false
            }
        }
        return true
    }

    private static func resolveStreamInternal(videoId: String, candidates: String, title: String, artist: String, expectedDurationMs: Double, excludedVids: Set<String>, isrc: String, qualityTier: String, allowProgressiveOnly: Bool) -> ResolvedStream? {
        let tier = normalizeQualityTier(qualityTier.isEmpty ? sharedPrefQuality : qualityTier)
        let suffix = qualityCacheKeySuffix(tier)
        let primary = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        let qKey = queryCacheKey(title: title, artist: artist)
        let hasExclusions = !excludedVids.isEmpty
        if !primary.isEmpty && (!hasExclusions || !excludedVids.contains(primary)),
           let hit = getCachedStream("\(primary)\(suffix)"),
           isStreamHitUsable(hit, expectedDurationMs: expectedDurationMs, allowProgressiveOnly: allowProgressiveOnly) {
            return hit
        }
        if !qKey.isEmpty && !hasExclusions,
           let hit = getCachedStream("\(qKey)\(suffix)"),
           isStreamHitUsable(hit, expectedDurationMs: expectedDurationMs, allowProgressiveOnly: allowProgressiveOnly) {
            return hit
        }
        var vids: [String] = []
        if !primary.isEmpty && (!hasExclusions || !excludedVids.contains(primary)) { vids.append(primary) }
        for part in candidates.components(separatedBy: ",") {
            let c = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if !c.isEmpty && !vids.contains(c) && (!hasExclusions || !excludedVids.contains(c)) { vids.append(c) }
        }
        for vid in vids {
            if let hit = getCachedStream("\(vid)\(suffix)"),
               isStreamHitUsable(hit, expectedDurationMs: expectedDurationMs, allowProgressiveOnly: allowProgressiveOnly) {
                if !primary.isEmpty { putCachedStream("\(primary)\(suffix)", hit) }
                if !qKey.isEmpty { putCachedStream("\(qKey)\(suffix)", hit) }
                return hit
            }
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanIsrc = isrc.trimmingCharacters(in: .whitespacesAndNewlines)

        // Tier 0: True Lossless (HiFi / DAB FLAC streams) when user requested lossless quality
        if tier == "lossless" && (!cleanIsrc.isEmpty || !cleanTitle.isEmpty) {
            if let llHit = probeLosslessStream(isrc: cleanIsrc, title: cleanTitle, artist: cleanArtist, expectedDurationMs: expectedDurationMs) {
                if !primary.isEmpty { putCachedStream("\(primary)\(suffix)", llHit) }
                if !qKey.isEmpty { putCachedStream("\(qKey)\(suffix)", llHit) }
                return llHit
            }
        }

        // Launch InnerTube search concurrently while probing direct candidate videoIds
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
            if let rs = probeMultipleVideosParallel(Array(vids.prefix(5)), expectedDurationMs: expectedDurationMs, expectedTitle: cleanTitle, expectedArtist: cleanArtist, qualityTier: tier, allowProgressiveOnly: allowProgressiveOnly) {
                if !allowProgressiveOnly || !rs.url.lowercased().contains(".m3u8") {
                    if !primary.isEmpty { putCachedStream("\(primary)\(suffix)", rs) }
                    if !qKey.isEmpty { putCachedStream("\(qKey)\(suffix)", rs) }
                }
                return rs
            }
        }
        if !cleanTitle.isEmpty {
            if startConcurrentSearch {
                _ = searchSem.wait(timeout: .now() + 2.5)
            }
            if searchedVids.isEmpty {
                let q = "\(cleanTitle) \(cleanArtist)".trimmingCharacters(in: .whitespacesAndNewlines)
                searchedVids = searchInnertubeVideoIds(q)
            }
            let freshSearch = searchedVids.filter { !$0.isEmpty && !vids.contains($0) && (!hasExclusions || !excludedVids.contains($0)) }
            for sv in freshSearch where !vids.contains(sv) { vids.append(sv) }
            if !freshSearch.isEmpty,
               let rs = probeMultipleVideosParallel(Array(freshSearch.prefix(8)), expectedDurationMs: expectedDurationMs, expectedTitle: cleanTitle, expectedArtist: cleanArtist, qualityTier: tier, allowProgressiveOnly: allowProgressiveOnly) {
                if !allowProgressiveOnly || !rs.url.lowercased().contains(".m3u8") {
                    if !primary.isEmpty { putCachedStream("\(primary)\(suffix)", rs) }
                    if !qKey.isEmpty { putCachedStream("\(qKey)\(suffix)", rs) }
                }
                return rs
            }
        }

        // Direct on-device non-YouTube fallbacks (SoundCloud + Audius) — zero Cloudflare dependency
        if !cleanTitle.isEmpty {
            if let sc = probeSoundCloudForTitle(title: cleanTitle, artist: cleanArtist, expectedDurationMs: expectedDurationMs) {
                if !primary.isEmpty { putCachedStream("\(primary)\(suffix)", sc) }
                if !qKey.isEmpty { putCachedStream("\(qKey)\(suffix)", sc) }
                return sc
            }
            if let aud = probeAudiusForTitle(title: cleanTitle, artist: cleanArtist) {
                if !primary.isEmpty { putCachedStream("\(primary)\(suffix)", aud) }
                if !qKey.isEmpty { putCachedStream("\(qKey)\(suffix)", aud) }
                return aud
            }
        }
        return nil
    }

    private static func probeMultipleVideosParallel(_ videoIds: [String], expectedDurationMs: Double = 0, expectedTitle: String = "", expectedArtist: String = "", qualityTier: String = "auto", allowProgressiveOnly: Bool = true) -> ResolvedStream? {
        guard !videoIds.isEmpty else { return nil }
        let tier = normalizeQualityTier(qualityTier)
        let suffix = qualityCacheKeySuffix(tier)
        if videoIds.count == 1 {
            let vid = videoIds[0]
            if let hit = getCachedStream("\(vid)\(suffix)"),
               isStreamHitUsable(hit, expectedDurationMs: expectedDurationMs, allowProgressiveOnly: allowProgressiveOnly) { return hit }
            if let rs = probeInnertubeForVideo(vid, expectedDurationMs: expectedDurationMs, expectedTitle: expectedTitle, expectedArtist: expectedArtist, qualityTier: tier, allowProgressiveOnly: allowProgressiveOnly) {
                if !rs.url.lowercased().contains(".m3u8") || !allowProgressiveOnly {
                    putCachedStream("\(vid)\(suffix)", rs)
                }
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
                if let cached = getCachedStream("\(vid)\(suffix)"),
                   isStreamHitUsable(cached, expectedDurationMs: expectedDurationMs, allowProgressiveOnly: allowProgressiveOnly) {
                    found = cached
                } else if let r = probeInnertubeForVideo(vid, expectedDurationMs: expectedDurationMs, expectedTitle: expectedTitle, expectedArtist: expectedArtist, qualityTier: tier, allowProgressiveOnly: allowProgressiveOnly) {
                    if !r.url.lowercased().contains(".m3u8") || !allowProgressiveOnly {
                        putCachedStream("\(vid)\(suffix)", r)
                    }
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

    private struct InnertubeProfile {
        let id: String
        let ver: String
        let ua: String
        let origin: String?
        let body: String
    }

    private static func probeInnertubeForVideo(_ videoId: String, expectedDurationMs: Double = 0, expectedTitle: String = "", expectedArtist: String = "", qualityTier: String = "auto", allowProgressiveOnly: Bool = true) -> ResolvedStream? {
        guard !videoId.isEmpty, let endpoint = URL(string: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false") else { return nil }
        let sts = MuchiFaradayCipher.shared.signatureTimestamp()

        // Wave 1: Direct unencrypted / HLS mobile+VR clients (fastest cold start)
        let wave1Profiles: [InnertubeProfile] = [
            InnertubeProfile(
                id: "28",
                ver: "1.65.10",
                ua: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 14; eureka-user Build/UP1A.231005.007) gzip",
                origin: nil,
                body: "{\"context\":{\"client\":{\"clientName\":\"ANDROID_VR\",\"clientVersion\":\"1.65.10\",\"androidSdkVersion\":34,\"osName\":\"Android\",\"osVersion\":\"14\",\"deviceMake\":\"Oculus\",\"deviceModel\":\"Quest 3\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            ),
            InnertubeProfile(
                id: "5",
                ver: "20.10.4",
                ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)",
                origin: nil,
                body: "{\"context\":{\"client\":{\"clientName\":\"IOS\",\"clientVersion\":\"20.10.4\",\"deviceMake\":\"Apple\",\"deviceModel\":\"iPhone16,2\",\"osName\":\"iPhone\",\"osVersion\":\"18.3.2.22D82\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            ),
            InnertubeProfile(
                id: "28",
                ver: "1.61.48",
                ua: "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
                origin: nil,
                body: "{\"context\":{\"client\":{\"clientName\":\"ANDROID_VR\",\"clientVersion\":\"1.61.48\",\"androidSdkVersion\":32,\"osName\":\"Android\",\"osVersion\":\"12L\",\"deviceMake\":\"Oculus\",\"deviceModel\":\"Quest 3\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            )
        ]
        if let hit = probeInnertubeBatch(videoId: videoId, profiles: wave1Profiles, endpoint: endpoint, expectedDurationMs: expectedDurationMs, expectedTitle: expectedTitle, expectedArtist: expectedArtist, qualityTier: qualityTier, allowProgressiveOnly: allowProgressiveOnly) {
            return hit
        }

        // Wave 2: Embedded/TV clients deobfuscated locally with MetrolistGroup/faraday + JSContext
        let wave2Profiles: [InnertubeProfile] = [
            InnertubeProfile(
                id: "56",
                ver: "1.20250310.01.00",
                ua: defaultUA,
                origin: "https://www.youtube.com",
                body: "{\"context\":{\"client\":{\"clientName\":\"WEB_EMBEDDED_PLAYER\",\"clientVersion\":\"1.20250310.01.00\",\"hl\":\"en\",\"gl\":\"US\"}},\"playbackContext\":{\"contentPlaybackContext\":{\"signatureTimestamp\":\(sts)}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            ),
            InnertubeProfile(
                id: "7",
                ver: "7.20250310.17.00",
                ua: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version",
                origin: "https://www.youtube.com",
                body: "{\"context\":{\"client\":{\"clientName\":\"TVHTML5\",\"clientVersion\":\"7.20250310.17.00\",\"hl\":\"en\",\"gl\":\"US\"}},\"playbackContext\":{\"contentPlaybackContext\":{\"signatureTimestamp\":\(sts)}},\"videoId\":\"\(videoId)\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            )
        ]
        return probeInnertubeBatch(videoId: videoId, profiles: wave2Profiles, endpoint: endpoint, expectedDurationMs: expectedDurationMs, expectedTitle: expectedTitle, expectedArtist: expectedArtist, qualityTier: qualityTier, allowProgressiveOnly: allowProgressiveOnly)
    }

    private static func probeInnertubeBatch(videoId: String, profiles: [InnertubeProfile], endpoint: URL, expectedDurationMs: Double = 0, expectedTitle: String = "", expectedArtist: String = "", qualityTier: String = "auto", allowProgressiveOnly: Bool = true) -> ResolvedStream? {
        let lock = NSLock()
        var winner: ResolvedStream?
        let doneSem = DispatchSemaphore(value: 0)
        var remaining = profiles.count
        let tier = normalizeQualityTier(qualityTier)

        for prof in profiles {
            var req = URLRequest(url: endpoint, timeoutInterval: 3.0)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(prof.id, forHTTPHeaderField: "X-YouTube-Client-Name")
            req.setValue(prof.ver, forHTTPHeaderField: "X-YouTube-Client-Version")
            req.setValue(prof.ua, forHTTPHeaderField: "User-Agent")
            if let orig = prof.origin {
                req.setValue(orig, forHTTPHeaderField: "Origin")
                req.setValue("\(orig)/", forHTTPHeaderField: "Referer")
            }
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
                        var bestM4aBr = (tier == "data_saver") ? Int.max : -1
                        var bestCipherFmt: (url: String?, cipher: String?, br: Int)? = nil
                        var fallbackUrl = ""
                        var fallbackBr = -1

                        for fmt in (adaptive + formats) {
                            guard let mime = (fmt["mimeType"] as? String)?.lowercased(),
                                  mime.hasPrefix("audio/") else { continue }
                            // iOS AVPlayer + AVAssetReader require MP4/M4A/AAC/MP3 (WebM/Opus is not supported natively)
                            guard mime.contains("mp4") || mime.contains("m4a") || mime.contains("aac") || mime.contains("mpeg") || mime.contains("mp3") else { continue }
                            let br = (fmt["bitrate"] as? Int) ?? 0
                            let rawDirectUrl = fmt["url"] as? String
                            let rawCipher = (fmt["signatureCipher"] as? String) ?? (fmt["cipher"] as? String)

                            if let u = rawDirectUrl, !u.isEmpty {
                                let hasEncryptedN = (u.range(of: "(?:^|[?&])n=", options: .regularExpression) != nil)
                                let resolvedU = (hasEncryptedN && (prof.id == "56" || prof.id == "7"))
                                    ? (MuchiFaradayCipher.shared.deobfuscateStreamFormat(directUrl: u, signatureCipher: nil) ?? u)
                                    : u
                                if tier == "data_saver" {
                                    if br >= 48000 && br < bestM4aBr {
                                        bestM4aBr = br
                                        bestM4aUrl = resolvedU
                                    } else if bestM4aUrl.isEmpty && br > fallbackBr {
                                        fallbackBr = br
                                        fallbackUrl = resolvedU
                                    }
                                } else if br > bestM4aBr {
                                    bestM4aBr = br
                                    bestM4aUrl = resolvedU
                                }
                            } else if let sc = rawCipher, !sc.isEmpty {
                                let better = (bestCipherFmt == nil) || (tier == "data_saver" ? (br >= 48000 && br < bestCipherFmt!.br) : (br > bestCipherFmt!.br))
                                if better {
                                    bestCipherFmt = (url: nil, cipher: sc, br: br)
                                }
                            }
                        }

                        if bestM4aUrl.isEmpty { bestM4aUrl = fallbackUrl }
                        if bestM4aUrl.isEmpty, let cipherCand = bestCipherFmt {
                            if let decoded = MuchiFaradayCipher.shared.deobfuscateStreamFormat(directUrl: cipherCand.url, signatureCipher: cipherCand.cipher),
                               !decoded.isEmpty {
                                bestM4aUrl = decoded
                            }
                        }

                        var hlsUrl = ""
                        if bestM4aUrl.isEmpty, !allowProgressiveOnly,
                           let rawHls = (streaming["hlsManifestUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !rawHls.isEmpty {
                            hlsUrl = MuchiFaradayCipher.shared.deobfuscateHlsManifestUrl(rawHls)
                        }

                        let finalStreamUrl = !bestM4aUrl.isEmpty ? bestM4aUrl : hlsUrl
                        let finalMime = !bestM4aUrl.isEmpty ? "audio/mp4" : "application/vnd.apple.mpegurl"

                        if !finalStreamUrl.isEmpty {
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
                                durMs = extractDurationMsFromUrl(finalStreamUrl)
                            }
                            if isDurationAcceptable(gotDurationMs: durMs, expectedDurationMs: expectedDurationMs)
                                && isVideoMetadataAcceptable(gotTitle: vidTitle, gotAuthor: vidAuthor, gotShortDesc: vidShortDesc, expectedTitle: expectedTitle, expectedArtist: expectedArtist) {
                                found = ResolvedStream(url: finalStreamUrl, userAgent: prof.ua, durationMs: durMs, mimeType: finalMime, videoId: videoId)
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

        _ = doneSem.wait(timeout: .now() + 3.2)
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
        let qTokens = normalizeUnicodeForMatch(effCleanQ)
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
                      let vrRegex = try? NSRegularExpression(pattern: "(?:\"videoRenderer\"\\s*:\\s*\\{\\s*\"videoId\"|\"lockupViewModel\"\\s*:\\s*\\{[^\\}]{0,120}\"contentId\")\\s*:\\s*\"([A-Za-z0-9_-]{11})\"") else { return }
                let nsText = text as NSString
                let matches = vrRegex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
                var scoredHigh: [String] = []
                var scoredLow: [String] = []
                for m in matches {
                    let vid = nsText.substring(with: m.range(at: 1))
                    if scoredHigh.contains(vid) || scoredLow.contains(vid) { continue }
                    let startLoc = m.range.location + m.range.length
                    let snipLen = min(700, max(0, nsText.length - startLoc))
                    let snippet = normalizeUnicodeForMatch(nsText.substring(with: NSRange(location: startLoc, length: snipLen)))
                    let snipWords = Set(snippet.components(separatedBy: .whitespaces).filter { !$0.isEmpty })
                    var hits = 0
                    for qt in qTokens where snipWords.contains(qt) || snippet.contains(qt) {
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
                if chunk.isEmpty, let anyRegex = try? NSRegularExpression(pattern: "\"(?:videoId|contentId)\"\\s*:\\s*\"([A-Za-z0-9_-]{11})\"") {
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

    private static let scLock = NSLock()
    private static var cachedScClientId: String = ""
    private static var cachedScClientIdAt: Date = Date.distantPast

    private static func fetchSoundCloudClientId() -> String {
        scLock.lock()
        if !cachedScClientId.isEmpty && Date().timeIntervalSince(cachedScClientIdAt) < 6 * 3600 {
            let cid = cachedScClientId
            scLock.unlock()
            return cid
        }
        scLock.unlock()

        guard let homeUrl = URL(string: "https://soundcloud.com") else { return "" }
        var req = URLRequest(url: homeUrl, timeoutInterval: 3.5)
        req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
        var scriptUrls: [String] = []
        let homeSem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { data, response, _ in
            defer { homeSem.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let data = data, let html = String(data: data, encoding: .utf8),
                  let regex = try? NSRegularExpression(pattern: "https://a-v2\\.sndcdn\\.com/assets/[^\"']+\\.js") else { return }
            let ns = html as NSString
            let matches = regex.matches(in: html, range: NSRange(location: 0, length: ns.length))
            for m in matches {
                scriptUrls.append(ns.substring(with: m.range))
            }
        }.resume()
        _ = homeSem.wait(timeout: .now() + 3.8)

        guard let cidRegex = try? NSRegularExpression(pattern: "client_id[:=][\"']([A-Za-z0-9]{20,40})[\"']") else { return "" }
        for jsUrlStr in scriptUrls.reversed().prefix(5) {
            guard let jsUrl = URL(string: jsUrlStr) else { continue }
            var jsReq = URLRequest(url: jsUrl, timeoutInterval: 3.5)
            jsReq.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
            var foundCid = ""
            let sem = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: jsReq) { data, response, _ in
                defer { sem.signal() }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let data = data, let jsText = String(data: data, encoding: .utf8) else { return }
                let ns = jsText as NSString
                if let m = cidRegex.firstMatch(in: jsText, range: NSRange(location: 0, length: ns.length)) {
                    foundCid = ns.substring(with: m.range(at: 1))
                }
            }.resume()
            _ = sem.wait(timeout: .now() + 3.8)
            if !foundCid.isEmpty {
                scLock.lock()
                cachedScClientId = foundCid
                cachedScClientIdAt = Date()
                scLock.unlock()
                return foundCid
            }
        }
        return ""
    }

    private static func probeSoundCloudForTitle(title: String, artist: String, expectedDurationMs: Double = 0) -> ResolvedStream? {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else { return nil }
        let cid = fetchSoundCloudClientId()
        guard !cid.isEmpty else { return nil }
        let q = "\(cleanTitle) \(cleanArtist)".trimmingCharacters(in: .whitespacesAndNewlines)
        guard let qEnc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let searchUrl = URL(string: "https://api-v2.soundcloud.com/search/tracks?q=\(qEnc)&client_id=\(cid)&limit=10") else { return nil }

        var req = URLRequest(url: searchUrl, timeoutInterval: 3.5)
        req.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        var candidate: (transcodingUrl: String, durationMs: Double, mime: String)?
        let sem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { data, response, _ in
            defer { sem.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let collection = root["collection"] as? [[String: Any]] else { return }
            for item in collection {
                if (item["streamable"] as? Bool) == false { continue }
                let policy = (item["policy"] as? String) ?? ""
                if policy.uppercased() == "SNIP" { continue }
                let durMs = (item["duration"] as? Double) ?? Double((item["duration"] as? Int) ?? 0)
                if durMs < 45000 { continue }
                if !isDurationAcceptable(gotDurationMs: durMs, expectedDurationMs: expectedDurationMs) { continue }
                let itemTitle = (item["title"] as? String) ?? ""
                let userObj = item["user"] as? [String: Any]
                let itemArtist = (userObj?["username"] as? String) ?? ""
                let desc = (item["description"] as? String) ?? ""
                if !isVideoMetadataAcceptable(gotTitle: itemTitle, gotAuthor: itemArtist, gotShortDesc: desc, expectedTitle: cleanTitle, expectedArtist: cleanArtist) { continue }
                if let media = item["media"] as? [String: Any],
                   let transcodings = media["transcodings"] as? [[String: Any]] {
                    for tc in transcodings {
                        let fmt = tc["format"] as? [String: Any]
                        let proto = ((fmt?["protocol"] as? String) ?? "").lowercased()
                        let mime = ((fmt?["mime_type"] as? String) ?? "").lowercased()
                        guard proto == "progressive", let tUrl = tc["url"] as? String, !tUrl.isEmpty else { continue }
                        if mime.contains("mpeg") || mime.contains("mp4") || mime.contains("aac") {
                            candidate = (tUrl, durMs, mime.isEmpty ? "audio/mpeg" : mime)
                            break
                        }
                    }
                }
                if candidate != nil { break }
            }
        }.resume()
        _ = sem.wait(timeout: .now() + 3.8)

        guard let cand = candidate else { return nil }
        let sep = cand.transcodingUrl.contains("?") ? "&" : "?"
        guard let resolveUrl = URL(string: "\(cand.transcodingUrl)\(sep)client_id=\(cid)") else { return nil }
        var tReq = URLRequest(url: resolveUrl, timeoutInterval: 3.5)
        tReq.setValue(defaultUA, forHTTPHeaderField: "User-Agent")
        var streamUrlStr = ""
        let tSem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: tReq) { data, response, _ in
            defer { tSem.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let u = obj["url"] as? String, u.hasPrefix("http") else { return }
            streamUrlStr = u
        }.resume()
        _ = tSem.wait(timeout: .now() + 3.8)
        if streamUrlStr.isEmpty { return nil }
        return ResolvedStream(url: streamUrlStr, userAgent: defaultUA, durationMs: cand.durationMs, mimeType: cand.mime, videoId: "")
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
            .map { normalizeUnicodeForMatch($0) }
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
        let wantTitle = normalizeUnicodeForMatch(cleanTitle)
        let wantCore = normalizeUnicodeForMatch(coreTitle)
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
                        let gotTitle = normalizeUnicodeForMatch(rawItemTitle)
                        let strippedTitle = rawItemTitle.replacingOccurrences(
                            of: "\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|from\\b|official|video|audio|lyric|remaster|version|hd|hq|4k|\\d+kbps|[A-Za-z0-9_-]{11})[^)\\]]*[)\\]]",
                            with: "",
                            options: [.regularExpression, .caseInsensitive]
                        ).replacingOccurrences(
                            of: "\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$",
                            with: "",
                            options: [.regularExpression, .caseInsensitive]
                        ).trimmingCharacters(in: .whitespacesAndNewlines)
                        let gotCore = normalizeUnicodeForMatch(strippedTitle)
                        let dashSegments = strippedTitle.components(separatedBy: " - ")
                        let userDict = item["user"] as? [String: Any]
                        let rawArtist = "\((userDict?["name"] as? String) ?? "") \((userDict?["handle"] as? String) ?? "")"
                        let gotArtist = normalizeUnicodeForMatch(rawArtist)
                        let combinedArtistText = "\(gotArtist) \(gotTitle)".trimmingCharacters(in: .whitespacesAndNewlines)
                        var titleMatch = (!wantTitle.isEmpty && !gotTitle.isEmpty && (gotTitle == wantTitle || gotTitle.hasPrefix(wantTitle + " ")))
                            || (!wantCore.isEmpty && !gotCore.isEmpty && (gotCore == wantCore || gotCore.hasPrefix(wantCore + " ")))
                        if !titleMatch {
                            for seg in dashSegments {
                                let cleanSeg = normalizeUnicodeForMatch(
                                    seg.replacingOccurrences(of: "\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", with: "", options: [.regularExpression, .caseInsensitive])
                                )
                                if !cleanSeg.isEmpty && ((!wantTitle.isEmpty && (cleanSeg == wantTitle || cleanSeg.hasPrefix(wantTitle + " ")))
                                    || (!wantCore.isEmpty && (cleanSeg == wantCore || cleanSeg.hasPrefix(wantCore + " ")))) {
                                    titleMatch = true
                                    break
                                }
                            }
                        }
                        let wantIsRemix = cleanTitle.lowercased().range(of: "\\b(remix|bootleg|flip|mashup|cover|sped up|slowed|edit)\\b", options: .regularExpression) != nil
                        let gotIsRemix = rawItemTitle.lowercased().range(of: "\\b(remix|bootleg|flip|mashup|cover|sped up|slowed|edit|karaoke|instrumental)\\b", options: .regularExpression) != nil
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
    private var readyWaiters: [DispatchSemaphore] = []
    private var targets: [String: TargetInfo] = [:]

    func startIfNeeded() {
        lock.lock()
        if listener != nil {
            lock.unlock()
            return
        }
        do {
            let params = NWParameters.tcp
            params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
            let l = try NWListener(using: params)
            l.stateUpdateHandler = { [weak self] state in
                guard let self = self else { return }
                switch state {
                case .ready:
                    if let boundPort = l.port?.rawValue {
                        self.lock.lock()
                        self.port = boundPort
                        let waiters = self.readyWaiters
                        self.readyWaiters.removeAll()
                        self.lock.unlock()
                        for w in waiters { w.signal() }
                    }
                case .failed, .cancelled:
                    self.lock.lock()
                    let waiters = self.readyWaiters
                    self.readyWaiters.removeAll()
                    self.lock.unlock()
                    for w in waiters { w.signal() }
                default:
                    break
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
        var activePort = port
        var waiter: DispatchSemaphore?
        if activePort == 0 && listener != nil {
            let sem = DispatchSemaphore(value: 0)
            readyWaiters.append(sem)
            waiter = sem
        }
        lock.unlock()

        if let sem = waiter {
            _ = sem.wait(timeout: .now() + 1.5)
        }

        lock.lock()
        activePort = port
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
                    let rawUpstream = info.rawUrl
                    StreamingRangeRelay.stream(request: upReq, to: conn, sendResponseHeaders: false, contentType: entry.contentType, isHead: false) { status in
                        if status == 403 || status == 429 || status >= 500 {
                            MuchiAudioPlugin.invalidateResolvedCacheForFailedUrl(rawUpstream)
                        }
                    }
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
            let rawUpstream = info.rawUrl
            StreamingRangeRelay.stream(request: upReq, to: conn, sendResponseHeaders: true, contentType: entry.contentType, isHead: method == "HEAD") { status in
                if status == 403 || status == 429 || status >= 500 {
                    MuchiAudioPlugin.invalidateResolvedCacheForFailedUrl(rawUpstream)
                }
            }
        }
    }
}

private final class StreamingRangeRelay: NSObject, URLSessionDataDelegate {
    private let conn: NWConnection
    private let sendResponseHeaders: Bool
    private let contentType: String
    private let isHead: Bool
    private let onUpstreamStatus: ((Int) -> Void)?
    private let relayQueue = DispatchQueue(label: "muchi.local.range.relay")
    private var session: URLSession?
    private var headersSent = false
    private var cancelled = false

    private init(conn: NWConnection, sendResponseHeaders: Bool, contentType: String, isHead: Bool, onUpstreamStatus: ((Int) -> Void)?) {
        self.conn = conn
        self.sendResponseHeaders = sendResponseHeaders
        self.contentType = contentType
        self.isHead = isHead
        self.onUpstreamStatus = onUpstreamStatus
    }

    static func stream(request: URLRequest, to conn: NWConnection, sendResponseHeaders: Bool, contentType: String, isHead: Bool, onUpstreamStatus: ((Int) -> Void)? = nil) {
        let relay = StreamingRangeRelay(conn: conn, sendResponseHeaders: sendResponseHeaders, contentType: contentType, isHead: isHead, onUpstreamStatus: onUpstreamStatus)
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
        if http.statusCode == 403 || http.statusCode == 429 || http.statusCode >= 500 {
            onUpstreamStatus?(http.statusCode)
        }
        if sendResponseHeaders && !headersSent {
            headersSent = true
            let reasonPhrase: String = {
                if http.statusCode == 206 { return "Partial Content" }
                if http.statusCode == 200 { return "OK" }
                let loc = HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
                return loc.isEmpty ? "OK" : loc.capitalized
            }()
            let statusLine = "HTTP/1.1 \(http.statusCode) \(reasonPhrase)"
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
