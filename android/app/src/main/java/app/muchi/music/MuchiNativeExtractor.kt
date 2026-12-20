package app.muchi.music

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import com.metrolist.innertubex.InnerTube
import com.metrolist.innertubex.cipher.PlayerConfigRepository
import com.metrolist.innertubex.cipher.RemotePlayerConfigStore
import com.metrolist.innertubex.cipher.YouTubeCipherService
import com.metrolist.innertubex.extraction.AudioQuality
import com.metrolist.innertubex.extraction.ContentHints
import com.metrolist.innertubex.extraction.ExtractedStream
import com.metrolist.innertubex.extraction.InnerTubeExtractor
import com.metrolist.innertubex.extraction.YtConfigParserImpl
import com.metrolist.innertubex.pages.SearchFilter
import com.metrolist.innertubex.pages.SongItem
import com.metrolist.innertubex.pages.searchPage
import com.metrolist.innertubex.pages.watchQueue
import com.metrolist.innertubex.sabr.ExperimentalSabrApi
import com.metrolist.innertubex.sabr.SabrAudioStream
import com.metrolist.innertubex.sabr.SabrBootstrap
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.schabi.newpipe.extractor.InfoItem
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request
import org.schabi.newpipe.extractor.downloader.Response
import org.schabi.newpipe.extractor.stream.AudioStream
import org.schabi.newpipe.extractor.stream.StreamInfo
import org.schabi.newpipe.extractor.stream.StreamInfoItem
import java.io.IOException
import java.text.Normalizer
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * On-device native playback & discovery engine built on:
 * - Metrolist InnerTubeX (multi-client InnerTube + QuackJS cipher/n-param + SABR/HLS + Faraday configs)
 * - NewPipeExtractor (YouTube + SoundCloud resilient dual-extractor fallback)
 */
@OptIn(ExperimentalSabrApi::class)
object MuchiNativeExtractor {

    private const val FARADAY_CONFIG_URL =
        "https://raw.githubusercontent.com/MetrolistGroup/faraday/master/registry/player_configs.json"
    private const val PREFS_NAME = "muchi_faraday_player_configs"
    private const val DEFAULT_UA =
        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

    private val bgScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val initLock = Any()
    private val newPipeLock = Any()
    private val newPipeInitialized = AtomicBoolean(false)
    private val prewarmStarted = AtomicBoolean(false)

    @Volatile
    private var appContext: Context? = null

    @Volatile
    private var sharedHttpClient: HttpClient? = null

    @Volatile
    private var sharedInnerTube: InnerTube? = null

    @Volatile
    private var sharedExtractor: InnerTubeExtractor? = null

