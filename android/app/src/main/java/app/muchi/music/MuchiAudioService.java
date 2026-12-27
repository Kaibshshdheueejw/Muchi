package app.muchi.music;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.audiofx.BassBoost;
import android.media.audiofx.Equalizer;
import android.media.audiofx.LoudnessEnhancer;
import android.net.wifi.WifiManager;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.BaseDataSource;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * MUCHI native background audio — ExoPlayer inside a foreground Service,
 * with a MediaSessionCompat for the OS media notification and lock-screen
 * controls, plus on-device InnerTubeX/NewPipe stream resolution (so
 * background playback & notifications work even when datacenter Worker IPs
 * are gated by YouTube), a Mirror Session mode for WebView fallback playback,
 * and the 1.5.5 Sound Stage DSP profile (LoudnessEnhancer + Equalizer + BassBoost).
 */
@UnstableApi
public class MuchiAudioService extends Service {

    private static final String CHANNEL_ID = "muchi_media";
    private static final int NOTIFICATION_ID = 1;
    private static final String SESSION_TAG = "Muchi Audio";
    private static final String DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    public static final String ACTION_PLAY = "app.muchi.music.action.PLAY";
    public static final String ACTION_RESUME = "app.muchi.music.action.RESUME";
    public static final String ACTION_SESSION = "app.muchi.music.action.SESSION";
    public static final String ACTION_PREFS = "app.muchi.music.action.PREFS";
    public static final String ACTION_SWITCH_QUALITY = "app.muchi.music.action.SWITCH_QUALITY";
    public static final String ACTION_NEXT_TRACK = "app.muchi.music.action.NEXT_TRACK";
    public static final String ACTION_SET_QUEUE = "app.muchi.music.action.SET_QUEUE";
    public static final String ACTION_UPDATE_QUEUE_PREFS = "app.muchi.music.action.UPDATE_QUEUE_PREFS";
    public static final String ACTION_STOP = "app.muchi.music.action.STOP";
    /** Notification transport buttons (v1.5.4): these arrive as getService
     *  PendingIntents from the media notification itself. */
    public static final String ACTION_TOGGLE = "app.muchi.music.action.TOGGLE";
    public static final String ACTION_NEXT = "app.muchi.music.action.NEXT";
    public static final String ACTION_PREV = "app.muchi.music.action.PREV";

    public static final String EXTRA_URL = "url";
    public static final String EXTRA_VIDEO_ID = "videoId";
    public static final String EXTRA_CANDIDATES = "candidates";
    public static final String EXTRA_ISRC = "isrc";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_ARTWORK = "artwork";
    public static final String EXTRA_DURATION_MS = "durationMs";
    public static final String EXTRA_NEXT_SEQUENCE = "nextSequence";
    public static final String EXTRA_PRELOAD = "preload";
    public static final String EXTRA_POSITION_MS = "positionMs";
    public static final String EXTRA_PLAYING = "playing";
    public static final String EXTRA_VOLUME = "volume";
    public static final String EXTRA_NORMALIZE = "normalize";
    public static final String EXTRA_SPEED = "speed";
    public static final String EXTRA_SPATIAL = "spatial";
    public static final String EXTRA_QUALITY = "quality";
    public static final String EXTRA_QUEUE_JSON = "queueJson";
    public static final String EXTRA_QUEUE_INDEX = "queueIndex";
    public static final String EXTRA_SHUFFLE = "shuffle";
    public static final String EXTRA_REPEAT = "repeat";
    private static final String QUEUE_SNAPSHOT_FILE = "muchi_native_queue.json";

    /** Service → plugin channel (main thread). */
    public interface PluginListener {
        void onControls(String message, long positionMs);
        default void onQualityControls(String message, long positionMs, String quality, boolean lossless, String format) {
            onControls(message, positionMs);
        }
        void onProgress(long positionMs, long durationMs, boolean playing);
        void onStateSync(String stateJson);
    }

    /**
     * Plugin → service control surface. Every call hops to the service's
     * main-looper handler so ExoPlayer + MediaSessionCompat are strictly
     * main-thread-affine and FIFO-ordered.
     */
    public class LocalBinder extends Binder {
        public boolean isForegroundStarted() { return isForegroundStarted; }
        public long getCurrentPositionMs() { return lastReportedPositionMs; }
        public long getCurrentDurationMs() { return lastReportedDurationMs > 0 ? lastReportedDurationMs : currentDurationMs; }
        public boolean getIsPlaying() { return lastReportedPlaying; }
        public void setListener(PluginListener l) { ticker.post(() -> listener = l); }
        public void playIntent(Intent i) { ticker.post(() -> handlePlayIntent(i)); }
        public void sessionIntent(Intent i) { ticker.post(() -> handleSessionIntent(i)); }
        public void prefsIntent(Intent i) { ticker.post(() -> handlePrefsIntent(i)); }
        public void switchQualityIntent(Intent i) { ticker.post(() -> handleSwitchQualityIntent(i)); }
        public void nextTrackIntent(Intent i) { ticker.post(() -> handleNextTrackIntent(i)); }
        public void setQueueIntent(Intent i) { ticker.post(() -> handleSetQueueIntent(i)); }
        public void updateQueuePrefsIntent(Intent i) { ticker.post(() -> handleUpdateQueuePrefsIntent(i)); }
        public String getPlaybackSnapshotJson() { return buildSnapshotJson(); }
        public void nextTrack() { ticker.post(() -> advanceQueueNative(true)); }
        public void prevTrack() { ticker.post(() -> previousQueueNative()); }
        public void pausePlayback() {
            ticker.post(() -> {
                cancelPendingCacheStart();
                if (mirrorMode) {
                    mirrorPlaying = false;
                    updatePlaybackState(false, mirrorPositionMs);
                    showNotification();
                    updateLocks(false);
                    persistQueueSnapshotAsync(true);
                    emitStateSync();
                } else if (player != null) {
                    player.pause();
                    persistQueueSnapshotAsync(true);
                    emitStateSync();
                }
            });
        }
        public void resumePlayback() {
            ticker.post(() -> {
                if (mirrorMode) {
                    mirrorPlaying = true;
                    startInForeground();
                    updatePlaybackState(true, mirrorPositionMs);
                    showNotification();
                    updateLocks(true);
                    persistQueueSnapshotAsync(true);
                    emitStateSync();
                } else if (player != null) {
                    startInForeground();
                    player.play();
                    showNotification();
                    updateLocks(true);
                    persistQueueSnapshotAsync(true);
                    emitStateSync();
                }
            });
        }
        public void seekToPlayback(long positionMs) {
            ticker.post(() -> {
                long targetMs = Math.max(0L, positionMs);
                lastKnownPositionMs = targetMs;
                endedNotified = false;
                if (mirrorMode) {
                    mirrorPositionMs = targetMs;
                    updatePlaybackState(mirrorPlaying, mirrorPositionMs);
                } else if (resolvingOnDevice || player == null || player.getPlaybackState() == Player.STATE_IDLE) {
                    pendingSeekMs = targetMs;
                    pendingSeekSetAtMs = android.os.SystemClock.elapsedRealtime();
                    updatePlaybackState(true, targetMs);
                } else {
                    pendingSeekMs = targetMs;
                    pendingSeekSetAtMs = android.os.SystemClock.elapsedRealtime();
                    player.seekTo(targetMs);
                    if ((player.getPlayWhenReady() && !player.isPlaying()) || player.getPlaybackState() == Player.STATE_ENDED) {
                        player.play();
                    }
                    updatePlaybackState(isCurrentlyPlaying(), targetMs);
                }
                persistQueueSnapshotAsync(true);
            });
        }
        public void stopAll() {
            // JS-initiated stop: pass notifyJs=false so a delayed async "stop"
            // event never clobbers the next track that JS is already starting.
            ticker.post(() -> stopPlaybackInternal(false));
        }
    }

    private final LocalBinder binder = new LocalBinder();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService resolveExecutor = Executors.newCachedThreadPool();
    private final Handler ticker = new Handler(Looper.getMainLooper());
    // Main-thread handle for the delayed cache start. Keeping the handle lets
    // replacement, pause, and stop explicitly cancel the six-second guard
    // instead of relying only on a stale sequence check at callback time.
    private Runnable pendingCacheStart;
    private Runnable shadowPrewarmRunnable;
    private Runnable shadowSwitchTimeout;
    private ExoPlayer player;
    private ExoPlayer shadowPlayer;
    private Player.Listener mainPlayerListener;
    private Player.Listener shadowPlayerListener;
    private volatile int shadowSwitchSeq = 0;
    private DefaultHttpDataSource.Factory httpFactory;
    private MediaSessionCompat session;
    private NotificationManager notificationManager;
    private PluginListener listener;
    private static volatile PluginListener staticListener;
    private static volatile MuchiAudioService activeServiceInstance;
    private PowerManager.WakeLock cpuWakeLock;
    private WifiManager.WifiLock wifiLock;

    public static void setStaticListener(PluginListener l) {
        staticListener = l;
    }

    public static boolean isNativeEngineOwningPlayback() {
        MuchiAudioService svc = activeServiceInstance;
        return svc != null && !svc.mirrorMode && svc.isPlaybackActiveNow();
    }

    private PluginListener activeListener() {
        PluginListener l = listener;
        return l != null ? l : staticListener;
    }

    // 1.5.5 / 1.8.5 / 1.9.4 Sound Stage hardware DSP effects attached to ExoPlayer's audio session
    private int currentAudioSessionId = C.AUDIO_SESSION_ID_UNSET;
    private LoudnessEnhancer loudnessEnhancer;
    private Equalizer equalizer;
    private BassBoost bassBoost;
    private float prefVolume = 100f;
    private boolean prefNormalize = false;
    private float prefSpeed = 1.0f;
    private String prefSpatial = "phone";
    private volatile String prefQuality = "auto";
    private volatile boolean currentStreamLossless = false;

    private volatile boolean endedNotified = false;
    private volatile int loadSeq = 0;
    private String trackTitle = "Muchi";
    private String trackArtist = "";
    private String trackArtworkUrl = "";
    private String trackIsrc = "";
    private Bitmap artworkBitmap;
    private volatile int artworkLoadSeq = 0;
    private String currentUrl;
    private String currentRequestedUrl;
    private String currentVideoId = "";
    private String currentCandidates = "";
    private String currentSource = "";
    private String currentQualityTier = "auto";
    private long currentDurationMs = 0L;
    private boolean triedOnDeviceResolve = false;
    private int midSongRecoveryCount = 0;
    private final Set<String> failedVideoIds = ConcurrentHashMap.newKeySet();
    private volatile boolean resolvingOnDevice = false;
    private volatile boolean isForegroundStarted = false;
    private volatile long pendingSeekMs = 0L;
    private volatile long pendingSeekSetAtMs = 0L;
    private volatile long pendingSeekReadyAtMs = 0L;
    private volatile long lastKnownPositionMs = 0L;
    private volatile long lastLoadTrackAtMs = 0L;
    private volatile long lastReportedPositionMs = 0L;
    private volatile long lastReportedDurationMs = 0L;
    private volatile boolean lastReportedPlaying = false;

    // Mirror mode: active when WebView (YouTube IFrame or WebAudio <audio>) is
    // playing so the Foreground Service notification + WakeLock still run.
    private boolean mirrorMode = false;
    private boolean mirrorPlaying = false;
    private long mirrorPositionMs = 0L;
    private long mirrorDurationMs = 0L;

    // Full native queue ownership (Spotify-grade background progression & hydration):
    private static class NativeQueueTrack {
        String id = "";
        String title = "Muchi";
        String artist = "";
        String artwork = "";
        String videoId = "";
        String candidates = "";
        String isrc = "";
        String source = "";
        String url = "";
        String trackId = "";
        String stationId = "";
        long durationMs = 0L;

        static NativeQueueTrack fromJson(JSONObject obj) {
            if (obj == null) return null;
            NativeQueueTrack t = new NativeQueueTrack();
            t.id = obj.optString("id", "").trim();
            String rawTitle = obj.optString("title", "").trim();
            t.title = rawTitle.isEmpty() ? "Muchi" : rawTitle;
            t.artist = obj.optString("artist", "").trim();
            t.artwork = obj.optString("artwork", "").trim();
            t.videoId = obj.optString("videoId", "").trim();
            t.candidates = obj.optString("candidates", "").trim();
            t.isrc = obj.optString("isrc", "").trim();
            t.source = obj.optString("source", "").trim();
            String rawUrl = obj.optString("streamUrl", "");
            if (rawUrl.isEmpty()) rawUrl = obj.optString("url", "");
            t.url = rawUrl.trim();
            t.trackId = obj.optString("trackId", "").trim();
            t.stationId = obj.optString("stationId", "").trim();
            long durMs = obj.optLong("durationMs", 0L);
            if (durMs <= 0L) {
                double durSec = obj.optDouble("duration", 0.0);
                if (durSec > 0.0) durMs = Math.round(durSec * 1000.0);
            }
            t.durationMs = Math.max(0L, durMs);
            return t;
        }

        JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("id", id);
                obj.put("title", title);
                obj.put("artist", artist);
                obj.put("artwork", artwork);
                obj.put("videoId", videoId);
                obj.put("candidates", candidates);
                obj.put("isrc", isrc);
                obj.put("source", source);
                obj.put("url", url);
                obj.put("trackId", trackId);
                obj.put("stationId", stationId);
                obj.put("durationMs", durationMs);
                obj.put("duration", durationMs > 0 ? (durationMs / 1000.0) : 0.0);
            } catch (Exception ignored) {}
            return obj;
        }

        String canonicalKey() {
            if (!videoId.isEmpty()) return "vid:" + videoId;
            String t = java.text.Normalizer.normalize(title, java.text.Normalizer.Form.NFKC)
                    .toLowerCase(java.util.Locale.ROOT).replaceAll("[^\\p{L}\\p{N}]+", " ").trim();
            String a = java.text.Normalizer.normalize(artist, java.text.Normalizer.Form.NFKC)
                    .toLowerCase(java.util.Locale.ROOT).replaceAll("[^\\p{L}\\p{N}]+", " ").trim();
            if (!t.isEmpty()) return "song:" + t + "|" + a;
            if (!id.isEmpty()) return "id:" + id;
            return url;
        }

        boolean sameAs(NativeQueueTrack other) {
            if (other == null) return false;
            if (!videoId.isEmpty() && !other.videoId.isEmpty() && videoId.equals(other.videoId)) return true;
            String k1 = canonicalKey();
            String k2 = other.canonicalKey();
            return !k1.isEmpty() && k1.equals(k2);
        }

        boolean matches(String vid, String titleArg, String artistArg) {
            String v = vid != null ? vid.trim() : "";
            if (!v.isEmpty() && !videoId.isEmpty() && v.equals(videoId)) return true;
            String t1 = title.toLowerCase(java.util.Locale.ROOT).trim();
            String t2 = titleArg != null ? titleArg.toLowerCase(java.util.Locale.ROOT).trim() : "";
            if (t1.isEmpty() || !t1.equals(t2)) return false;
            String a1 = artist.toLowerCase(java.util.Locale.ROOT).trim();
            String a2 = artistArg != null ? artistArg.toLowerCase(java.util.Locale.ROOT).trim() : "";
            return a1.isEmpty() || a2.isEmpty() || a1.equals(a2) || a1.contains(a2) || a2.contains(a1);
        }
    }

    private final Object queueLock = new Object();
    private final List<NativeQueueTrack> nativeQueue = new ArrayList<>();
    private int nativeQueueIndex = -1;
    private int pendingNextQueueIndex = -1;
    private boolean shuffleEnabled = false;
    private String repeatMode = "off";
    private final Set<String> shuffleVisitedKeys = new java.util.HashSet<>();
    private volatile long queueSequence = 0L;
    private volatile long queueStateVersion = 0L;
    private volatile boolean queueRefillInFlight = false;
    private volatile long lastPersistedAtMs = 0L;
    private volatile String activeStreamingUrl = "";
    private NativeQueueTrack queuedExoNextTrack = null;
    private NextTrackInfo queuedExoNextInfo = null;
    private String queuedExoNextUrl = "";

    // Spotify-like gapless background auto-advance pipeline: holds the pre-queued
    // next track in native memory so playback never stops when the screen is locked
    // or WebView is suspended in Doze mode.
    private static class NextTrackInfo {
        final String url;
        final String videoId;
        final String candidates;
        final String title;
        final String artist;
        final String artwork;
        final long durationMs;
        final String isrc;
        final long sequence;

        NextTrackInfo(String url, String videoId, String candidates, String title, String artist, String artwork, long durationMs) {
            this(url, videoId, candidates, title, artist, artwork, durationMs, "", 0L);
        }

        NextTrackInfo(String url, String videoId, String candidates, String title, String artist, String artwork, long durationMs, String isrc) {
            this(url, videoId, candidates, title, artist, artwork, durationMs, isrc, 0L);
        }

        NextTrackInfo(String url, String videoId, String candidates, String title, String artist, String artwork, long durationMs, String isrc, long sequence) {
            this.url = url != null ? url : "";
            this.videoId = videoId != null ? videoId : "";
            this.candidates = candidates != null ? candidates : "";
            this.title = title != null && !title.isEmpty() ? title : "Muchi";
            this.artist = artist != null ? artist : "";
            this.artwork = artwork != null ? artwork : "";
            this.durationMs = Math.max(0L, durationMs);
            this.isrc = isrc != null ? isrc.trim() : "";
            this.sequence = Math.max(0L, sequence);
        }
    }
    private volatile NextTrackInfo queuedNextTrack = null;
    // JS sends a monotonically increasing token for every queue snapshot. The
    // service is intentionally conservative: once tokenized updates begin,
    // unsequenced or older deliveries cannot replace the current next track.
    private volatile long nextTrackSequence = 0L;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            ticker.removeCallbacks(tick);
            PluginListener l = activeListener();
            if (mirrorMode) {
                lastReportedPositionMs = mirrorPositionMs;
                lastReportedDurationMs = mirrorDurationMs;
                lastReportedPlaying = mirrorPlaying;
                if (session != null) {
                    updatePlaybackState(mirrorPlaying, mirrorPositionMs);
                }
                if (l != null) {
                    l.onProgress(mirrorPositionMs, mirrorDurationMs, mirrorPlaying);
                }
                if (mirrorPlaying) {
                    mirrorPositionMs += 250L;
                    if (mirrorDurationMs > 0 && mirrorPositionMs > mirrorDurationMs) {
                        mirrorPositionMs = mirrorDurationMs;
                    }
                    ticker.postDelayed(tick, 250L);
                }
                return;
            }
            if (session == null) return;
            if (player == null) {
                long fallbackPos = pendingSeekMs > 0 ? pendingSeekMs : lastKnownPositionMs;
                lastReportedPositionMs = fallbackPos;
                lastReportedDurationMs = currentDurationMs;
                lastReportedPlaying = true;
                if (l != null) l.onProgress(fallbackPos, currentDurationMs, true);
                ticker.postDelayed(tick, 250L);
                return;
            }
            long positionMs;
            if (resolvingOnDevice) {
                positionMs = Math.max(0L, pendingSeekMs);
            } else {
                int st = player.getPlaybackState();
                long rawPos = (st == Player.STATE_IDLE) ? 0L : Math.max(0L, player.getCurrentPosition());
                long nowElapsed = android.os.SystemClock.elapsedRealtime();
                if (st == Player.STATE_READY && pendingSeekMs > 0 && pendingSeekReadyAtMs == 0L) {
                    pendingSeekReadyAtMs = nowElapsed;
                }
                long seekElapsed = pendingSeekReadyAtMs > 0L ? (nowElapsed - pendingSeekReadyAtMs) : 0L;
                long totalWaitElapsed = pendingSeekSetAtMs > 0L ? (nowElapsed - pendingSeekSetAtMs) : 0L;
                boolean waitingForSeekLock = pendingSeekMs > 0 && (
                        st != Player.STATE_READY
                        || (rawPos < 500L && pendingSeekMs >= 1000L && seekElapsed < 3500L)
                        || (Math.abs(rawPos - pendingSeekMs) >= 4000L && seekElapsed < 2200L)
                ) && totalWaitElapsed < 10000L;
                if (waitingForSeekLock) {
                    positionMs = pendingSeekMs;
                } else {
                    positionMs = rawPos;
                    if (positionMs > 0 && (player.isPlaying() || st == Player.STATE_READY)) {
                        lastKnownPositionMs = positionMs;
                        if (pendingSeekMs > 0 && (Math.abs(positionMs - pendingSeekMs) < 4000L || seekElapsed >= 2200L || totalWaitElapsed >= 10000L)) {
                            pendingSeekMs = 0L;
                            pendingSeekReadyAtMs = 0L;
                        }
                    } else if (pendingSeekMs > 0 && (seekElapsed >= 3500L || totalWaitElapsed >= 10000L)) {
                        pendingSeekMs = 0L;
                        pendingSeekReadyAtMs = 0L;
                    }
                }
            }
            long rawDur = resolvingOnDevice ? C.TIME_UNSET : player.getDuration();
            long durationMs = (rawDur != C.TIME_UNSET && rawDur > 0) ? rawDur : 0L;
            if (durationMs <= 0 && currentDurationMs > 0) durationMs = currentDurationMs;
            if (durationMs <= 0 && currentUrl != null) {
                long urlDur = extractDurationMsFromUrl(currentUrl);
                if (urlDur > 0) {
                    currentDurationMs = urlDur;
                    durationMs = urlDur;
                }
            }
            boolean playing = resolvingOnDevice || player.isPlaying()
                    || (player.getPlayWhenReady() && player.getPlaybackState() != Player.STATE_IDLE && player.getPlaybackState() != Player.STATE_ENDED);
            lastReportedPositionMs = positionMs;
            lastReportedDurationMs = durationMs;
            lastReportedPlaying = playing;
            if (l != null) l.onProgress(positionMs, durationMs, playing);
            updatePlaybackState(playing, positionMs);
            if (playing) persistQueueSnapshotAsync(false);
            ticker.postDelayed(tick, 250L);
        }
    };

    /* ── lifecycle ─────────────────────────────────────────────────── */

    @Override
    public void onCreate() {
        super.onCreate();
        activeServiceInstance = this;
        notificationManager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        createChannel();
        initLocks();
        MuchiNativeExtractor.prewarmAsync(getApplicationContext());
        // Phase 3C: perform one serialized startup cleanup. Cache reads and downloads
        // use the same lock, so stale temporary files cannot be removed underneath an
        // active download or a final publication.
        sharedResolvePool.execute(() -> getAudioCacheDir(getApplicationContext()));
        io.execute(this::restoreQueueFromDisk);
    }

    private void initLocks() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                cpuWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Muchi:AudioWakeLock");
                cpuWakeLock.setReferenceCounted(false);
            }
        } catch (Exception ignored) {}
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                int lockType = Build.VERSION.SDK_INT >= 29
                        ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                        : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wm.createWifiLock(lockType, "Muchi:AudioWifiLock");
                wifiLock.setReferenceCounted(false);
            }
        } catch (Exception ignored) {}
    }

    private void updateLocks(boolean active) {
        try {
            if (cpuWakeLock != null) {
                if (active && !cpuWakeLock.isHeld()) cpuWakeLock.acquire();
                else if (!active && cpuWakeLock.isHeld()) cpuWakeLock.release();
            }
        } catch (Exception ignored) {}
        try {
            if (wifiLock != null) {
                if (active && !wifiLock.isHeld()) wifiLock.acquire();
                else if (!active && wifiLock.isHeld()) wifiLock.release();
            }
        } catch (Exception ignored) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? "" : (intent.getAction() == null ? "" : intent.getAction());
        if (ACTION_STOP.equals(action)) {
            stopPlaybackInternal(true);
            return START_NOT_STICKY;
        }
        if (ACTION_PLAY.equals(action)) {
            handlePlayIntent(intent);
        } else if (ACTION_RESUME.equals(action)) {
            if (mirrorMode) {
                mirrorPlaying = true;
                startInForeground();
                updatePlaybackState(true, mirrorPositionMs);
                showNotification();
                updateLocks(true);
            } else if (player != null) {
                startInForeground();
                player.play();
                showNotification();
                updateLocks(true);
            } else {
                startInForeground();
                showNotification();
                updateLocks(true);
            }
        } else if (ACTION_SESSION.equals(action)) {
            handleSessionIntent(intent);
        } else if (ACTION_PREFS.equals(action)) {
            handlePrefsIntent(intent);
        } else if (ACTION_SWITCH_QUALITY.equals(action)) {
            handleSwitchQualityIntent(intent);
        } else if (ACTION_NEXT_TRACK.equals(action)) {
            handleNextTrackIntent(intent);
        } else if (ACTION_SET_QUEUE.equals(action)) {
            handleSetQueueIntent(intent);
        } else if (ACTION_UPDATE_QUEUE_PREFS.equals(action)) {
            handleUpdateQueuePrefsIntent(intent);
        } else if (ACTION_TOGGLE.equals(action)) {
            if (mirrorMode) {
                mirrorPlaying = !mirrorPlaying;
                updatePlaybackState(mirrorPlaying, mirrorPositionMs);
                showNotification();
                updateLocks(mirrorPlaying);
                emitControls(mirrorPlaying ? "play" : "pause", mirrorPositionMs);
                persistQueueSnapshotAsync(true);
                emitStateSync();
            } else if (player != null) {
                if (player.isPlaying()) {
                    cancelPendingCacheStart();
                    player.pause();
                    emitControls("pause", player.getCurrentPosition());
                } else {
                    player.play();
                    emitControls("play", player.getCurrentPosition());
                }
                persistQueueSnapshotAsync(true);
                emitStateSync();
            }
        } else if (ACTION_NEXT.equals(action)) {
            advanceQueueNative(true);
        } else if (ACTION_PREV.equals(action)) {
            previousQueueNative();
        } else if (intent == null && ((player != null && (player.isPlaying() || player.getPlayWhenReady())) || (mirrorMode && mirrorPlaying) || resolvingOnDevice)) {
            // START_STICKY restart: the OS recreated us. Re-attach the
            // foreground notification so background playback survives a
            // system-initiated process restart.
            startInForeground();
            showNotification();
            ticker.removeCallbacks(tick);
            ticker.post(tick);
        } else if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        } else {
            // Ensure any startForegroundService() invocation satisfies Android's
            // mandatory startForeground() contract inside onStartCommand.
            startInForeground();
            showNotification();
        }
        return START_STICKY;
    }

    /** Shared by onStartCommand and the plugin binder. */
    private void handlePlayIntent(Intent intent) {
        if (intent == null) return;
        String url = intent.getStringExtra(EXTRA_URL);
        String videoId = intent.getStringExtra(EXTRA_VIDEO_ID);
        if (videoId == null) videoId = "";
        if ((url == null || url.isEmpty()) && !videoId.isEmpty()) {
            url = "yt:" + videoId;
        }
        if (url == null || url.isEmpty()) {
            startInForeground();
            if (mirrorMode) {
                mirrorPlaying = true;
                updatePlaybackState(true, mirrorPositionMs);
                showNotification();
                updateLocks(true);
            } else if (player != null) {
                player.play();
                showNotification();
                updateLocks(true);
            }
            return;
        }

        readPrefsFromIntent(intent);
        String title = intent.getStringExtra(EXTRA_TITLE);
        String artist = intent.getStringExtra(EXTRA_ARTIST);
        String artwork = intent.getStringExtra(EXTRA_ARTWORK);
        String candidates = intent.getStringExtra(EXTRA_CANDIDATES);
        String isrc = intent.getStringExtra(EXTRA_ISRC);
        long durationMs = intent.getLongExtra(EXTRA_DURATION_MS, 0L);
        long startPosMs = Math.max(0L, intent.getLongExtra(EXTRA_POSITION_MS, 0L));

        trackTitle = title != null && !title.isEmpty() ? title : "Muchi";
        trackArtist = artist != null ? artist : "";
        trackIsrc = isrc != null ? isrc.trim() : "";
        currentDurationMs = Math.max(0L, durationMs);
        mirrorMode = false;
        String incomingArtwork = artwork != null ? artwork.trim() : "";
        if (!incomingArtwork.equals(trackArtworkUrl)) {
            artworkLoadSeq++;
            trackArtworkUrl = incomingArtwork;
            artworkBitmap = null;
        }

        // Promote to a foreground service IMMEDIATELY (with full MediaStyle
        // notification and session) before any network/prepare work so Android
        // reliably keeps the service alive in the background and displays the
        // notification right away.
        ensureSession();
        session.setMetadata(buildMetadata(currentDurationMs));
        updatePlaybackState(true, startPosMs);
        startInForeground();
        showNotification();
        updateLocks(true);

        loadTrack(url, videoId, candidates != null ? candidates : "", trackTitle, trackArtist, artwork, currentDurationMs, startPosMs, trackIsrc);
    }

    /** Mirror mode: keeps the Foreground Media Notification & WakeLock active
     *  even when audio is playing inside the WebView (e.g. YouTube IFrame / <audio>). */
    private void handleSessionIntent(Intent intent) {
        if (intent == null) return;
        // If native ExoPlayer is actively playing or preparing a track, native
        // ExoPlayer owns the notification directly — ignore mirror updates.
        if (!mirrorMode && (resolvingOnDevice || (player != null && (player.isPlaying() || (player.getPlayWhenReady() && player.getPlaybackState() == Player.STATE_BUFFERING))))) {
            return;
        }
        String title = intent.getStringExtra(EXTRA_TITLE);
        String artist = intent.getStringExtra(EXTRA_ARTIST);
        String artwork = intent.getStringExtra(EXTRA_ARTWORK);
        long durationMs = intent.getLongExtra(EXTRA_DURATION_MS, 0L);
        long positionMs = intent.getLongExtra(EXTRA_POSITION_MS, 0L);
        boolean playing = intent.getBooleanExtra(EXTRA_PLAYING, true);

        mirrorMode = true;
        mirrorPlaying = playing;
        mirrorDurationMs = Math.max(0L, durationMs);
        mirrorPositionMs = Math.max(0L, positionMs);
        if (title != null && !title.isEmpty()) trackTitle = title;
        if (artist != null) trackArtist = artist;

        String nextArtwork = artwork != null ? artwork.trim() : "";
        boolean artworkChanged = !nextArtwork.equals(trackArtworkUrl);
        if (artworkChanged) {
            artworkLoadSeq++;
            trackArtworkUrl = nextArtwork;
            artworkBitmap = null;
        }

        ensureSession();
        session.setMetadata(buildMetadata(mirrorDurationMs));
        updatePlaybackState(mirrorPlaying, mirrorPositionMs);
        startInForeground();
        showNotification();
        updateLocks(mirrorPlaying);

        if (artworkChanged || artworkBitmap == null) {
            fetchArtwork(nextArtwork);
        }
        ticker.removeCallbacks(tick);
        if (mirrorPlaying) ticker.postDelayed(tick, 1000);
    }

    private void handlePrefsIntent(Intent intent) {
        if (intent == null) return;
        readPrefsFromIntent(intent);
        applyPlayerPrefsAndEffects();
        applyBitPerfectLosslessBypassIfNeeded();
    }

    private void cancelBackgroundLosslessPrewarm() {
        if (shadowPrewarmRunnable != null) {
            ticker.removeCallbacks(shadowPrewarmRunnable);
            shadowPrewarmRunnable = null;
        }
    }

    private void scheduleBackgroundLosslessPrewarm() {
        cancelBackgroundLosslessPrewarm();
        if (mirrorMode || "radio".equalsIgnoreCase(currentSource)) return;
        if ("lossless".equals(normalizeQualityTierStatic(prefQuality))) return;
        if (currentVideoId.isEmpty() && trackTitle.isEmpty() && trackIsrc.isEmpty()) return;
        final int expectedSeq = loadSeq;
        final String vid = currentVideoId;
        final String cands = currentCandidates;
        final String tTitle = trackTitle;
        final String tArtist = trackArtist;
        final String tIsrc = trackIsrc;
        shadowPrewarmRunnable = () -> {
            shadowPrewarmRunnable = null;
            if (expectedSeq != loadSeq || mirrorMode || player == null) return;
            if ("lossless".equals(normalizeQualityTierStatic(prefQuality))) return;
            preloadStream(vid, cands, tTitle, tArtist, tIsrc, "lossless");
        };
        ticker.postDelayed(shadowPrewarmRunnable, 1500L);
    }

    private void cancelShadowQualitySwitch() {
        shadowSwitchSeq++;
        if (shadowSwitchTimeout != null) {
            ticker.removeCallbacks(shadowSwitchTimeout);
            shadowSwitchTimeout = null;
        }
        if (shadowPlayer != null) {
            ExoPlayer stale = shadowPlayer;
            shadowPlayer = null;
            try {
                if (shadowPlayerListener != null) stale.removeListener(shadowPlayerListener);
            } catch (Exception ignored) {}
            shadowPlayerListener = null;
            try {
                stale.stop();
                stale.release();
            } catch (Exception ignored) {}
        }
    }

    private static String formatLabelForStreamUrl(String url, boolean lossless) {
        if (url != null) {
            String low = url.toLowerCase(java.util.Locale.ROOT);
            if (low.contains(".wav") || low.contains("audio/wav")) return "WAV";
            if (low.contains(".alac") || low.contains("audio/alac")) return "ALAC";
            if (low.contains(".flac") || low.contains("audio/flac")) return "FLAC";
            if (low.contains(".mp3") || low.contains("audio/mpeg")) return "MP3";
            if (low.contains(".webm") || low.contains("opus")) return "OPUS";
        }
        return lossless ? "FLAC" : "M4A";
    }

    private void handleSwitchQualityIntent(Intent intent) {
        if (intent == null) return;
        String rawQ = intent.getStringExtra(EXTRA_QUALITY);
        String qTier = normalizeQualityTierStatic(rawQ);
        prefQuality = qTier;
        sharedPrefQuality = qTier;

        String vid = intent.hasExtra(EXTRA_VIDEO_ID) && intent.getStringExtra(EXTRA_VIDEO_ID) != null
                ? intent.getStringExtra(EXTRA_VIDEO_ID)
                : currentVideoId;
        String cands = intent.hasExtra(EXTRA_CANDIDATES) && intent.getStringExtra(EXTRA_CANDIDATES) != null
                ? intent.getStringExtra(EXTRA_CANDIDATES)
                : currentCandidates;
        String tTitle = intent.hasExtra(EXTRA_TITLE) && intent.getStringExtra(EXTRA_TITLE) != null
                ? intent.getStringExtra(EXTRA_TITLE)
                : trackTitle;
        String tArtist = intent.hasExtra(EXTRA_ARTIST) && intent.getStringExtra(EXTRA_ARTIST) != null
                ? intent.getStringExtra(EXTRA_ARTIST)
                : trackArtist;
        String tIsrc = intent.hasExtra(EXTRA_ISRC) && intent.getStringExtra(EXTRA_ISRC) != null
                ? intent.getStringExtra(EXTRA_ISRC)
                : trackIsrc;
        long expDurMs = intent.hasExtra(EXTRA_DURATION_MS)
                ? Math.max(currentDurationMs, intent.getLongExtra(EXTRA_DURATION_MS, 0L))
                : currentDurationMs;

        if (mirrorMode || player == null || "radio".equalsIgnoreCase(currentSource)
                || (currentUrl != null && (currentUrl.startsWith("content:") || currentUrl.startsWith("file:")) && qTier.equals(currentQualityTier))) {
            preloadUpcomingFromQueue();
            emitQualityControls("quality-switched", Math.max(0L, lastKnownPositionMs), qTier, currentStreamLossless, formatLabelForStreamUrl(currentUrl, currentStreamLossless));
            return;
        }
        if (qTier.equals(currentQualityTier) && (player.isPlaying() || player.getPlayWhenReady())) {
            emitQualityControls("quality-switched", Math.max(0L, player.getCurrentPosition()), qTier, currentStreamLossless, formatLabelForStreamUrl(currentUrl, currentStreamLossless));
            return;
        }

        cancelShadowQualitySwitch();
        final int swSeq = shadowSwitchSeq;
        final int activeLoadSeq = loadSeq;
        final String targetVid = vid != null ? vid : "";
        final String targetCands = cands != null ? cands : "";
        final String targetTitle = tTitle != null ? tTitle : "";
        final String targetArtist = tArtist != null ? tArtist : "";
        final String targetIsrc = tIsrc != null ? tIsrc : "";
        final String targetSrc = currentSource;

        resolveExecutor.execute(() -> {
            String resolvedUrl = "";
            String resolvedUa = DEFAULT_UA;
            boolean resolvedLossless = "lossless".equals(qTier);

            File cachedFile = getCachedAudioFile(MuchiAudioService.this, targetVid, targetTitle, targetArtist, targetIsrc, qTier);
            if (cachedFile != null) {
                long minBytes = expDurMs >= 90000L ? (expDurMs / 1000L) * 9500L : MIN_UNCAPPED_AUDIO_CACHE_BYTES;
                if (cachedFile.length() >= minBytes) {
                    resolvedUrl = android.net.Uri.fromFile(cachedFile).toString();
                    resolvedLossless = isLosslessStreamUrlStatic(resolvedUrl);
                }
            }
            if (resolvedUrl.isEmpty()) {
                String syncQKey = queryCacheKey(targetTitle, targetArtist);
                ResolvedStream hit = (!targetVid.isEmpty()) ? getCachedStream(targetVid, qTier) : null;
                if (hit == null && !syncQKey.isEmpty()) hit = getCachedStream(syncQKey, qTier);
                if (hit != null && hit.url != null && !hit.url.isEmpty() && isDurationAcceptableStatic(hit.durationMs, expDurMs)) {
                    resolvedUrl = hit.url;
                    resolvedUa = hit.userAgent != null && !hit.userAgent.isEmpty() ? hit.userAgent : userAgentForStreamUrl(hit.url);
                    resolvedLossless = hit.lossless || isLosslessStreamUrlStatic(hit.url);
                }
            }
            if (resolvedUrl.isEmpty()) {
                ResolvedStream rs = resolveYoutubeStreamOnDevice(targetVid, targetCands, targetTitle, targetArtist, targetIsrc, qTier);
                if (rs == null && !"radio".equalsIgnoreCase(targetSrc) && !targetTitle.isEmpty() && !"lossless".equals(qTier)) {
                    rs = probeAudiusForTitleStatic(targetTitle, targetArtist);
                }
                if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                    resolvedUrl = rs.url;
                    resolvedUa = rs.userAgent != null && !rs.userAgent.isEmpty() ? rs.userAgent : userAgentForStreamUrl(rs.url);
                    resolvedLossless = rs.lossless || isLosslessStreamUrlStatic(rs.url);
                }
            }

            final String finalUrl = resolvedUrl;
            final String finalUa = resolvedUa;
            final boolean finalLossless = resolvedLossless || isLosslessStreamUrlStatic(resolvedUrl);
            ticker.post(() -> {
                performShadowDeckSwap(
                        finalUrl,
                        finalUa,
                        finalLossless,
                        qTier,
                        expDurMs,
                        swSeq,
                        activeLoadSeq,
                        targetVid,
                        targetTitle,
                        targetArtist,
                        targetIsrc,
                        true
                );
            });
        });
    }

    private void performShadowDeckSwap(final String finalUrl,
                                       final String finalUa,
                                       final boolean finalLossless,
                                       final String qTier,
                                       final long expDurMs,
                                       final int swSeq,
                                       final int activeLoadSeq,
                                       final String targetVid,
                                       final String targetTitle,
                                       final String targetArtist,
                                       final String targetIsrc,
                                       final boolean emitFailureEvent) {
        if (swSeq != shadowSwitchSeq || activeLoadSeq != loadSeq || player == null || mirrorMode) {
            return;
        }
        if (finalUrl == null || finalUrl.isEmpty()) {
            if (emitFailureEvent) {
                long curPos = Math.max(0L, player.getCurrentPosition());
                emitQualityControls("quality-switch-failed", curPos, qTier, currentStreamLossless, formatLabelForStreamUrl(currentUrl, currentStreamLossless));
            }
            return;
        }
        if (finalUrl.equals(currentUrl)) {
            if (emitFailureEvent) {
                long curPos = Math.max(0L, player.getCurrentPosition());
                emitQualityControls("quality-switched", curPos, qTier, currentStreamLossless, formatLabelForStreamUrl(currentUrl, currentStreamLossless));
            }
            return;
        }
        if (!finalUrl.startsWith("file:") && !finalUrl.startsWith("content:")) {
            urlUserAgentMap.put(finalUrl, finalUa);
            if (httpFactory != null) {
                httpFactory.setUserAgent(finalUa);
            }
        }

        final ExoPlayer deckB = createConfiguredExoPlayer(false);
        shadowPlayer = deckB;
        deckB.setVolume(0f);
        try {
            deckB.setPlaybackParameters(new PlaybackParameters(Math.max(0.25f, Math.min(3.0f, prefSpeed))));
        } catch (Exception ignored) {}

        final long liveInitMs = Math.max(0L, player.getCurrentPosition());
        final long initTargetMs = expDurMs > 1500L
                ? Math.min(expDurMs - 500L, liveInitMs + 150L)
                : liveInitMs + 150L;
        deckB.setMediaItem(MediaItem.fromUri(finalUrl), initTargetMs);

        shadowSwitchTimeout = () -> {
            shadowSwitchTimeout = null;
            if (swSeq != shadowSwitchSeq) return;
            cancelShadowQualitySwitch();
            if (emitFailureEvent) {
                long curPos = player != null ? Math.max(0L, player.getCurrentPosition()) : 0L;
                emitQualityControls("quality-switch-failed", curPos, qTier, currentStreamLossless, formatLabelForStreamUrl(currentUrl, currentStreamLossless));
            }
        };
        ticker.postDelayed(shadowSwitchTimeout, 10000L);

        final boolean[] swapped = { false };
        shadowPlayerListener = new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int playbackState) {
                if (swapped[0]) return;
                if (swSeq != shadowSwitchSeq || activeLoadSeq != loadSeq || player == null || deckB != shadowPlayer) {
                    return;
                }
                if (playbackState == Player.STATE_READY) {
                    swapped[0] = true;
                    if (shadowSwitchTimeout != null) {
                        ticker.removeCallbacks(shadowSwitchTimeout);
                        shadowSwitchTimeout = null;
                    }
                    try { deckB.removeListener(this); } catch (Exception ignored) {}
                    shadowPlayerListener = null;

                    long liveNowMs = Math.max(0L, player.getCurrentPosition());
                    long shadowNowMs = Math.max(0L, deckB.getCurrentPosition());
                    if (Math.abs(liveNowMs - shadowNowMs) > 400L) {
                        long adjustMs = expDurMs > 1500L ? Math.min(expDurMs - 400L, liveNowMs + 100L) : (liveNowMs + 100L);
                        try { deckB.seekTo(adjustMs); } catch (Exception ignored) {}
                    }
                    deckB.setVolume(0f);
                    deckB.play();

                    final ExoPlayer deckA = player;
                    final float deckAStartVol = deckA.getVolume();
                    if (mainPlayerListener != null) {
                        try { deckA.removeListener(mainPlayerListener); } catch (Exception ignored) {}
                    }
                    cancelPendingCacheStart();
                    shadowPlayer = null;
                    player = deckB;
                    if (mainPlayerListener != null) {
                        deckB.addListener(mainPlayerListener);
                    }

                    currentUrl = finalUrl;
                    currentRequestedUrl = finalUrl;
                    activeStreamingUrl = finalUrl;
                    currentQualityTier = qTier;
                    currentStreamLossless = finalLossless;
                    pendingSeekMs = 0L;
                    pendingSeekReadyAtMs = 0L;
                    lastKnownPositionMs = Math.max(lastKnownPositionMs, liveNowMs);

                    applyPlayerPrefsAndEffects();
                    applyBitPerfectLosslessBypassIfNeeded();
                    final float deckBTargetVol = Math.max(0f, Math.min(1.0f, deckB.getVolume()));
                    deckB.setVolume(0f);

                    final long fadeStartMs = android.os.SystemClock.elapsedRealtime();
                    final Runnable fadeStep = new Runnable() {
                        @Override
                        public void run() {
                            float u = Math.min(1.0f, (android.os.SystemClock.elapsedRealtime() - fadeStartMs) / 60.0f);
                            try { deckB.setVolume(deckBTargetVol * u); } catch (Exception ignored) {}
                            try { deckA.setVolume(deckAStartVol * (1.0f - u)); } catch (Exception ignored) {}
                            if (u < 1.0f && player == deckB) {
                                ticker.postDelayed(this, 15L);
                            } else {
                                try { deckB.setVolume(deckBTargetVol); } catch (Exception ignored) {}
                                try {
                                    deckA.stop();
                                    deckA.release();
                                } catch (Exception ignored) {}
                            }
                        }
                    };
                    ticker.post(fadeStep);

                    syncExoPlayerNextMediaItem();
                    preloadUpcomingFromQueue();
                    if (finalUrl.startsWith("http://") || finalUrl.startsWith("https://")) {
                        final int expectedCacheSeq = loadSeq;
                        final String cacheUrl = finalUrl;
                        final String cacheUa = finalUa;
                        final Context appCtx = getApplicationContext();
                        pendingCacheStart = () -> {
                            pendingCacheStart = null;
                            if (expectedCacheSeq != loadSeq || player != deckB || !deckB.isPlaying()) return;
                            cacheStreamToDiskAsync(appCtx, cacheUrl, cacheUa, targetVid, targetTitle, targetArtist, targetIsrc, qTier, expDurMs);
                        };
                        ticker.postDelayed(pendingCacheStart, 6000L);
                    }
                    emitQualityControls("quality-switched", liveNowMs, qTier, finalLossless, formatLabelForStreamUrl(finalUrl, finalLossless));
                    emitStateSync();
                }
            }

            @Override
            public void onPlayerError(@NonNull PlaybackException error) {
                if (swapped[0]) return;
                if (swSeq != shadowSwitchSeq) return;
                cancelShadowQualitySwitch();
                if (emitFailureEvent) {
                    long curPos = player != null ? Math.max(0L, player.getCurrentPosition()) : 0L;
                    emitQualityControls("quality-switch-failed", curPos, qTier, currentStreamLossless, formatLabelForStreamUrl(currentUrl, currentStreamLossless));
                }
            }
        };
        deckB.addListener(shadowPlayerListener);
        deckB.prepare();
        deckB.setPlayWhenReady(false);
    }

    public static String normalizeQualityTierStatic(String raw) {
        if (raw == null) return "auto";
        String q = raw.trim().toLowerCase(java.util.Locale.ROOT);
        if (q.isEmpty() || "auto".equals(q)) return "auto";
        if ("lossless".equals(q) || "flac".equals(q) || "wav".equals(q) || "alac".equals(q) || "hires".equals(q) || "hi_res".equals(q)) return "lossless";
        if ("high".equals(q) || "high_m4a".equals(q) || "m4a".equals(q) || "aac".equals(q) || "256k".equals(q)) return "high_m4a";
        if ("standard".equals(q) || "mp3".equals(q) || "mp3_320".equals(q) || "320k".equals(q)) return "standard";
        if ("data_saver".equals(q) || "saver".equals(q) || "low".equals(q) || "opus".equals(q) || "opus_160".equals(q) || "160k".equals(q)) return "data_saver";
        return "auto";
    }

    private void readPrefsFromIntent(Intent intent) {
        if (intent.hasExtra(EXTRA_VOLUME)) {
            prefVolume = intent.getFloatExtra(EXTRA_VOLUME, prefVolume);
        }
        if (intent.hasExtra(EXTRA_NORMALIZE)) {
            prefNormalize = intent.getBooleanExtra(EXTRA_NORMALIZE, prefNormalize);
        }
        if (intent.hasExtra(EXTRA_SPEED)) {
            float spd = intent.getFloatExtra(EXTRA_SPEED, prefSpeed);
            if (spd >= 0.25f && spd <= 3.0f) prefSpeed = spd;
        }
        if (intent.hasExtra(EXTRA_SPATIAL)) {
            String sp = intent.getStringExtra(EXTRA_SPATIAL);
            if (sp != null && !sp.isEmpty()) prefSpatial = sp;
        }
        if (intent.hasExtra(EXTRA_QUALITY)) {
            prefQuality = normalizeQualityTierStatic(intent.getStringExtra(EXTRA_QUALITY));
            sharedPrefQuality = prefQuality;
        }
    }

    private void handleNextTrackIntent(Intent intent) {
        if (intent == null) return;
        String url = intent.getStringExtra(EXTRA_URL);
        String videoId = intent.getStringExtra(EXTRA_VIDEO_ID);
        String title = intent.getStringExtra(EXTRA_TITLE);
        String artist = intent.getStringExtra(EXTRA_ARTIST);
        String artwork = intent.getStringExtra(EXTRA_ARTWORK);
        String candidates = intent.getStringExtra(EXTRA_CANDIDATES);
        String isrc = intent.getStringExtra(EXTRA_ISRC);
        String qTier = intent.hasExtra(EXTRA_QUALITY)
                ? normalizeQualityTierStatic(intent.getStringExtra(EXTRA_QUALITY))
                : prefQuality;
        long durationMs = intent.getLongExtra(EXTRA_DURATION_MS, 0L);
        long sequence = Math.max(0L, intent.getLongExtra(EXTRA_NEXT_SEQUENCE, 0L));
        boolean shouldPreload = intent.getBooleanExtra(EXTRA_PRELOAD, true);
        if (sequence > 0L) {
            if (sequence <= nextTrackSequence) return;
            nextTrackSequence = sequence;
        } else if (nextTrackSequence > 0L) {
            // Do not let an older bundle or an unsequenced duplicate clobber a
            // queue snapshot after the tokenized bridge has taken ownership.
            return;
        }
        if ((url == null || url.isEmpty()) && (videoId == null || videoId.isEmpty()) && (title == null || title.isEmpty())) {
            queuedNextTrack = null;
            syncExoPlayerNextMediaItem();
            return;
        }
        queuedNextTrack = new NextTrackInfo(url, videoId, candidates, title, artist, artwork, durationMs, isrc, sequence);
        if (shouldPreload && videoId != null && !videoId.isEmpty()) {
            preloadStream(videoId, candidates != null ? candidates : "", title != null ? title : "", artist != null ? artist : "", isrc != null ? isrc : "", qTier);
        } else if (shouldPreload && title != null && !title.isEmpty()) {
            preloadStream("", candidates != null ? candidates : "", title, artist != null ? artist : "", isrc != null ? isrc : "", qTier);
        }
        syncExoPlayerNextMediaItem();
    }

    private void handleSetQueueIntent(Intent intent) {
        if (intent == null) return;
        long seq = Math.max(0L, intent.getLongExtra(EXTRA_NEXT_SEQUENCE, 0L));
        synchronized (queueLock) {
            if (seq > 0L && seq < queueSequence) return;
            if (seq > 0L) queueSequence = seq;
            String queueJson = intent.getStringExtra(EXTRA_QUEUE_JSON);
            int idx = intent.getIntExtra(EXTRA_QUEUE_INDEX, -1);
            boolean shuf = intent.getBooleanExtra(EXTRA_SHUFFLE, shuffleEnabled);
            String rep = intent.getStringExtra(EXTRA_REPEAT);
            if (rep != null && ("off".equals(rep) || "all".equals(rep) || "one".equals(rep))) {
                repeatMode = rep;
            }
            shuffleEnabled = shuf;
            nativeQueue.clear();
            if (queueJson != null && !queueJson.isEmpty()) {
                try {
                    JSONArray arr = new JSONArray(queueJson);
                    for (int i = 0; i < arr.length(); i++) {
                        NativeQueueTrack item = NativeQueueTrack.fromJson(arr.optJSONObject(i));
                        if (item != null) nativeQueue.add(item);
                    }
                } catch (Exception ignored) {}
            }
            if (nativeQueue.isEmpty()) {
                nativeQueueIndex = -1;
            } else {
                nativeQueueIndex = Math.max(0, Math.min(nativeQueue.size() - 1, idx >= 0 ? idx : 0));
            }
            shuffleVisitedKeys.clear();
            pendingNextQueueIndex = -1;
            if (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size()) {
                String k = nativeQueue.get(nativeQueueIndex).canonicalKey();
                if (!k.isEmpty()) shuffleVisitedKeys.add(k);
                NativeQueueTrack cur = nativeQueue.get(nativeQueueIndex);
                if (!cur.source.isEmpty()) currentSource = cur.source;
            }
            queueStateVersion++;
        }
        preloadUpcomingFromQueue();
        syncExoPlayerNextMediaItem();
        maybeRefillQueueNativelyAsync(false);
        persistQueueSnapshotAsync(true);
        emitStateSync();
    }

    private void handleUpdateQueuePrefsIntent(Intent intent) {
        if (intent == null) return;
        synchronized (queueLock) {
            if (intent.hasExtra(EXTRA_SHUFFLE)) {
                shuffleEnabled = intent.getBooleanExtra(EXTRA_SHUFFLE, shuffleEnabled);
                if (shuffleEnabled && nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size()) {
                    String k = nativeQueue.get(nativeQueueIndex).canonicalKey();
                    if (!k.isEmpty()) shuffleVisitedKeys.add(k);
                }
            }
            if (intent.hasExtra(EXTRA_REPEAT)) {
                String rep = intent.getStringExtra(EXTRA_REPEAT);
                if ("off".equals(rep) || "all".equals(rep) || "one".equals(rep)) {
                    repeatMode = rep;
                }
            }
            pendingNextQueueIndex = -1;
            queueStateVersion++;
        }
        preloadUpcomingFromQueue();
        syncExoPlayerNextMediaItem();
        persistQueueSnapshotAsync(true);
        emitStateSync();
    }

    private int peekNextQueueIndexLocked(boolean userSkip) {
        if (nativeQueue.isEmpty()) return -1;
        if ("one".equals(repeatMode) && !userSkip) {
            return nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size() ? nativeQueueIndex : 0;
        }
        if (shuffleEnabled && pendingNextQueueIndex >= 0 && pendingNextQueueIndex < nativeQueue.size()
                && pendingNextQueueIndex != nativeQueueIndex) {
            return pendingNextQueueIndex;
        }
        NativeQueueTrack cur = (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size())
                ? nativeQueue.get(nativeQueueIndex)
                : null;
        if (shuffleEnabled && nativeQueue.size() > 1) {
            List<Integer> unvisited = new ArrayList<>();
            List<Integer> diffArtist = new ArrayList<>();
            String curArtist = cur != null ? cur.artist.toLowerCase(java.util.Locale.ROOT).trim() : "";
            for (int i = 0; i < nativeQueue.size(); i++) {
                NativeQueueTrack cand = nativeQueue.get(i);
                if (i == nativeQueueIndex || (cur != null && cur.sameAs(cand))) continue;
                String k = cand.canonicalKey();
                if (!shuffleVisitedKeys.contains(k)) {
                    unvisited.add(i);
                    String cArtist = cand.artist.toLowerCase(java.util.Locale.ROOT).trim();
                    if (curArtist.isEmpty() || !cArtist.equals(curArtist)) {
                        diffArtist.add(i);
                    }
                }
            }
            if (unvisited.isEmpty()) {
                if (!"all".equals(repeatMode) && (nativeQueue.size() - 1 - Math.max(0, nativeQueueIndex)) <= 0) {
                    return -1;
                }
                for (int i = 0; i < nativeQueue.size(); i++) {
                    NativeQueueTrack cand = nativeQueue.get(i);
                    if (i == nativeQueueIndex || (cur != null && cur.sameAs(cand))) continue;
                    unvisited.add(i);
                    String cArtist = cand.artist.toLowerCase(java.util.Locale.ROOT).trim();
                    if (curArtist.isEmpty() || !cArtist.equals(curArtist)) {
                        diffArtist.add(i);
                    }
                }
            }
            List<Integer> pool = !diffArtist.isEmpty() ? diffArtist : unvisited;
            if (!pool.isEmpty()) {
                pendingNextQueueIndex = pool.get(new java.util.Random().nextInt(pool.size()));
                return pendingNextQueueIndex;
            }
        }
        int idx = nativeQueueIndex + 1;
        while (idx < nativeQueue.size() && cur != null && cur.sameAs(nativeQueue.get(idx))) {
            idx++;
        }
        if (idx < nativeQueue.size()) return idx;
        if ("all".equals(repeatMode)) {
            if (nativeQueue.size() > 1 && cur != null && cur.sameAs(nativeQueue.get(0))) return 1;
            return 0;
        }
        return -1;
    }

    private int pickNextQueueIndexLocked(boolean userSkip) {
        if (nativeQueue.isEmpty()) return -1;
        if ("one".equals(repeatMode) && !userSkip) {
            return nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size() ? nativeQueueIndex : 0;
        }
        if (shuffleEnabled && nativeQueue.size() > 1) {
            int chosen = peekNextQueueIndexLocked(userSkip);
            pendingNextQueueIndex = -1;
            if (chosen >= 0 && chosen < nativeQueue.size()) {
                NativeQueueTrack cur = (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size())
                        ? nativeQueue.get(nativeQueueIndex)
                        : null;
                boolean needReset = shuffleVisitedKeys.contains(nativeQueue.get(chosen).canonicalKey());
                if (needReset) {
                    shuffleVisitedKeys.clear();
                    if (cur != null) {
                        String curKey = cur.canonicalKey();
                        if (!curKey.isEmpty()) shuffleVisitedKeys.add(curKey);
                    }
                }
                String ck = nativeQueue.get(chosen).canonicalKey();
                if (!ck.isEmpty()) shuffleVisitedKeys.add(ck);
                return chosen;
            }
            return -1;
        }
        pendingNextQueueIndex = -1;
        return peekNextQueueIndexLocked(userSkip);
    }

    private String resolveStreamUrlForTrack(NativeQueueTrack t) {
        if (t == null) return "";
        String u = t.url != null ? t.url.trim() : "";
        if (!u.isEmpty() && !u.startsWith("yt:") && !isOneMinuteCappedGoogleVideoUrl(u)) {
            return u;
        }
        if ("audius".equalsIgnoreCase(t.source) && !t.trackId.isEmpty()) {
            try {
                return "https://discoveryprovider.audius.co/v1/tracks/"
                        + java.net.URLEncoder.encode(t.trackId, "UTF-8")
                        + "/stream?app_name=MUCHI";
            } catch (Exception ignored) {}
        }
        return "yt:" + (t.videoId != null ? t.videoId : "");
    }

    private void preloadUpcomingFromQueue() {
        List<NativeQueueTrack> toPreload = new ArrayList<>(2);
        synchronized (queueLock) {
            if (nativeQueue.isEmpty() || nativeQueueIndex < 0) return;
            int firstIdx = peekNextQueueIndexLocked(true);
            if (firstIdx >= 0 && firstIdx < nativeQueue.size() && firstIdx != nativeQueueIndex) {
                NativeQueueTrack firstCand = nativeQueue.get(firstIdx);
                if (firstCand != null && !"radio".equalsIgnoreCase(firstCand.source)) {
                    toPreload.add(firstCand);
                }
            }
            int secondIdx = nativeQueueIndex + 2;
            if (secondIdx >= nativeQueue.size() && "all".equals(repeatMode) && !nativeQueue.isEmpty()) {
                secondIdx = secondIdx % nativeQueue.size();
            }
            if (secondIdx != nativeQueueIndex && secondIdx != firstIdx && secondIdx >= 0 && secondIdx < nativeQueue.size()) {
                NativeQueueTrack cand = nativeQueue.get(secondIdx);
                if (cand != null && !"radio".equalsIgnoreCase(cand.source)) {
                    toPreload.add(cand);
                }
            }
        }
        for (NativeQueueTrack t : toPreload) {
            preloadStream(t.videoId, t.candidates, t.title, t.artist, t.isrc, prefQuality);
        }
    }

    private void syncExoPlayerNextMediaItem() {
        if (mirrorMode || resolvingOnDevice || player == null) return;
        if ("one".equals(repeatMode)) {
            queuedExoNextTrack = null;
            queuedExoNextInfo = null;
            queuedExoNextUrl = "";
            try {
                if (player.getMediaItemCount() > 1) {
                    player.removeMediaItems(1, player.getMediaItemCount());
                }
            } catch (Exception ignored) {}
            return;
        }
        NativeQueueTrack nextTrack = null;
        NextTrackInfo nextInfoFallback = null;
        synchronized (queueLock) {
            if (!nativeQueue.isEmpty()) {
                int idx = peekNextQueueIndexLocked(false);
                if (idx >= 0 && idx < nativeQueue.size() && idx != nativeQueueIndex) {
                    nextTrack = nativeQueue.get(idx);
                }
            }
        }
        if (nextTrack == null && queuedNextTrack != null) {
            nextInfoFallback = queuedNextTrack;
        }
        String vid = nextTrack != null ? nextTrack.videoId : (nextInfoFallback != null ? nextInfoFallback.videoId : "");
        String title = nextTrack != null ? nextTrack.title : (nextInfoFallback != null ? nextInfoFallback.title : "");
        String artist = nextTrack != null ? nextTrack.artist : (nextInfoFallback != null ? nextInfoFallback.artist : "");
        String isrc = nextTrack != null ? nextTrack.isrc : (nextInfoFallback != null ? nextInfoFallback.isrc : "");
        String rawUrl = nextTrack != null ? resolveStreamUrlForTrack(nextTrack) : (nextInfoFallback != null ? nextInfoFallback.url : "");
        long expDurMs = nextTrack != null ? nextTrack.durationMs : (nextInfoFallback != null ? nextInfoFallback.durationMs : 0L);

        String qTier = normalizeQualityTierStatic(prefQuality);
        String resolvedNextUri = "";
        String resolvedUa = DEFAULT_UA;
        if (!title.isEmpty() || !vid.isEmpty()) {
            File cachedFile = getCachedAudioFile(this, vid, title, artist, isrc, qTier);
            if (cachedFile != null) {
                long minFullSongBytes = expDurMs >= 90000L
                        ? (expDurMs / 1000L) * 9500L
                        : MIN_UNCAPPED_AUDIO_CACHE_BYTES;
                if (cachedFile.length() >= minFullSongBytes) {
                    resolvedNextUri = android.net.Uri.fromFile(cachedFile).toString();
                }
            }
        }
        if (resolvedNextUri.isEmpty() && rawUrl != null && !rawUrl.isEmpty() && !rawUrl.startsWith("yt:")
                && !isOneMinuteCappedGoogleVideoUrl(rawUrl)
                && !isStreamUrlNearExpiry(rawUrl)) {
            resolvedNextUri = rawUrl;
            resolvedUa = userAgentForStreamUrl(rawUrl);
        } else if (rawUrl != null && !rawUrl.isEmpty() && isStreamUrlNearExpiry(rawUrl)) {
            invalidateResolvedCacheForTrack(vid, title, artist, rawUrl);
        }
        if (resolvedNextUri.isEmpty()) {
            String syncQKey = queryCacheKey(title, artist);
            ResolvedStream hit = !vid.isEmpty() ? getCachedStream(vid, qTier) : null;
            if (hit == null && !syncQKey.isEmpty()) hit = getCachedStream(syncQKey, qTier);
            if (hit != null && hit.url != null && !hit.url.isEmpty() && isDurationAcceptableStatic(hit.durationMs, expDurMs)) {
                resolvedNextUri = hit.url;
                resolvedUa = hit.userAgent != null && !hit.userAgent.isEmpty() ? hit.userAgent : userAgentForStreamUrl(hit.url);
            }
        }
        if (resolvedNextUri.isEmpty()) return;

        if (!resolvedNextUri.equals(activeStreamingUrl)
                && (resolvedNextUri.startsWith("http://") || resolvedNextUri.startsWith("https://"))) {
            urlUserAgentMap.put(resolvedNextUri, resolvedUa);
            prefetchHeadBytesAsync(resolvedNextUri, resolvedUa);
        }
        queuedExoNextTrack = nextTrack;
        queuedExoNextInfo = nextInfoFallback;
        queuedExoNextUrl = resolvedNextUri;
        try {
            int count = player.getMediaItemCount();
            if (count > 1) {
                MediaItem existingNext = player.getMediaItemAt(1);
                if (existingNext.localConfiguration != null
                        && resolvedNextUri.equals(existingNext.localConfiguration.uri.toString())) {
                    return;
                }
                player.replaceMediaItems(1, count, Collections.singletonList(MediaItem.fromUri(resolvedNextUri)));
            } else if (count == 1) {
                player.addMediaItem(MediaItem.fromUri(resolvedNextUri));
            }
        } catch (Exception ignored) {}
    }

    private void onExoMediaItemAutoTransition() {
        commitExoNextTransition(false);
    }

    private void commitExoNextTransition(boolean userInitiated) {
        if (!userInitiated) {
            long prevPosMs = Math.max(lastKnownPositionMs, player != null ? Math.max(0L, player.getCurrentPosition()) : 0L);
            long prevDurMs = currentDurationMs;
            boolean prematureKnownDur = prevDurMs >= 90000L && prevPosMs > 15000L && prevPosMs < (prevDurMs - 25000L);
            if (prematureKnownDur && midSongRecoveryCount < 2 && (!currentVideoId.isEmpty() || !trackTitle.isEmpty())) {
                recoverMidSongStream(prevPosMs);
                return;
            }
        }
        cancelPendingCacheStart();
        NativeQueueTrack chosen = queuedExoNextTrack;
        NextTrackInfo fallbackInfo = queuedExoNextInfo;
        String newStreamUrl = queuedExoNextUrl != null ? queuedExoNextUrl : "";
        queuedExoNextTrack = null;
        queuedExoNextInfo = null;
        queuedExoNextUrl = "";

        if (chosen == null && fallbackInfo == null) {
            if (player != null) {
                int curIdx = player.getCurrentMediaItemIndex();
                if (curIdx > 0) {
                    try { player.removeMediaItems(0, curIdx); } catch (Exception ignored) {}
                }
            }
            return;
        }

        if (player != null) {
            try {
                int curIdx = player.getCurrentMediaItemIndex();
                if (curIdx > 0) {
                    player.removeMediaItems(0, curIdx);
                }
            } catch (Exception ignored) {}
        }

        if (chosen != null) {
            synchronized (queueLock) {
                int matchedIdx = -1;
                if (pendingNextQueueIndex >= 0 && pendingNextQueueIndex < nativeQueue.size()
                        && nativeQueue.get(pendingNextQueueIndex).sameAs(chosen)) {
                    matchedIdx = pendingNextQueueIndex;
                } else {
                    for (int i = 0; i < nativeQueue.size(); i++) {
                        if (nativeQueue.get(i).sameAs(chosen)) {
                            matchedIdx = i;
                            break;
                        }
                    }
                }
                if (matchedIdx >= 0) {
                    if (matchedIdx != nativeQueueIndex) {
                        nativeQueueIndex = matchedIdx;
                        boolean needReset = shuffleVisitedKeys.contains(chosen.canonicalKey());
                        if (needReset) {
                            shuffleVisitedKeys.clear();
                        }
                        String ck = chosen.canonicalKey();
                        if (!ck.isEmpty()) shuffleVisitedKeys.add(ck);
                        queueStateVersion++;
                    }
                }
                pendingNextQueueIndex = -1;
            }
            trackTitle = chosen.title != null && !chosen.title.isEmpty() ? chosen.title : "Muchi";
            trackArtist = chosen.artist != null ? chosen.artist : "";
            trackIsrc = chosen.isrc != null ? chosen.isrc : "";
            currentVideoId = chosen.videoId != null ? chosen.videoId : "";
            currentCandidates = chosen.candidates != null ? chosen.candidates : "";
            currentSource = chosen.source != null ? chosen.source : "";
            currentDurationMs = Math.max(0L, chosen.durationMs);
            if (currentDurationMs <= 0 && !newStreamUrl.isEmpty()) {
                currentDurationMs = extractDurationMsFromUrl(newStreamUrl);
            }
            String nextArt = chosen.artwork != null ? chosen.artwork.trim() : "";
            if (!nextArt.equals(trackArtworkUrl) || artworkBitmap == null) {
                artworkLoadSeq++;
                trackArtworkUrl = nextArt;
                artworkBitmap = null;
                fetchArtwork(nextArt);
            }
        } else {
            queuedNextTrack = null;
            trackTitle = fallbackInfo.title;
            trackArtist = fallbackInfo.artist;
            trackIsrc = fallbackInfo.isrc;
            currentVideoId = fallbackInfo.videoId;
            currentCandidates = fallbackInfo.candidates;
            currentDurationMs = Math.max(0L, fallbackInfo.durationMs);
            String nextArt = fallbackInfo.artwork != null ? fallbackInfo.artwork.trim() : "";
            if (!nextArt.equals(trackArtworkUrl) || artworkBitmap == null) {
                artworkLoadSeq++;
                trackArtworkUrl = nextArt;
                artworkBitmap = null;
                fetchArtwork(nextArt);
            }
        }

        if (!newStreamUrl.isEmpty()) {
            currentUrl = newStreamUrl;
            currentRequestedUrl = newStreamUrl;
            activeStreamingUrl = newStreamUrl;
        }
        endedNotified = false;
        midSongRecoveryCount = 0;
        pendingSeekMs = 0L;
        lastKnownPositionMs = 0L;
        lastReportedPositionMs = 0L;
        lastReportedDurationMs = currentDurationMs;
        lastReportedPlaying = true;
        loadSeq++;

        ensureSession();
        session.setMetadata(buildMetadata(currentDurationMs));
        updatePlaybackState(true, 0L);
        applyPlayerPrefsAndEffects();
        applyBitPerfectLosslessBypassIfNeeded();
        showNotification();
        updateLocks(true);

        if (!newStreamUrl.isEmpty() && (newStreamUrl.startsWith("http://") || newStreamUrl.startsWith("https://"))
                && !newStreamUrl.toLowerCase(java.util.Locale.ROOT).contains(".m3u8")) {
            final int expectedSeq = loadSeq;
            final String cacheUrl = newStreamUrl;
            final String effectiveUaForCache = urlUserAgentMap.getOrDefault(newStreamUrl, userAgentForStreamUrl(newStreamUrl));
            final String cacheVid = currentVideoId;
            final String cacheTitle = trackTitle;
            final String cacheArtist = trackArtist;
            final String cacheIsrc = trackIsrc;
            final String cacheQuality = normalizeQualityTierStatic(prefQuality);
            final long expectedDurationForCache = Math.max(0L, currentDurationMs);
            final Context appCtx = getApplicationContext();
            pendingCacheStart = () -> {
                pendingCacheStart = null;
                if (expectedSeq != loadSeq
                        || resolvingOnDevice
                        || player == null
                        || player.getPlaybackState() != Player.STATE_READY
                        || !player.getPlayWhenReady()
                        || !player.isPlaying()) return;
                sharedPrefQuality = cacheQuality;
                cacheStreamToDiskAsync(appCtx, cacheUrl, effectiveUaForCache, cacheVid, cacheTitle, cacheArtist, cacheIsrc, expectedDurationForCache);
            };
            ticker.postDelayed(pendingCacheStart, 6000L);
        }

        emitControls("auto-advance", 0L);
        emitStateSync();
        persistQueueSnapshotAsync(true);
        preloadUpcomingFromQueue();
        maybeRefillQueueNativelyAsync(false);
        syncExoPlayerNextMediaItem();
    }

    private void advanceQueueNative(boolean userSkip) {
        NativeQueueTrack chosen = null;
        NativeQueueTrack seedForRefill = null;
        boolean repeatSameOne = false;
        synchronized (queueLock) {
            if (!nativeQueue.isEmpty()) {
                if ("one".equals(repeatMode) && !userSkip && nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size()) {
                    chosen = nativeQueue.get(nativeQueueIndex);
                    repeatSameOne = true;
                } else {
                    int nextIdx = pickNextQueueIndexLocked(userSkip);
                    if (nextIdx >= 0 && nextIdx < nativeQueue.size()) {
                        nativeQueueIndex = nextIdx;
                        chosen = nativeQueue.get(nextIdx);
                        queueStateVersion++;
                    } else if (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size()) {
                        seedForRefill = nativeQueue.get(nativeQueueIndex);
                    } else {
                        seedForRefill = nativeQueue.get(nativeQueue.size() - 1);
                    }
                }
            }
        }
        if (chosen != null) {
            // Gapless instant skip when ExoPlayer already pre-buffered this exact next track!
            if (!repeatSameOne && !mirrorMode && player != null && queuedExoNextTrack != null
                    && chosen.sameAs(queuedExoNextTrack) && player.getMediaItemCount() > 1) {
                try {
                    lastKnownPositionMs = 0L;
                    pendingSeekMs = 0L;
                    queuedNextTrack = null;
                    queuedExoNextTrack = chosen;
                    player.seekToNextMediaItem();
                    player.play();
                    commitExoNextTransition(true);
                    return;
                } catch (Exception ignored) {}
            }
            queuedNextTrack = null;
            if (!repeatSameOne) {
                preloadUpcomingFromQueue();
                maybeRefillQueueNativelyAsync(false);
            }
            persistQueueSnapshotAsync(true);
            emitControls("auto-advance", 0L);
            currentSource = chosen.source != null ? chosen.source : "";
            loadTrack(resolveStreamUrlForTrack(chosen), chosen.videoId, chosen.candidates, chosen.title, chosen.artist, chosen.artwork, chosen.durationMs, 0L, chosen.isrc);
            return;
        }
        if (seedForRefill != null && !"radio".equalsIgnoreCase(seedForRefill.source)) {
            maybeRefillQueueNativelyAsync(true);
            return;
        }
        if (queuedNextTrack != null) {
            NextTrackInfo next = queuedNextTrack;
            if (!mirrorMode && player != null && queuedExoNextInfo == next && player.getMediaItemCount() > 1) {
                try {
                    lastKnownPositionMs = 0L;
                    pendingSeekMs = 0L;
                    queuedNextTrack = null;
                    player.seekToNextMediaItem();
                    player.play();
                    commitExoNextTransition(true);
                    return;
                } catch (Exception ignored) {}
            }
            queuedNextTrack = null;
            emitControls("auto-advance", 0L);
            loadTrack(next.url, next.videoId, next.candidates, next.title, next.artist, next.artwork, next.durationMs, 0L, next.isrc);
        } else {
            emitControls(userSkip ? "next" : "ended", 0L);
        }
    }

    private void previousQueueNative() {
        long posNow = lastReportedPositionMs;
        if (player != null && !resolvingOnDevice && player.getPlaybackState() != Player.STATE_IDLE) {
            posNow = Math.max(0L, player.getCurrentPosition());
        } else if (mirrorMode) {
            posNow = mirrorPositionMs;
        }
        if (posNow > 3000L) {
            lastKnownPositionMs = 0L;
            pendingSeekMs = 0L;
            endedNotified = false;
            if (mirrorMode) {
                mirrorPositionMs = 0L;
                updatePlaybackState(mirrorPlaying, 0L);
                emitControls("seek", 0L);
            } else if (player != null) {
                player.seekTo(0L);
                if (!player.isPlaying()) player.play();
                updatePlaybackState(true, 0L);
                emitControls("seek", 0L);
            }
            persistQueueSnapshotAsync(true);
            return;
        }
        NativeQueueTrack prev = null;
        synchronized (queueLock) {
            if (!nativeQueue.isEmpty()) {
                int targetIdx = (Math.max(0, nativeQueueIndex) - 1 + nativeQueue.size()) % nativeQueue.size();
                nativeQueueIndex = targetIdx;
                prev = nativeQueue.get(targetIdx);
                pendingNextQueueIndex = -1;
                queueStateVersion++;
            }
        }
        if (prev != null) {
            queuedNextTrack = null;
            preloadUpcomingFromQueue();
            persistQueueSnapshotAsync(true);
            emitControls("auto-advance", 0L);
            currentSource = prev.source != null ? prev.source : "";
            loadTrack(resolveStreamUrlForTrack(prev), prev.videoId, prev.candidates, prev.title, prev.artist, prev.artwork, prev.durationMs, 0L, prev.isrc);
        } else {
            emitControls("previous", 0L);
        }
    }

    private void maybeRefillQueueNativelyAsync(final boolean advanceAfter) {
        final NativeQueueTrack seed;
        synchronized (queueLock) {
            if (queueRefillInFlight && !advanceAfter) return;
            if (nativeQueue.isEmpty()) return;
            if (!advanceAfter && "one".equals(repeatMode)) return;
            int remaining = nativeQueue.size() - 1 - Math.max(0, nativeQueueIndex);
            if (!advanceAfter && remaining > 2) return;
            seed = (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size())
                    ? nativeQueue.get(nativeQueueIndex)
                    : nativeQueue.get(nativeQueue.size() - 1);
            if (seed == null || "radio".equalsIgnoreCase(seed.source) || seed.title.isEmpty()) return;
            if (queueRefillInFlight) return;
            queueRefillInFlight = true;
        }

        final Context appCtx = getApplicationContext();
        sharedResolvePool.execute(() -> {
            List<NativeQueueTrack> fetched = new ArrayList<>();
            try {
                String radioJson = MuchiNativeExtractor.fetchUpNextRadioJson(appCtx, seed.videoId, seed.title, seed.artist);
                JSONArray arr = new JSONArray(radioJson);
                for (int i = 0; i < arr.length(); i++) {
                    NativeQueueTrack cand = NativeQueueTrack.fromJson(arr.optJSONObject(i));
                    if (cand != null && !cand.title.isEmpty() && !"Muchi".equals(cand.title)) {
                        fetched.add(cand);
                    }
                }
            } catch (Exception ignored) {}

            NativeQueueTrack nextToPlay = null;
            boolean addedAny = false;
            synchronized (queueLock) {
                queueRefillInFlight = false;
                for (NativeQueueTrack cand : fetched) {
                    boolean dup = false;
                    for (NativeQueueTrack existing : nativeQueue) {
                        if (existing.sameAs(cand)) { dup = true; break; }
                    }
                    if (!dup) {
                        nativeQueue.add(cand);
                        addedAny = true;
                    }
                }
                if (addedAny) queueStateVersion++;
                if (advanceAfter && nativeQueueIndex + 1 < nativeQueue.size()) {
                    nativeQueueIndex += 1;
                    nextToPlay = nativeQueue.get(nativeQueueIndex);
                    queueStateVersion++;
                }
            }

            if (addedAny) {
                preloadUpcomingFromQueue();
                persistQueueSnapshotAsync(true);
                emitStateSync();
            }
            if (nextToPlay != null) {
                final NativeQueueTrack chosen = nextToPlay;
                ticker.post(() -> {
                    emitControls("auto-advance", 0L);
                    currentSource = chosen.source != null ? chosen.source : "";
                    loadTrack(resolveStreamUrlForTrack(chosen), chosen.videoId, chosen.candidates, chosen.title, chosen.artist, chosen.artwork, chosen.durationMs, 0L, chosen.isrc);
                });
            } else if (advanceAfter) {
                ticker.post(() -> emitControls("ended", 0L));
            }
        });
    }

    private String buildSnapshotJson() {
        JSONObject root = new JSONObject();
        try {
            boolean playingNow = isCurrentlyPlaying() && isPlaybackActiveNow();
            long posMs = Math.max(0L, lastReportedPositionMs);
            long durMs = Math.max(0L, lastReportedDurationMs > 0 ? lastReportedDurationMs : currentDurationMs);
            synchronized (queueLock) {
                root.put("version", queueStateVersion);
                root.put("updatedAtMs", System.currentTimeMillis());
                root.put("active", isPlaybackActiveNow() || !nativeQueue.isEmpty());
                root.put("playing", playingNow);
                root.put("resolving", resolvingOnDevice);
                root.put("index", nativeQueueIndex);
                root.put("positionMs", posMs);
                root.put("durationMs", durMs);
                root.put("shuffle", shuffleEnabled);
                root.put("repeat", repeatMode);
                root.put("quality", prefQuality);
                root.put("lossless", currentStreamLossless);
                JSONObject curJson = null;
                if (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size()) {
                    curJson = nativeQueue.get(nativeQueueIndex).toJson();
                } else if (!"Muchi".equals(trackTitle) || !currentVideoId.isEmpty()) {
                    curJson = new JSONObject();
                    curJson.put("title", trackTitle);
                    curJson.put("artist", trackArtist);
                    curJson.put("artwork", trackArtworkUrl);
                    curJson.put("videoId", currentVideoId);
                    curJson.put("candidates", currentCandidates);
                    curJson.put("isrc", trackIsrc);
                    curJson.put("source", currentSource);
                    curJson.put("durationMs", durMs);
                }
                if (curJson != null) root.put("currentTrack", curJson);
                JSONArray arr = new JSONArray();
                for (NativeQueueTrack t : nativeQueue) {
                    arr.put(t.toJson());
                }
                root.put("queue", arr);
            }
        } catch (Exception ignored) {}
        return root.toString();
    }

    private void emitStateSync() {
        final PluginListener l = activeListener();
        if (l == null) return;
        final String snapshotJson = buildSnapshotJson();
        if (snapshotJson == null || snapshotJson.isEmpty()) return;
        ticker.post(() -> {
            PluginListener curL = activeListener();
            if (curL != null) curL.onStateSync(snapshotJson);
        });
    }

    private void persistQueueSnapshotAsync(boolean force) {
        long now = android.os.SystemClock.elapsedRealtime();
        if (!force && (now - lastPersistedAtMs) < 5000L) return;
        lastPersistedAtMs = now;
        final String json = buildSnapshotJson();
        final Context appCtx = getApplicationContext();
        io.execute(() -> {
            try {
                File f = new File(appCtx.getFilesDir(), QUEUE_SNAPSHOT_FILE);
                writeAudioCacheTextAtomically(f, json);
            } catch (Exception ignored) {}
        });
    }

    private void restoreQueueFromDisk() {
        try {
            String json = readPersistedSnapshotJson(getApplicationContext());
            if (json == null || json.isEmpty()) return;
            JSONObject root = new JSONObject(json);
            synchronized (queueLock) {
                if (!nativeQueue.isEmpty()) return;
                shuffleEnabled = root.optBoolean("shuffle", false);
                String rep = root.optString("repeat", "off");
                if ("off".equals(rep) || "all".equals(rep) || "one".equals(rep)) repeatMode = rep;
                JSONArray arr = root.optJSONArray("queue");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        NativeQueueTrack item = NativeQueueTrack.fromJson(arr.optJSONObject(i));
                        if (item != null) nativeQueue.add(item);
                    }
                }
                int idx = root.optInt("index", -1);
                nativeQueueIndex = nativeQueue.isEmpty() ? -1 : Math.max(0, Math.min(nativeQueue.size() - 1, idx));
                if (!isPlaybackActiveNow() && nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size()) {
                    NativeQueueTrack cur = nativeQueue.get(nativeQueueIndex);
                    trackTitle = cur.title;
                    trackArtist = cur.artist;
                    trackArtworkUrl = cur.artwork;
                    currentVideoId = cur.videoId;
                    currentCandidates = cur.candidates;
                    trackIsrc = cur.isrc;
                    currentSource = cur.source;
                    currentDurationMs = cur.durationMs;
                    long pos = Math.max(0L, root.optLong("positionMs", 0L));
                    lastKnownPositionMs = pos;
                    lastReportedPositionMs = pos;
                    lastReportedDurationMs = cur.durationMs;
                    lastReportedPlaying = false;
                }
            }
        } catch (Exception ignored) {}
    }

    public static String readPersistedSnapshotJson(Context ctx) {
        if (ctx == null) return "";
        try {
            File f = new File(ctx.getFilesDir(), QUEUE_SNAPSHOT_FILE);
            if (!f.isFile() || f.length() <= 0 || f.length() > 2L * 1024L * 1024L) return "";
            String raw = readStreamString(new java.io.FileInputStream(f));
            if (raw == null || raw.isEmpty()) return "";
            JSONObject obj = new JSONObject(raw);
            // Process is cold-restarted when read directly without a live binder, so mark playing=false
            obj.put("playing", false);
            return obj.toString();
        } catch (Exception ignored) {
            return "";
        }
    }

    private boolean isPlaybackActiveNow() {
        if (resolvingOnDevice) return true;
        if (mirrorMode && mirrorPlaying) return true;
        if (player != null) {
            int st = player.getPlaybackState();
            return player.isPlaying() || (player.getPlayWhenReady() && st != Player.STATE_ENDED && st != Player.STATE_IDLE);
        }
        return false;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public boolean onUnbind(Intent intent) {
        listener = null;
        if ((player != null && (player.isPlaying() || player.getPlayWhenReady())) || (mirrorMode && mirrorPlaying) || resolvingOnDevice) {
            startInForeground();
            showNotification();
            updateLocks(true);
        }
        return true;
    }

    @Override
    public void onRebind(Intent intent) {
        super.onRebind(intent);
        emitStateSync();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        // Spotify-grade background playback: swiping Muchi from Recent Apps closes only
        // the WebView Activity while ExoPlayer, MediaSession, notification controls, and
        // locks stay alive so music keeps playing and next/prev/refill work natively.
        if (isPlaybackActiveNow()) {
            ensureSession();
            startInForeground();
            showNotification();
            updateLocks(true);
            persistQueueSnapshotAsync(true);
        }
    }

    @Override
    public void onDestroy() {
        if (activeServiceInstance == this) activeServiceInstance = null;
        cancelPendingCacheStart();
        cancelBackgroundLosslessPrewarm();
        cancelShadowQualitySwitch();
        ticker.removeCallbacks(tick);
        updateLocks(false);
        releaseAudioEffects();
        io.shutdown();
        resolveExecutor.shutdown();
        if (player != null) {
            player.release();
            player = null;
        }
        if (session != null) {
            session.release();
            session = null;
        }
        super.onDestroy();
    }

    /* ── playback ──────────────────────────────────────────────────── */

    private static final class HeadBufferEntry {
        final byte[] data;
        final long expiresAtMs;
        final long totalContentLength;

        HeadBufferEntry(byte[] data, long expiresAtMs, long totalContentLength) {
            this.data = data;
            this.expiresAtMs = expiresAtMs;
            this.totalContentLength = totalContentLength;
        }
    }

    private static final int HEAD_PREBUFFER_BYTES = 512 * 1024;
    private static final long HEAD_PREBUFFER_TTL_MS = 10 * 60 * 1000L;
    private static final int HEAD_PREBUFFER_MAX_ENTRIES = 12;
    private static final ExecutorService headPrefetchExecutor = Executors.newFixedThreadPool(2);
    private static final ConcurrentHashMap<String, String> urlUserAgentMap = new ConcurrentHashMap<>();
    private static final Set<String> headPrefetchInFlight = ConcurrentHashMap.newKeySet();
    private static final Map<String, HeadBufferEntry> headPrebufferCache = Collections.synchronizedMap(
            new LinkedHashMap<String, HeadBufferEntry>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, HeadBufferEntry> eldest) {
                    return size() > HEAD_PREBUFFER_MAX_ENTRIES;
                }
            }
    );

    private static HeadBufferEntry getHeadBufferEntry(String url) {
        if (url == null || url.isEmpty()) return null;
        HeadBufferEntry entry = headPrebufferCache.get(url);
        if (entry == null) return null;
        if (entry.expiresAtMs <= System.currentTimeMillis()) {
            headPrebufferCache.remove(url);
            return null;
        }
        return entry;
    }

    private static DefaultHttpDataSource.Factory buildConfiguredHttpFactory(String streamUrl, String userAgent) {
        Map<String, String> customHeaders = MuchiNativeExtractor.getHeadersForUrl(streamUrl);
        String headerUa = customHeaders.get("User-Agent");
        if (headerUa == null || headerUa.isEmpty()) headerUa = customHeaders.get("user-agent");
        String effectiveUa = (headerUa != null && !headerUa.isEmpty())
                ? headerUa
                : ((userAgent != null && !userAgent.isEmpty())
                    ? userAgent
                    : urlUserAgentMap.getOrDefault(streamUrl != null ? streamUrl : "", userAgentForStreamUrl(streamUrl)));
        DefaultHttpDataSource.Factory f = new DefaultHttpDataSource.Factory()
                .setUserAgent(effectiveUa)
                .setConnectTimeoutMs(12000)
                .setReadTimeoutMs(18000)
                .setAllowCrossProtocolRedirects(true);
        Map<String, String> headers = new HashMap<>();
        if (!customHeaders.isEmpty()) {
            for (Map.Entry<String, String> entry : customHeaders.entrySet()) {
                if (!"user-agent".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                    headers.put(entry.getKey(), entry.getValue());
                }
            }
        }
        if (streamUrl != null && streamUrl.contains("googlevideo.com")
                && !streamUrl.contains("c=ANDROID")
                && !streamUrl.contains("c=IOS")) {
            if (!headers.containsKey("Origin")) headers.put("Origin", "https://www.youtube.com");
            if (!headers.containsKey("Referer")) headers.put("Referer", "https://www.youtube.com/");
        }
        if (!headers.isEmpty()) {
            f.setDefaultRequestProperties(headers);
        }
        return f;
    }

    private static void prefetchHeadBytesAsync(final String streamUrl, final String userAgent) {
        if (streamUrl == null || streamUrl.isEmpty()) return;
        if (!streamUrl.startsWith("http://") && !streamUrl.startsWith("https://")) return;
        String lowUrl = streamUrl.toLowerCase(java.util.Locale.ROOT);
        if (lowUrl.contains("/radio/") || lowUrl.contains(":8000/") || lowUrl.contains(":8080/")
                || lowUrl.contains(".pls") || lowUrl.contains(".m3u") || lowUrl.contains(".m3u8")) {
            return;
        }
        MuchiAudioService active = activeServiceInstance;
        if (active != null && streamUrl.equals(active.activeStreamingUrl)) return;
        if (getHeadBufferEntry(streamUrl) != null) return;
        if (!headPrefetchInFlight.add(streamUrl)) return;

        final String effectiveUa = (userAgent != null && !userAgent.isEmpty())
                ? userAgent
                : userAgentForStreamUrl(streamUrl);
        urlUserAgentMap.put(streamUrl, effectiveUa);

        headPrefetchExecutor.execute(() -> {
            HttpURLConnection con = null;
            try {
                MuchiAudioService curSvc = activeServiceInstance;
                if (curSvc != null && streamUrl.equals(curSvc.activeStreamingUrl)) return;
                con = (HttpURLConnection) new URL(streamUrl).openConnection();
                con.setConnectTimeout(4500);
                con.setReadTimeout(5500);
                con.setInstanceFollowRedirects(true);
                con.setRequestProperty("User-Agent", effectiveUa);
                con.setRequestProperty("Range", "bytes=0-" + (HEAD_PREBUFFER_BYTES - 1));
                for (Map.Entry<String, String> h : MuchiNativeExtractor.getHeadersForUrl(streamUrl).entrySet()) {
                    if (!"user-agent".equalsIgnoreCase(h.getKey()) && h.getValue() != null) {
                        con.setRequestProperty(h.getKey(), h.getValue());
                    }
                }
                if (streamUrl.contains("googlevideo.com")
                        && !streamUrl.contains("c=ANDROID")
                        && !streamUrl.contains("c=IOS")) {
                    if (con.getRequestProperty("Origin") == null) con.setRequestProperty("Origin", "https://www.youtube.com");
                    if (con.getRequestProperty("Referer") == null) con.setRequestProperty("Referer", "https://www.youtube.com/");
                }
                int code = con.getResponseCode();
                if (code == 200 || code == 206) {
                    long totalLen = -1L;
                    String contentRange = con.getHeaderField("Content-Range");
                    if (contentRange != null) {
                        int slash = contentRange.lastIndexOf('/');
                        if (slash > 0 && slash + 1 < contentRange.length()) {
                            try {
                                totalLen = Long.parseLong(contentRange.substring(slash + 1).trim());
                            } catch (Exception ignored) {}
                        }
                    }
                    if (totalLen <= 0L && code == 200) {
                        totalLen = con.getContentLengthLong();
                    }
                    try (InputStream in = con.getInputStream()) {
                        ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(65536, HEAD_PREBUFFER_BYTES));
                        byte[] buf = new byte[16384];
                        int remaining = HEAD_PREBUFFER_BYTES;
                        while (remaining > 0) {
                            int n = in.read(buf, 0, Math.min(buf.length, remaining));
                            if (n <= 0) break;
                            out.write(buf, 0, n);
                            remaining -= n;
                        }
                        byte[] bytes = out.toByteArray();
                        if (bytes.length > 0) {
                            headPrebufferCache.put(
                                    streamUrl,
                                    new HeadBufferEntry(bytes, System.currentTimeMillis() + HEAD_PREBUFFER_TTL_MS, totalLen)
                            );
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                headPrefetchInFlight.remove(streamUrl);
                if (con != null) con.disconnect();
            }
        });
    }

    private final class PrebufferedDataSource extends BaseDataSource {
        private DataSpec dataSpec;
        private HeadBufferEntry headEntry;
        private int headOffset = 0;
        private int headLimit = 0;
        private long headRemaining = 0L;
        private boolean headOpened = false;
        private DefaultHttpDataSource upstream;
        private DataSource sabrSource;
        private boolean upstreamOpened = false;
        private boolean transferActive = false;
        private long remainingAfterHead = C.LENGTH_UNSET;

        PrebufferedDataSource() {
            super(true);
        }

        @Override
        public long open(@NonNull DataSpec dataSpec) throws IOException {
            this.dataSpec = dataSpec;
            String uriStr = dataSpec.uri != null ? dataSpec.uri.toString() : "";
            if (MuchiNativeExtractor.isSabrUri(uriStr)) {
                transferInitializing(dataSpec);
                this.sabrSource = MuchiNativeExtractor.openSabrDataSource();
                long len = this.sabrSource.open(dataSpec);
                this.upstreamOpened = true;
                transferStarted(dataSpec);
                this.transferActive = true;
                return len;
            }
            HeadBufferEntry entry = getHeadBufferEntry(uriStr);
            if (entry != null && dataSpec.position >= 0 && dataSpec.position < entry.data.length) {
                transferInitializing(dataSpec);
                this.headEntry = entry;
                this.headOffset = (int) dataSpec.position;
                int availInHead = entry.data.length - this.headOffset;
                long wantLen = dataSpec.length;
                if (wantLen != C.LENGTH_UNSET && wantLen <= availInHead) {
                    this.headLimit = this.headOffset + (int) wantLen;
                    this.headRemaining = wantLen;
                    this.remainingAfterHead = 0L;
                } else {
                    this.headLimit = entry.data.length;
                    this.headRemaining = availInHead;
                    this.remainingAfterHead = (wantLen == C.LENGTH_UNSET) ? C.LENGTH_UNSET : (wantLen - availInHead);
                }
                this.headOpened = true;
                transferStarted(dataSpec);
                this.transferActive = true;
                if (wantLen != C.LENGTH_UNSET) return wantLen;
                if (entry.totalContentLength > 0 && dataSpec.position < entry.totalContentLength) {
                    return entry.totalContentLength - dataSpec.position;
                }
                return C.LENGTH_UNSET;
            }

            this.headEntry = null;
            this.headOpened = false;
            transferInitializing(dataSpec);
            DefaultHttpDataSource.Factory factory = buildConfiguredHttpFactory(uriStr, urlUserAgentMap.get(uriStr));
            this.upstream = factory.createDataSource();
            long opened = this.upstream.open(dataSpec);
            this.upstreamOpened = true;
            transferStarted(dataSpec);
            this.transferActive = true;
            return opened;
        }

        @Override
        public int read(@NonNull byte[] buffer, int offset, int length) throws IOException {
            if (length == 0) return 0;
            if (sabrSource != null) {
                int n = sabrSource.read(buffer, offset, length);
                if (n > 0) bytesTransferred(n);
                return n;
            }
            if (headOpened && headEntry != null && headRemaining > 0L) {
                int toCopy = (int) Math.min(length, headRemaining);
                System.arraycopy(headEntry.data, headOffset, buffer, offset, toCopy);
                headOffset += toCopy;
                headRemaining -= toCopy;
                bytesTransferred(toCopy);
                return toCopy;
            }
            if (headOpened && headEntry != null) {
                if (remainingAfterHead == 0L) {
                    return C.RESULT_END_OF_INPUT;
                }
                if (headEntry.totalContentLength > 0 && headOffset >= headEntry.totalContentLength) {
                    return C.RESULT_END_OF_INPUT;
                }
                if (!upstreamOpened) {
                    long nextPos = dataSpec.position + (headOffset - (int) dataSpec.position);
                    DataSpec tailSpec = dataSpec.buildUpon()
                            .setPosition(nextPos)
                            .setLength(remainingAfterHead)
                            .build();
                    String uriStr = dataSpec.uri != null ? dataSpec.uri.toString() : "";
                    DefaultHttpDataSource.Factory factory = buildConfiguredHttpFactory(uriStr, urlUserAgentMap.get(uriStr));
                    upstream = factory.createDataSource();
                    long opened = upstream.open(tailSpec);
                    upstreamOpened = true;
                    if (opened == 0L) return C.RESULT_END_OF_INPUT;
                }
                int n = upstream.read(buffer, offset, length);
                if (n > 0) bytesTransferred(n);
                return n;
            }
            if (upstream != null) {
                int n = upstream.read(buffer, offset, length);
                if (n > 0) bytesTransferred(n);
                return n;
            }
            return C.RESULT_END_OF_INPUT;
        }

        @Override
        public android.net.Uri getUri() {
            if (sabrSource != null && sabrSource.getUri() != null) return sabrSource.getUri();
            if (upstream != null && upstreamOpened && upstream.getUri() != null) return upstream.getUri();
            return dataSpec != null ? dataSpec.uri : null;
        }

        @Override
        public Map<String, List<String>> getResponseHeaders() {
            if (sabrSource != null) return sabrSource.getResponseHeaders();
            if (upstream != null && upstreamOpened) return upstream.getResponseHeaders();
            return Collections.emptyMap();
        }

        @Override
        public void close() throws IOException {
            IOException err = null;
            if (sabrSource != null) {
                try {
                    sabrSource.close();
                } catch (IOException e) {
                    err = e;
                }
                sabrSource = null;
            }
            if (upstream != null && upstreamOpened) {
                try {
                    upstream.close();
                } catch (IOException e) {
                    err = e;
                }
            }
            upstreamOpened = false;
            upstream = null;
            headOpened = false;
            if (transferActive) {
                transferActive = false;
                transferEnded();
            }
            headEntry = null;
            dataSpec = null;
            if (err != null) throw err;
        }
    }

    private ExoPlayer createConfiguredExoPlayer(boolean handleAudioFocus) {
        if (httpFactory == null) {
            httpFactory = new DefaultHttpDataSource.Factory()
                    .setUserAgent(DEFAULT_UA)
                    .setConnectTimeoutMs(12000)
                    .setReadTimeoutMs(18000)
                    .setAllowCrossProtocolRedirects(true);
        }
        DataSource.Factory prebufferedHttpFactory = PrebufferedDataSource::new;
        DefaultDataSource.Factory dataSourceFactory = new DefaultDataSource.Factory(this, prebufferedHttpFactory);
        DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(
                        20000,
                        180000,
                        200,
                        500
                )
                .setPrioritizeTimeOverSizeThresholds(true)
                .setBackBuffer(15000, true)
                .build();
        ExoPlayer.Builder builder = new ExoPlayer.Builder(this)
                .setLoadControl(loadControl)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(this).setDataSourceFactory(dataSourceFactory))
                // Hold both CPU wake lock and Wi-Fi lock so background streaming
                // survives screen-off doze over Wi-Fi and mobile data.
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .setHandleAudioBecomingNoisy(handleAudioFocus);
        if (handleAudioFocus) {
            builder.setAudioAttributes(
                    new androidx.media3.common.AudioAttributes.Builder()
                            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                            .setUsage(C.USAGE_MEDIA)
                            .build(),
                        true);
        } else {
            builder.setAudioAttributes(
                    new androidx.media3.common.AudioAttributes.Builder()
                            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                            .setUsage(C.USAGE_MEDIA)
                            .build(),
                        false);
        }
        return builder.build();
    }

    private void ensurePlayer() {
        if (player != null) return;
        player = createConfiguredExoPlayer(true);
        if (mainPlayerListener == null) {
            mainPlayerListener = new Player.Listener() {
                @Override
                public void onAudioSessionIdChanged(int audioSessionId) {
                    applyPlayerPrefsAndEffects();
                    applyBitPerfectLosslessBypassIfNeeded();
                }

                @Override
                public void onMediaItemTransition(MediaItem mediaItem, int reason) {
                    if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                        onExoMediaItemAutoTransition();
                    }
                }

                @Override
                public void onPlaybackStateChanged(int playbackState) {
                    if (playbackState == Player.STATE_READY) {
                        if (pendingSeekMs > 0 && pendingSeekReadyAtMs == 0L) {
                            pendingSeekReadyAtMs = android.os.SystemClock.elapsedRealtime();
                        }
                        applyPlayerPrefsAndEffects();
                        applyBitPerfectLosslessBypassIfNeeded();
                        showNotification();
                        emitStateSync();
                        syncExoPlayerNextMediaItem();
                    } else if (playbackState == Player.STATE_ENDED && !endedNotified) {
                        long posNow = Math.max(lastKnownPositionMs, player != null ? Math.max(0L, player.getCurrentPosition()) : 0L);
                        // Guard against premature ~1-minute stream cutoff masquerading as STATE_ENDED:
                        // If the track has a known duration >= 90s and playback ended more than 25s early,
                        // OR if playback ended right around ~45s-72s (the 960KB 1-minute cap),
                        // recover mid-song at posNow instead of stopping or skipping early!
                        boolean prematureKnownDur = currentDurationMs >= 90000L && posNow > 15000L && posNow < (currentDurationMs - 25000L);
                        boolean prematureOneMinCutoff = posNow >= 45000L && posNow <= 72000L && (currentDurationMs <= 0L || currentDurationMs >= 85000L);
                        if ((prematureKnownDur || prematureOneMinCutoff)
                                && midSongRecoveryCount < 2 && (!currentVideoId.isEmpty() || !trackTitle.isEmpty())) {
                            recoverMidSongStream(posNow);
                            return;
                        }
                        endedNotified = true;
                        advanceQueueNative(false);
                    }
                }

                @Override
                public void onPlayerError(@NonNull PlaybackException error) {
                    long errPos = Math.max(pendingSeekMs, lastKnownPositionMs);
                    if (player != null && !resolvingOnDevice && player.getPlaybackState() != Player.STATE_IDLE) {
                        errPos = Math.max(errPos, Math.max(0L, player.getCurrentPosition()));
                    }
                    invalidateResolvedCacheForTrack(currentVideoId, trackTitle, trackArtist, currentUrl);
                    if (currentUrl != null && currentUrl.startsWith("file:")) {
                        evictCachedAudioFile(MuchiAudioService.this, currentVideoId, trackTitle, trackArtist, trackIsrc, currentQualityTier);
                        triedOnDeviceResolve = false;
                    }
                    // If the Worker proxy URL, initial stream, or mid-song connection failed (e.g. around ~1 min)
                    // and we have a videoId/title, resolve a fresh verified stream directly on the phone's IP!
                    if ((!triedOnDeviceResolve || (errPos > 1500L && midSongRecoveryCount < 2))
                            && (!currentVideoId.isEmpty() || !trackTitle.isEmpty())) {
                        recoverMidSongStream(errPos);
                        return;
                    }
                    emitControls("error", errPos);
                }

                @Override
                public void onIsPlayingChanged(boolean isPlaying) {
                    if (isPlaying) {
                        applyPlayerPrefsAndEffects();
                        applyBitPerfectLosslessBypassIfNeeded();
                    } else if (player != null && !resolvingOnDevice && !player.getPlayWhenReady()
                            && player.getPlaybackState() == Player.STATE_READY) {
                        lastReportedPlaying = false;
                        emitControls("pause", Math.max(0L, player.getCurrentPosition()));
                    }
                    updateLocks(isPlaying || resolvingOnDevice || (player != null && player.getPlayWhenReady()));
                    ticker.post(() -> showNotification());
                }
            };
        }
        player.addListener(mainPlayerListener);
    }

    private void ensureSession() {
        if (session != null) return;
        session = new MediaSessionCompat(this, SESSION_TAG, null, null);
        session.setFlags(MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS
                | MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                super.onPlay();
                if (mirrorMode) {
                    mirrorPlaying = true;
                    updatePlaybackState(true, mirrorPositionMs);
                    showNotification();
                    updateLocks(true);
                } else if (player != null) {
                    player.play();
                }
                emitControls("play", 0L);
            }

            @Override
            public void onPause() {
                super.onPause();
                if (mirrorMode) {
                    mirrorPlaying = false;
                    updatePlaybackState(false, mirrorPositionMs);
                    showNotification();
                    updateLocks(false);
                } else if (player != null) {
                    cancelPendingCacheStart();
                    player.pause();
                }
                emitControls("pause", 0L);
            }

            @Override
            public void onSkipToNext() {
                advanceQueueNative(true);
            }

            @Override
            public void onSkipToPrevious() {
                previousQueueNative();
            }

            @Override
            public void onSeekTo(long position) {
                long targetMs = Math.max(0L, position);
                lastKnownPositionMs = targetMs;
                endedNotified = false;
                if (mirrorMode) {
                    mirrorPositionMs = targetMs;
                    updatePlaybackState(mirrorPlaying, mirrorPositionMs);
                    emitControls("seek", mirrorPositionMs);
                } else if (resolvingOnDevice || player == null || player.getPlaybackState() == Player.STATE_IDLE) {
                    pendingSeekMs = targetMs;
                    pendingSeekSetAtMs = android.os.SystemClock.elapsedRealtime();
                    updatePlaybackState(true, targetMs);
                } else {
                    pendingSeekMs = targetMs;
                    pendingSeekSetAtMs = android.os.SystemClock.elapsedRealtime();
                    player.seekTo(targetMs);
                }
            }

            @Override
            public void onStop() {
                stopPlaybackInternal(true);
            }
        });
        session.setActive(true);
        try {
            PendingIntent pi = buildContentPendingIntent();
            if (pi != null) session.setSessionActivity(pi);
        } catch (Exception ignored) {}
    }

    private PendingIntent buildContentPendingIntent() {
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (open == null) {
            open = new Intent(this, MainActivity.class);
        }
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = Build.VERSION.SDK_INT >= 31
                ? (PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT)
                : PendingIntent.FLAG_UPDATE_CURRENT;
        return PendingIntent.getActivity(this, 0, open, piFlags);
    }

    private synchronized void loadTrack(String url, String videoId, String candidates,
                                        String title, String artist, String artwork, long durationMs, long startPosMs) {
        loadTrack(url, videoId, candidates, title, artist, artwork, durationMs, startPosMs, "");
    }

    private synchronized void loadTrack(String url, String videoId, String candidates,
                                        String title, String artist, String artwork, long durationMs, long startPosMs, String isrc) {
        String newTitle = title != null && !title.isEmpty() ? title : "Muchi";
        String newArtist = artist != null ? artist : "";
        String newVideoId;
        if (videoId != null && !videoId.isEmpty()) {
            newVideoId = videoId;
        } else if (url != null && url.startsWith("yt:")) {
            newVideoId = url.substring(3).trim();
        } else {
            newVideoId = extractVideoIdFromUrl(url);
        }
        mirrorMode = false;

        String qTier = normalizeQualityTierStatic(prefQuality);
        boolean qualityChanged = !qTier.equals(currentQualityTier);
        currentQualityTier = qTier;
        sharedPrefQuality = qTier;
        long nowMs = System.currentTimeMillis();
        boolean sameIdentity = url != null && !url.equals("yt:")
                && !qualityChanged
                && newTitle.equals(trackTitle)
                && newArtist.equals(trackArtist)
                && newVideoId.equals(currentVideoId)
                && (url.equals(currentUrl) || url.equals(currentRequestedUrl));

        // Deduplicate rapid double-invocation of the exact same track within 450ms
        if (sameIdentity && (nowMs - lastLoadTrackAtMs < 450L) && player != null
                && (resolvingOnDevice || player.isPlaying() || player.getPlayWhenReady() || player.getPlaybackState() == Player.STATE_BUFFERING)) {
            if (startPosMs > 0) {
                pendingSeekMs = startPosMs;
                lastKnownPositionMs = startPosMs;
                if (!resolvingOnDevice && Math.abs(player.getCurrentPosition() - startPosMs) > 1500) {
                    player.seekTo(startPosMs);
                }
            }
            String dedupArt = artwork != null ? artwork.trim() : "";
            if ((!dedupArt.equals(trackArtworkUrl) && !dedupArt.isEmpty()) || artworkBitmap == null) {
                artworkLoadSeq++;
                if (!dedupArt.isEmpty()) trackArtworkUrl = dedupArt;
                artworkBitmap = null;
                fetchArtwork(dedupArt.isEmpty() ? trackArtworkUrl : dedupArt);
            }
            ensureSession();
            session.setMetadata(buildMetadata(currentDurationMs));
            showNotification();
            ticker.removeCallbacks(tick);
            ticker.post(tick);
            return;
        }

        // A real replacement invalidates the previous track's delayed cache start
        // and any stale replacement state before the new load sequence is published.
        cancelPendingCacheStart();
        cancelBackgroundLosslessPrewarm();
        cancelShadowQualitySwitch();
        lastLoadTrackAtMs = nowMs;
        trackTitle = newTitle;
        trackArtist = newArtist;
        trackIsrc = isrc != null ? isrc.trim() : "";
        currentVideoId = newVideoId;
        currentCandidates = candidates != null ? candidates : "";
        currentDurationMs = Math.max(0L, durationMs);
        if (currentDurationMs <= 0 && url != null) {
            long urlDur = extractDurationMsFromUrl(url);
            if (urlDur > 0) currentDurationMs = urlDur;
        }
        synchronized (queueLock) {
            if (!nativeQueue.isEmpty()) {
                boolean aligned = nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size()
                        && nativeQueue.get(nativeQueueIndex).matches(newVideoId, newTitle, newArtist);
                if (!aligned) {
                    for (int i = 0; i < nativeQueue.size(); i++) {
                        if (nativeQueue.get(i).matches(newVideoId, newTitle, newArtist)) {
                            nativeQueueIndex = i;
                            currentSource = nativeQueue.get(i).source;
                            String ck = nativeQueue.get(i).canonicalKey();
                            if (!ck.isEmpty()) shuffleVisitedKeys.add(ck);
                            queueStateVersion++;
                            break;
                        }
                    }
                } else {
                    currentSource = nativeQueue.get(nativeQueueIndex).source;
                }
            }
        }
        persistQueueSnapshotAsync(true);

        currentRequestedUrl = url;
        currentUrl = url;
        endedNotified = false;
        midSongRecoveryCount = 0;
        failedVideoIds.clear();
        pendingSeekMs = Math.max(0L, startPosMs);
        pendingSeekSetAtMs = pendingSeekMs > 0 ? android.os.SystemClock.elapsedRealtime() : 0L;
        pendingSeekReadyAtMs = 0L;
        lastKnownPositionMs = pendingSeekMs;
        lastReportedPositionMs = pendingSeekMs;
        lastReportedDurationMs = currentDurationMs;
        lastReportedPlaying = true;
        final int seq = ++loadSeq;

        // Reject any 1-minute-capped c=IOS / c=ANDROID googlevideo URL (plain or proxied via /api/stream)
        // so the service immediately resolves a 100% full-length uncapped stream on-device.
        if (url != null && !url.startsWith("yt:") && isOneMinuteCappedGoogleVideoUrl(url)) {
            url = "yt:" + currentVideoId;
            currentUrl = url;
        }

        ensurePlayer();
        if (player != null) {
            try {
                player.stop();
                player.clearMediaItems();
            } catch (Exception ignored) {}
        }
        queuedExoNextTrack = null;
        queuedExoNextInfo = null;
        queuedExoNextUrl = "";

        String nextArtwork = artwork != null ? artwork.trim() : "";
        boolean artChanged = !nextArtwork.equals(trackArtworkUrl);
        if (artChanged || artworkBitmap == null) {
            artworkLoadSeq++;
            trackArtworkUrl = nextArtwork;
            artworkBitmap = null;
            fetchArtwork(nextArtwork);
        }

        ensureSession();
        session.setMetadata(buildMetadata(currentDurationMs));
        updatePlaybackState(true, pendingSeekMs);
        startInForeground();
        showNotification();
        updateLocks(true);

        // Instant App Audio Cache Hit: If this song has already been played and cached in
        // muchi_audio_cache on disk for this quality tier, play the local cached audio file
        // immediately in 0ms with zero backend or network load!
        if (url != null && !url.startsWith("file:") && !url.startsWith("content:")) {
            File cachedFile = getCachedAudioFile(this, currentVideoId, trackTitle, trackArtist, trackIsrc, qTier);
            if (cachedFile != null) {
                long minFullSongBytes = currentDurationMs >= 90000L
                        ? (currentDurationMs / 1000L) * 9500L
                        : MIN_UNCAPPED_AUDIO_CACHE_BYTES;
                if (cachedFile.length() >= minFullSongBytes) {
                    String localFileUri = android.net.Uri.fromFile(cachedFile).toString();
                    resolvingOnDevice = false;
                    triedOnDeviceResolve = false;
                    currentUrl = localFileUri;
                    startExoPlayerWithUrl(localFileUri, DEFAULT_UA, currentDurationMs);
                    return;
                } else {
                    evictCachedAudioFile(this, currentVideoId, trackTitle, trackArtist, trackIsrc, qTier);
                }
            }
        }

        // Check if the provided URL is an expired googlevideo stream URL before attempting playback.
        if (url != null && (url.toLowerCase(java.util.Locale.ROOT).contains("googlevideo.com") || url.toLowerCase(java.util.Locale.ROOT).contains("expire="))) {
            long urlExpireSec = 0L;
            try {
                java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?:[?&]|%26)expire(?:=|%3D)([0-9]+)").matcher(url);
                if (m.find()) urlExpireSec = Long.parseLong(m.group(1));
            } catch (Exception ignored) {}
            if (urlExpireSec > 0 && (urlExpireSec * 1000L) <= (System.currentTimeMillis() + 15000L)) {
                invalidateResolvedCacheForTrack(currentVideoId, trackTitle, trackArtist, url);
                url = !currentVideoId.isEmpty() ? ("yt:" + currentVideoId) : "yt:";
                currentUrl = url;
            }
        }

        if (url != null && url.startsWith("yt:")) {
            String syncQKey = queryCacheKey(trackTitle, trackArtist);
            ResolvedStream syncHit = (!currentVideoId.isEmpty()) ? getCachedStream(currentVideoId, qTier) : null;
            if (syncHit == null && !syncQKey.isEmpty()) {
                syncHit = getCachedStream(syncQKey, qTier);
            }
            if (syncHit == null && "lossless".equals(qTier) && !trackIsrc.isEmpty()) {
                syncHit = getCachedLosslessByIsrc(trackIsrc);
            }
            if (syncHit != null && syncHit.url != null && !syncHit.url.isEmpty()
                    && isDurationAcceptableStatic(syncHit.durationMs, currentDurationMs)) {
                triedOnDeviceResolve = true;
                resolvingOnDevice = false;
                currentUrl = syncHit.url;
                if (syncHit.videoId != null && !syncHit.videoId.isEmpty() && currentVideoId.isEmpty()) {
                    currentVideoId = syncHit.videoId;
                }
                if (syncHit.durationMs > 0 && currentDurationMs <= 0) {
                    currentDurationMs = syncHit.durationMs;
                }
                startExoPlayerWithUrl(syncHit.url, syncHit.userAgent, currentDurationMs, syncHit.lossless);
                return;
            }
            triedOnDeviceResolve = true;
            resolvingOnDevice = true;
            emitStateSync();
            ticker.removeCallbacks(tick);
            ticker.post(tick);
            final String vid = currentVideoId;
            final String cands = currentCandidates;
            final String tTitle = trackTitle;
            final String tArtist = trackArtist;
            final String tIsrc = trackIsrc;
            final String tSrc = currentSource;
            final long expectedDurMs = currentDurationMs;
            if ("lossless".equals(qTier) && !"radio".equalsIgnoreCase(tSrc)) {
                final String syncQKeyBg = syncQKey;
                final java.util.concurrent.Future<ResolvedStream> losslessRaceFuture = resolveExecutor.submit(() -> {
                    ResolvedStream directLl = probeLosslessStatic(tIsrc, tTitle, tArtist, expectedDurMs);
                    if (directLl != null && (directLl.lossless || isLosslessStreamUrlStatic(directLl.url))) {
                        if (!tIsrc.isEmpty()) putCachedLosslessByIsrc(tIsrc, directLl);
                        return directLl;
                    }
                    return null;
                });
                resolveExecutor.execute(() -> {
                    ResolvedStream fastRs = resolveYoutubeStreamOnDevice(vid, cands, tTitle, tArtist, tIsrc, "high_m4a");
                    if (fastRs == null && !tTitle.isEmpty()) {
                        fastRs = probeAudiusForTitleStatic(tTitle, tArtist);
                    }
                    if (fastRs == null && !tTitle.isEmpty()) {
                        fastRs = probeSoundCloudForTitleStatic(tTitle, tArtist, expectedDurMs);
                    }
                    ResolvedStream chosenInitial = null;
                    boolean needShadowUpgrade = false;
                    try {
                        if (losslessRaceFuture.isDone()) {
                            ResolvedStream ll = losslessRaceFuture.get();
                            if (ll != null && ll.url != null && !ll.url.isEmpty()) {
                                chosenInitial = ll;
                            }
                        } else if (fastRs == null) {
                            ResolvedStream ll = losslessRaceFuture.get(2200L, java.util.concurrent.TimeUnit.MILLISECONDS);
                            if (ll != null && ll.url != null && !ll.url.isEmpty()) {
                                chosenInitial = ll;
                            }
                        } else {
                            // Brief 180ms grace window in case ISRC/HiFi mirror answers before M4A starts
                            try {
                                ResolvedStream ll = losslessRaceFuture.get(180L, java.util.concurrent.TimeUnit.MILLISECONDS);
                                if (ll != null && ll.url != null && !ll.url.isEmpty()) {
                                    chosenInitial = ll;
                                }
                            } catch (java.util.concurrent.TimeoutException ignored) {
                                chosenInitial = fastRs;
                                needShadowUpgrade = true;
                            }
                        }
                    } catch (Exception ignored) {
                        if (fastRs != null) {
                            chosenInitial = fastRs;
                        }
                    }
                    if (chosenInitial == null && fastRs != null) {
                        chosenInitial = fastRs;
                    }

                    final ResolvedStream finalRs = chosenInitial;
                    final boolean spawnShadow = needShadowUpgrade;
                    if (finalRs != null && finalRs.url != null && !finalRs.url.isEmpty() && (finalRs.lossless || isLosslessStreamUrlStatic(finalRs.url))) {
                        if (!vid.isEmpty()) putCachedStream(vid, "lossless", finalRs);
                        if (!syncQKeyBg.isEmpty()) putCachedStream(syncQKeyBg, "lossless", finalRs);
                    }
                    ticker.post(() -> {
                        if (seq != loadSeq) return;
                        resolvingOnDevice = false;
                        if (finalRs != null && finalRs.url != null && !finalRs.url.isEmpty()) {
                            currentUrl = finalRs.url;
                            if (finalRs.videoId != null && !finalRs.videoId.isEmpty() && currentVideoId.isEmpty()) {
                                currentVideoId = finalRs.videoId;
                            }
                            if (finalRs.durationMs > 0 && currentDurationMs <= 0) {
                                currentDurationMs = finalRs.durationMs;
                            }
                            startExoPlayerWithUrl(finalRs.url, finalRs.userAgent, currentDurationMs, finalRs.lossless);
                            if (spawnShadow) {
                                final int swSeq = shadowSwitchSeq;
                                resolveExecutor.execute(() -> {
                                    ResolvedStream llFinal = null;
                                    try {
                                        llFinal = losslessRaceFuture.get(4500L, java.util.concurrent.TimeUnit.MILLISECONDS);
                                    } catch (Exception ignored) {}
                                    if (llFinal == null || llFinal.url == null || llFinal.url.isEmpty()) return;
                                    if (!vid.isEmpty()) putCachedStream(vid, "lossless", llFinal);
                                    if (!syncQKeyBg.isEmpty()) putCachedStream(syncQKeyBg, "lossless", llFinal);
                                    final String upUrl = llFinal.url;
                                    final String upUa = llFinal.userAgent != null && !llFinal.userAgent.isEmpty() ? llFinal.userAgent : userAgentForStreamUrl(upUrl);
                                    final boolean upLossless = llFinal.lossless || isLosslessStreamUrlStatic(upUrl);
                                    ticker.post(() -> {
                                        if (seq != loadSeq || !"lossless".equals(normalizeQualityTierStatic(prefQuality))) return;
                                        performShadowDeckSwap(
                                                upUrl,
                                                upUa,
                                                upLossless,
                                                "lossless",
                                                expectedDurMs,
                                                swSeq,
                                                seq,
                                                vid,
                                                tTitle,
                                                tArtist,
                                                tIsrc,
                                                false
                                        );
                                    });
                                });
                            }
                        } else {
                            emitControls("error", 0L);
                        }
                    });
                });
                return;
            }
            resolveExecutor.execute(() -> {
                ResolvedStream rs = resolveYoutubeStreamOnDevice(vid, cands, tTitle, tArtist, tIsrc, qTier);
                if (rs == null && !"radio".equalsIgnoreCase(tSrc) && !tTitle.isEmpty()) {
                    rs = probeAudiusForTitleStatic(tTitle, tArtist);
                }
                if (rs == null && !"radio".equalsIgnoreCase(tSrc) && !tTitle.isEmpty()) {
                    rs = probeSoundCloudForTitleStatic(tTitle, tArtist, expectedDurMs);
                }
                final ResolvedStream finalRs = rs;
                ticker.post(() -> {
                    if (seq != loadSeq) return;
                    resolvingOnDevice = false;
                    if (finalRs != null && finalRs.url != null && !finalRs.url.isEmpty()) {
                        currentUrl = finalRs.url;
                        if (finalRs.videoId != null && !finalRs.videoId.isEmpty() && currentVideoId.isEmpty()) {
                            currentVideoId = finalRs.videoId;
                        }
                        if (finalRs.durationMs > 0 && currentDurationMs <= 0) {
                            currentDurationMs = finalRs.durationMs;
                        }
                        startExoPlayerWithUrl(finalRs.url, finalRs.userAgent, currentDurationMs, finalRs.lossless);
                    } else {
                        emitControls("error", 0L);
                    }
                });
            });
            return;
        }

        resolvingOnDevice = false;
        triedOnDeviceResolve = false;
        String ua = userAgentForStreamUrl(url);
        startExoPlayerWithUrl(url, ua, currentDurationMs);
    }

    private static boolean isLosslessStreamUrlStatic(String streamUrl) {
        if (streamUrl == null || streamUrl.isEmpty()) return false;
        String low = streamUrl.toLowerCase(java.util.Locale.ROOT);
        return low.contains(".flac") || low.contains(".wav") || low.contains("audio/flac")
                || low.contains("audio/wav") || low.contains("audio/x-flac") || low.contains("audio/alac")
                || low.contains("tidal") || low.contains("dabmusic") || low.contains("squid.wtf")
                || low.contains("spotisaver") || low.contains("kinoplus");
    }

    private void startExoPlayerWithUrl(String streamUrl, String userAgent, long durationMs) {
        startExoPlayerWithUrl(streamUrl, userAgent, durationMs, isLosslessStreamUrlStatic(streamUrl));
    }

    private void startExoPlayerWithUrl(String streamUrl, String userAgent, long durationMs, boolean losslessHint) {
        // This also covers mid-song stream recovery: the old URL must not be
        // cached when the replacement stream becomes the active player.
        cancelPendingCacheStart();
        ensurePlayer();
        ensureSession();
        currentStreamLossless = losslessHint || isLosslessStreamUrlStatic(streamUrl);
        activeStreamingUrl = streamUrl != null ? streamUrl : "";
        if (durationMs <= 0 && streamUrl != null) {
            long parsedDur = extractDurationMsFromUrl(streamUrl);
            if (parsedDur > 0) {
                durationMs = parsedDur;
                currentDurationMs = parsedDur;
            }
        }
        String effectiveUa = userAgent != null && !userAgent.isEmpty() ? userAgent : userAgentForStreamUrl(streamUrl);
        if (streamUrl != null && !streamUrl.isEmpty()) {
            urlUserAgentMap.put(streamUrl, effectiveUa);
        }
        if (httpFactory != null) {
            httpFactory.setUserAgent(effectiveUa);
            Map<String, String> headers = new HashMap<>();
            if (streamUrl != null && streamUrl.contains("googlevideo.com")
                    && !streamUrl.contains("c=ANDROID")
                    && !streamUrl.contains("c=IOS")) {
                headers.put("Origin", "https://www.youtube.com");
                headers.put("Referer", "https://www.youtube.com/");
            }
            httpFactory.setDefaultRequestProperties(headers);
        }
        endedNotified = false;
        if (player == null || streamUrl == null || streamUrl.trim().isEmpty()) {
            emitControls("error", 0L);
            return;
        }
        long startAtMs = Math.max(0L, pendingSeekMs);
        if (startAtMs > 0) {
            pendingSeekMs = startAtMs;
            pendingSeekSetAtMs = android.os.SystemClock.elapsedRealtime();
            pendingSeekReadyAtMs = 0L;
            lastKnownPositionMs = startAtMs;
            player.setMediaItem(MediaItem.fromUri(streamUrl), startAtMs);
        } else {
            pendingSeekMs = 0L;
            pendingSeekReadyAtMs = 0L;
            player.setMediaItem(MediaItem.fromUri(streamUrl));
        }
        player.prepare();
        player.play();
        applyPlayerPrefsAndEffects();
        applyBitPerfectLosslessBypassIfNeeded();
        syncExoPlayerNextMediaItem();
        preloadUpcomingFromQueue();

        if (streamUrl != null && (streamUrl.startsWith("http://") || streamUrl.startsWith("https://") || MuchiNativeExtractor.isSabrUri(streamUrl))) {
            final int expectedSeq = loadSeq;
            final String cacheUrl = streamUrl;
            final String effectiveUaForCache = userAgent != null && !userAgent.isEmpty() ? userAgent : userAgentForStreamUrl(streamUrl);
            final String cacheVid = currentVideoId;
            final String cacheTitle = trackTitle;
            final String cacheArtist = trackArtist;
            final String cacheIsrc = trackIsrc;
            final String cacheQuality = normalizeQualityTierStatic(prefQuality);
            final long expectedDurationForCache = Math.max(0L, durationMs);
            final Context appCtx = getApplicationContext();
            // Delay background disk caching by 6 seconds so 100% of network bandwidth and the
            // googlevideo.com stream connection belong exclusively to ExoPlayer during startup.
            // The handle is retained so pause/stop/replacement can cancel the delayed start.
            pendingCacheStart = () -> {
                pendingCacheStart = null;
                if (expectedSeq != loadSeq
                        || resolvingOnDevice
                        || player == null
                        || player.getPlaybackState() != Player.STATE_READY
                        || !player.getPlayWhenReady()
                        || !player.isPlaying()) return;
                cacheStreamToDiskAsync(appCtx, cacheUrl, effectiveUaForCache, cacheVid, cacheTitle, cacheArtist, cacheIsrc, cacheQuality, expectedDurationForCache);
            };
            ticker.postDelayed(pendingCacheStart, 6000L);
        }

        session.setMetadata(buildMetadata(durationMs));
        updatePlaybackState(true, startAtMs);
        startInForeground();
        showNotification();
        updateLocks(true);

        ticker.removeCallbacks(tick);
        ticker.post(tick);
        scheduleBackgroundLosslessPrewarm();
        emitStateSync();
    }

    private void recoverMidSongStream(final long resumePosMs) {
        cancelPendingCacheStart();
        triedOnDeviceResolve = true;
        midSongRecoveryCount++;
        resolvingOnDevice = true;
        endedNotified = false;
        if (!currentVideoId.isEmpty() && midSongRecoveryCount > 1) {
            failedVideoIds.add(currentVideoId);
        }
        invalidateResolvedCacheForTrack(currentVideoId, trackTitle, trackArtist, currentUrl);
        evictCachedAudioFile(MuchiAudioService.this, currentVideoId, trackTitle, trackArtist, trackIsrc, currentQualityTier);
        pendingSeekMs = Math.max(0L, resumePosMs);
        pendingSeekSetAtMs = android.os.SystemClock.elapsedRealtime();
        lastKnownPositionMs = pendingSeekMs;
        final int seq = loadSeq;
        final String vid = failedVideoIds.contains(currentVideoId) ? "" : currentVideoId;
        final String cands = currentCandidates;
        final String tTitle = trackTitle;
        final String tArtist = trackArtist;
        final String tIsrc = trackIsrc;
        final String tSrc = currentSource;
        final long expectedDurMs = currentDurationMs;
        final String recoverQuality = normalizeQualityTierStatic(prefQuality);
        resolveExecutor.execute(() -> {
            ResolvedStream rs = resolveYoutubeStreamOnDevice(vid, cands, tTitle, tArtist, tIsrc, recoverQuality);
            if (rs == null && !"radio".equalsIgnoreCase(tSrc) && !tTitle.isEmpty()) {
                rs = probeAudiusForTitleStatic(tTitle, tArtist);
            }
            if (rs == null && !"radio".equalsIgnoreCase(tSrc) && !tTitle.isEmpty()) {
                rs = probeSoundCloudForTitleStatic(tTitle, tArtist, expectedDurMs);
            }
            final ResolvedStream finalRs = rs;
            ticker.post(() -> {
                if (seq != loadSeq) return;
                resolvingOnDevice = false;
                if (finalRs != null && finalRs.url != null && !finalRs.url.isEmpty()) {
                    currentUrl = finalRs.url;
                    if (finalRs.videoId != null && !finalRs.videoId.isEmpty()) {
                        currentVideoId = finalRs.videoId;
                    }
                    if (finalRs.durationMs > 0 && currentDurationMs <= 0) {
                        currentDurationMs = finalRs.durationMs;
                    }
                    if (pendingSeekMs <= 0 && resumePosMs > 0) {
                        pendingSeekMs = resumePosMs;
                        pendingSeekSetAtMs = android.os.SystemClock.elapsedRealtime();
                    }
                    startExoPlayerWithUrl(finalRs.url, finalRs.userAgent, currentDurationMs, finalRs.lossless);
                } else {
                    emitControls("error", resumePosMs);
                }
            });
        });
    }

    private static long extractDurationMsFromUrl(String url) {
        if (url == null || url.isEmpty()) return 0L;
        try {
            String target = url;
            int uIdx = target.indexOf("url=");
            int offset = 4;
            if (uIdx < 0) {
                int qU = target.indexOf("?u=");
                if (qU >= 0) {
                    uIdx = qU + 1;
                    offset = 2;
                } else {
                    int aU = target.indexOf("&u=");
                    if (aU >= 0) {
                        uIdx = aU + 1;
                        offset = 2;
                    }
                }
            }
            if (uIdx >= 0) {
                String sub = target.substring(uIdx + offset);
                int amp = sub.indexOf('&');
                target = java.net.URLDecoder.decode(amp >= 0 ? sub.substring(0, amp) : sub, "UTF-8");
            }
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?:[?&]|%26)dur(?:=|%3D)([0-9]+(?:\\.[0-9]+)?)").matcher(target);
            if (m.find()) {
                double sec = Double.parseDouble(m.group(1));
                if (sec > 0 && sec < 86400) {
                    return Math.round(sec * 1000.0);
                }
            }
        } catch (Exception ignored) {}
        return 0L;
    }

    private static String extractVideoIdFromUrl(String url) {
        if (url == null) return "";
        try {
            int idx = url.indexOf("v=");
            if (idx >= 0) {
                String rest = url.substring(idx + 2);
                int amp = rest.indexOf('&');
                return java.net.URLDecoder.decode(amp >= 0 ? rest.substring(0, amp) : rest, "UTF-8");
            }
        } catch (Exception ignored) {}
        return "";
    }

    private static String userAgentForStreamUrl(String url) {
        if (url == null) return DEFAULT_UA;
        if (url.contains("c=ANDROID_VR")) {
            return url.contains("cver=1.61")
                    ? "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
                    : "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
        }
        if (url.contains("c=ANDROID")) {
            return "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip";
        }
        if (url.contains("c=IOS")) {
            return "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)";
        }
        return DEFAULT_UA;
    }

    private void applyBitPerfectLosslessBypassIfNeeded() {
        if (player == null || !currentStreamLossless) return;
        try {
            float clampedVol = Math.max(0f, Math.min(100f, prefVolume)) / 100f;
            player.setVolume(Math.min(1.0f, clampedVol));
        } catch (Exception ignored) {}
        try {
            if (loudnessEnhancer != null) loudnessEnhancer.setEnabled(false);
            if (equalizer != null) equalizer.setEnabled(false);
            if (bassBoost != null) bassBoost.setEnabled(false);
        } catch (Exception ignored) {}
    }

    /* ── 1.5.5 / 1.6.6 Sound Stage & Volume/Speed DSP ──────────────── */

    private void applyPlayerPrefsAndEffects() {
        if (player == null) return;
        String mode = prefSpatial != null ? prefSpatial : "phone";
        if ("wide".equals(mode) || "motion".equals(mode)) mode = "spatial";

        try {
            // 1.5.5 / 1.6.6 / 1.9.4 volumeFor(volumePct, normalize) + Pre-DSP Headroom Staging:
            // Apply 0.62f (-4.15 dB) pre-effect stream headroom when hardware DSP is active
            // so the Equalizer + BassBoost + LoudnessEnhancer cascade never clips past 0 dBFS.
            float normGain = prefNormalize ? 0.86f : 1.0f;
            float dspHeadroom = "off".equals(mode) ? 1.0f : ("phone".equals(mode) ? 0.62f : 0.72f);
            float clampedVol = Math.max(0f, Math.min(100f, prefVolume)) / 100f;
            float targetVol = Math.min(1.0f, clampedVol * normGain * dspHeadroom);
            player.setVolume(targetVol);
        } catch (Exception ignored) {}

        try {
            float spd = Math.max(0.25f, Math.min(3.0f, prefSpeed));
            player.setPlaybackParameters(new PlaybackParameters(spd));
        } catch (Exception ignored) {}

        int sessionId = player.getAudioSessionId();
        if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId <= 0) return;

        try {
            if ("off".equals(mode)) {
                if (loudnessEnhancer != null) loudnessEnhancer.setEnabled(false);
                if (equalizer != null) equalizer.setEnabled(false);
                if (bassBoost != null) bassBoost.setEnabled(false);
                return;
            }

            if (currentAudioSessionId != sessionId) {
                releaseAudioEffects();
                currentAudioSessionId = sessionId;
            }
            if (loudnessEnhancer == null) {
                try {
                    loudnessEnhancer = new LoudnessEnhancer(sessionId);
                } catch (Exception ignored) {}
            }
            if (equalizer == null) {
                try {
                    equalizer = new Equalizer(100, sessionId);
                } catch (Exception ignored) {
                    try {
                        equalizer = new Equalizer(0, sessionId);
                    } catch (Exception ignored2) {}
                }
            }
            if (bassBoost == null) {
                try {
                    bassBoost = new BassBoost(100, sessionId);
                } catch (Exception ignored) {
                    try {
                        bassBoost = new BassBoost(0, sessionId);
                    } catch (Exception ignored2) {}
                }
            }

            // 1.9.8 Upgraded Native Phone Speaker Sound Stage DSP
            // (Super-Bass Acoustic Tuning + Kick Exciter + Anti-Clip Clarity Equalizer)
            if (loudnessEnhancer != null) {
                int gainMb = "phone".equals(mode) ? 310 : "bass".equals(mode) ? 280 : "dynamic".equals(mode) ? 240 : 200;
                int calibratedGainMb = "phone".equals(mode) ? Math.min(gainMb, 180) : Math.min(gainMb, 140);
                loudnessEnhancer.setTargetGain(calibratedGainMb);
                loudnessEnhancer.setEnabled(true);
            }

            if (bassBoost != null && bassBoost.getStrengthSupported()) {
                short strength = (short) ("phone".equals(mode) ? 580 : "bass".equals(mode) ? 850 : "spatial".equals(mode) ? 320 : 480);
                short calibratedStrength = (short) ("phone".equals(mode) ? Math.min(strength, (short) 480) : Math.min(strength, (short) 650));
                bassBoost.setStrength(calibratedStrength);
                bassBoost.setEnabled(true);
            }

            if (equalizer != null) {
                short bands = equalizer.getNumberOfBands();
                short[] range = equalizer.getBandLevelRange();
                if (bands > 0 && range != null && range.length >= 2) {
                    short minL = range[0];
                    short maxL = range[1];
                    for (short b = 0; b < bands; b++) {
                        int freqHz = equalizer.getCenterFreq(b) / 1000;
                        int targetMb = 0;
                        if ("phone".equals(mode)) {
                            // 6-Zone Micro-Speaker Acoustic Curve:
                            // Avoids sub-75Hz diaphragm excursion overload, concentrates punch in 75-160Hz,
                            // adds warmth in 160-280Hz, scoops 280-650Hz boxiness, tames 650-1600Hz nasal horn resonance,
                            // and elevates 1600-4500Hz vocal clarity + >4500Hz silk air.
                            if (freqHz <= 75) targetMb = 320;
                            else if (freqHz <= 160) targetMb = 780;
                            else if (freqHz <= 280) targetMb = 340;
                            else if (freqHz <= 650) targetMb = -320;
                            else if (freqHz <= 1600) targetMb = -80;
                            else if (freqHz <= 4500) targetMb = 340;
                            else targetMb = 310;
                            if (bands <= 5) {
                                if (freqHz <= 75) targetMb = 560;
                                else if (freqHz <= 280) targetMb = 220;
                                else if (freqHz <= 1600) targetMb = -180;
                            }
                            // 1.9.8 Super-Bass Phone Speaker Acoustic Calibration:
                            // Deep punch concentrated in 75-160Hz (+6.8 dB), warm lower-mid fullness in 160-280Hz (+2.4 dB),
                            // controlled boxiness cut at 280-650Hz (-2.8 dB), articulate vocal presence at 1600-4500Hz (+3.2 dB),
                            // and crystal silk air >4500Hz (+3.1 dB).
                            if (freqHz <= 75) targetMb = 180;
                            else if (freqHz <= 160) targetMb = 680;
                            else if (freqHz <= 280) targetMb = (bands <= 5) ? 200 : 240;
                            else if (freqHz <= 650) targetMb = -280;
                            else if (freqHz <= 1600) targetMb = (bands <= 5) ? -20 : -60;
                            else if (freqHz <= 4500) targetMb = 320;
                            else targetMb = 310;
                        } else if ("bass".equals(mode)) {
                            if (freqHz <= 90) targetMb = 920;
                            else if (freqHz <= 200) targetMb = 580;
                            else if (freqHz <= 600) targetMb = -180;
                            else if (freqHz <= 4000) targetMb = 260;
                            else targetMb = 240;
                            targetMb = (targetMb * 75) / 100;
                        } else if ("spatial".equals(mode)) {
                            if (freqHz <= 120) targetMb = 240;
                            else if (freqHz <= 600) targetMb = -140;
                            else if (freqHz <= 4000) targetMb = 240;
                            else targetMb = 320;
                        } else {
                            if (freqHz <= 120) targetMb = 550;
                            else if (freqHz <= 600) targetMb = -180;
                            else if (freqHz <= 4000) targetMb = 310;
                            else targetMb = 240;
                            targetMb = (targetMb * 65) / 100;
                        }
                        short clamped = (short) Math.max(minL, Math.min(maxL, targetMb));
                        equalizer.setBandLevel(b, clamped);
                    }
                    equalizer.setEnabled(true);
                }
            }
        } catch (Exception ignored) {
            // Hardware DSP is optional per-OEM; never disrupt playback.
        }
    }

    private void releaseAudioEffects() {
        currentAudioSessionId = C.AUDIO_SESSION_ID_UNSET;
        if (loudnessEnhancer != null) {
            try { loudnessEnhancer.release(); } catch (Exception ignored) {}
            loudnessEnhancer = null;
        }
        if (equalizer != null) {
            try { equalizer.release(); } catch (Exception ignored) {}
            equalizer = null;
        }
        if (bassBoost != null) {
            try { bassBoost.release(); } catch (Exception ignored) {}
            bassBoost = null;
        }
    }

    /* ── On-device YouTube InnerTubeX + NewPipe resolver ───────────── */

    private static final ExecutorService sharedResolvePool = Executors.newCachedThreadPool();
    private static final Map<String, CachedStream> resolvedCache = new ConcurrentHashMap<>();
    private static final long RESOLVED_CACHE_TTL_MS = 20 * 60 * 1000L;
    private static final String AUDIO_CACHE_DIR_NAME = "muchi_audio_cache";
    private static final long MAX_AUDIO_CACHE_BYTES = 250L * 1024L * 1024L;
    private static final Object AUDIO_CACHE_LOCK = new Object();
    private static final Map<String, AudioCacheDownload> activeAudioCacheDownloads = new HashMap<>();
    private static final long MIN_UNCAPPED_AUDIO_CACHE_BYTES = 1150000L;
    private static volatile String sharedPrefQuality = "auto";
    private static boolean audioCacheCleanChecked = false;

    private static final class AudioCacheDownload {
        final String canonicalKey;
        final Set<String> keys;
        volatile boolean cancelled = false;
        volatile HttpURLConnection connection;

        AudioCacheDownload(String canonicalKey, Set<String> keys) {
            this.canonicalKey = canonicalKey;
            this.keys = new java.util.HashSet<>(keys);
        }
    }

    private static boolean isOneMinuteCappedGoogleVideoUrl(String url) {
        if (url == null || url.isEmpty()) return false;
        String decoded = url;
        try {
            if (url.contains("%3A") || url.contains("%2F") || url.contains("%26") || url.contains("%3D")) {
                decoded = java.net.URLDecoder.decode(url, "UTF-8");
            }
        } catch (Exception ignored) {}
        String low = decoded.toLowerCase();
        if (!low.contains("googlevideo.com")) return false;
        return low.contains("&c=ios&") || low.contains("?c=ios&") || low.endsWith("&c=ios")
                || low.contains("&c=android&") || low.contains("?c=android&") || low.endsWith("&c=android");
    }

    private static boolean isStreamUrlNearExpiry(String url) {
        if (url == null || url.isEmpty()) return false;
        String low = url.toLowerCase(java.util.Locale.ROOT);
        if (!low.contains("googlevideo.com") && !low.contains("expire=")) return false;
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?:[?&]|%26)expire(?:=|%3D)([0-9]+)").matcher(url);
            if (m.find()) {
                long urlExpireSec = Long.parseLong(m.group(1));
                return urlExpireSec > 0 && (urlExpireSec * 1000L) <= (System.currentTimeMillis() + 30000L);
            }
        } catch (Exception ignored) {}
        return false;
    }

    private static File getAudioCacheDir(Context ctx) {
        if (ctx == null) return null;
        File dir = new File(ctx.getCacheDir(), AUDIO_CACHE_DIR_NAME);
        synchronized (AUDIO_CACHE_LOCK) {
            if (!dir.exists()) {
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
            }
            if (!audioCacheCleanChecked) {
                cleanAudioCacheDirOnStartup(dir);
                audioCacheCleanChecked = true;
            }
        }
        return dir;
    }

    private static String audioCacheExtForFileName(String name) {
        if (name == null) return "";
        String low = name.toLowerCase(java.util.Locale.ROOT);
        if (low.endsWith(".flac")) return ".flac";
        if (low.endsWith(".wav")) return ".wav";
        if (low.endsWith(".mp3")) return ".mp3";
        if (low.endsWith(".webm")) return ".webm";
        if (low.endsWith(".m4a")) return ".m4a";
        return "";
    }

    private static String audioCacheExtForMimeOrUrl(String mime, String url) {
        String low = ((mime != null ? mime : "") + " " + (url != null ? url : "")).toLowerCase(java.util.Locale.ROOT);
        if (low.contains("flac")) return ".flac";
        if (low.contains("wav")) return ".wav";
        if (low.contains("mpeg") || low.contains(".mp3")) return ".mp3";
        if (low.contains("webm") || low.contains("opus")) return ".webm";
        return ".m4a";
    }

    private static void cleanAudioCacheDirOnStartup(File dir) {
        if (dir == null || !dir.exists() || !dir.isDirectory()) return;
        File marker = new File(dir, ".v193_clean");
        boolean wipeAll = !marker.exists();
        File[] files = dir.listFiles();
        if (files == null) return;
        if (wipeAll) {
            for (File file : files) {
                if (file != null && !file.equals(marker)) {
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
            }
            try {
                //noinspection ResultOfMethodCallIgnored
                marker.createNewFile();
            } catch (Exception ignored) {}
            return;
        }

        Set<String> validCanonicalKeys = new java.util.HashSet<>();
        for (File file : files) {
            if (file == null || !file.isFile()) continue;
            String ext = audioCacheExtForFileName(file.getName());
            if (ext.isEmpty()) continue;
            String key = file.getName().substring(0, file.getName().length() - ext.length());
            if (key.isEmpty() || !key.equals(sanitizeAudioCacheKey(key)) || !isCompleteAudioCacheFile(file)) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            } else {
                validCanonicalKeys.add(key);
            }
        }
        for (File file : files) {
            if (file == null || !file.isFile() || file.equals(marker)) continue;
            String name = file.getName();
            if (name.endsWith(".meta")) {
                String key = name.substring(0, name.length() - 5);
                if (!validCanonicalKeys.contains(key)) {
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
            } else if (name.endsWith(".alias")) {
                String canonicalKey = readAudioCacheAlias(file);
                if (!validCanonicalKeys.contains(canonicalKey)) {
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
            } else if (audioCacheExtForFileName(name).isEmpty()) {
                // Temporary downloads and unknown cache debris are never reusable after restart.
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
    }

    private static String sanitizeAudioCacheKey(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "";
        String cleaned = raw.trim().replaceAll("[^A-Za-z0-9._-]", "_");
        if (cleaned.length() > 96) {
            cleaned = cleaned.substring(0, 64) + "_" + Integer.toHexString(raw.hashCode());
        }
        return cleaned;
    }

    private static String qualitySuffix(String qualityTier) {
        String tier = normalizeQualityTierStatic(qualityTier);
        return ("auto".equals(tier) || tier.isEmpty()) ? "" : ("_q_" + tier);
    }

    private static String audioCacheVideoKey(String videoId, String qualityTier) {
        if (videoId == null || videoId.trim().isEmpty()) return "";
        return sanitizeAudioCacheKey("vid_" + videoId.trim() + qualitySuffix(qualityTier));
    }

    private static String audioCacheQueryKey(String title, String artist, String qualityTier) {
        String query = queryCacheKey(title, artist);
        return query.isEmpty() ? "" : sanitizeAudioCacheKey(query + qualitySuffix(qualityTier));
    }

    private static String audioCacheIsrcKey(String isrc, String qualityTier) {
        if (isrc == null || isrc.trim().isEmpty()) return "";
        return sanitizeAudioCacheKey("isrc_" + isrc.trim().toUpperCase(java.util.Locale.ROOT) + qualitySuffix(qualityTier));
    }

    private static String stripCacheDecorations(String raw) {
        if (raw == null) return "";
        String norm = java.text.Normalizer.normalize(raw, java.text.Normalizer.Form.NFD)
                .replaceAll("\\p{M}+", "")
                .toLowerCase(java.util.Locale.ROOT);
        norm = norm.replaceAll("\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remaster(?:ed)?|version)[^)\\]]*[)\\]]", " ")
                .replaceAll("\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", " ")
                .replaceAll("[^a-z0-9]+", "_")
                .replaceAll("^_+|_+$", "");
        return norm;
    }

    private static String audioCacheCanonicalSongKey(String title, String artist) {
        return audioCacheCanonicalSongKey(title, artist, "auto");
    }

    private static String audioCacheCanonicalSongKey(String title, String artist, String qualityTier) {
        String coreTitle = stripCacheDecorations(title);
        if (coreTitle.isEmpty()) return "";
        String rawArtist = artist != null ? artist : "";
        String primaryArtistRaw = rawArtist.split("(?i)\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b)\\s*")[0];
        String coreArtist = stripCacheDecorations(primaryArtistRaw);
        return sanitizeAudioCacheKey("song_" + coreTitle + "_" + coreArtist + qualitySuffix(qualityTier));
    }

    private static Set<String> audioCacheKeys(String videoId, String title, String artist, String isrc, String qualityTier) {
        Set<String> keys = new java.util.HashSet<>();
        String vidKey = audioCacheVideoKey(videoId, qualityTier);
        String queryKey = audioCacheQueryKey(title, artist, qualityTier);
        String isrcKey = audioCacheIsrcKey(isrc, qualityTier);
        String songKey = audioCacheCanonicalSongKey(title, artist, qualityTier);
        if (!vidKey.isEmpty()) keys.add(vidKey);
        if (!queryKey.isEmpty()) keys.add(queryKey);
        if (!isrcKey.isEmpty()) keys.add(isrcKey);
        if (!songKey.isEmpty()) keys.add(songKey);
        return keys;
    }

    private static String canonicalAudioCacheKey(String videoId, String title, String artist, String isrc, String qualityTier) {
        String vidKey = audioCacheVideoKey(videoId, qualityTier);
        if (!vidKey.isEmpty()) return vidKey;
        String queryKey = audioCacheQueryKey(title, artist, qualityTier);
        if (!queryKey.isEmpty()) return queryKey;
        String isrcKey = audioCacheIsrcKey(isrc, qualityTier);
        if (!isrcKey.isEmpty()) return isrcKey;
        return audioCacheCanonicalSongKey(title, artist, qualityTier);
    }

    private static File audioCacheFile(File dir, String key) {
        if (dir == null || key == null || key.isEmpty()) return null;
        for (String ext : new String[]{".flac", ".wav", ".m4a", ".mp3", ".webm"}) {
            File f = new File(dir, key + ext);
            if (f.exists()) return f;
        }
        return new File(dir, key + ".m4a");
    }

    private static File audioCacheFileForExt(File dir, String key, String ext) {
        if (dir == null || key == null || key.isEmpty()) return null;
        String e = (ext != null && ext.startsWith(".")) ? ext : ".m4a";
        return new File(dir, key + e);
    }

    private static boolean isCompleteAudioCacheFile(File file) {
        if (file == null || !file.isFile()) return false;
        long size = file.length();
        return size >= MIN_UNCAPPED_AUDIO_CACHE_BYTES
                && size != 983040L;
    }

    private static File validAudioCacheFile(File file) {
        if (file == null) return null;
        if (isCompleteAudioCacheFile(file)) {
            //noinspection ResultOfMethodCallIgnored
            file.setLastModified(System.currentTimeMillis());
            return file;
        }
        if (file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
        return null;
    }

    private static String readAudioCacheAlias(File aliasFile) {
        if (aliasFile == null || !aliasFile.isFile()) return "";
        try {
            return sanitizeAudioCacheKey(readStreamString(new java.io.FileInputStream(aliasFile)).trim());
        } catch (Exception ignored) {
            return "";
        }
    }

    private static File resolveAudioCacheFile(File dir, String key) {
        if (dir == null || key == null || key.isEmpty()) return null;
        File direct = validAudioCacheFile(audioCacheFile(dir, key));
        if (direct != null) return direct;
        File aliasFile = new File(dir, key + ".alias");
        String canonicalKey = readAudioCacheAlias(aliasFile);
        if (!canonicalKey.isEmpty()) {
            File aliased = validAudioCacheFile(audioCacheFile(dir, canonicalKey));
            if (aliased != null) return aliased;
            deleteAudioCacheArtifact(dir, canonicalKey);
        } else {
            //noinspection ResultOfMethodCallIgnored
            aliasFile.delete();
        }
        return null;
    }

    public static File getCachedAudioFile(Context ctx, String videoId, String title, String artist) {
        return getCachedAudioFile(ctx, videoId, title, artist, "", sharedPrefQuality);
    }

    public static File getCachedAudioFile(Context ctx, String videoId, String title, String artist, String isrc) {
        return getCachedAudioFile(ctx, videoId, title, artist, isrc, sharedPrefQuality);
    }

    public static File getCachedAudioFile(Context ctx, String videoId, String title, String artist, String isrc, String qualityTier) {
        File dir = getAudioCacheDir(ctx);
        if (dir == null || !dir.exists()) return null;
        String tier = normalizeQualityTierStatic(qualityTier);
        String[] keys = {
                audioCacheVideoKey(videoId, tier),
                audioCacheQueryKey(title, artist, tier),
                audioCacheIsrcKey(isrc, tier),
                audioCacheCanonicalSongKey(title, artist, tier)
        };
        synchronized (AUDIO_CACHE_LOCK) {
            for (String key : keys) {
                File hit = resolveAudioCacheFile(dir, key);
                if (hit != null) return hit;
            }
        }
        return null;
    }

    private static void removeAliasesForCanonical(File dir, String canonicalKey) {
        if (dir == null || canonicalKey == null || canonicalKey.isEmpty()) return;
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File file : files) {
            if (file == null || !file.isFile() || !file.getName().endsWith(".alias")) continue;
            if (canonicalKey.equals(readAudioCacheAlias(file))) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
    }

    private static void deleteAudioCacheKey(File dir, String key, Set<String> removedCanonicalKeys) {
        if (dir == null || key == null || key.isEmpty()) return;
        File aliasFile = new File(dir, key + ".alias");
        String canonicalKey = readAudioCacheAlias(aliasFile);
        if (canonicalKey.isEmpty()) canonicalKey = key;
        if (removedCanonicalKeys.add(canonicalKey)) {
            deleteAudioCacheArtifact(dir, canonicalKey);
        }
        //noinspection ResultOfMethodCallIgnored
        aliasFile.delete();
    }

    public static void evictCachedAudioFile(Context ctx, String videoId, String title, String artist) {
        evictCachedAudioFile(ctx, videoId, title, artist, "", "auto");
    }

    public static void evictCachedAudioFile(Context ctx, String videoId, String title, String artist, String isrc) {
        evictCachedAudioFile(ctx, videoId, title, artist, isrc, "auto");
    }

    public static void evictCachedAudioFile(Context ctx, String videoId, String title, String artist, String isrc, String qualityTier) {
        String tier = normalizeQualityTierStatic(qualityTier);
        cancelAudioCacheDownload(videoId, title, artist, isrc, tier);
        File dir = getAudioCacheDir(ctx);
        if (dir == null || !dir.exists()) return;
        synchronized (AUDIO_CACHE_LOCK) {
            Set<String> removedCanonicalKeys = new java.util.HashSet<>();
            deleteAudioCacheKey(dir, audioCacheVideoKey(videoId, tier), removedCanonicalKeys);
            deleteAudioCacheKey(dir, audioCacheQueryKey(title, artist, tier), removedCanonicalKeys);
            deleteAudioCacheKey(dir, audioCacheIsrcKey(isrc, tier), removedCanonicalKeys);
            deleteAudioCacheKey(dir, audioCacheCanonicalSongKey(title, artist, tier), removedCanonicalKeys);
        }
    }

    private static void deleteAudioCacheArtifact(File dir, String canonicalKey) {
        if (dir == null || canonicalKey == null || canonicalKey.isEmpty()) return;
        for (String ext : new String[]{".flac", ".wav", ".m4a", ".mp3", ".webm"}) {
            File target = new File(dir, canonicalKey + ext);
            if (target.exists()) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
        }
        //noinspection ResultOfMethodCallIgnored
        new File(dir, canonicalKey + ".meta").delete();
        removeAliasesForCanonical(dir, canonicalKey);
    }

    private static boolean isAudioCacheCanonicalActive(String canonicalKey) {
        if (canonicalKey == null || canonicalKey.isEmpty()) return false;
        for (AudioCacheDownload state : activeAudioCacheDownloads.values()) {
            if (state != null && canonicalKey.equals(state.canonicalKey)) return true;
        }
        return false;
    }

    private static void pruneAudioCacheDir(File dir) {
        if (dir == null || !dir.exists()) return;
        synchronized (AUDIO_CACHE_LOCK) {
            File[] files = dir.listFiles();
            if (files == null || files.length == 0) return;
            List<File> audioFiles = new ArrayList<>();
            long total = 0L;
            for (File file : files) {
                if (file == null || !file.isFile()) continue;
                String name = file.getName();
                String ext = audioCacheExtForFileName(name);
                if (ext.isEmpty()) continue;
                String canonicalKey = name.substring(0, name.length() - ext.length());
                if (!isCompleteAudioCacheFile(file)) {
                    if (!isAudioCacheCanonicalActive(canonicalKey)) deleteAudioCacheArtifact(dir, canonicalKey);
                    continue;
                }
                audioFiles.add(file);
                total += file.length();
            }
            if (total <= MAX_AUDIO_CACHE_BYTES) return;
            audioFiles.sort((a, b) -> Long.compare(a.lastModified(), b.lastModified()));
            for (File file : audioFiles) {
                String name = file.getName();
                String ext = audioCacheExtForFileName(name);
                if (ext.isEmpty()) continue;
                String canonicalKey = name.substring(0, name.length() - ext.length());
                if (isAudioCacheCanonicalActive(canonicalKey)) continue;
                long len = file.length();
                deleteAudioCacheArtifact(dir, canonicalKey);
                total -= len;
                if (total <= (MAX_AUDIO_CACHE_BYTES * 80L) / 100L) break;
            }
        }
    }

    private static boolean writeAudioCacheTextAtomically(File target, String text) {
        if (target == null || target.getParentFile() == null) return false;
        File tmp = new File(target.getParentFile(), target.getName() + "." + System.nanoTime() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
            out.flush();
            if (target.exists()) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
            return tmp.renameTo(target);
        } catch (Exception ignored) {
            return false;
        } finally {
            if (tmp.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
    }

    private static void writeAudioCacheMetadata(File dir, String canonicalKey, Set<String> keys,
                                                String videoId, String title, String artist, String isrc,
                                                long expectedDurationMs) {
        try {
            JSONObject metadata = new JSONObject();
            metadata.put("version", 1);
            metadata.put("canonicalKey", canonicalKey);
            metadata.put("videoId", videoId != null ? videoId.trim() : "");
            metadata.put("queryKey", queryCacheKey(title, artist));
            metadata.put("isrc", isrc != null ? isrc.trim() : "");
            metadata.put("title", title != null ? title : "");
            metadata.put("artist", artist != null ? artist : "");
            metadata.put("expectedDurationMs", Math.max(0L, expectedDurationMs));
            writeAudioCacheTextAtomically(new File(dir, canonicalKey + ".meta"), metadata.toString());
            for (String key : keys) {
                if (key != null && !key.isEmpty() && !key.equals(canonicalKey)) {
                    writeAudioCacheTextAtomically(new File(dir, key + ".alias"), canonicalKey);
                }
            }
        } catch (Exception ignored) {}
    }

    private static AudioCacheDownload claimAudioCacheDownload(String canonicalKey, Set<String> keys) {
        synchronized (AUDIO_CACHE_LOCK) {
            for (String key : keys) {
                if (activeAudioCacheDownloads.containsKey(key)) return null;
            }
            AudioCacheDownload state = new AudioCacheDownload(canonicalKey, keys);
            for (String key : state.keys) activeAudioCacheDownloads.put(key, state);
            return state;
        }
    }

    private static void releaseAudioCacheDownload(AudioCacheDownload state) {
        if (state == null) return;
        synchronized (AUDIO_CACHE_LOCK) {
            for (String key : state.keys) {
                if (activeAudioCacheDownloads.get(key) == state) activeAudioCacheDownloads.remove(key);
            }
        }
    }

    private static void cancelAudioCacheDownload(String videoId, String title, String artist, String isrc) {
        cancelAudioCacheDownload(videoId, title, artist, isrc, sharedPrefQuality);
    }

    private static void cancelAudioCacheDownload(String videoId, String title, String artist, String isrc, String qualityTier) {
        Set<AudioCacheDownload> states = new java.util.HashSet<>();
        synchronized (AUDIO_CACHE_LOCK) {
            for (String key : audioCacheKeys(videoId, title, artist, isrc, qualityTier)) {
                AudioCacheDownload state = activeAudioCacheDownloads.get(key);
                if (state != null) {
                    states.add(state);
                }
            }
        }
        for (AudioCacheDownload state : states) {
            HttpURLConnection con;
            synchronized (state) {
                state.cancelled = true;
                con = state.connection;
            }
            if (con != null) {
                try { con.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private static void cacheStreamToDiskAsync(final Context ctx, final String streamUrl, final String userAgent,
                                               final String videoId, final String title, final String artist,
                                               final String isrc, final long expectedDurationMs) {
        cacheStreamToDiskAsync(ctx, streamUrl, userAgent, videoId, title, artist, isrc, sharedPrefQuality, expectedDurationMs);
    }

    private static void cacheStreamToDiskAsync(final Context ctx, final String streamUrl, final String userAgent,
                                               final String videoId, final String title, final String artist,
                                               final String isrc, final String qualityTier, final long expectedDurationMs) {
        if (ctx == null || streamUrl == null || streamUrl.isEmpty()) return;
        final String tier = normalizeQualityTierStatic(qualityTier);
        String decodedCacheUrl = streamUrl;
        try {
            decodedCacheUrl = java.net.URLDecoder.decode(streamUrl, "UTF-8");
        } catch (Exception ignored) {}
        String lowCacheUrl = decodedCacheUrl.toLowerCase(java.util.Locale.ROOT);
        boolean isPlaylistRadio = lowCacheUrl.contains("/radio/") || lowCacheUrl.contains(":8000/") || lowCacheUrl.contains(":8080/")
                || lowCacheUrl.contains(".pls")
                || ((lowCacheUrl.endsWith(".m3u") || lowCacheUrl.contains(".m3u?")) && !lowCacheUrl.contains(".m3u8"));
        if (isPlaylistRadio) {
            return;
        }
        if (getCachedAudioFile(ctx, videoId, title, artist, isrc, tier) != null) return;
        final String canonicalKey = canonicalAudioCacheKey(videoId, title, artist, isrc, tier);
        final Set<String> cacheKeys = audioCacheKeys(videoId, title, artist, isrc, tier);
        if (canonicalKey.isEmpty() || cacheKeys.isEmpty()) return;
        final AudioCacheDownload state = claimAudioCacheDownload(canonicalKey, cacheKeys);
        if (state == null) return;

        sharedResolvePool.execute(() -> {
            File tmpFile = null;
            HttpURLConnection con = null;
            try {
                if (state.cancelled) return;
                File dir = getAudioCacheDir(ctx);
                if (dir == null) return;
                File existingTarget = audioCacheFile(dir, canonicalKey);
                if (isCompleteAudioCacheFile(existingTarget)) return;
                if (existingTarget != null && existingTarget.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    existingTarget.delete();
                }
                String downloadUrl = streamUrl;
                String downloadUa = userAgent != null && !userAgent.isEmpty() ? userAgent : DEFAULT_UA;
                boolean needsProgressiveSibling = MuchiNativeExtractor.isSabrUri(streamUrl)
                        || lowCacheUrl.contains(".m3u8")
                        || lowCacheUrl.contains("/manifest/hls_playlist");
                if (needsProgressiveSibling) {
                    ResolvedStream prog = resolveYoutubeStreamInternal(videoId, "", title, artist, expectedDurationMs, null, isrc, tier, sharedResolvePool, true);
                    if (prog == null || prog.url == null || prog.url.isEmpty()
                            || MuchiNativeExtractor.isSabrUri(prog.url)
                            || prog.url.toLowerCase(java.util.Locale.ROOT).contains(".m3u8")) {
                        return;
                    }
                    downloadUrl = prog.url;
                    downloadUa = (prog.userAgent != null && !prog.userAgent.isEmpty()) ? prog.userAgent : userAgentForStreamUrl(prog.url);
                }
                if (downloadUrl.isEmpty()) return;

                boolean downloaded = false;
                for (int attempt = 0; attempt < 2 && !downloaded && !state.cancelled; attempt++) {
                    if (attempt == 1) {
                        ResolvedStream alt = resolveYoutubeStreamInternal(videoId, "", title, artist, expectedDurationMs, null, isrc, tier, sharedResolvePool, true);
                        if (alt == null || alt.url == null || alt.url.isEmpty()
                                || alt.url.equals(downloadUrl)
                                || MuchiNativeExtractor.isSabrUri(alt.url)
                                || alt.url.toLowerCase(java.util.Locale.ROOT).contains(".m3u8")) {
                            break;
                        }
                        downloadUrl = alt.url;
                        downloadUa = (alt.userAgent != null && !alt.userAgent.isEmpty()) ? alt.userAgent : userAgentForStreamUrl(alt.url);
                    }

                    long urlClen = 0L;
                    try {
                        java.util.regex.Matcher mClen = java.util.regex.Pattern.compile("(?:[?&]|%26)clen(?:=|%3D)([0-9]+)").matcher(downloadUrl);
                        if (mClen.find()) urlClen = Long.parseLong(mClen.group(1));
                    } catch (Exception ignored) {}
                    if (tmpFile != null && tmpFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        tmpFile.delete();
                    }
                    tmpFile = new File(dir, canonicalKey + "." + System.currentTimeMillis() + ".tmp");
                    if (con != null) con.disconnect();
                    con = (HttpURLConnection) new URL(downloadUrl).openConnection();
                    state.connection = con;
                    if (state.cancelled) {
                        con.disconnect();
                        return;
                    }
                    con.setConnectTimeout(10000);
                    con.setReadTimeout(25000);
                    con.setInstanceFollowRedirects(true);
                    con.setRequestProperty("User-Agent", downloadUa);
                    Map<String, String> extraHeaders = MuchiNativeExtractor.getHeadersForUrl(downloadUrl);
                    if (extraHeaders != null && !extraHeaders.isEmpty()) {
                        for (Map.Entry<String, String> he : extraHeaders.entrySet()) {
                            if (he.getKey() != null && he.getValue() != null) {
                                con.setRequestProperty(he.getKey(), he.getValue());
                            }
                        }
                    }
                    if (downloadUrl.contains("googlevideo.com")
                            && !downloadUrl.contains("c=ANDROID")
                            && !downloadUrl.contains("c=IOS")) {
                        con.setRequestProperty("Origin", "https://www.youtube.com");
                        con.setRequestProperty("Referer", "https://www.youtube.com/");
                    }
                    int code = con.getResponseCode();
                    if (code >= 200 && code < 300 && !state.cancelled) {
                        long headerLen = con.getContentLengthLong();
                        long expectedBytes = headerLen > 0 ? headerLen : urlClen;
                        String respCt = con.getContentType();
                        long maxBytes = 120L * 1024L * 1024L;
                        long written = 0L;
                        try (InputStream in = con.getInputStream();
                             FileOutputStream fos = new FileOutputStream(tmpFile)) {
                            byte[] buf = new byte[32768];
                            int n;
                            while (!state.cancelled && (n = in.read(buf)) > 0) {
                                fos.write(buf, 0, n);
                                written += n;
                                if (written > maxBytes) break;
                            }
                            fos.flush();
                        }
                        String cacheExt = audioCacheExtForMimeOrUrl(respCt, downloadUrl);
                        boolean isLosslessCache = ".flac".equals(cacheExt) || ".wav".equals(cacheExt);
                        File targetFile = audioCacheFileForExt(dir, canonicalKey, cacheExt);
                        boolean completeEnough = !state.cancelled
                                && written >= MIN_UNCAPPED_AUDIO_CACHE_BYTES
                                && (isLosslessCache ? written < 120L * 1024L * 1024L : written < 45L * 1024L * 1024L)
                                && written != 983040L
                                && (expectedBytes <= 0L || written >= (expectedBytes * 98L) / 100L);
                        if (completeEnough && targetFile != null) {
                            boolean published = false;
                            synchronized (state) {
                                if (!state.cancelled && !isCompleteAudioCacheFile(targetFile)) {
                                    if (targetFile.exists()) {
                                        //noinspection ResultOfMethodCallIgnored
                                        targetFile.delete();
                                    }
                                    if (tmpFile.renameTo(targetFile)) {
                                        tmpFile = null;
                                        published = true;
                                        downloaded = true;
                                    }
                                }
                            }
                            if (published) {
                                writeAudioCacheMetadata(dir, canonicalKey, cacheKeys, videoId, title, artist, isrc, expectedDurationMs);
                                pruneAudioCacheDir(dir);
                            }
                        }
                    }
                    state.connection = null;
                    if (con != null) {
                        con.disconnect();
                        con = null;
                    }
                }
            } catch (Exception ignored) {
            } finally {
                state.connection = null;
                if (con != null) con.disconnect();
                if (tmpFile != null && tmpFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpFile.delete();
                }
                releaseAudioCacheDownload(state);
            }
        });
    }

    private static class CachedStream {
        final ResolvedStream stream;
        final long expiresAt;
        CachedStream(ResolvedStream stream, long expiresAt) {
            this.stream = stream;
            this.expiresAt = expiresAt;
        }
    }

    private static final long ISRC_LOSSLESS_TTL_MS = 25L * 60L * 1000L;
    private static final Map<String, CachedStream> isrcLosslessCache = new ConcurrentHashMap<>();

    private static String normalizeIsrcKeyStatic(String raw) {
        if (raw == null) return "";
        String norm = raw.replaceAll("[^A-Za-z0-9]", "").toUpperCase(java.util.Locale.ROOT);
        return norm.length() >= 10 ? norm : "";
    }

    private static ResolvedStream getCachedLosslessByIsrc(String isrc) {
        String key = normalizeIsrcKeyStatic(isrc);
        if (key.isEmpty()) return null;
        CachedStream cs = isrcLosslessCache.get(key);
        if (cs == null) return null;
        if (cs.expiresAt <= System.currentTimeMillis()) {
            isrcLosslessCache.remove(key);
            return null;
        }
        return cs.stream;
    }

    private static void putCachedLosslessByIsrc(String isrc, ResolvedStream rs) {
        String key = normalizeIsrcKeyStatic(isrc);
        if (key.isEmpty() || rs == null || rs.url == null || rs.url.isEmpty()) return;
        if (isrcLosslessCache.size() >= 500) {
            isrcLosslessCache.clear();
        }
        isrcLosslessCache.put(key, new CachedStream(rs, System.currentTimeMillis() + ISRC_LOSSLESS_TTL_MS));
    }

    public static void invalidateResolvedCache(String videoId) {
        if (videoId != null && !videoId.trim().isEmpty()) {
            String base = videoId.trim();
            resolvedCache.remove(base);
            for (String tier : new String[]{"lossless", "high_m4a", "standard", "data_saver", "auto"}) {
                resolvedCache.remove(base + ":" + tier);
            }
        }
    }

    public static void invalidateResolvedCacheForTrack(String videoId, String title, String artist, String failedUrl) {
        invalidateResolvedCache(videoId);
        String qKey = queryCacheKey(title, artist);
        if (!qKey.isEmpty()) {
            resolvedCache.remove(qKey);
            for (String tier : new String[]{"lossless", "high_m4a", "standard", "data_saver", "auto"}) {
                resolvedCache.remove(qKey + ":" + tier);
            }
        }
        if (failedUrl != null && !failedUrl.isEmpty()) {
            for (Map.Entry<String, CachedStream> entry : resolvedCache.entrySet()) {
                CachedStream cs = entry.getValue();
                if (cs != null && cs.stream != null && failedUrl.equals(cs.stream.url)) {
                    resolvedCache.remove(entry.getKey());
                }
            }
            for (Map.Entry<String, CachedStream> entry : isrcLosslessCache.entrySet()) {
                CachedStream cs = entry.getValue();
                if (cs != null && cs.stream != null && failedUrl.equals(cs.stream.url)) {
                    isrcLosslessCache.remove(entry.getKey());
                }
            }
        }
    }

    private static String cacheKeyWithQuality(String baseKey, String qualityTier) {
        if (baseKey == null || baseKey.trim().isEmpty()) return "";
        String tier = normalizeQualityTierStatic(qualityTier);
        return ("auto".equals(tier) || tier.isEmpty()) ? baseKey.trim() : (baseKey.trim() + ":" + tier);
    }

    private static ResolvedStream getCachedStream(String videoId) {
        return getCachedStream(videoId, "auto");
    }

    private static ResolvedStream getCachedStream(String videoId, String qualityTier) {
        String key = cacheKeyWithQuality(videoId, qualityTier);
        if (key.isEmpty()) return null;
        CachedStream cs = resolvedCache.get(key);
        if (cs == null) return null;
        if (cs.expiresAt <= System.currentTimeMillis() || (cs.stream != null && isStreamUrlNearExpiry(cs.stream.url))) {
            resolvedCache.remove(key);
            return null;
        }
        return cs.stream;
    }

    private static void putCachedStream(String videoId, ResolvedStream rs) {
        putCachedStream(videoId, "auto", rs);
    }

    private static void putCachedStream(String videoId, String qualityTier, ResolvedStream rs) {
        String key = cacheKeyWithQuality(videoId, qualityTier);
        if (key.isEmpty() || rs == null || rs.url == null || rs.url.isEmpty()) return;
        if (resolvedCache.size() > 250) {
            resolvedCache.clear();
        }
        resolvedCache.put(key, new CachedStream(rs, System.currentTimeMillis() + RESOLVED_CACHE_TTL_MS));
    }

    private static String queryCacheKey(String title, String artist) {
        if (title == null || title.trim().isEmpty()) return "";
        String t = title.trim().toLowerCase();
        String a = artist != null ? artist.trim().toLowerCase() : "";
        return "q:" + t + "|" + a;
    }

    public static void preloadStream(String primaryVid, String candidatesCsv, String title, String artist) {
        preloadStream(primaryVid, candidatesCsv, title, artist, "", "auto");
    }

    public static void preloadStream(String primaryVid, String candidatesCsv, String title, String artist, String isrc) {
        preloadStream(primaryVid, candidatesCsv, title, artist, isrc, "auto");
    }

    public static void preloadStream(String primaryVid, String candidatesCsv, String title, String artist, String isrc, String qualityTier) {
        if ((primaryVid == null || primaryVid.trim().isEmpty()) && (title == null || title.trim().isEmpty())) return;
        final String tier = normalizeQualityTierStatic(qualityTier);
        ResolvedStream existing = (primaryVid != null && !primaryVid.trim().isEmpty()) ? getCachedStream(primaryVid, tier) : null;
        String qKey = queryCacheKey(title, artist);
        if (existing == null && !qKey.isEmpty()) existing = getCachedStream(qKey, tier);
        if (existing != null) {
            prefetchHeadBytesAsync(existing.url, existing.userAgent);
            MuchiAudioService svc = activeServiceInstance;
            if (svc != null) svc.ticker.post(svc::syncExoPlayerNextMediaItem);
            return;
        }
        sharedResolvePool.execute(() -> {
            try {
                ResolvedStream rs = resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, 0L, null, isrc, tier, sharedResolvePool);
                if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                    prefetchHeadBytesAsync(rs.url, rs.userAgent);
                    MuchiAudioService svc = activeServiceInstance;
                    if (svc != null) svc.ticker.post(svc::syncExoPlayerNextMediaItem);
                }
            } catch (Exception ignored) {}
        });
    }

    public static class ResolvedStream {
        public final String url;
        public final String userAgent;
        public final long durationMs;
        public final String mimeType;
        public final String videoId;
        public final boolean lossless;
        public ResolvedStream(String url, String userAgent, long durationMs) {
            this(url, userAgent, durationMs, "audio/mp4", "", false);
        }
        public ResolvedStream(String url, String userAgent, long durationMs, String mimeType) {
            this(url, userAgent, durationMs, mimeType, "", false);
        }
        public ResolvedStream(String url, String userAgent, long durationMs, String mimeType, String videoId) {
            this(url, userAgent, durationMs, mimeType, videoId, isLosslessStreamUrlStatic(url) || (mimeType != null && mimeType.toLowerCase(java.util.Locale.ROOT).contains("flac")));
        }
        public ResolvedStream(String url, String userAgent, long durationMs, String mimeType, String videoId, boolean lossless) {
            this.url = url;
            this.userAgent = userAgent;
            this.durationMs = durationMs;
            this.mimeType = mimeType != null && !mimeType.isEmpty() ? mimeType : "audio/mp4";
            this.videoId = videoId != null ? videoId : "";
            this.lossless = lossless;
        }
    }

    private static boolean isDurationAcceptableStatic(long gotDurationMs, long expectedDurationMs) {
        if (gotDurationMs > 0L && gotDurationMs < 45000L) {
            return false; // Always reject <45s YouTube Shorts, teasers, and 30s previews
        }
        if (expectedDurationMs >= 65000L && gotDurationMs > 0L) {
            long minAllowed = (expectedDurationMs * 60L) / 100L;
            long maxAllowed = (expectedDurationMs * 165L) / 100L + 45000L;
            if (gotDurationMs < minAllowed || gotDurationMs > maxAllowed) {
                return false;
            }
        }
        return true;
    }

    private static boolean isVideoTitleAcceptableStatic(String gotTitle, String expectedTitle) {
        return isVideoMetadataAcceptableStatic(gotTitle, "", "", expectedTitle, "");
    }

    private static boolean isVideoMetadataAcceptableStatic(String gotTitle, String gotAuthor, String gotShortDesc,
                                                           String expectedTitle, String expectedArtist) {
        return MuchiNativeExtractor.isMetadataAcceptable(gotTitle, gotAuthor, gotShortDesc, expectedTitle, expectedArtist);
    }

    public static ResolvedStream resolveStreamForDownload(String primaryVid, String candidatesCsv, String title, String artist) {
        return resolveYoutubeStreamInternal(primaryVid, candidatesCsv, title, artist, 0L, null, "", sharedPrefQuality, sharedResolvePool, true);
    }

    private static ResolvedStream resolveYoutubeStreamStatic(String primaryVid, String candidatesCsv, String title, String artist, ExecutorService pool) {
        return resolveYoutubeStreamInternal(primaryVid, candidatesCsv, title, artist, 0L, null, "", sharedPrefQuality, pool, false);
    }

    public static ResolvedStream resolveStreamForDownload(String primaryVid, String candidatesCsv, String title, String artist, String isrc) {
        return resolveYoutubeStreamInternal(primaryVid, candidatesCsv, title, artist, 0L, null, isrc, "auto", sharedResolvePool, true);
    }

    public static ResolvedStream resolveStreamForDownload(String primaryVid, String candidatesCsv, String title, String artist, String isrc, String qualityTier) {
        return resolveYoutubeStreamInternal(primaryVid, candidatesCsv, title, artist, 0L, null, isrc, qualityTier, sharedResolvePool, true);
    }

    private ResolvedStream resolveYoutubeStreamOnDevice(String primaryVid, String candidatesCsv, String title, String artist, String isrc) {
        return resolveYoutubeStreamInternal(primaryVid, candidatesCsv, title, artist, currentDurationMs, failedVideoIds, isrc, prefQuality, sharedResolvePool, false);
    }

    private ResolvedStream resolveYoutubeStreamOnDevice(String primaryVid, String candidatesCsv, String title, String artist, String isrc, String qualityTier) {
        return resolveYoutubeStreamInternal(primaryVid, candidatesCsv, title, artist, currentDurationMs, failedVideoIds, isrc, qualityTier, sharedResolvePool, false);
    }

    private static final long LOSSLESS_HOST_COOLDOWN_MS = 5L * 60L * 1000L;
    private static final Map<String, Long> LOSSLESS_HOST_COOLDOWN_UNTIL = new ConcurrentHashMap<>();

    private static boolean isLosslessHostOnCooldown(String baseUrl) {
        Long until = LOSSLESS_HOST_COOLDOWN_UNTIL.get(baseUrl);
        if (until == null) return false;
        if (until <= System.currentTimeMillis()) {
            LOSSLESS_HOST_COOLDOWN_UNTIL.remove(baseUrl);
            return false;
        }
        return true;
    }

    private static void markLosslessHostCooldown(String baseUrl) {
        if (baseUrl != null && !baseUrl.isEmpty()) {
            LOSSLESS_HOST_COOLDOWN_UNTIL.put(baseUrl, System.currentTimeMillis() + LOSSLESS_HOST_COOLDOWN_MS);
        }
    }

    private static String normalizeUnicodeForMatch(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        return java.text.Normalizer.normalize(raw, java.text.Normalizer.Form.NFKC)
                .toLowerCase(java.util.Locale.ROOT)
                .replaceAll("[^\\p{L}\\p{N}\\s]", " ")
                .replaceAll("\\s+", " ")
                .trim();
    }

    private static boolean losslessCandidateMatchesStatic(String candTitle, String candArtist, String candIsrc, long candDurSec,
                                                        String wantIsrc, String wantTitle, String wantArtist, long wantDurSec, boolean allowRemix) {
        if (candDurSec > 0 && candDurSec < 45) return false;
        if (wantDurSec > 45 && candDurSec > 0 && Math.abs(candDurSec - wantDurSec) > 6) return false;
        String normCandIsrc = candIsrc != null ? candIsrc.replaceAll("[^A-Za-z0-9]", "").toUpperCase(java.util.Locale.ROOT) : "";
        if (!wantIsrc.isEmpty() && !normCandIsrc.isEmpty()) {
            return wantIsrc.equals(normCandIsrc);
        }
        String gotT = normalizeUnicodeForMatch(candTitle);
        String gotA = normalizeUnicodeForMatch(candArtist);
        if (gotT.isEmpty()) return false;
        if (!allowRemix && gotT.matches(".*\\b(remix|bootleg|mashup|karaoke|instrumental|sped up|slowed|8d|nightcore)\\b.*")) {
            return false;
        }
        String wt = normalizeUnicodeForMatch(wantTitle.replaceAll("\\([^)]*\\)|\\[[^\\]]*\\]", " "));
        String wa = normalizeUnicodeForMatch(wantArtist.split("[,&/]")[0]);
        boolean titleOk = wt.isEmpty() || gotT.equals(wt) || gotT.contains(wt) || wt.contains(gotT);
        boolean artistOk = wa.isEmpty() || gotA.isEmpty() || gotA.contains(wa) || wa.contains(gotA);
        return titleOk && artistOk;
    }

    private static ResolvedStream probeLosslessStatic(String isrc, String title, String artist, long expectedDurationMs) {
        final String wantIsrc = normalizeIsrcKeyStatic(isrc);
        if (!wantIsrc.isEmpty()) {
            ResolvedStream cachedIsrcHit = getCachedLosslessByIsrc(wantIsrc);
            if (cachedIsrcHit != null && cachedIsrcHit.url != null && !cachedIsrcHit.url.isEmpty()) {
                return cachedIsrcHit;
            }
        }
        final String wantTitle = title != null ? title.trim() : "";
        final String wantArtist = artist != null ? artist.trim() : "";
        if (wantIsrc.isEmpty() && wantTitle.isEmpty()) return null;
        final String query = !wantIsrc.isEmpty() ? wantIsrc : (wantTitle + " " + wantArtist).trim();
        final long wantDurSec = expectedDurationMs > 0 ? Math.round(expectedDurationMs / 1000.0) : 0L;
        final boolean allowRemix = (wantTitle + " " + wantArtist).toLowerCase(java.util.Locale.ROOT)
                .matches(".*\\b(remix|bootleg|mashup|karaoke|instrumental|sped\\s*up|slowed|8d|nightcore)\\b.*");

        String[] hifiMirrors = new String[] {
                "https://tidal.kinoplus.online",
                "https://triton.squid.wtf",
                "https://hifi-one.spotisaver.net",
                "https://hifi-two.spotisaver.net"
        };
        String[] dabMirrors = new String[] {
                "https://dabmusic.xyz",
                "https://dab.yeet.su"
        };

        final java.util.concurrent.atomic.AtomicBoolean raceAborted = new java.util.concurrent.atomic.AtomicBoolean(false);
        final List<HttpURLConnection> activeConns = java.util.Collections.synchronizedList(new ArrayList<>());
        java.util.concurrent.CompletionService<ResolvedStream> race =
                new java.util.concurrent.ExecutorCompletionService<>(sharedResolvePool);
        List<java.util.concurrent.Future<ResolvedStream>> futures = new ArrayList<>();

        for (final String base : hifiMirrors) {
            if (isLosslessHostOnCooldown(base)) continue;
            futures.add(race.submit(() -> {
                if (raceAborted.get()) return null;
                HttpURLConnection sCon = null;
                try {
                    String sUrl = base + "/search/?s=" + java.net.URLEncoder.encode(query, "UTF-8");
                    sCon = (HttpURLConnection) new URL(sUrl).openConnection();
                    activeConns.add(sCon);
                    sCon.setConnectTimeout(1500);
                    sCon.setReadTimeout(1800);
                    sCon.setRequestProperty("User-Agent", DEFAULT_UA);
                    if (raceAborted.get()) return null;
                    int sCode = sCon.getResponseCode();
                    if (sCode >= 400) {
                        markLosslessHostCooldown(base);
                        return null;
                    }
                    if (sCode != 200) return null;
                    JSONObject sJson = new JSONObject(readStreamString(sCon.getInputStream()));
                    JSONObject dataObj = sJson.optJSONObject("data");
                    JSONArray items = dataObj != null ? dataObj.optJSONArray("items") : sJson.optJSONArray("items");
                    if (items == null) items = sJson.optJSONArray("tracks");
                    if (items == null) return null;
                    String matchId = "";
                    long matchDurSec = 0L;
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject it = items.optJSONObject(i);
                        if (it == null) continue;
                        String idStr = it.optString("id", "").trim();
                        if (idStr.isEmpty()) continue;
                        String itTitle = it.optString("title", it.optString("name", ""));
                        String itArtist = it.optString("artistName", "");
                        if (itArtist.isEmpty() && it.optJSONObject("artist") != null) {
                            itArtist = it.optJSONObject("artist").optString("name", "");
                        }
                        if (itArtist.isEmpty() && it.optJSONArray("artists") != null && it.optJSONArray("artists").length() > 0) {
                            JSONObject a0 = it.optJSONArray("artists").optJSONObject(0);
                            if (a0 != null) itArtist = a0.optString("name", "");
                        }
                        long dSec = it.optLong("duration", 0L);
                        String cIsrc = it.optString("isrc", "");
                        if (losslessCandidateMatchesStatic(itTitle, itArtist, cIsrc, dSec, wantIsrc, wantTitle, wantArtist, wantDurSec, allowRemix)) {
                            matchId = idStr;
                            matchDurSec = dSec;
                            break;
                        }
                    }
                    if (matchId.isEmpty() || raceAborted.get()) return null;
                    final String fMatchId = matchId;
                    final long fMatchDurSec = matchDurSec;
                    java.util.concurrent.CompletionService<ResolvedStream> qRace =
                            new java.util.concurrent.ExecutorCompletionService<>(sharedResolvePool);
                    List<java.util.concurrent.Future<ResolvedStream>> qFutures = new ArrayList<>(2);
                    for (final String qParam : new String[] { "HI_RES_LOSSLESS", "LOSSLESS" }) {
                        qFutures.add(qRace.submit(() -> {
                            if (raceAborted.get()) return null;
                            HttpURLConnection tCon = null;
                            try {
                                tCon = (HttpURLConnection) new URL(base + "/track/?id=" + java.net.URLEncoder.encode(fMatchId, "UTF-8") + "&quality=" + qParam).openConnection();
                                activeConns.add(tCon);
                                tCon.setConnectTimeout(1500);
                                tCon.setReadTimeout(1800);
                                tCon.setRequestProperty("User-Agent", DEFAULT_UA);
                                if (raceAborted.get()) return null;
                                int tCode = tCon.getResponseCode();
                                if (tCode >= 400) {
                                    markLosslessHostCooldown(base);
                                    return null;
                                }
                                if (tCode != 200) return null;
                                JSONObject tJson = new JSONObject(readStreamString(tCon.getInputStream()));
                                JSONObject body = tJson.optJSONObject("data") != null ? tJson.optJSONObject("data") : tJson;
                                String direct = body.optString("OriginalTrackUrl", body.optString("url", body.optString("streamUrl", ""))).trim();
                                String mimeType = body.optString("mimeType", "audio/flac").trim();
                                if (direct.isEmpty() && !body.optString("manifest", "").isEmpty()) {
                                    byte[] decBytes = android.util.Base64.decode(body.optString("manifest", ""), android.util.Base64.DEFAULT);
                                    JSONObject mObj = new JSONObject(new String(decBytes, StandardCharsets.UTF_8));
                                    JSONArray urlsArr = mObj.optJSONArray("urls");
                                    if (urlsArr != null && urlsArr.length() > 0) direct = urlsArr.optString(0, "").trim();
                                    String mMime = mObj.optString("mimeType", "");
                                    if (!mMime.isEmpty()) mimeType = mMime;
                                }
                                if (direct.startsWith("https://") && !direct.toLowerCase(java.util.Locale.ROOT).contains(".mpd")) {
                                    long durMs = (fMatchDurSec > 0 ? fMatchDurSec : wantDurSec) * 1000L;
                                    return new ResolvedStream(direct, DEFAULT_UA, durMs, mimeType.isEmpty() ? "audio/flac" : mimeType, "", true);
                                }
                            } catch (Exception ignored) {
                            } finally {
                                if (tCon != null) {
                                    activeConns.remove(tCon);
                                    tCon.disconnect();
                                }
                            }
                            return null;
                        }));
                    }
                    try {
                        for (int qi = 0; qi < qFutures.size(); qi++) {
                            if (raceAborted.get()) break;
                            java.util.concurrent.Future<ResolvedStream> qDone = qRace.poll(1850L, java.util.concurrent.TimeUnit.MILLISECONDS);
                            if (qDone == null) break;
                            try {
                                ResolvedStream qRs = qDone.get();
                                if (qRs != null && qRs.url != null && !qRs.url.isEmpty()) return qRs;
                            } catch (Exception ignored) {}
                        }
                    } finally {
                        for (java.util.concurrent.Future<ResolvedStream> qf : qFutures) qf.cancel(true);
                    }
                } catch (Exception e) {
                    if (!raceAborted.get()) markLosslessHostCooldown(base);
                } finally {
                    if (sCon != null) {
                        activeConns.remove(sCon);
                        sCon.disconnect();
                    }
                }
                return null;
            }));
        }

        for (final String base : dabMirrors) {
            if (isLosslessHostOnCooldown(base)) continue;
            futures.add(race.submit(() -> {
                if (raceAborted.get()) return null;
                HttpURLConnection sCon = null;
                HttpURLConnection tCon = null;
                try {
                    String sUrl = base + "/api/search?q=" + java.net.URLEncoder.encode(query, "UTF-8") + "&type=track";
                    sCon = (HttpURLConnection) new URL(sUrl).openConnection();
                    activeConns.add(sCon);
                    sCon.setConnectTimeout(1500);
                    sCon.setReadTimeout(1800);
                    sCon.setRequestProperty("User-Agent", DEFAULT_UA);
                    if (raceAborted.get()) return null;
                    int sCode = sCon.getResponseCode();
                    if (sCode >= 400) {
                        markLosslessHostCooldown(base);
                        return null;
                    }
                    if (sCode != 200) return null;
                    JSONObject sJson = new JSONObject(readStreamString(sCon.getInputStream()));
                    JSONArray items = sJson.optJSONArray("tracks");
                    if (items == null) items = sJson.optJSONArray("data");
                    if (items == null) items = sJson.optJSONArray("items");
                    if (items == null) return null;
                    String matchId = "";
                    long matchDurSec = 0L;
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject it = items.optJSONObject(i);
                        if (it == null) continue;
                        String idStr = it.optString("id", it.optString("trackId", "")).trim();
                        if (idStr.isEmpty()) continue;
                        String itTitle = it.optString("title", it.optString("name", ""));
                        String itArtist = it.optString("artist", it.optString("artistName", ""));
                        long dSec = it.optLong("duration", 0L);
                        String cIsrc = it.optString("isrc", "");
                        if (losslessCandidateMatchesStatic(itTitle, itArtist, cIsrc, dSec, wantIsrc, wantTitle, wantArtist, wantDurSec, allowRemix)) {
                            matchId = idStr;
                            matchDurSec = dSec;
                            break;
                        }
                    }
                    if (matchId.isEmpty() || raceAborted.get()) return null;
                    tCon = (HttpURLConnection) new URL(base + "/api/stream?trackId=" + java.net.URLEncoder.encode(matchId, "UTF-8")).openConnection();
                    activeConns.add(tCon);
                    tCon.setConnectTimeout(1500);
                    tCon.setReadTimeout(1800);
                    tCon.setRequestProperty("User-Agent", DEFAULT_UA);
                    if (raceAborted.get()) return null;
                    int tCode = tCon.getResponseCode();
                    if (tCode >= 400) {
                        markLosslessHostCooldown(base);
                        return null;
                    }
                    if (tCode != 200) return null;
                    JSONObject stJson = new JSONObject(readStreamString(tCon.getInputStream()));
                    String direct = stJson.optString("url", stJson.optString("streamUrl", "")).trim();
                    if (direct.startsWith("https://")) {
                        long durMs = (matchDurSec > 0 ? matchDurSec : wantDurSec) * 1000L;
                        return new ResolvedStream(direct, DEFAULT_UA, durMs, "audio/flac", "", true);
                    }
                } catch (Exception e) {
                    if (!raceAborted.get()) markLosslessHostCooldown(base);
                } finally {
                    if (sCon != null) {
                        activeConns.remove(sCon);
                        sCon.disconnect();
                    }
                    if (tCon != null) {
                        activeConns.remove(tCon);
                        tCon.disconnect();
                    }
                }
                return null;
            }));
        }

        if (futures.isEmpty()) return null;
        long deadline = System.currentTimeMillis() + 2000L;
        try {
            for (int i = 0; i < futures.size(); i++) {
                long rem = Math.max(40L, deadline - System.currentTimeMillis());
                java.util.concurrent.Future<ResolvedStream> done = race.poll(rem, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (done == null) break;
                try {
                    ResolvedStream rs = done.get();
                    if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                        if (!wantIsrc.isEmpty()) putCachedLosslessByIsrc(wantIsrc, rs);
                        return rs;
                    }
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {
        } finally {
            raceAborted.set(true);
            for (java.util.concurrent.Future<ResolvedStream> f : futures) {
                f.cancel(true);
            }
            synchronized (activeConns) {
                for (HttpURLConnection c : activeConns) {
                    try { c.disconnect(); } catch (Exception ignored) {}
                }
                activeConns.clear();
            }
        }
        return null;
    }

    private static ResolvedStream fromNativeExtract(MuchiNativeExtractor.NativeExtractResult nr, String fallbackVid) {
        if (nr == null || nr.url == null || nr.url.isEmpty()) return null;
        String ua = (nr.userAgent != null && !nr.userAgent.isEmpty()) ? nr.userAgent : DEFAULT_UA;
        String vid = (nr.videoId != null && !nr.videoId.isEmpty()) ? nr.videoId : (fallbackVid != null ? fallbackVid : "");
        return new ResolvedStream(nr.url, ua, nr.durationMs, nr.mimeType, vid, false);
    }

    private static ResolvedStream resolveYoutubeStreamStatic(String primaryVid, String candidatesCsv, String title, String artist,
                                                             long expectedDurationMs, Set<String> excludedVids, String isrc, String qualityTier, ExecutorService pool) {
        return resolveYoutubeStreamInternal(primaryVid, candidatesCsv, title, artist, expectedDurationMs, excludedVids, isrc, qualityTier, pool, false);
    }

    private static ResolvedStream resolveYoutubeStreamInternal(String primaryVid, String candidatesCsv, String title, String artist,
                                                               long expectedDurationMs, Set<String> excludedVids, String isrc, String qualityTier,
                                                               ExecutorService pool, boolean allowProgressiveOnly) {
        final String tier = normalizeQualityTierStatic(qualityTier);
        String qKey = queryCacheKey(title, artist);
        boolean hasExclusions = excludedVids != null && !excludedVids.isEmpty();
        if (primaryVid != null && !primaryVid.trim().isEmpty() && (!hasExclusions || !excludedVids.contains(primaryVid.trim()))) {
            ResolvedStream cachedHit = getCachedStream(primaryVid, tier);
            if (cachedHit != null && isDurationAcceptableStatic(cachedHit.durationMs, expectedDurationMs)
                    && (!allowProgressiveOnly || (!MuchiNativeExtractor.isSabrUri(cachedHit.url) && !cachedHit.url.toLowerCase(java.util.Locale.ROOT).contains(".m3u8")))) {
                return cachedHit;
            }
        }
        if (!qKey.isEmpty() && !hasExclusions) {
            ResolvedStream cachedQ = getCachedStream(qKey, tier);
            if (cachedQ != null && isDurationAcceptableStatic(cachedQ.durationMs, expectedDurationMs)
                    && (!allowProgressiveOnly || (!MuchiNativeExtractor.isSabrUri(cachedQ.url) && !cachedQ.url.toLowerCase(java.util.Locale.ROOT).contains(".m3u8")))) {
                return cachedQ;
            }
        }
        List<String> vids = new ArrayList<>();
        if (primaryVid != null && !primaryVid.trim().isEmpty()) {
            String pv = primaryVid.trim();
            if (!hasExclusions || !excludedVids.contains(pv)) {
                vids.add(pv);
            }
        }
        if (candidatesCsv != null && !candidatesCsv.isEmpty()) {
            for (String part : candidatesCsv.split(",")) {
                String c = part.trim();
                if (!c.isEmpty() && !vids.contains(c) && (!hasExclusions || !excludedVids.contains(c))) {
                    vids.add(c);
                }
            }
        }
        for (String vid : vids) {
            ResolvedStream cachedCand = getCachedStream(vid, tier);
            if (cachedCand != null && isDurationAcceptableStatic(cachedCand.durationMs, expectedDurationMs)
                    && (!allowProgressiveOnly || (!MuchiNativeExtractor.isSabrUri(cachedCand.url) && !cachedCand.url.toLowerCase(java.util.Locale.ROOT).contains(".m3u8")))) {
                if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, tier, cachedCand);
                if (!qKey.isEmpty()) putCachedStream(qKey, tier, cachedCand);
                return cachedCand;
            }
        }

        final ExecutorService exec = pool != null ? pool : sharedResolvePool;
        final String cleanTitle = title != null ? title.trim() : "";
        final String cleanArtist = artist != null ? artist.trim() : "";
        final String cleanIsrc = isrc != null ? isrc.trim() : "";
        final String searchQ = (cleanTitle + " " + cleanArtist).trim();
        final Context appCtx = activeServiceInstance != null ? activeServiceInstance.getApplicationContext() : null;

        // Tier 0 (SpotiFLAC-style): when user requests Lossless audio, race HiFi/DAB FLAC mirrors first
        java.util.concurrent.Future<ResolvedStream> losslessFuture = null;
        if ("lossless".equals(tier) && (!cleanIsrc.isEmpty() || !cleanTitle.isEmpty())) {
            losslessFuture = exec.submit(() -> probeLosslessStatic(cleanIsrc, cleanTitle, cleanArtist, expectedDurationMs));
        }

        // Primary on-device engine: Metrolist InnerTubeX + QuackJS + Faraday + NewPipeExtractor
        java.util.concurrent.Future<ResolvedStream> nativeYtFuture = exec.submit(() -> {
            MuchiNativeExtractor.NativeExtractResult nr = MuchiNativeExtractor.resolveAudioStreamParallel(
                    appCtx, vids, searchQ, expectedDurationMs, cleanTitle, cleanArtist, tier, allowProgressiveOnly);
            return fromNativeExtract(nr, primaryVid != null ? primaryVid.trim() : "");
        });

        if (losslessFuture != null) {
            try {
                ResolvedStream llHit = losslessFuture.get(2500, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (llHit != null && llHit.url != null && !llHit.url.isEmpty()) {
                    nativeYtFuture.cancel(true);
                    if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, tier, llHit);
                    if (!qKey.isEmpty()) putCachedStream(qKey, tier, llHit);
                    return llHit;
                }
            } catch (Exception ignored) {
                losslessFuture.cancel(true);
            }
        }

        try {
            ResolvedStream ytHit = nativeYtFuture.get(10500, java.util.concurrent.TimeUnit.MILLISECONDS);
            if (ytHit != null && ytHit.url != null && !ytHit.url.isEmpty()) {
                if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, tier, ytHit);
                if (!qKey.isEmpty()) putCachedStream(qKey, tier, ytHit);
                if (ytHit.videoId != null && !ytHit.videoId.isEmpty()) putCachedStream(ytHit.videoId, tier, ytHit);
                return ytHit;
            }
        } catch (Exception ignored) {
            nativeYtFuture.cancel(true);
        }

        if (cleanTitle.isEmpty()) return null;

        // Direct on-device non-YouTube resilience (SoundCloud via NewPipe / v2 API + Audius)
        java.util.concurrent.CompletionService<ResolvedStream> fallbackRace =
                new java.util.concurrent.ExecutorCompletionService<>(exec);
        List<java.util.concurrent.Future<ResolvedStream>> fbFutures = new ArrayList<>();
        fbFutures.add(fallbackRace.submit(() -> fromNativeExtract(
                MuchiNativeExtractor.extractViaNewPipeSoundCloud(searchQ, expectedDurationMs, cleanTitle, cleanArtist, tier), "")));
        fbFutures.add(fallbackRace.submit(() -> probeSoundCloudForTitleStatic(cleanTitle, cleanArtist, expectedDurationMs)));
        fbFutures.add(fallbackRace.submit(() -> probeAudiusForTitleStatic(cleanTitle, cleanArtist)));
        try {
            long deadline = System.currentTimeMillis() + 4500L;
            for (int i = 0; i < fbFutures.size(); i++) {
                long rem = Math.max(40L, deadline - System.currentTimeMillis());
                java.util.concurrent.Future<ResolvedStream> done = fallbackRace.poll(rem, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (done == null) break;
                try {
                    ResolvedStream rs = done.get();
                    if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                        if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, tier, rs);
                        if (!qKey.isEmpty()) putCachedStream(qKey, tier, rs);
                        return rs;
                    }
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {
        } finally {
            for (java.util.concurrent.Future<ResolvedStream> f : fbFutures) {
                f.cancel(true);
            }
        }
        return null;
    }

    private static final String CLOUDFLARE_BACKEND_BASE = "https://muchi.twiarimascord.workers.dev";

    private static volatile String cachedScClientId = "";
    private static volatile long cachedScClientIdAt = 0L;

    private static String getSoundCloudClientIdStatic() {
        long now = System.currentTimeMillis();
        if (!cachedScClientId.isEmpty() && now - cachedScClientIdAt < 3600000L) {
            return cachedScClientId;
        }
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL("https://soundcloud.com").openConnection();
            con.setConnectTimeout(2500);
            con.setReadTimeout(3000);
            con.setRequestProperty("User-Agent", DEFAULT_UA);
            if (con.getResponseCode() == 200) {
                String html = readStreamString(con.getInputStream());
                java.util.regex.Matcher m = java.util.regex.Pattern.compile("https://a-v2\\.sndcdn\\.com/assets/[^\"']+\\.js").matcher(html);
                List<String> scripts = new ArrayList<>();
                while (m.find()) {
                    scripts.add(m.group(0));
                }
                for (int i = scripts.size() - 1; i >= Math.max(0, scripts.size() - 3); i--) {
                    HttpURLConnection sCon = null;
                    try {
                        sCon = (HttpURLConnection) new URL(scripts.get(i)).openConnection();
                        sCon.setConnectTimeout(2500);
                        sCon.setReadTimeout(3000);
                        sCon.setRequestProperty("User-Agent", DEFAULT_UA);
                        if (sCon.getResponseCode() == 200) {
                            String js = readStreamString(sCon.getInputStream());
                            java.util.regex.Matcher cm = java.util.regex.Pattern.compile("client_id\\s*[:=]\\s*\"([a-zA-Z0-9]{32})\"").matcher(js);
                            if (cm.find()) {
                                cachedScClientId = cm.group(1);
                                cachedScClientIdAt = now;
                                return cachedScClientId;
                            }
                        }
                    } catch (Exception ignored) {
                    } finally {
                        if (sCon != null) sCon.disconnect();
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (con != null) con.disconnect();
        }
        return "";
    }

    private static ResolvedStream probeSoundCloudForTitleStatic(String title, String artist, long expectedDurationMs) {
        if (title == null || title.trim().isEmpty()) return null;
        String cid = getSoundCloudClientIdStatic();
        if (cid.isEmpty()) return null;
        String cleanTitle = title.trim();
        String coreTitle = cleanTitle
                .replaceAll("(?i)\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|from\\b|official|video|audio|lyric|remaster|version)[^)\\]]*[)\\]]", "")
                .replaceAll("(?i)\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", "")
                .trim();
        if (coreTitle.isEmpty()) coreTitle = cleanTitle;
        String cleanArtist = artist != null ? artist.trim() : "";
        String coreArtist = cleanArtist.split("(?i)\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bwith\\b)\\s*")[0].trim();
        String q = (coreTitle + " " + coreArtist).trim();
        String wantCore = normalizeUnicodeForMatch(coreTitle);
        String wantArt = normalizeUnicodeForMatch(coreArtist);
        boolean wantIsRemix = cleanTitle.toLowerCase().matches(".*\\b(remix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|edit|remake|live|acoustic|instrumental|karaoke)\\b.*");
        HttpURLConnection con = null;
        try {
            String searchUrl = "https://api-v2.soundcloud.com/search/tracks?q="
                    + java.net.URLEncoder.encode(q, "UTF-8") + "&client_id=" + cid + "&limit=12";
            con = (HttpURLConnection) new URL(searchUrl).openConnection();
            con.setConnectTimeout(3000);
            con.setReadTimeout(3500);
            con.setRequestProperty("User-Agent", DEFAULT_UA);
            if (con.getResponseCode() == 200) {
                JSONObject root = new JSONObject(readStreamString(con.getInputStream()));
                JSONArray col = root.optJSONArray("collection");
                if (col == null) return null;
                for (int i = 0; i < col.length(); i++) {
                    JSONObject item = col.optJSONObject(i);
                    if (item == null) continue;
                    String policy = item.optString("policy", "ALLOW");
                    if ("SNIP".equalsIgnoreCase(policy) || "BLOCK".equalsIgnoreCase(policy)) continue;
                    long durMs = item.optLong("duration", 0L);
                    long fullDurMs = item.optLong("full_duration", durMs);
                    if (durMs < 60000L || (fullDurMs > 0 && durMs < fullDurMs - 5000L)) continue;
                    if (!isDurationAcceptableStatic(durMs, expectedDurationMs)) continue;
                    String gotTitle = normalizeUnicodeForMatch(item.optString("title", ""));
                    JSONObject user = item.optJSONObject("user");
                    String gotUser = normalizeUnicodeForMatch(user != null ? user.optString("username", "") : "");
                    if (!wantCore.isEmpty() && !gotTitle.contains(wantCore)) continue;
                    if (!wantArt.isEmpty() && !(gotTitle + " " + gotUser).contains(wantArt)) continue;
                    if (!wantIsRemix && (gotTitle + " " + gotUser).matches(".*\\b(remix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|bass\\s*boosted|karaoke|instrumental|live|acoustic|tribute|type\\s*beat|refix)\\b.*")) {
                        continue;
                    }
                    JSONObject media = item.optJSONObject("media");
                    JSONArray transcodings = media != null ? media.optJSONArray("transcodings") : null;
                    if (transcodings == null) continue;
                    String progUrl = "";
                    for (int j = 0; j < transcodings.length(); j++) {
                        JSONObject tr = transcodings.optJSONObject(j);
                        if (tr == null || tr.optBoolean("snipped", false)) continue;
                        JSONObject fmt = tr.optJSONObject("format");
                        String proto = fmt != null ? fmt.optString("protocol", "") : "";
                        if ("progressive".equalsIgnoreCase(proto)) {
                            progUrl = tr.optString("url", "");
                            break;
                        }
                    }
                    if (!progUrl.isEmpty()) {
                        String sep = progUrl.contains("?") ? "&" : "?";
                        HttpURLConnection rCon = null;
                        try {
                            rCon = (HttpURLConnection) new URL(progUrl + sep + "client_id=" + cid).openConnection();
                            rCon.setConnectTimeout(2500);
                            rCon.setReadTimeout(3000);
                            rCon.setRequestProperty("User-Agent", DEFAULT_UA);
                            if (rCon.getResponseCode() == 200) {
                                JSONObject rObj = new JSONObject(readStreamString(rCon.getInputStream()));
                                String mp3Url = rObj.optString("url", "");
                                if (!mp3Url.isEmpty()) {
                                    return new ResolvedStream(mp3Url, DEFAULT_UA, durMs, "audio/mpeg");
                                }
                            }
                        } catch (Exception ignored) {
                        } finally {
                            if (rCon != null) rCon.disconnect();
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (con != null) con.disconnect();
        }
        return null;
    }

    private static ResolvedStream probeAudiusForTitleStatic(String title, String artist) {
        if (title == null || title.trim().isEmpty()) return null;
        String cleanTitle = title.trim();
        String coreTitle = cleanTitle
                .replaceAll("(?i)\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|from\\b|official|video|audio|lyric|remaster|version)[^)\\]]*[)\\]]", "")
                .replaceAll("(?i)\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", "")
                .trim();
        if (coreTitle.isEmpty()) coreTitle = cleanTitle;
        String cleanArtist = artist != null ? artist.trim() : "";
        String[] rawArtistParts = cleanArtist
                .replaceAll("(?i)\\s*[\\[(]?\\s*(?:feat\\.?|ft\\.?|featuring)\\s+.*$", "")
                .split("(?i)\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bwith\\b)\\s*");
        String coreArtist = rawArtistParts.length > 0 ? rawArtistParts[0].trim() : cleanArtist;
        if (coreArtist.isEmpty()) coreArtist = cleanArtist;
        List<String> artistTokens = new ArrayList<>();
        for (String part : rawArtistParts) {
            String tok = normalizeUnicodeForMatch(part);
            if (tok.length() >= 2 && !artistTokens.contains(tok)) artistTokens.add(tok);
        }
        List<String> queryList = new ArrayList<>();
        if (!coreArtist.isEmpty()) queryList.add((coreTitle + " " + coreArtist).trim());
        if (rawArtistParts.length > 1 && !rawArtistParts[1].trim().isEmpty()) {
            String qSecond = (coreTitle + " " + rawArtistParts[1].trim()).trim();
            if (!queryList.contains(qSecond)) queryList.add(qSecond);
        }
        if (!queryList.contains(coreTitle)) queryList.add(coreTitle);
        if (!cleanArtist.isEmpty()) {
            String qFull = (cleanTitle + " " + cleanArtist).trim();
            if (!queryList.contains(qFull)) queryList.add(qFull);
        }
        String wantTitle = normalizeUnicodeForMatch(cleanTitle);
        String wantCore = normalizeUnicodeForMatch(coreTitle);
        String[] audiusHosts = new String[] { "https://discoveryprovider.audius.co", "https://api.audius.co" };
        for (String q : queryList) {
            for (String audiusHost : audiusHosts) {
            HttpURLConnection con = null;
            try {
                String url = audiusHost + "/v1/tracks/search?query="
                        + java.net.URLEncoder.encode(q, "UTF-8") + "&app_name=MUCHI";
                con = (HttpURLConnection) new URL(url).openConnection();
                con.setConnectTimeout(3000);
                con.setReadTimeout(3500);
                con.setRequestProperty("User-Agent", DEFAULT_UA);
                if (con.getResponseCode() == 200) {
                    JSONObject root = new JSONObject(readStreamString(con.getInputStream()));
                    JSONArray data = root.optJSONArray("data");
                    if (data == null || data.length() == 0) continue;
                    for (int i = 0; i < data.length(); i++) {
                        JSONObject item = data.optJSONObject(i);
                        if (item == null) continue;
                        if (item.optBoolean("is_delete", false) || !item.optBoolean("is_streamable", true)) continue;
                        JSONObject access = item.optJSONObject("access");
                        if (access != null && !access.optBoolean("stream", true)) continue;
                        String id = item.optString("id", "").trim();
                        long durSec = item.optLong("duration", 0L);
                        if (id.isEmpty() || durSec < 45L) continue;
                        String rawItemTitle = item.optString("title", "");
                        String gotTitle = normalizeUnicodeForMatch(rawItemTitle);
                        String strippedTitle = rawItemTitle
                                .replaceAll("(?i)\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|from\\b|official|video|audio|lyric|remaster|version|hd|hq|4k|\\d+kbps|[A-Za-z0-9_-]{11})[^)\\]]*[)\\]]", "")
                                .replaceAll("(?i)\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", "")
                                .trim();
                        String gotCore = normalizeUnicodeForMatch(strippedTitle);
                        String[] dashSegments = strippedTitle.split("\\s+[-–—|]\\s+");
                        JSONObject user = item.optJSONObject("user");
                        String gotArtist = normalizeUnicodeForMatch(user != null ? user.optString("name", "") + " " + user.optString("handle", "") : "");
                        String combinedArtistText = (gotArtist + " " + gotTitle).trim();
                        boolean titleMatch = (!wantTitle.isEmpty() && !gotTitle.isEmpty()
                                && (gotTitle.equals(wantTitle) || gotTitle.startsWith(wantTitle + " ")))
                                || (!wantCore.isEmpty() && !gotCore.isEmpty()
                                && (gotCore.equals(wantCore) || gotCore.startsWith(wantCore + " ")));
                        if (!titleMatch) {
                            for (String seg : dashSegments) {
                                String cleanSeg = normalizeUnicodeForMatch(seg.replaceAll("(?i)\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", ""));
                                if (!cleanSeg.isEmpty() && ((!wantTitle.isEmpty() && (cleanSeg.equals(wantTitle) || cleanSeg.startsWith(wantTitle + " ")))
                                        || (!wantCore.isEmpty() && (cleanSeg.equals(wantCore) || cleanSeg.startsWith(wantCore + " "))))) {
                                    titleMatch = true;
                                    break;
                                }
                            }
                        }
                        boolean wantIsRemix = wantTitle.matches(".*\\b(remix|bootleg|flip|mashup|cover|sped up|slowed|edit)\\b.*");
                        boolean gotIsRemix = gotTitle.matches(".*\\b(remix|bootleg|flip|mashup|cover|sped up|slowed|edit|karaoke|instrumental)\\b.*");
                        if (!wantIsRemix && gotIsRemix) continue;
                        boolean artistMatch = artistTokens.isEmpty();
                        for (String tok : artistTokens) {
                            if (combinedArtistText.contains(tok) || (!gotArtist.isEmpty() && tok.contains(gotArtist))) {
                                artistMatch = true;
                                break;
                            }
                        }
                        if (titleMatch && artistMatch && durSec >= 60L) {
                            String streamUrl = audiusHost + "/v1/tracks/"
                                    + java.net.URLEncoder.encode(id, "UTF-8") + "/stream?app_name=MUCHI";
                            return new ResolvedStream(streamUrl, DEFAULT_UA, durSec * 1000L, "audio/mpeg");
                        }
                    }
                    break;
                }
            } catch (Exception ignored) {
            } finally {
                if (con != null) con.disconnect();
            }
            }
        }
        return null;
    }

    private static String readStreamString(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
        }
        in.close();
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private void cancelPendingCacheStart() {
        if (pendingCacheStart != null) {
            ticker.removeCallbacks(pendingCacheStart);
            pendingCacheStart = null;
        }
        // Phase 3B: also stop an already-running cache connection for the
        // current track; its temp file is discarded by the worker finally block.
        cancelAudioCacheDownload(currentVideoId, trackTitle, trackArtist, trackIsrc);
    }

    private synchronized void stopPlaybackInternal(boolean notifyJs) {
        cancelPendingCacheStart();
        cancelBackgroundLosslessPrewarm();
        cancelShadowQualitySwitch();
        loadSeq++;
        ticker.removeCallbacks(tick);
        mirrorMode = false;
        mirrorPlaying = false;
        updateLocks(false);
        releaseAudioEffects();
        if (player != null) {
            player.stop();
            player.release();
            player = null;
        }
        if (session != null) {
            session.setActive(false);
            session.release();
            session = null;
        }
        resolvingOnDevice = false;
        artworkLoadSeq++;
        artworkBitmap = null;
        trackArtworkUrl = "";
        currentUrl = null;
        currentRequestedUrl = null;
        activeStreamingUrl = "";
        queuedExoNextTrack = null;
        queuedExoNextInfo = null;
        queuedExoNextUrl = "";
        currentVideoId = "";
        currentSource = "";
        lastReportedPlaying = false;
        persistQueueSnapshotAsync(true);
        emitStateSync();
        if (notifyJs) {
            emitControls("stop", 0L);
        }
        stopInForeground();
        stopSelf();
    }

    /* ── notification / session metadata ───────────────────────────── */

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel existing = notificationManager.getNotificationChannel(CHANNEL_ID);
            if (existing != null && existing.getImportance() != NotificationManager.IMPORTANCE_LOW) {
                notificationManager.deleteNotificationChannel(CHANNEL_ID);
            }
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "Music playback", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("MUCHI background playback controls");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            notificationManager.createNotificationChannel(channel);
        }
    }

    private MediaMetadataCompat buildMetadata(long durationMs) {
        MediaMetadataCompat.Builder md = new MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, trackTitle != null && !trackTitle.isEmpty() ? trackTitle : "Muchi")
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST,
                        trackArtist == null || trackArtist.isEmpty() ? "Muchi" : trackArtist);
        if (durationMs > 0) md.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs);
        if (artworkBitmap != null) md.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, artworkBitmap);
        return md.build();
    }

    private void updatePlaybackState(boolean playing, long positionMs) {
        if (session == null) return;
        long actions = PlaybackStateCompat.ACTION_PLAY
                | PlaybackStateCompat.ACTION_PAUSE
                | PlaybackStateCompat.ACTION_PLAY_PAUSE
                | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
                | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS
                | PlaybackStateCompat.ACTION_SEEK_TO;
        int state;
        if (resolvingOnDevice || (player != null && player.getPlaybackState() == Player.STATE_BUFFERING)) {
            state = PlaybackStateCompat.STATE_BUFFERING;
        } else if (playing) {
            state = PlaybackStateCompat.STATE_PLAYING;
        } else {
            state = PlaybackStateCompat.STATE_PAUSED;
        }
        session.setPlaybackState(new PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(state,
                        Math.max(0L, positionMs), prefSpeed > 0 ? prefSpeed : 1f)
                .build());
    }

    private boolean isCurrentlyPlaying() {
        if (mirrorMode) return mirrorPlaying;
        if (resolvingOnDevice) return true;
        if (player != null) {
            return player.isPlaying() || (player.getPlayWhenReady() && player.getPlaybackState() != Player.STATE_ENDED);
        }
        return true;
    }

    private Notification buildMediaNotification() {
        ensureSession();
        PendingIntent pi = buildContentPendingIntent();
        boolean playing = isCurrentlyPlaying();
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_muchi)
                .setContentTitle(trackTitle == null || trackTitle.isEmpty() ? "Muchi" : trackTitle)
                .setContentText(trackArtist == null || trackArtist.isEmpty() ? "Muchi" : trackArtist)
                .setLargeIcon(artworkBitmap)
                .setContentIntent(pi)
                .setOngoing(playing)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
                .addAction(android.R.drawable.ic_media_previous, "Previous", serviceAction(ACTION_PREV, 11))
                .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        playing ? "Pause" : "Play", serviceAction(ACTION_TOGGLE, 12))
                .addAction(android.R.drawable.ic_media_next, "Next", serviceAction(ACTION_NEXT, 13))
                .setDeleteIntent(serviceAction(ACTION_STOP, 14));
        if (session != null) {
            builder.setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                    .setMediaSession(session.getSessionToken())
                    .setShowActionsInCompactView(0, 1, 2));
        }
        return builder.build();
    }

    private void startInForeground() {
        if (notificationManager == null) return;
        Notification notification = buildMediaNotification();
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            isForegroundStarted = true;
        } catch (Exception ignored) {
            try {
                notificationManager.notify(NOTIFICATION_ID, notification);
            } catch (Exception ignored2) {}
        }
    }

    /** PendingIntent → service action (notification transport buttons). */
    private PendingIntent serviceAction(String action, int requestCode) {
        Intent i = new Intent(this, MuchiAudioService.class);
        i.setAction(action);
        int flags = Build.VERSION.SDK_INT >= 31
                ? (PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT)
                : PendingIntent.FLAG_UPDATE_CURRENT;
        return PendingIntent.getService(this, requestCode, i, flags);
    }

    private void showNotification() {
        if (notificationManager == null || session == null) return;
        if (!mirrorMode && player == null) return;
        Notification notification = buildMediaNotification();
        try {
            notificationManager.notify(NOTIFICATION_ID, notification);
        } catch (Exception ignored) {}
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception ignored) {}
    }

    private void stopInForeground() {
        isForegroundStarted = false;
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                stopForeground(Service.STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {}
        if (notificationManager != null) {
            notificationManager.cancel(NOTIFICATION_ID);
        }
    }

    private void emitControls(String message, long positionMs) {
        PluginListener l = activeListener();
        if (l != null) l.onControls(message, positionMs);
    }

    private void emitQualityControls(String message, long positionMs, String quality, boolean lossless, String format) {
        PluginListener l = activeListener();
        if (l != null) l.onQualityControls(message, positionMs, quality, lossless, format);
    }

    /** Download notification/session artwork off the main thread with asset fallback. */
    private void fetchArtwork(String rawArtworkUrl) {
        final int artSeq = ++artworkLoadSeq;
        String trimmed = rawArtworkUrl != null ? rawArtworkUrl.trim() : "";
        if (trimmed.startsWith("/api/")) {
            trimmed = CLOUDFLARE_BACKEND_BASE + trimmed;
        }
        final String artworkUrl = trimmed;
        io.execute(() -> {
            Bitmap bmp = null;
            // 1. Fast path: use the bundled default for missing, local, or relative artwork.
            if (artworkUrl.isEmpty()
                    || artworkUrl.contains("localhost")
                    || artworkUrl.contains("cover-default")
                    || artworkUrl.startsWith("/")) {
                try (InputStream in = getAssets().open("public/cover-default.jpg")) {
                    bmp = BitmapFactory.decodeStream(in);
                } catch (Exception ignored) {}
            }

            // 2. Remote artwork is cosmetic and stays off the playback thread.
            if (bmp == null && (artworkUrl.startsWith("http://") || artworkUrl.startsWith("https://"))) {
                HttpURLConnection con = null;
                try {
                    con = (HttpURLConnection) new URL(artworkUrl).openConnection();
                    con.setConnectTimeout(8000);
                    con.setReadTimeout(8000);
                    con.setInstanceFollowRedirects(true);
                    con.setRequestProperty("User-Agent", DEFAULT_UA);
                    if (con.getResponseCode() == 200) {
                        InputStream in = con.getInputStream();
                        byte[] buf = new byte[256 * 1024];
                        ByteArrayOutputStream out = new ByteArrayOutputStream();
                        int n, total = 0;
                        while ((n = in.read(buf)) > 0 && total < 2 * 1024 * 1024) {
                            out.write(buf, 0, n);
                            total += n;
                        }
                        in.close();
                        byte[] rawBytes = out.toByteArray();
                        BitmapFactory.Options bounds = new BitmapFactory.Options();
                        bounds.inJustDecodeBounds = true;
                        BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.length, bounds);
                        int sampleSize = 1;
                        int maxDim = Math.max(bounds.outWidth, bounds.outHeight);
                        while (maxDim / sampleSize > 512) {
                            sampleSize *= 2;
                        }
                        BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
                        decodeOpts.inSampleSize = sampleSize;
                        bmp = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.length, decodeOpts);
                    }
                } catch (Exception ignored) {
                    // Remote artwork failed — fall back to the bundled cover.
                } finally {
                    if (con != null) con.disconnect();
                }
            }

            // 3. Always provide a valid native metadata image when remote artwork fails.
            if (bmp == null) {
                try (InputStream in = getAssets().open("public/cover-default.jpg")) {
                    bmp = BitmapFactory.decodeStream(in);
                } catch (Exception ignored) {}
            }

            final Bitmap finalBmp = bmp;
            ticker.post(() -> {
                if (finalBmp == null || artSeq != artworkLoadSeq) return;
                artworkBitmap = finalBmp;
                long dur = mirrorMode ? mirrorDurationMs : (player != null ? Math.max(0L, player.getDuration()) : currentDurationMs);
                if (session != null) session.setMetadata(buildMetadata(dur));
                showNotification();
            });
        });
    }
}
