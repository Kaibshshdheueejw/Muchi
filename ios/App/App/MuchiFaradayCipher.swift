import Foundation
import JavaScriptCore

/// Fetches and caches YouTube player cipher configs from `MetrolistGroup/faraday`
/// (`player_configs.json`), loads the matching YouTube `base.js` into a sandboxed
/// `JavaScriptCore` (`JSContext`), and performs local `sig` & `n`-parameter deobfuscation
/// without any backend proxy.
final class MuchiFaradayCipher {
    static let shared = MuchiFaradayCipher()

    private static let faradayConfigURL = URL(
        string: "https://raw.githubusercontent.com/MetrolistGroup/faraday/master/registry/player_configs.json"
    )!
    private static let iframeApiURL = URL(string: "https://www.youtube.com/iframe_api")!
    private static let defaultUA =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1"

    private static let prefsFaradayJsonKey = "muchi_faraday_json_v1"
    private static let prefsFaradayEtagKey = "muchi_faraday_etag_v1"
    private static let prefsFaradayFetchedAtKey = "muchi_faraday_fetched_at_v1"
    private static let prefsPlayerHashKey = "muchi_faraday_player_hash_v1"
    private static let faradayTTL: TimeInterval = 6 * 3600
    private static let forceRefreshCooldown: TimeInterval = 5 * 60

    private struct FaradayPlayerEntry {
        let hash: String
        let sigTemplate: String
        let nClass: String
        let sts: Int
    }

    private let lock = NSLock()
    private let bgQueue = DispatchQueue(label: "muchi.faraday.cipher", qos: .utility)
    private var prewarmStarted = false
    private var playersByHash: [String: FaradayPlayerEntry] = [:]
    private var latestSts: Int = 20804
    private var activePlayerHash: String = ""
    private var activePlayerJs: String = ""
    private var jsContext: JSContext?
    private var jsContextHash: String = ""
    private var jsSigFn: JSValue?
    private var jsNFn: JSValue?
    private var lastForceRefreshAt: TimeInterval = 0

    private init() {
        loadFromDiskCacheLocked(acquireLock: true)
    }

    func prewarmAsync() {
        lock.lock()
        let shouldStart = !prewarmStarted
        prewarmStarted = true
        lock.unlock()
        guard shouldStart else { return }
        bgQueue.async { [weak self] in
            self?.refreshIfNeeded(forceNetwork: false)
        }
    }

    func signatureTimestamp() -> Int {
        lock.lock()
        let hash = activePlayerHash
        let entrySts = !hash.isEmpty ? playersByHash[hash]?.sts : nil
        let fallbackSts = latestSts
        lock.unlock()
        return entrySts ?? (fallbackSts > 0 ? fallbackSts : 20804)
    }

    func ensureReady(timeout: TimeInterval = 4.0) {
        lock.lock()
        let ready = (jsSigFn != nil || jsNFn != nil) && !activePlayerHash.isEmpty
        lock.unlock()
        if ready { return }
        let sem = DispatchSemaphore(value: 0)
        bgQueue.async { [weak self] in
            self?.refreshIfNeeded(forceNetwork: false)
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + timeout)
    }

    /// Deobfuscates a streaming format entry (`url` and optional `signatureCipher` / `cipher`),
    /// resolving both signature (`s` -> `sig`/`sp`) and anti-throttle `n` parameter locally.
    func deobfuscateStreamFormat(directUrl: String?, signatureCipher: String?) -> String? {
        var baseUrl = directUrl?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var sParam = ""
        var spParam = "sig"

        if baseUrl.isEmpty, let sc = signatureCipher, !sc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let parsed = parseFormQueryParams(sc)
            baseUrl = parsed["url"] ?? ""
            sParam = parsed["s"] ?? ""
            if let sp = parsed["sp"], !sp.isEmpty {
                spParam = sp
            }
        }
        guard !baseUrl.isEmpty else { return nil }