    private val okHttp: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(12, TimeUnit.SECONDS)
            .writeTimeout(8, TimeUnit.SECONDS)
            .followRedirects(true)
            .build()
    }

    private val sabrRegistry = ConcurrentHashMap<String, SabrSessionEntry>()
    private val sabrOrder = java.util.Collections.synchronizedList(mutableListOf<String>())
    private val streamHeadersRegistry = ConcurrentHashMap<String, Map<String, String>>()

    private data class SabrSessionEntry(
        val bootstrap: SabrBootstrap,
        val createdAtMs: Long,
        val durationMs: Long,
        val contentLengthBytes: Long = 0L,
        val bitrateBps: Long = 0L,
    )

    class NativeExtractResult(
        @JvmField val url: String,
        @JvmField val userAgent: String,
        @JvmField val mimeType: String,
        @JvmField val durationMs: Long,
        @JvmField val videoId: String,
        @JvmField val headers: Map<String, String>,
        @JvmField val isSabr: Boolean,
        @JvmField val isHls: Boolean,
    )

    private class SharedPrefsPlayerConfigRepository(context: Context) : PlayerConfigRepository {
        private val prefs: SharedPreferences =
            context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        override val enabled: Boolean = true
        override val defaultSourceUrl: String = FARADAY_CONFIG_URL
        override val sourceUrl: String = FARADAY_CONFIG_URL

        override var cachedJson: String
            get() = prefs.getString("cached_json", "") ?: ""
            set(value) {
                prefs.edit().putString("cached_json", value).apply()
            }

        override var cachedAtMs: Long
            get() = prefs.getLong("cached_at_ms", 0L)
            set(value) {
                prefs.edit().putLong("cached_at_ms", value).apply()
            }

        override var cachedSourceUrl: String
            get() = prefs.getString("cached_source_url", "") ?: ""
            set(value) {
                prefs.edit().putString("cached_source_url", value).apply()
            }

        override var cachedEtag: String
            get() = prefs.getString("cached_etag", "") ?: ""
            set(value) {
                prefs.edit().putString("cached_etag", value).apply()
            }
    }

    private class OkHttpNewPipeDownloader(private val client: OkHttpClient) : Downloader() {
        @Throws(IOException::class)
        override fun execute(request: Request): Response {
            val builder = okhttp3.Request.Builder()
                .url(request.url())
                .header("User-Agent", DEFAULT_UA)
            var explicitContentType: String? = null
            for ((k, values) in request.headers()) {
                if (values.isNullOrEmpty()) continue
                if (k.equals("Content-Type", ignoreCase = true)) {
                    explicitContentType = values.firstOrNull()
                }
                if (values.size == 1) {
                    builder.header(k, values[0])
                } else {
                    builder.removeHeader(k)
                    for (v in values) builder.addHeader(k, v)
                }
            }
            val method = request.httpMethod().uppercase(Locale.ROOT)
            val data = request.dataToSend()
            when (method) {
                "POST", "PUT", "PATCH" -> {
                    val mt = (explicitContentType ?: "application/json").toMediaTypeOrNull()
                    val body = (data ?: ByteArray(0)).toRequestBody(mt)
                    builder.method(method, body)
                }
                "HEAD" -> builder.head()
                else -> builder.get()
            }
            client.newCall(builder.build()).execute().use { resp ->
                val respBody = resp.body?.string()
                return Response(
                    resp.code,
                    resp.message,
                    resp.headers.toMultimap(),
                    respBody,
                    resp.request.url.toString(),
                )
            }
        }
    }

    private fun ensureExtractor(ctx: Context?): InnerTubeExtractor? {
        val existing = sharedExtractor
        if (existing != null) return existing
        val safeCtx = ctx?.applicationContext ?: appContext ?: return null
        appContext = safeCtx
        synchronized(initLock) {
            sharedExtractor?.let { return it }
            return try {
                val ktor = sharedHttpClient ?: HttpClient(OkHttp) {
                    engine {
                        preconfigured = okHttp
                    }
                }.also { sharedHttpClient = it }
                val repo = SharedPrefsPlayerConfigRepository(safeCtx)
                val innerTube = sharedInnerTube ?: InnerTube(httpClient = ktor).also { sharedInnerTube = it }
                val configStore = RemotePlayerConfigStore(ktor, repo)
                val cipherService = YouTubeCipherService(ktor, configStore)
                val configParser = YtConfigParserImpl(ktor, innerTube, configStore, cipherService = cipherService)
                InnerTubeExtractor(configParser, cipherService, innerTube).also {
                    sharedExtractor = it
                }
            } catch (_: Throwable) {
                null
            }
        }
    }

    private fun ensureNewPipeInitialized() {
        if (newPipeInitialized.get()) return
        synchronized(newPipeLock) {
            if (newPipeInitialized.get()) return
            try {
                NewPipe.init(OkHttpNewPipeDownloader(okHttp))
                newPipeInitialized.set(true)
            } catch (_: Throwable) {
                newPipeInitialized.set(true)
            }
        }
    }

    @JvmStatic
    fun prewarmAsync(ctx: Context?) {
        if (ctx != null) appContext = ctx.applicationContext
        if (!prewarmStarted.compareAndSet(false, true)) return
        bgScope.launch {
            try {
                val extractor = ensureExtractor(appContext)
                withTimeoutOrNull(12_000L) {
                    extractor?.prewarm()
                }
            } catch (_: Throwable) {
            }
            try {
                ensureNewPipeInitialized()
            } catch (_: Throwable) {
            }
        }
    }

    @JvmStatic
    fun getHeadersForUrl(url: String?): Map<String, String> {
        if (url.isNullOrEmpty()) return emptyMap()
        return streamHeadersRegistry[url] ?: emptyMap()
    }

    private fun registerStreamHeaders(url: String, headers: Map<String, String>) {
        if (url.isBlank() || headers.isEmpty()) return
        if (streamHeadersRegistry.size > 160) {
            streamHeadersRegistry.clear()
        }
        streamHeadersRegistry[url] = HashMap(headers)
    }

    private fun registerSabrSession(
        videoId: String,
        bootstrap: SabrBootstrap,
        durationMs: Long,
        contentLengthBytes: Long = 0L,
        bitrateBps: Long = 0L,
    ): String {
        val token = UUID.randomUUID().toString()
        val uri = "sabr://${videoId.ifBlank { "track" }}/$token"
        synchronized(sabrOrder) {
            while (sabrOrder.size >= 16) {
                val oldest = sabrOrder.removeAt(0)
                sabrRegistry.remove(oldest)
            }
            sabrOrder.add(uri)
            sabrRegistry[uri] = SabrSessionEntry(
                bootstrap = bootstrap,
                createdAtMs = System.currentTimeMillis(),
                durationMs = durationMs,
                contentLengthBytes = contentLengthBytes,
                bitrateBps = bitrateBps,
            )
        }
        return uri
    }

    @JvmStatic
    fun isSabrUri(uri: String?): Boolean = uri != null && uri.startsWith("sabr://")

    @JvmStatic
    fun openSabrDataSource(): DataSource = SabrDataSource()

    /**
     * Media3 DataSource backed by InnerTubeX SabrAudioStream.
     * Supports seeking/re-open from byte offset using an estimated byte->ms position when needed.
     */
    @UnstableApi
    class SabrDataSource : BaseDataSource(/* isNetwork = */ true) {
        private var activeSpec: DataSpec? = null
        private var streamJob: Job? = null
        private val queue = ArrayBlockingQueue<ByteArray>(96)
        private val closed = AtomicBoolean(false)
        private val streamFinished = AtomicBoolean(false)
        @Volatile
        private var streamError: Throwable? = null
        private var currentChunk: ByteArray? = null
        private var currentOffset: Int = 0
        private var openedPosition: Long = 0L

        companion object {
            private val EOF_SENTINEL = ByteArray(0)
        }

        @Throws(IOException::class)
        override fun open(dataSpec: DataSpec): Long {
            this.activeSpec = dataSpec
            this.closed.set(false)
            this.streamFinished.set(false)
            this.streamError = null
            this.currentChunk = null
            this.currentOffset = 0
            this.queue.clear()
            this.openedPosition = maxOf(0L, dataSpec.position)

            val uriStr = dataSpec.uri.toString()
            val entry = sabrRegistry[uriStr]
                ?: throw IOException("SABR session expired or missing for $uriStr")
            val ktor = sharedHttpClient ?: throw IOException("SABR HTTP client unavailable")

            transferInitializing(dataSpec)

            // Estimate playback time in ms from known byte length/duration or bitrate; fallback to 128 kbps.
            val bytesPerMs = when {
                entry.contentLengthBytes > 0L && entry.durationMs > 0L ->
                    entry.contentLengthBytes.toDouble() / entry.durationMs.toDouble()
                entry.bitrateBps > 0L ->
                    entry.bitrateBps.toDouble() / 8_000.0
                dataSpec.length > 0L && entry.durationMs > 0L ->
                    dataSpec.length.toDouble() / entry.durationMs.toDouble()
                else -> 16.0
            }.coerceAtLeast(1.0)
            val rawSeekMs = if (openedPosition > 0L) (openedPosition.toDouble() / bytesPerMs).toLong() else 0L
            val startPlayerTimeMs = if (entry.durationMs > 0L) {
                rawSeekMs.coerceIn(0L, entry.durationMs)
            } else {
                maxOf(0L, rawSeekMs)
            }
            val sabrStream = SabrAudioStream(
                httpClient = ktor,
                bootstrap = entry.bootstrap,
                initialPlayerTimeMs = startPlayerTimeMs,
            )

            streamJob = bgScope.launch {
                try {
                    sabrStream.bytes().collect { bytes ->
                        if (closed.get()) throw CancellationException("SabrDataSource closed")
                        if (bytes.isNotEmpty()) {
                            while (!closed.get() && !queue.offer(bytes, 150, TimeUnit.MILLISECONDS)) {
                                // backpressure wait
                            }
                        }
                    }
                    streamFinished.set(true)
                    queue.offer(EOF_SENTINEL, 2, TimeUnit.SECONDS)
                } catch (ce: CancellationException) {
                    throw ce
                } catch (t: Throwable) {
                    streamError = t
                    streamFinished.set(true)
                    queue.offer(EOF_SENTINEL)
                }
            }

            transferStarted(dataSpec)
            return C.LENGTH_UNSET.toLong()
        }

        @Throws(IOException::class)
        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (length == 0) return 0
            if (closed.get()) return C.RESULT_END_OF_INPUT

            while (currentChunk == null || currentOffset >= (currentChunk?.size ?: 0)) {
                val err = streamError
                if (err != null) {
                    throw if (err is IOException) err else IOException("SABR stream error: ${err.message}", err)
                }
                if (streamFinished.get() && queue.isEmpty()) {
                    return C.RESULT_END_OF_INPUT
                }
                val next = try {
                    queue.poll(12, TimeUnit.SECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw IOException("SABR read interrupted")
                } ?: throw IOException("SABR read timed out")
                if (next === EOF_SENTINEL) {
                    val endErr = streamError
                    if (endErr != null) {
                        throw if (endErr is IOException) endErr else IOException("SABR stream error: ${endErr.message}", endErr)
                    }
                    return C.RESULT_END_OF_INPUT
                }
                currentChunk = next
                currentOffset = 0
            }

            val chunk = currentChunk ?: return C.RESULT_END_OF_INPUT
            val available = chunk.size - currentOffset
            val toCopy = minOf(length, available)
            System.arraycopy(chunk, currentOffset, buffer, offset, toCopy)
            currentOffset += toCopy
            bytesTransferred(toCopy)
            return toCopy
        }

        override fun getUri(): Uri? = activeSpec?.uri

        override fun close() {
            closed.set(true)
            val job = streamJob
            streamJob = null
            if (job != null) {
                job.invokeOnCompletion {
                    queue.clear()
                }
                job.cancel()
            }
            queue.clear()
            currentChunk = null
            if (activeSpec != null) {
                activeSpec = null
                transferEnded()
            }
        }
    }

    private fun normalizeUnicodeText(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val nfc = Normalizer.normalize(raw, Normalizer.Form.NFKC)
        return nfc.lowercase(Locale.ROOT)
            .replace(Regex("[^\\p{L}\\p{N}]+"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
    }

    @JvmStatic
    fun isMetadataAcceptable(
        gotTitle: String?,
        gotAuthor: String?,
        gotShortDesc: String?,
        expectedTitle: String?,
        expectedArtist: String?,
    ): Boolean {
        val rawTitle = gotTitle?.trim().orEmpty()
        if (rawTitle.isEmpty()) return true
        val wantTitleRaw = expectedTitle?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val wantArtistRaw = expectedArtist?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val gotT = rawTitle.lowercase(Locale.ROOT)
        val gotA = gotAuthor?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val gotD = gotShortDesc?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val combinedMeta = normalizeUnicodeText("$gotT $gotA $gotD")

        val remixPattern = Regex(
            ".*\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|bass\\s*boosted|karaoke|instrumental|tribute|parody|reaction|ringtone|lullaby|8-bit|bardcore|medieval|symphony|orchestra)\\b.*",
        )
        val wantRemixPattern = Regex(
            ".*\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|edit|remake|karaoke|instrumental|live|acoustic|lullaby|8-bit|orchestra|symphony|piano)\\b.*",
        )
        val wantIsRemix = wantRemixPattern.matches("$wantTitleRaw $wantArtistRaw")
        if (!wantIsRemix && remixPattern.matches("$gotT $gotA")) {
            return false
        }

        var titleMatchedCount = 0
        var titleRequiredCount = 0
        if (wantTitleRaw.isNotEmpty()) {
            val strippedWantTitle = Normalizer.normalize(wantTitleRaw, Normalizer.Form.NFKC)
                .lowercase(Locale.ROOT)
                .replace(Regex("\\s*[\\[(][^)\\]]*[)\\]]"), " ")
                .replace(Regex("\\b(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remastered|version)\\b.*$"), " ")
            val coreWantTitle = normalizeUnicodeText(strippedWantTitle)
            val gotNorm = Normalizer.normalize(gotT, Normalizer.Form.NFKC).lowercase(Locale.ROOT)
            val gotTitleFullClean = normalizeUnicodeText(gotNorm)
            val gotTitleCoreClean = normalizeUnicodeText(
                gotNorm
                    .replace(Regex("\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remaster(?:ed)?|version)[^)\\]]*[)\\]]"), " ")
                    .replace(Regex("\\b(?:feat\\.?|ft\\.?|featuring)\\b.*$"), " "),
            )

            if (coreWantTitle.isNotEmpty() && gotTitleFullClean.isNotEmpty()) {
                val gotWords = HashSet<String>(gotTitleFullClean.split(" ").filter { it.isNotEmpty() })
                if (gotTitleCoreClean.isNotEmpty()) {
                    gotWords.addAll(gotTitleCoreClean.split(" ").filter { it.isNotEmpty() })
                }
                val rawWords = coreWantTitle.split(" ").filter { it.isNotEmpty() }
                val titleWords = rawWords.filter { it !in setOf("the", "and", "for", "with", "from") }.ifEmpty { rawWords }
                if (titleWords.isNotEmpty()) {
                    for (w in titleWords) {
                        if (if (w.length <= 3) gotWords.contains(w) else (gotWords.contains(w) || gotTitleFullClean.contains(w))) {
                            titleMatchedCount++
                        }
                    }
                    titleRequiredCount = if (titleWords.size <= 2) titleWords.size else maxOf(2, (titleWords.size + 1) / 2)
                    if (titleMatchedCount < titleRequiredCount) {
                        return false
                    }
                }
            }
        }

        if (wantArtistRaw.isNotEmpty() &&
            !wantArtistRaw.matches(Regex("^(youtube|unknown|various artists|artist|muchi)$"))
        ) {
            val artistCandidates = wantArtistRaw
                .replace(Regex("\\s*[\\[(][^)\\]]*[)\\]]"), " ")
                .split(Regex("(?i)\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b|\\bx\\b)\\s*"))
            var anyChecked = false
            var anyMatched = false
            val combinedNoSpace = combinedMeta.replace(" ", "")
            for (rawCand in artistCandidates) {
                val candArtist = normalizeUnicodeText(rawCand)
                if (candArtist.length < 2) continue
                anyChecked = true
                val candNoSpace = candArtist.replace(" ", "")
                if (combinedMeta.contains(candArtist) || (candNoSpace.isNotEmpty() && combinedNoSpace.contains(candNoSpace))) {
                    anyMatched = true
                    break
                }
                val artTokens = candArtist.split(" ").filter {
                    it.length >= 2 && it !in setOf("the", "and", "band", "dj", "mc", "lil", "young")
                }
                if (artTokens.isNotEmpty() && artTokens.all { combinedMeta.contains(it) }) {
                    anyMatched = true
                    break
                }
            }
            if (anyChecked && !anyMatched) {
                // Allow verified music label/distributor channels (VEVO, Topic, T-Series, Sony Music, etc.)
                // when the song title itself matched strongly.
                val isLabelOrTopic = gotA.endsWith(" - topic") ||
                    gotA.contains("vevo") ||
                    gotA.contains("t-series") ||
                    gotA.contains("sony music") ||
                    gotA.contains("zee music") ||
                    gotA.contains("saregama") ||
                    gotA.contains("tips official") ||
                    gotA.contains("yrf") ||
                    gotA.contains("records") ||
                    gotA.contains("music")
                val strongTitleMatch = titleRequiredCount > 0 && titleMatchedCount >= titleRequiredCount &&
                    (wantTitleRaw.length >= 4)
                if (!(isLabelOrTopic && strongTitleMatch)) {
                    return false
                }
            }
        }
        return true
    }

    private fun isDurationAcceptable(gotDurationMs: Long, expectedDurationMs: Long): Boolean {
        if (gotDurationMs in 1L until 45_000L) return false
        if (expectedDurationMs >= 65_000L && gotDurationMs > 0L) {
            val minAllowed = (expectedDurationMs * 60L) / 100L
            val maxAllowed = (expectedDurationMs * 165L) / 100L + 45_000L
            if (gotDurationMs < minAllowed || gotDurationMs > maxAllowed) return false
        }
        return true
    }

    private fun mapAudioQuality(qualityTier: String?): AudioQuality {
        return when (qualityTier?.lowercase(Locale.ROOT)?.trim()) {
            "data_saver", "saver", "low" -> AudioQuality.LOW
            "high_m4a", "m4a", "lossless" -> AudioQuality.MP4
            "standard" -> AudioQuality.HIGH
            else -> AudioQuality.AUTO
        }
    }

    @JvmStatic
    fun searchSongVideoIds(
        ctx: Context?,
        query: String?,
        cleanTitle: String?,
        cleanArtist: String?,
    ): List<String> {
        val q = query?.trim().orEmpty()
        if (q.isEmpty()) return emptyList()
        val extractor = ensureExtractor(ctx)
        val innerTube = sharedInnerTube
        val out = LinkedHashSet<String>()

        if (innerTube != null && extractor != null) {
            runCatching {
                runBlocking {
                    withTimeoutOrNull(4_000L) {
                        val songs = innerTube.searchPage(q, SearchFilter.SONGS)
                            .items
                            .filterIsInstance<SongItem>()
                        for (song in songs) {
                            val artistsJoined = song.artists.joinToString(", ") { it.name }
                            if (isMetadataAcceptable(song.title, artistsJoined, "", cleanTitle, cleanArtist)) {
                                if (song.id.isNotBlank()) out.add(song.id)
                            }
                            if (out.size >= 8) break
                        }
                        if (out.size < 4) {
                            val fallbackSongs = innerTube.searchPage(q, null)
                                .items
                                .filterIsInstance<SongItem>()
                            for (song in fallbackSongs) {
                                val artistsJoined = song.artists.joinToString(", ") { it.name }
                                if (isMetadataAcceptable(song.title, artistsJoined, "", cleanTitle, cleanArtist) && song.id.isNotBlank()) {
                                    out.add(song.id)
                                }
                                if (out.size >= 8) break
                            }
                        }
                    }
                }
            }
        }

        if (out.isEmpty()) {
            runCatching {
                ensureNewPipeInitialized()
                val qh = ServiceList.YouTube.searchQHFactory.fromQuery(q, emptyList(), "")
                val searchInfo = org.schabi.newpipe.extractor.search.SearchInfo.getInfo(ServiceList.YouTube, qh)
                for (item: InfoItem in searchInfo.relatedItems) {
                    if (item is StreamInfoItem) {
                        if (isMetadataAcceptable(item.name, item.uploaderName, "", cleanTitle, cleanArtist)) {
                            val m = Regex("(?:v=|youtu\\.be/)([A-Za-z0-9_-]{11})").find(item.url ?: "")
                            val vid = m?.groupValues?.getOrNull(1)
                            if (!vid.isNullOrBlank()) out.add(vid)
                        }
                        if (out.size >= 6) break
                    }
                }
            }
        }
        return out.toList()
    }

    @JvmStatic
    fun extractYouTubeStream(
        ctx: Context?,
        videoId: String?,
        expectedDurationMs: Long,
        expectedTitle: String?,
        expectedArtist: String?,
        qualityTier: String?,
        allowProgressiveOnly: Boolean,
    ): NativeExtractResult? {
        val vid = videoId?.trim().orEmpty()
        if (vid.isEmpty()) return null
        val extractor = ensureExtractor(ctx)

        if (extractor != null) {
            val hints = ContentHints(wantVideo = false).withStreamCapabilities(
                allowHls = !allowProgressiveOnly,
                allowSabr = !allowProgressiveOnly,
                allowBoundedRange = true,
                allowProgressive = allowProgressiveOnly,
                allowWebmVideo = false,
            )
            val aq = mapAudioQuality(qualityTier)
            val extracted: ExtractedStream? = runCatching {
                runBlocking {
                    withTimeoutOrNull(8_500L) {
                        extractor.extract(vid, hints = hints, audioQuality = aq)
                    }
                }
            }.getOrNull()

            if (extracted != null) {
                val meta = extracted.mediaMetadata
                val durMs = (meta?.durationSeconds ?: 0L) * 1000L
                val metaOk = isMetadataAcceptable(
                    meta?.title,
                    meta?.author,
                    null,
                    expectedTitle,
                    expectedArtist,
                )
                val durOk = isDurationAcceptable(durMs, expectedDurationMs)
                if (metaOk && durOk) {
                    val headers = HashMap(extracted.headers)
                    val ua = headers["User-Agent"] ?: headers["user-agent"] ?: DEFAULT_UA
                    val directUrl = extracted.audioUrl?.trim().orEmpty()
                    val isHls = directUrl.contains(".m3u8", ignoreCase = true) ||
                        directUrl.contains("/manifest/hls_playlist", ignoreCase = true)
                    if (directUrl.isNotEmpty() && (!allowProgressiveOnly || !isHls)) {
                        registerStreamHeaders(directUrl, headers)
                        val mime = extracted.mimeType?.takeIf { it.isNotBlank() }
                            ?: if (isHls) "application/x-mpegURL" else "audio/mp4"
                        return NativeExtractResult(
                            url = directUrl,
                            userAgent = ua,
                            mimeType = mime,
                            durationMs = durMs,
                            videoId = vid,
                            headers = headers,
                            isSabr = false,
                            isHls = isHls,
                        )
                    }
                    val sabr = extracted.sabrBootstrap
                    if (!allowProgressiveOnly && sabr != null) {
                        val contentLenHeader = headers["Content-Length"] ?: headers["content-length"]
                        val contentLen = contentLenHeader?.toLongOrNull()?.takeIf { it > 0L } ?: 0L
                        val sabrUri = registerSabrSession(vid, sabr, durMs, contentLengthBytes = contentLen)
                        val mime = extracted.mimeType?.takeIf { it.isNotBlank() } ?: "audio/mp4"
                        return NativeExtractResult(
                            url = sabrUri,
                            userAgent = ua,
                            mimeType = mime,
                            durationMs = durMs,
                            videoId = vid,
                            headers = headers,
                            isSabr = true,
                            isHls = false,
                        )
                    }
                }
            }
        }

        // Secondary dual-extractor resilience: NewPipeExtractor YouTube fallback
        return extractViaNewPipeYouTube(vid, expectedDurationMs, expectedTitle, expectedArtist, qualityTier, allowProgressiveOnly)
    }

    @JvmStatic
    @JvmOverloads
    fun extractViaNewPipeYouTube(
        videoId: String?,
        expectedDurationMs: Long,
        expectedTitle: String?,
        expectedArtist: String?,
        qualityTier: String?,
        allowProgressiveOnly: Boolean = false,
    ): NativeExtractResult? {
        val vid = videoId?.trim().orEmpty()
        if (vid.isEmpty()) return null
        return runCatching {
            ensureNewPipeInitialized()
            val info = StreamInfo.getInfo(ServiceList.YouTube, "https://www.youtube.com/watch?v=$vid")
            val durMs = maxOf(0L, info.duration) * 1000L
            if (!isMetadataAcceptable(info.name, info.uploaderName, info.description?.content, expectedTitle, expectedArtist)) {
                return null
            }
            if (!isDurationAcceptable(durMs, expectedDurationMs)) return null
            pickBestNewPipeAudio(info.audioStreams, durMs, vid, qualityTier, allowProgressiveOnly)
        }.getOrNull()
    }

    @JvmStatic
    fun extractViaNewPipeSoundCloud(
        query: String?,
        expectedDurationMs: Long,
        expectedTitle: String?,
        expectedArtist: String?,
        qualityTier: String?,
    ): NativeExtractResult? {
        val q = query?.trim().orEmpty()
        if (q.isEmpty()) return null
        return runCatching {
            ensureNewPipeInitialized()
            val qh = ServiceList.SoundCloud.searchQHFactory.fromQuery(q, emptyList(), "")
            val searchInfo = org.schabi.newpipe.extractor.search.SearchInfo.getInfo(ServiceList.SoundCloud, qh)
            for (item in searchInfo.relatedItems) {
                if (item !is StreamInfoItem) continue
                val durMs = maxOf(0L, item.duration) * 1000L
                if (!isDurationAcceptable(durMs, expectedDurationMs)) continue
                if (!isMetadataAcceptable(item.name, item.uploaderName, "", expectedTitle, expectedArtist)) continue
                val info = StreamInfo.getInfo(ServiceList.SoundCloud, item.url)
                val fullDur = maxOf(durMs, info.duration * 1000L)
                if (!isDurationAcceptable(fullDur, expectedDurationMs)) continue
                val picked = pickBestNewPipeAudio(info.audioStreams, fullDur, "", qualityTier, false)
                if (picked != null) return picked
            }
            null
        }.getOrNull()
    }

    private fun pickBestNewPipeAudio(
        streams: List<AudioStream>?,
        durationMs: Long,
        videoId: String,
        qualityTier: String?,
        allowProgressiveOnly: Boolean = false,
    ): NativeExtractResult? {
        if (streams.isNullOrEmpty()) return null
        val tier = qualityTier?.lowercase(Locale.ROOT)?.trim().orEmpty()
        var bestM4a: AudioStream? = null
        var bestOpus: AudioStream? = null
        var lowOpus: AudioStream? = null
        var bestAny: AudioStream? = null

        for (s in streams) {
            val url = s.content?.trim().orEmpty()
            if (url.isEmpty() || !url.startsWith("http")) continue
            val isStreamHls = url.contains(".m3u8", ignoreCase = true) || url.contains("/manifest/hls_playlist", ignoreCase = true)
            if (allowProgressiveOnly && isStreamHls) continue
            val fmt = s.format?.mimeType?.lowercase(Locale.ROOT).orEmpty()
            val br = s.averageBitrate
            if (bestAny == null || br > bestAny.averageBitrate) {
                bestAny = s
            }
            if (fmt.contains("mp4") || fmt.contains("m4a") || fmt.contains("aac")) {
                if (bestM4a == null || br > bestM4a.averageBitrate) bestM4a = s
            } else if (fmt.contains("webm") || fmt.contains("opus")) {
                if (bestOpus == null || br > bestOpus.averageBitrate) bestOpus = s
                if (br > 0 && (lowOpus == null || br < lowOpus.averageBitrate)) lowOpus = s
            }
        }

        val chosen: AudioStream? = if (tier == "data_saver") {
            lowOpus ?: bestOpus ?: bestM4a ?: bestAny
        } else {
            if (bestM4a != null && (bestOpus == null || bestM4a.averageBitrate >= 96)) {
                bestM4a
            } else {
                bestOpus ?: bestM4a ?: bestAny
            }
        }
        val finalUrl = chosen?.content?.trim().orEmpty()
        if (finalUrl.isEmpty()) return null
        val mime = chosen?.format?.mimeType?.takeIf { it.isNotBlank() } ?: "audio/mp4"
        val isHls = finalUrl.contains(".m3u8", ignoreCase = true)
        return NativeExtractResult(
            url = finalUrl,
            userAgent = DEFAULT_UA,
            mimeType = mime,
            durationMs = durationMs,
            videoId = videoId,
            headers = emptyMap(),
            isSabr = false,
            isHls = isHls,
        )
    }

    @JvmStatic
    fun resolveAudioStreamParallel(
        ctx: Context?,
        candidateVideoIds: List<String>,
        searchQuery: String?,
        expectedDurationMs: Long,
        expectedTitle: String?,
        expectedArtist: String?,
        qualityTier: String?,
        allowProgressiveOnly: Boolean,
    ): NativeExtractResult? {
        ensureExtractor(ctx)
        val firstPassVids = candidateVideoIds.filter { it.isNotBlank() }.distinct().take(4)

        val directHit = runBlocking {
            supervisorScope {
                if (firstPassVids.isNotEmpty()) {
                    val results = Channel<NativeExtractResult?>(capacity = firstPassVids.size)
                    val jobs = firstPassVids.map { vid ->
                        launch(Dispatchers.IO) {
                            val res = try {
                                extractYouTubeStream(
                                    ctx = ctx,
                                    videoId = vid,
                                    expectedDurationMs = expectedDurationMs,
                                    expectedTitle = expectedTitle,
                                    expectedArtist = expectedArtist,
                                    qualityTier = qualityTier,
                                    allowProgressiveOnly = allowProgressiveOnly,
                                )
                            } catch (ce: CancellationException) {
                                throw ce
                            } catch (_: Throwable) {
                                null
                            }
                            results.trySend(res)
                        }
                    }
                    try {
                        var received = 0
                        while (received < jobs.size) {
                            val res = results.receive()
                            received++
                            if (res != null && res.url.isNotEmpty()) {
                                return@supervisorScope res
                            }
                        }
                    } finally {
                        jobs.forEach { it.cancel() }
                        results.close()
                    }
                }

                val q = searchQuery?.trim().orEmpty()
                if (q.isNotEmpty()) {
                    val searched = searchSongVideoIds(ctx, q, expectedTitle, expectedArtist)
                        .filter { it.isNotBlank() && it !in firstPassVids }
                        .take(5)
                    for (sv in searched) {
                        val res = extractYouTubeStream(
                            ctx = ctx,
                            videoId = sv,
                            expectedDurationMs = expectedDurationMs,
                            expectedTitle = expectedTitle,
                            expectedArtist = expectedArtist,
                            qualityTier = qualityTier,
                            allowProgressiveOnly = allowProgressiveOnly,
                        )
                        if (res != null && res.url.isNotEmpty()) {
                            return@supervisorScope res
                        }
                    }
                }
                null
            }
        }
        return directHit
    }

    /**
     * Fetches related "Up Next" radio tracks directly on-device via InnerTubeX `watchQueue`.
     * Returns a JSON array string of track objects matching NativeQueueTrack.fromJson schema.
     */
    @JvmStatic
    fun fetchUpNextRadioJson(
        ctx: Context?,
        videoId: String?,
        title: String?,
        artist: String?,
    ): String {
        val extractor = ensureExtractor(ctx)
        val innerTube = sharedInnerTube ?: return "[]"
        var seedVid = videoId?.trim().orEmpty()
        if (seedVid.isEmpty() && !title.isNullOrBlank()) {
            val q = listOfNotNull(title.trim(), artist?.trim()?.takeIf { it.isNotEmpty() }).joinToString(" ")
            seedVid = searchSongVideoIds(ctx, q, title, artist).firstOrNull().orEmpty()
        }
        if (seedVid.isEmpty() || extractor == null) return "[]"

        return runCatching {
            runBlocking {
                withTimeoutOrNull(6_000L) {
                    val wq = innerTube.watchQueue(videoId = seedVid)
                    val arr = JSONArray()
                    for (item in wq.items.items) {
                        if (item.id.isBlank() || item.id == seedVid) continue
                        val obj = JSONObject()
                        obj.put("id", item.id)
                        obj.put("title", item.title)
                        obj.put("artist", item.artists.joinToString(", ") { it.name })
                        obj.put("artwork", item.thumbnail ?: "")
                        obj.put("videoId", item.id)
                        obj.put("source", "youtube")
                        obj.put("durationMs", (item.durationSeconds ?: 0) * 1000L)
                        arr.put(obj)
                        if (arr.length() >= 15) break
                    }
                    arr.toString()
                } ?: "[]"
            }
        }.getOrDefault("[]")
    }
}