        if !sParam.isEmpty || baseUrl.range(of: "(?:^|[?&])n=", options: .regularExpression) != nil
            || baseUrl.contains("/n/") {
            ensureReady(timeout: 3.5)
        }

        var workingUrl = baseUrl
        if !sParam.isEmpty {
            guard let decSig = transformSignature(sParam), !decSig.isEmpty else {
                return nil
            }
            workingUrl = setOrReplaceQueryParam(in: workingUrl, name: spParam, value: decSig)
        }

        if var comps = URLComponents(string: workingUrl), var qItems = comps.queryItems,
           let nIdx = qItems.firstIndex(where: { $0.name == "n" }),
           let nVal = qItems[nIdx].value, !nVal.isEmpty {
            if let decodedN = transformNParam(nVal), !decodedN.isEmpty, decodedN != nVal {
                qItems[nIdx] = URLQueryItem(name: "n", value: decodedN)
                comps.queryItems = qItems
                if let rebuilt = comps.string {
                    workingUrl = rebuilt
                }
            }
        } else if let nRange = workingUrl.range(of: "/n/([^/]+)", options: .regularExpression) {
            let seg = String(workingUrl[nRange])
            let rawN = String(seg.dropFirst(3))
            if !rawN.isEmpty, let decodedN = transformNParam(rawN), !decodedN.isEmpty, decodedN != rawN {
                workingUrl = workingUrl.replacingCharacters(in: nRange, with: "/n/\(decodedN)")
            }
        }
        return workingUrl
    }

    func deobfuscateHlsManifestUrl(_ hlsUrl: String) -> String {
        guard !hlsUrl.isEmpty else { return hlsUrl }
        if let range = hlsUrl.range(of: "/n/([^/]+)", options: .regularExpression) {
            ensureReady(timeout: 2.5)
            let rawN = String(hlsUrl[range].dropFirst(3))
            if !rawN.isEmpty, let decN = transformNParam(rawN), !decN.isEmpty, decN != rawN {
                return hlsUrl.replacingCharacters(in: range, with: "/n/\(decN)")
            }
        }
        return hlsUrl
    }

    private func forceRefreshIfAllowed(timeout: TimeInterval = 5.0) -> Bool {
        let now = Date().timeIntervalSince1970
        lock.lock()
        if (now - lastForceRefreshAt) < Self.forceRefreshCooldown {
            lock.unlock()
            return false
        }
        lastForceRefreshAt = now
        lock.unlock()
        let sem = DispatchSemaphore(value: 0)
        bgQueue.async { [weak self] in
            self?.refreshIfNeeded(forceNetwork: true)
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + timeout)
        return true
    }

    private func evalSignatureLocked(_ sig: String) -> String? {
        if jsSigFn == nil {
            buildJsContextLocked()
        }
        guard let fn = jsSigFn, !fn.isUndefined, !fn.isNull else { return nil }
        guard let res = fn.call(withArguments: [sig]), res.isString else { return nil }
        let out = res.toString() ?? ""
        return out.isEmpty ? nil : out
    }

    private func evalNParamLocked(_ nVal: String) -> String? {
        if jsNFn == nil {
            buildJsContextLocked()
        }
        guard let fn = jsNFn, !fn.isUndefined, !fn.isNull else { return nil }
        guard let res = fn.call(withArguments: [nVal]), res.isString else { return nil }
        let out = res.toString() ?? ""
        return out.isEmpty ? nil : out
    }

    private func transformSignature(_ sig: String) -> String? {
        lock.lock()
        let first = evalSignatureLocked(sig)
        lock.unlock()
        if let ok = first { return ok }
        if forceRefreshIfAllowed() {
            lock.lock()
            let retry = evalSignatureLocked(sig)
            lock.unlock()
            return retry
        }
        return nil
    }

    private func transformNParam(_ nVal: String) -> String? {
        lock.lock()
        let first = evalNParamLocked(nVal)
        lock.unlock()
        if let ok = first { return ok }
        if forceRefreshIfAllowed() {
            lock.lock()
            let retry = evalNParamLocked(nVal)
            lock.unlock()
            return retry
        }
        return nil
    }

    private func refreshIfNeeded(forceNetwork: Bool) {
        let now = Date().timeIntervalSince1970
        let fetchedAt = UserDefaults.standard.double(forKey: Self.prefsFaradayFetchedAtKey)
        let needFaraday = forceNetwork || (now - fetchedAt >= Self.faradayTTL) || playersByHash.isEmpty

        if needFaraday {
            fetchFaradayConfigs(ignoreEtag: forceNetwork)
        }

        lock.lock()
        let curJsEmpty = activePlayerJs.isEmpty
        let curHash = activePlayerHash
        lock.unlock()

        if forceNetwork || curJsEmpty || curHash.isEmpty {
            let discoveredHash = discoverLivePlayerHash() ?? curHash
            if !discoveredHash.isEmpty {
                let needDownload: Bool = {
                    lock.lock()
                    defer { lock.unlock() }
                    return discoveredHash != activePlayerHash || activePlayerJs.isEmpty
                }()
                if needDownload {
                    if !forceNetwork {
                        fetchFaradayConfigs(ignoreEtag: true)
                    }
                    fetchPlayerJs(forHash: discoveredHash)
                }
            }
        }

        lock.lock()
        if !activePlayerJs.isEmpty && (jsContext == nil || jsContextHash != activePlayerHash) {
            buildJsContextLocked()
        }
        lock.unlock()
    }

    private func fetchFaradayConfigs(ignoreEtag: Bool = false) {
        var req = URLRequest(url: Self.faradayConfigURL, timeoutInterval: 6.0)
        req.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")
        if !ignoreEtag, let etag = UserDefaults.standard.string(forKey: Self.prefsFaradayEtagKey), !etag.isEmpty {
            req.setValue(etag, forHTTPHeaderField: "If-None-Match")
        }
        let sem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { [weak self] data, response, _ in
            defer { sem.signal() }
            guard let self = self, let http = response as? HTTPURLResponse else { return }
            if http.statusCode == 304 {
                UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.prefsFaradayFetchedAtKey)
                return
            }
            guard http.statusCode == 200, let data = data,
                  let text = String(data: data, encoding: .utf8) else { return }
            if self.parseFaradayJson(text) {
                UserDefaults.standard.set(text, forKey: Self.prefsFaradayJsonKey)
                UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.prefsFaradayFetchedAtKey)
                if let newEtag = http.value(forHTTPHeaderField: "ETag"), !newEtag.isEmpty {
                    UserDefaults.standard.set(newEtag, forKey: Self.prefsFaradayEtagKey)
                }
            }
        }.resume()
        _ = sem.wait(timeout: .now() + 6.5)
    }

    @discardableResult
    private func parseFaradayJson(_ jsonStr: String) -> Bool {
        guard let data = jsonStr.data(using: .utf8),
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let players = root["players"] as? [String: Any] else {
            return false
        }
        var parsedMap: [String: FaradayPlayerEntry] = [:]
        var maxSts = 0
        for (hash, rawVal) in players {
            guard let obj = rawVal as? [String: Any] else { continue }
            let sigT = (obj["sig"] as? String) ?? ""
            let nClass = (obj["nClass"] as? String) ?? ""
            let sts = (obj["sts"] as? Int) ?? Int((obj["sts"] as? Double) ?? 0)
            if sts > maxSts { maxSts = sts }
            let entry = FaradayPlayerEntry(hash: hash, sigTemplate: sigT, nClass: nClass, sts: sts)
            parsedMap[hash] = entry
            if let aliases = obj["aliases"] as? [String] {
                for alias in aliases where !alias.isEmpty {
                    parsedMap[alias] = entry
                }
            }
        }
        guard !parsedMap.isEmpty else { return false }
        lock.lock()
        playersByHash = parsedMap
        if maxSts > 0 { latestSts = maxSts }
        lock.unlock()
        return true
    }

    private func discoverLivePlayerHash() -> String? {
        var req = URLRequest(url: Self.iframeApiURL, timeoutInterval: 4.5)
        req.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")
        var foundHash: String?
        let sem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { data, response, _ in
            defer { sem.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let data = data, let text = String(data: data, encoding: .utf8),
                  let regex = try? NSRegularExpression(pattern: "s(?:\\\\/|/)player(?:\\\\/|/)([0-9a-f]{8})") else {
                return
            }
            let nsText = text as NSString
            if let match = regex.firstMatch(in: text, range: NSRange(location: 0, length: nsText.length)) {
                foundHash = nsText.substring(with: match.range(at: 1))
            }
        }.resume()
        _ = sem.wait(timeout: .now() + 5.0)
        return foundHash
    }

    private func playerCacheFileUrl() -> URL? {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return nil
        }
        return caches.appendingPathComponent("muchi_faraday_player_base.js")
    }

    private func fetchPlayerJs(forHash hash: String) {
        let candidates = [
            "https://www.youtube.com/s/player/\(hash)/player_ias.vflset/en_US/base.js",
            "https://www.youtube.com/s/player/\(hash)/player_es6.vflset/en_US/base.js"
        ]
        for urlStr in candidates {
            guard let url = URL(string: urlStr) else { continue }
            var req = URLRequest(url: url, timeoutInterval: 7.0)
            req.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")
            var downloadedJs: String?
            let sem = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: req) { data, response, _ in
                defer { sem.signal() }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let data = data, data.count > 100_000,
                      let text = String(data: data, encoding: .utf8) else { return }
                downloadedJs = text
            }.resume()
            _ = sem.wait(timeout: .now() + 7.5)
            if let js = downloadedJs {
                lock.lock()
                activePlayerHash = hash
                activePlayerJs = js
                jsContext = nil
                jsContextHash = ""
                jsSigFn = nil
                jsNFn = nil
                lock.unlock()
                UserDefaults.standard.set(hash, forKey: Self.prefsPlayerHashKey)
                if let fileUrl = playerCacheFileUrl() {
                    try? js.data(using: .utf8)?.write(to: fileUrl, options: .atomic)
                }
                return
            }
        }
    }

    private func loadFromDiskCacheLocked(acquireLock: Bool) {
        if acquireLock { lock.lock() }
        defer { if acquireLock { lock.unlock() } }
        if let jsonStr = UserDefaults.standard.string(forKey: Self.prefsFaradayJsonKey), !jsonStr.isEmpty {
            // parse without re-acquiring lock
            if let data = jsonStr.data(using: .utf8),
               let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               let players = root["players"] as? [String: Any] {
                var parsedMap: [String: FaradayPlayerEntry] = [:]
                var maxSts = 0
                for (hash, rawVal) in players {
                    guard let obj = rawVal as? [String: Any] else { continue }
                    let sigT = (obj["sig"] as? String) ?? ""
                    let nClass = (obj["nClass"] as? String) ?? ""
                    let sts = (obj["sts"] as? Int) ?? Int((obj["sts"] as? Double) ?? 0)
                    if sts > maxSts { maxSts = sts }
                    let entry = FaradayPlayerEntry(hash: hash, sigTemplate: sigT, nClass: nClass, sts: sts)
                    parsedMap[hash] = entry
                    if let aliases = obj["aliases"] as? [String] {
                        for alias in aliases where !alias.isEmpty {
                            parsedMap[alias] = entry
                        }
                    }
                }
                if !parsedMap.isEmpty {
                    playersByHash = parsedMap
                    if maxSts > 0 { latestSts = maxSts }
                }
            }
        }
        if let savedHash = UserDefaults.standard.string(forKey: Self.prefsPlayerHashKey), !savedHash.isEmpty,
           let fileUrl = playerCacheFileUrl(),
           let js = try? String(contentsOf: fileUrl, encoding: .utf8),
           js.count > 100_000 {
            activePlayerHash = savedHash
            activePlayerJs = js
        }
    }

    private func buildJsContextLocked() {
        guard !activePlayerJs.isEmpty else { return }
        guard let ctx = JSContext() else { return }

        let entry = playersByHash[activePlayerHash]
        let sigTemplate = entry?.sigTemplate ?? ""
        let nClass = entry?.nClass ?? ""

        var hookJs = ""
        if !sigTemplate.isEmpty {
            let sigCall = sigTemplate.replacingOccurrences(of: "INPUT", with: "INPUT")
            hookJs += "g.__muchiSig=function(INPUT){return \(sigCall);};"
        }
        if !nClass.isEmpty {
            hookJs += "g.__muchiN=function(v){try{if(g['\(nClass)']){return (new g['\(nClass)']('https://youtube.com/videoplayback?n='+encodeURIComponent(v),!0)).get('n')||v;}}catch(e){}return v;};"
        }

        // Inject hook right before closing `})(_yt_player);` so internal closure helpers (e.g. sig function)
        // and exported `g.<nClass>` constructors are directly reachable without regex-brittleness.
        var patchedJs = activePlayerJs
        if let tailRange = patchedJs.range(of: "\\}\\)\\(_yt_player\\);\\s*$", options: .regularExpression) {
            patchedJs.replaceSubrange(tailRange, with: "\(hookJs)})(_yt_player);")
        }

        let prelude = """
        var window = this;
        var self = this;
        var globalThis = this;
        var location = { href: 'https://www.youtube.com/', hostname: 'www.youtube.com', origin: 'https://www.youtube.com', protocol: 'https:', search: '' };
        var document = {
          location: location,
          URL: 'https://www.youtube.com/',
          createElement: function() { return { style: {} }; },
          documentElement: { style: {} },
          getElementsByTagName: function() { return []; },
          addEventListener: function() {}
        };
        var navigator = { userAgent: 'Mozilla/5.0', plugins: [] };
        var XMLHttpRequest = function() {};
        var addEventListener = function() {};
        var removeEventListener = function() {};
        var setTimeout = function() { return 0; };
        var clearTimeout = function() {};
        var setInterval = function() { return 0; };
        var clearInterval = function() {};
        var matchMedia = function() { return { matches: false, addListener: function() {} }; };
        """

        ctx.evaluateScript(prelude)
        ctx.evaluateScript(patchedJs)

        let ytPlayer = ctx.objectForKeyedSubscript("_yt_player")
        let sFn = ytPlayer?.objectForKeyedSubscript("__muchiSig")
        let nFn = ytPlayer?.objectForKeyedSubscript("__muchiN")

        self.jsContext = ctx
        self.jsContextHash = activePlayerHash
        self.jsSigFn = (sFn != nil && !sFn!.isUndefined && !sFn!.isNull) ? sFn : nil
        self.jsNFn = (nFn != nil && !nFn!.isUndefined && !nFn!.isNull) ? nFn : nil
    }

    private func parseFormQueryParams(_ raw: String) -> [String: String] {
        var result: [String: String] = [:]
        for pair in raw.components(separatedBy: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2 else { continue }
            let k = String(parts[0]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(parts[0])
            let v = String(parts[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(parts[1])
            result[k] = v
        }
        return result
    }

    private func setOrReplaceQueryParam(in urlString: String, name: String, value: String) -> String {
        guard var comps = URLComponents(string: urlString) else { return urlString }
        var items = comps.queryItems ?? []
        if let idx = items.firstIndex(where: { $0.name == name }) {
            items[idx] = URLQueryItem(name: name, value: value)
        } else {
            items.append(URLQueryItem(name: name, value: value))
        }
        comps.queryItems = items
        return comps.string ?? urlString
    }
}
