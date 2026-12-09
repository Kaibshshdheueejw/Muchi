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
 * controls, plus on-device YouTube InnerTube/Piped stream resolution (so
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
    public static final String EXTRA_QUEUE_JSON = "queueJson";
    public static final String EXTRA_QUEUE_INDEX = "queueIndex";
    public static final String EXTRA_SHUFFLE = "shuffle";
    public static final String EXTRA_REPEAT = "repeat";
    private static final String QUEUE_SNAPSHOT_FILE = "muchi_native_queue.json";

    /** Service → plugin channel (main thread). */
    public interface PluginListener {
        void onControls(String message, long positionMs);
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
        public void nextTrackIntent(Intent i) { ticker.post(() -> handleNextTrackIntent(i)); }
        public void setQueueIntent(Intent i) { ticker.post(() -> handleSetQueueIntent(i)); }
        public void updateQueuePrefsIntent(Intent i) { ticker.post(() -> handleUpdateQueuePrefsIntent(i)); }
        public String getPlaybackSnapshotJson() { return buildSnapshotJson(); }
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
    private ExoPlayer player;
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
    private long currentDurationMs = 0L;
    private boolean triedOnDeviceResolve = false;
    private int midSongRecoveryCount = 0;
    private final Set<String> failedVideoIds = ConcurrentHashMap.newKeySet();
    private volatile boolean resolvingOnDevice = false;
    private volatile boolean isForegroundStarted = false;
    private volatile long pendingSeekMs = 0L;
    private volatile long pendingSeekSetAtMs = 0L;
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
            String t = title.toLowerCase(java.util.Locale.ROOT).replaceAll("[^a-z0-9]+", " ").trim();
            String a = artist.toLowerCase(java.util.Locale.ROOT).replaceAll("[^a-z0-9]+", " ").trim();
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
                long seekElapsed = android.os.SystemClock.elapsedRealtime() - pendingSeekSetAtMs;
                if (pendingSeekMs > 0 && (st != Player.STATE_READY || (Math.abs(rawPos - pendingSeekMs) >= 4000L && seekElapsed < 2200L))) {
                    positionMs = pendingSeekMs;
                } else {
                    positionMs = rawPos;
                    if (positionMs > 0 && (player.isPlaying() || st == Player.STATE_READY)) {
                        lastKnownPositionMs = positionMs;
                        if (pendingSeekMs > 0 && (Math.abs(positionMs - pendingSeekMs) < 4000L || seekElapsed >= 2200L)) {
                            pendingSeekMs = 0L;
                        }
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
            preloadStream(videoId, candidates != null ? candidates : "", title != null ? title : "", artist != null ? artist : "", isrc != null ? isrc : "");
        } else if (shouldPreload && title != null && !title.isEmpty()) {
            preloadStream("", candidates != null ? candidates : "", title, artist != null ? artist : "", isrc != null ? isrc : "");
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
            preloadStream(t.videoId, t.candidates, t.title, t.artist, t.isrc);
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

        String resolvedNextUri = "";
        String resolvedUa = DEFAULT_UA;
        if (!title.isEmpty() || !vid.isEmpty()) {
            File cachedFile = getCachedAudioFile(this, vid, title, artist, isrc);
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
            ResolvedStream hit = !vid.isEmpty() ? getCachedStream(vid) : null;
            if (hit == null && !syncQKey.isEmpty()) hit = getCachedStream(syncQKey);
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
        long prevPosMs = Math.max(lastKnownPositionMs, player != null ? Math.max(0L, player.getCurrentPosition()) : 0L);
        long prevDurMs = currentDurationMs;
        boolean prematureKnownDur = prevDurMs >= 90000L && prevPosMs > 15000L && prevPosMs < (prevDurMs - 25000L);
        if (prematureKnownDur && midSongRecoveryCount < 2 && (!currentVideoId.isEmpty() || !trackTitle.isEmpty())) {
            recoverMidSongStream(prevPosMs);
            return;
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
                    nativeQueueIndex = matchedIdx;
                    boolean needReset = shuffleVisitedKeys.contains(chosen.canonicalKey());
                    if (needReset) {
                        shuffleVisitedKeys.clear();
                    }
                    String ck = chosen.canonicalKey();
                    if (!ck.isEmpty()) shuffleVisitedKeys.add(ck);
                    queueStateVersion++;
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
        showNotification();
        updateLocks(true);

        if (!newStreamUrl.isEmpty() && (newStreamUrl.startsWith("http://") || newStreamUrl.startsWith("https://"))) {
            final int expectedSeq = loadSeq;
            final String cacheUrl = newStreamUrl;
            final String effectiveUaForCache = urlUserAgentMap.getOrDefault(newStreamUrl, userAgentForStreamUrl(newStreamUrl));
            final String cacheVid = currentVideoId;
            final String cacheTitle = trackTitle;
            final String cacheArtist = trackArtist;
            final String cacheIsrc = trackIsrc;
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
        final String excludeParam;
        final int remaining;
        synchronized (queueLock) {
            if (queueRefillInFlight && !advanceAfter) return;
            if (nativeQueue.isEmpty()) return;
            if (!advanceAfter && "one".equals(repeatMode)) return;
            remaining = nativeQueue.size() - 1 - Math.max(0, nativeQueueIndex);
            if (!advanceAfter && remaining > 2) return;
            seed = (nativeQueueIndex >= 0 && nativeQueueIndex < nativeQueue.size())
                    ? nativeQueue.get(nativeQueueIndex)
                    : nativeQueue.get(nativeQueue.size() - 1);
            if (seed == null || "radio".equalsIgnoreCase(seed.source) || seed.title.isEmpty()) return;
            if (queueRefillInFlight) return;
            queueRefillInFlight = true;
            StringBuilder exSb = new StringBuilder();
            int count = 0;
            for (int i = Math.max(0, nativeQueue.size() - 20); i < nativeQueue.size(); i++) {
                String k = nativeQueue.get(i).canonicalKey();
                if (!k.isEmpty()) {
                    if (count++ > 0) exSb.append(",");
                    exSb.append(k);
                }
            }
            excludeParam = exSb.toString();
        }

        sharedResolvePool.execute(() -> {
            List<NativeQueueTrack> fetched = new ArrayList<>();
            HttpURLConnection con = null;
            try {
                StringBuilder u = new StringBuilder(CLOUDFLARE_BACKEND_BASE + "/api/related?limit=12");
                u.append("&title=").append(java.net.URLEncoder.encode(seed.title, "UTF-8"));
                if (!seed.artist.isEmpty()) u.append("&artist=").append(java.net.URLEncoder.encode(seed.artist, "UTF-8"));
                if (!seed.videoId.isEmpty()) u.append("&videoId=").append(java.net.URLEncoder.encode(seed.videoId, "UTF-8"));
                if (!seed.source.isEmpty()) u.append("&source=").append(java.net.URLEncoder.encode(seed.source, "UTF-8"));
                if (!excludeParam.isEmpty()) u.append("&exclude=").append(java.net.URLEncoder.encode(excludeParam, "UTF-8"));
                con = (HttpURLConnection) new URL(u.toString()).openConnection();
                con.setConnectTimeout(4500);
                con.setReadTimeout(6000);
                con.setRequestProperty("User-Agent", DEFAULT_UA);
                if (con.getResponseCode() == 200) {
                    JSONObject root = new JSONObject(readStreamString(con.getInputStream()));
                    JSONArray arr = root.optJSONArray("tracks");
                    if (arr == null) arr = root.optJSONArray("related");
                    if (arr == null) arr = root.optJSONArray("results");
                    if (arr != null) {
                        for (int i = 0; i < arr.length(); i++) {
                            NativeQueueTrack cand = NativeQueueTrack.fromJson(arr.optJSONObject(i));
                            if (cand != null && !cand.title.isEmpty() && !"Muchi".equals(cand.title)) {
                                fetched.add(cand);
                            }
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (con != null) con.disconnect();
            }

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
        String effectiveUa = (userAgent != null && !userAgent.isEmpty())
                ? userAgent
                : urlUserAgentMap.getOrDefault(streamUrl != null ? streamUrl : "", userAgentForStreamUrl(streamUrl));
        DefaultHttpDataSource.Factory f = new DefaultHttpDataSource.Factory()
                .setUserAgent(effectiveUa)
                .setConnectTimeoutMs(12000)
                .setReadTimeoutMs(18000)
                .setAllowCrossProtocolRedirects(true);
        if (streamUrl != null && streamUrl.contains("googlevideo.com")
                && !streamUrl.contains("c=ANDROID")
                && !streamUrl.contains("c=IOS")) {
            Map<String, String> headers = new HashMap<>();
            headers.put("Origin", "https://www.youtube.com");
            headers.put("Referer", "https://www.youtube.com/");
            f.setDefaultRequestProperties(headers);
        }
        return f;
    }

    private static void prefetchHeadBytesAsync(final String streamUrl, final String userAgent) {
        if (streamUrl == null || streamUrl.isEmpty()) return;
        if (!streamUrl.startsWith("http://") && !streamUrl.startsWith("https://")) return;
        String lowUrl = streamUrl.toLowerCase(java.util.Locale.ROOT);
        if (lowUrl.contains("/radio/") || lowUrl.contains(":8000/") || lowUrl.contains(":8080/")
                || lowUrl.contains(".pls") || lowUrl.contains(".m3u")) {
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
                if (streamUrl.contains("googlevideo.com")
                        && !streamUrl.contains("c=ANDROID")
                        && !streamUrl.contains("c=IOS")) {
                    con.setRequestProperty("Origin", "https://www.youtube.com");
                    con.setRequestProperty("Referer", "https://www.youtube.com/");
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
            if (upstream != null && upstreamOpened && upstream.getUri() != null) return upstream.getUri();
            return dataSpec != null ? dataSpec.uri : null;
        }

        @Override
        public Map<String, List<String>> getResponseHeaders() {
            if (upstream != null && upstreamOpened) return upstream.getResponseHeaders();
            return Collections.emptyMap();
        }

        @Override
        public void close() throws IOException {
            IOException err = null;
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

    private void ensurePlayer() {
        if (player != null) return;
        httpFactory = new DefaultHttpDataSource.Factory()
                .setUserAgent(DEFAULT_UA)
                .setConnectTimeoutMs(12000)
                .setReadTimeoutMs(18000)
                .setAllowCrossProtocolRedirects(true);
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
                .setHandleAudioBecomingNoisy(true)
                .setAudioAttributes(
                        new androidx.media3.common.AudioAttributes.Builder()
                                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                                .setUsage(C.USAGE_MEDIA)
                                .build(),
                        true);
        player = builder.build();
        player.addListener(new Player.Listener() {
            @Override
            public void onAudioSessionIdChanged(int audioSessionId) {
                applyPlayerPrefsAndEffects();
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
                    applyPlayerPrefsAndEffects();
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
                    evictCachedAudioFile(MuchiAudioService.this, currentVideoId, trackTitle, trackArtist, trackIsrc);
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
                } else if (player != null && !resolvingOnDevice && !player.getPlayWhenReady()
                        && player.getPlaybackState() == Player.STATE_READY) {
                    lastReportedPlaying = false;
                    emitControls("pause", Math.max(0L, player.getCurrentPosition()));
                }
                updateLocks(isPlaying || resolvingOnDevice || (player != null && player.getPlayWhenReady()));
                ticker.post(() -> showNotification());
            }
        });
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

        long nowMs = System.currentTimeMillis();
        boolean sameIdentity = url != null && !url.equals("yt:")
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
        // muchi_audio_cache on disk, play the local cached audio file immediately in 0ms
        // with zero backend or network load!
        if (url != null && !url.startsWith("file:") && !url.startsWith("content:")) {
            File cachedFile = getCachedAudioFile(this, currentVideoId, trackTitle, trackArtist, trackIsrc);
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
                    evictCachedAudioFile(this, currentVideoId, trackTitle, trackArtist, trackIsrc);
                }
            }
        }

        // Check if the provided URL is an expired googlevideo stream URL before attempting playback.
        // A near-expiry URL is not safe to hand to ExoPlayer: invalidate all matching resolver
        // entries and force a fresh on-device resolution instead of starting a stream that dies
        // during startup or shortly after backgrounding.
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

        // If URL is a "yt:<videoId>" token (Worker couldn't resolve on its datacenter IP),
        // first check if preloadStream already cached the resolved stream in memory for 0ms start,
        // and otherwise resolve the direct high-bitrate stream on the user's phone IP!
        if (url != null && url.startsWith("yt:")) {
            String syncQKey = queryCacheKey(trackTitle, trackArtist);
            ResolvedStream syncHit = (!currentVideoId.isEmpty()) ? getCachedStream(currentVideoId) : null;
            if (syncHit == null && !syncQKey.isEmpty()) {
                syncHit = getCachedStream(syncQKey);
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
                startExoPlayerWithUrl(syncHit.url, syncHit.userAgent, currentDurationMs);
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
            resolveExecutor.execute(() -> {
                ResolvedStream rs = resolveYoutubeStreamOnDevice(vid, cands, tTitle, tArtist, tIsrc);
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
                        startExoPlayerWithUrl(finalRs.url, finalRs.userAgent, currentDurationMs);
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

    private void startExoPlayerWithUrl(String streamUrl, String userAgent, long durationMs) {
        // This also covers mid-song stream recovery: the old URL must not be
        // cached when the replacement stream becomes the active player.
        cancelPendingCacheStart();
        ensurePlayer();
        ensureSession();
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
        pendingSeekMs = 0L;
        if (startAtMs > 0) {
            lastKnownPositionMs = startAtMs;
            player.setMediaItem(MediaItem.fromUri(streamUrl), startAtMs);
        } else {
            player.setMediaItem(MediaItem.fromUri(streamUrl));
        }
        player.prepare();
        player.play();
        applyPlayerPrefsAndEffects();
        syncExoPlayerNextMediaItem();

        if (streamUrl != null && (streamUrl.startsWith("http://") || streamUrl.startsWith("https://"))) {
            final int expectedSeq = loadSeq;
            final String cacheUrl = streamUrl;
            final String effectiveUaForCache = userAgent != null && !userAgent.isEmpty() ? userAgent : userAgentForStreamUrl(streamUrl);
            final String cacheVid = currentVideoId;
            final String cacheTitle = trackTitle;
            final String cacheArtist = trackArtist;
            final String cacheIsrc = trackIsrc;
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
                cacheStreamToDiskAsync(appCtx, cacheUrl, effectiveUaForCache, cacheVid, cacheTitle, cacheArtist, cacheIsrc, expectedDurationForCache);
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
        evictCachedAudioFile(MuchiAudioService.this, currentVideoId, trackTitle, trackArtist, trackIsrc);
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
        resolveExecutor.execute(() -> {
            ResolvedStream rs = resolveYoutubeStreamOnDevice(vid, cands, tTitle, tArtist, tIsrc);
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
                    startExoPlayerWithUrl(finalRs.url, finalRs.userAgent, currentDurationMs);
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
        if (url.contains("c=ANDROID_TESTSUITE")) {
            return "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip";
        }
        if (url.contains("c=ANDROID")) {
            return "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip";
        }
        if (url.contains("c=IOS")) {
            return "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; en_US)";
        }
        return DEFAULT_UA;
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

    /* ── On-device YouTube InnerTube + Piped resolver ──────────────── */

    private static final ExecutorService sharedResolvePool = Executors.newCachedThreadPool();
    private static final Map<String, CachedStream> resolvedCache = new ConcurrentHashMap<>();
    private static final long RESOLVED_CACHE_TTL_MS = 20 * 60 * 1000L;
    private static final String AUDIO_CACHE_DIR_NAME = "muchi_audio_cache";
    private static final long MAX_AUDIO_CACHE_BYTES = 250L * 1024L * 1024L;
    private static final Object AUDIO_CACHE_LOCK = new Object();
    private static final Map<String, AudioCacheDownload> activeAudioCacheDownloads = new HashMap<>();
    private static final long MIN_UNCAPPED_AUDIO_CACHE_BYTES = 1150000L;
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
            if (file == null || !file.isFile() || !file.getName().endsWith(".m4a")) continue;
            String key = file.getName().substring(0, file.getName().length() - 4);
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
            } else if (!name.endsWith(".m4a")) {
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

    private static String audioCacheVideoKey(String videoId) {
        if (videoId == null || videoId.trim().isEmpty()) return "";
        return sanitizeAudioCacheKey("vid_" + videoId.trim());
    }

    private static String audioCacheQueryKey(String title, String artist) {
        String query = queryCacheKey(title, artist);
        return query.isEmpty() ? "" : sanitizeAudioCacheKey(query);
    }

    private static String audioCacheIsrcKey(String isrc) {
        if (isrc == null || isrc.trim().isEmpty()) return "";
        return sanitizeAudioCacheKey("isrc_" + isrc.trim().toUpperCase(java.util.Locale.ROOT));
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
        String coreTitle = stripCacheDecorations(title);
        if (coreTitle.isEmpty()) return "";
        String rawArtist = artist != null ? artist : "";
        String primaryArtistRaw = rawArtist.split("(?i)\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b)\\s*")[0];
        String coreArtist = stripCacheDecorations(primaryArtistRaw);
        return sanitizeAudioCacheKey("song_" + coreTitle + "_" + coreArtist);
    }

    private static Set<String> audioCacheKeys(String videoId, String title, String artist, String isrc) {
        Set<String> keys = new java.util.HashSet<>();
        String vidKey = audioCacheVideoKey(videoId);
        String queryKey = audioCacheQueryKey(title, artist);
        String isrcKey = audioCacheIsrcKey(isrc);
        String songKey = audioCacheCanonicalSongKey(title, artist);
        if (!vidKey.isEmpty()) keys.add(vidKey);
        if (!queryKey.isEmpty()) keys.add(queryKey);
        if (!isrcKey.isEmpty()) keys.add(isrcKey);
        if (!songKey.isEmpty()) keys.add(songKey);
        return keys;
    }

    private static String canonicalAudioCacheKey(String videoId, String title, String artist, String isrc) {
        String vidKey = audioCacheVideoKey(videoId);
        if (!vidKey.isEmpty()) return vidKey;
        String queryKey = audioCacheQueryKey(title, artist);
        if (!queryKey.isEmpty()) return queryKey;
        String isrcKey = audioCacheIsrcKey(isrc);
        if (!isrcKey.isEmpty()) return isrcKey;
        return audioCacheCanonicalSongKey(title, artist);
    }

    private static File audioCacheFile(File dir, String key) {
        return key == null || key.isEmpty() ? null : new File(dir, key + ".m4a");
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
        return getCachedAudioFile(ctx, videoId, title, artist, "");
    }

    public static File getCachedAudioFile(Context ctx, String videoId, String title, String artist, String isrc) {
        File dir = getAudioCacheDir(ctx);
        if (dir == null || !dir.exists()) return null;
        String[] keys = {
                audioCacheVideoKey(videoId),
                audioCacheQueryKey(title, artist),
                audioCacheIsrcKey(isrc),
                audioCacheCanonicalSongKey(title, artist)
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
            File target = audioCacheFile(dir, canonicalKey);
            if (target != null) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
            File metadata = new File(dir, canonicalKey + ".meta");
            //noinspection ResultOfMethodCallIgnored
            metadata.delete();
            removeAliasesForCanonical(dir, canonicalKey);
        }
        //noinspection ResultOfMethodCallIgnored
        aliasFile.delete();
    }

    public static void evictCachedAudioFile(Context ctx, String videoId, String title, String artist) {
        evictCachedAudioFile(ctx, videoId, title, artist, "");
    }

    public static void evictCachedAudioFile(Context ctx, String videoId, String title, String artist, String isrc) {
        // Invalidation is also a cancellation boundary: a stale worker must not
        // publish a replacement after this method removes the current artifact.
        cancelAudioCacheDownload(videoId, title, artist, isrc);
        File dir = getAudioCacheDir(ctx);
        if (dir == null || !dir.exists()) return;
        synchronized (AUDIO_CACHE_LOCK) {
            Set<String> removedCanonicalKeys = new java.util.HashSet<>();
            deleteAudioCacheKey(dir, audioCacheVideoKey(videoId), removedCanonicalKeys);
            deleteAudioCacheKey(dir, audioCacheQueryKey(title, artist), removedCanonicalKeys);
            deleteAudioCacheKey(dir, audioCacheIsrcKey(isrc), removedCanonicalKeys);
            deleteAudioCacheKey(dir, audioCacheCanonicalSongKey(title, artist), removedCanonicalKeys);
        }
    }

    private static void deleteAudioCacheArtifact(File dir, String canonicalKey) {
        if (dir == null || canonicalKey == null || canonicalKey.isEmpty()) return;
        File target = audioCacheFile(dir, canonicalKey);
        if (target != null) {
            //noinspection ResultOfMethodCallIgnored
            target.delete();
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
                if (file == null || !file.isFile() || !file.getName().endsWith(".m4a")) continue;
                String name = file.getName();
                String canonicalKey = name.substring(0, name.length() - 4);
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
                String canonicalKey = name.substring(0, name.length() - 4);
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
        Set<AudioCacheDownload> states = new java.util.HashSet<>();
        synchronized (AUDIO_CACHE_LOCK) {
            for (String key : audioCacheKeys(videoId, title, artist, isrc)) {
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
        if (ctx == null || streamUrl == null || streamUrl.isEmpty()) return;
        // Never attempt to cache infinite live radio streams or playlist manifests.
        // Decode proxy query URLs first so /api/stream?url=...radio... is covered too.
        String decodedCacheUrl = streamUrl;
        try {
            decodedCacheUrl = java.net.URLDecoder.decode(streamUrl, "UTF-8");
        } catch (Exception ignored) {}
        String lowCacheUrl = decodedCacheUrl.toLowerCase(java.util.Locale.ROOT);
        if (lowCacheUrl.contains("/radio/") || lowCacheUrl.contains(":8000/") || lowCacheUrl.contains(":8080/")
                || lowCacheUrl.contains(".pls") || lowCacheUrl.contains(".m3u")) {
            return;
        }
        if (getCachedAudioFile(ctx, videoId, title, artist, isrc) != null) return;
        final String canonicalKey = canonicalAudioCacheKey(videoId, title, artist, isrc);
        final Set<String> cacheKeys = audioCacheKeys(videoId, title, artist, isrc);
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
                File targetFile = audioCacheFile(dir, canonicalKey);
                if (isCompleteAudioCacheFile(targetFile)) return;
                if (targetFile != null && targetFile.exists()) {
                    // Remove only an invalid old final; the new bytes still land in a temp file.
                    //noinspection ResultOfMethodCallIgnored
                    targetFile.delete();
                }
                // Never open a second competing HTTP download connection to googlevideo.com while
                // ExoPlayer is actively streaming that single-session token (prevents ~1-minute stream cutoffs).
                // Instead, resolve a non-competing cache download URL via Cloudflare edge or a separate source.
                String downloadUrl = streamUrl;
                String downloadUa = userAgent != null && !userAgent.isEmpty() ? userAgent : DEFAULT_UA;
                boolean isGoogleStream = streamUrl.contains("googlevideo.com")
                        || streamUrl.toLowerCase(java.util.Locale.ROOT).contains("googlevideo.com")
                        || streamUrl.contains("c=IOS")
                        || streamUrl.contains("c=ANDROID&")
                        || isOneMinuteCappedGoogleVideoUrl(streamUrl);
                if (isGoogleStream) {
                    downloadUrl = "";
                    try {
                        StringBuilder dlSb = new StringBuilder(CLOUDFLARE_BACKEND_BASE + "/api/download?allowPreview=0");
                        if (videoId != null && !videoId.trim().isEmpty()) {
                            dlSb.append("&v=").append(java.net.URLEncoder.encode(videoId.trim(), "UTF-8"));
                        }
                        if (title != null && !title.trim().isEmpty()) {
                            dlSb.append("&title=").append(java.net.URLEncoder.encode(title.trim(), "UTF-8"));
                        }
                        if (artist != null && !artist.trim().isEmpty()) {
                            dlSb.append("&artist=").append(java.net.URLEncoder.encode(artist.trim(), "UTF-8"));
                        }
                        if (isrc != null && !isrc.trim().isEmpty()) {
                            dlSb.append("&isrc=").append(java.net.URLEncoder.encode(isrc.trim(), "UTF-8"));
                        }
                        downloadUrl = dlSb.toString();
                        downloadUa = DEFAULT_UA;
                    } catch (Exception ignored) {}
                }
                if (downloadUrl.isEmpty()) return;

                boolean downloaded = false;
                for (int attempt = 0; attempt < 2 && !downloaded && !state.cancelled; attempt++) {
                    if (attempt == 1) {
                        if (!isGoogleStream) break;
                        // Fallback to an independent alternative resolved stream only if it is
                        // strictly different from ExoPlayer's active streaming URL and uncapped.
                        ResolvedStream alt = resolveYoutubeStreamStatic(videoId, "", title, artist, expectedDurationMs, null, isrc, sharedResolvePool);
                        if (alt == null || alt.url == null || alt.url.isEmpty()
                                || alt.url.equals(streamUrl)
                                || isOneMinuteCappedGoogleVideoUrl(alt.url)
                                || alt.url.toLowerCase(java.util.Locale.ROOT).contains("googlevideo.com")) {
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
                        long written = 0L;
                        try (InputStream in = con.getInputStream();
                             FileOutputStream fos = new FileOutputStream(tmpFile)) {
                            byte[] buf = new byte[32768];
                            int n;
                            while (!state.cancelled && (n = in.read(buf)) > 0) {
                                fos.write(buf, 0, n);
                                written += n;
                                if (written > 45L * 1024L * 1024L) break;
                            }
                            fos.flush();
                        }
                        boolean completeEnough = !state.cancelled
                                && written >= MIN_UNCAPPED_AUDIO_CACHE_BYTES
                                && written < 45L * 1024L * 1024L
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
                                    // Same-directory rename publishes the only completed artifact atomically;
                                    // aliases are metadata pointers, never copied audio files.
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

    public static void invalidateResolvedCache(String videoId) {
        if (videoId != null && !videoId.trim().isEmpty()) {
            resolvedCache.remove(videoId.trim());
        }
    }

    public static void invalidateResolvedCacheForTrack(String videoId, String title, String artist, String failedUrl) {
        if (videoId != null && !videoId.trim().isEmpty()) {
            resolvedCache.remove(videoId.trim());
        }
        String qKey = queryCacheKey(title, artist);
        if (!qKey.isEmpty()) {
            resolvedCache.remove(qKey);
        }
        if (failedUrl != null && !failedUrl.isEmpty()) {
            for (Map.Entry<String, CachedStream> entry : resolvedCache.entrySet()) {
                CachedStream cs = entry.getValue();
                if (cs != null && cs.stream != null && failedUrl.equals(cs.stream.url)) {
                    resolvedCache.remove(entry.getKey());
                }
            }
        }
    }

    private static ResolvedStream getCachedStream(String videoId) {
        if (videoId == null || videoId.trim().isEmpty()) return null;
        String key = videoId.trim();
        CachedStream cs = resolvedCache.get(key);
        if (cs == null) return null;
        if (cs.expiresAt <= System.currentTimeMillis() || (cs.stream != null && isStreamUrlNearExpiry(cs.stream.url))) {
            resolvedCache.remove(key);
            return null;
        }
        return cs.stream;
    }

    private static void putCachedStream(String videoId, ResolvedStream rs) {
        if (videoId == null || videoId.trim().isEmpty() || rs == null || rs.url == null || rs.url.isEmpty()) return;
        if (resolvedCache.size() > 200) {
            resolvedCache.clear();
        }
        resolvedCache.put(videoId.trim(), new CachedStream(rs, System.currentTimeMillis() + RESOLVED_CACHE_TTL_MS));
    }

    private static String queryCacheKey(String title, String artist) {
        if (title == null || title.trim().isEmpty()) return "";
        String t = title.trim().toLowerCase();
        String a = artist != null ? artist.trim().toLowerCase() : "";
        return "q:" + t + "|" + a;
    }

    public static void preloadStream(String primaryVid, String candidatesCsv, String title, String artist) {
        preloadStream(primaryVid, candidatesCsv, title, artist, "");
    }

    public static void preloadStream(String primaryVid, String candidatesCsv, String title, String artist, String isrc) {
        if ((primaryVid == null || primaryVid.trim().isEmpty()) && (title == null || title.trim().isEmpty())) return;
        ResolvedStream existing = (primaryVid != null && !primaryVid.trim().isEmpty()) ? getCachedStream(primaryVid) : null;
        String qKey = queryCacheKey(title, artist);
        if (existing == null && !qKey.isEmpty()) existing = getCachedStream(qKey);
        if (existing != null) {
            prefetchHeadBytesAsync(existing.url, existing.userAgent);
            MuchiAudioService svc = activeServiceInstance;
            if (svc != null) svc.ticker.post(svc::syncExoPlayerNextMediaItem);
            return;
        }
        sharedResolvePool.execute(() -> {
            try {
                ResolvedStream rs = resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, 0L, null, isrc, sharedResolvePool);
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
        public ResolvedStream(String url, String userAgent, long durationMs) {
            this(url, userAgent, durationMs, "audio/mp4", "");
        }
        public ResolvedStream(String url, String userAgent, long durationMs, String mimeType) {
            this(url, userAgent, durationMs, mimeType, "");
        }
        public ResolvedStream(String url, String userAgent, long durationMs, String mimeType, String videoId) {
            this.url = url;
            this.userAgent = userAgent;
            this.durationMs = durationMs;
            this.mimeType = mimeType != null && !mimeType.isEmpty() ? mimeType : "audio/mp4";
            this.videoId = videoId != null ? videoId : "";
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
        if (gotTitle == null || gotTitle.trim().isEmpty()) {
            return true;
        }
        String wantTitleRaw = expectedTitle != null ? expectedTitle.trim().toLowerCase() : "";
        String wantArtistRaw = expectedArtist != null ? expectedArtist.trim().toLowerCase() : "";
        String gotT = gotTitle.trim().toLowerCase();
        String gotA = gotAuthor != null ? gotAuthor.trim().toLowerCase() : "";
        String gotD = gotShortDesc != null ? gotShortDesc.trim().toLowerCase() : "";
        String combinedMeta = (gotT + " " + gotA + " " + gotD).replaceAll("[^a-z0-9]+", " ").trim();

        boolean wantIsRemix = (wantTitleRaw + " " + wantArtistRaw).matches(".*\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|edit|remake|karaoke|instrumental|live|acoustic|lullaby|8-bit|orchestra|symphony|piano)\\b.*");
        if (!wantIsRemix) {
            if ((gotT + " " + gotA).matches(".*\\b(remix|re-mix|bootleg|flip|mashup|cover|sped\\s*up|slowed|reverb|nightcore|8d|bass\\s*boosted|karaoke|instrumental|tribute|parody|reaction|ringtone|lullaby|8-bit|bardcore|medieval|symphony|orchestra)\\b.*")) {
                return false;
            }
        }

        if (!wantTitleRaw.isEmpty()) {
            String strippedWantTitle = java.text.Normalizer.normalize(wantTitleRaw, java.text.Normalizer.Form.NFD)
                    .replaceAll("\\p{M}+", "")
                    .toLowerCase(java.util.Locale.ROOT)
                    .replaceAll("\\s*[\\[(][^)\\]]*[)\\]]", " ")
                    .replaceAll("\\b(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remastered|version)\\b.*$", " ");
            String coreWantTitle = strippedWantTitle.replaceAll("[^a-z0-9]+", " ").trim();
            String gotNorm = java.text.Normalizer.normalize(gotT, java.text.Normalizer.Form.NFD)
                    .replaceAll("\\p{M}+", "")
                    .toLowerCase(java.util.Locale.ROOT);
            String gotTitleFullClean = gotNorm.replaceAll("[^a-z0-9]+", " ").trim();
            String gotTitleCoreClean = gotNorm
                    .replaceAll("\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|official|audio|video|lyrics?|remaster(?:ed)?|version)[^)\\]]*[)\\]]", " ")
                    .replaceAll("\\b(?:feat\\.?|ft\\.?|featuring)\\b.*$", " ")
                    .replaceAll("[^a-z0-9]+", " ")
                    .trim();
            if (!coreWantTitle.isEmpty() && !gotTitleFullClean.isEmpty()) {
                Set<String> gotWords = new java.util.HashSet<>(java.util.Arrays.asList(gotTitleFullClean.split("\\s+")));
                if (!gotTitleCoreClean.isEmpty()) {
                    gotWords.addAll(java.util.Arrays.asList(gotTitleCoreClean.split("\\s+")));
                }
                String[] rawTitleWords = coreWantTitle.split("\\s+");
                List<String> titleWords = new ArrayList<>();
                for (String w : rawTitleWords) {
                    if (!w.isEmpty() && !w.matches("^(the|and|for|with|from)$")) {
                        titleWords.add(w);
                    }
                }
                if (titleWords.isEmpty()) {
                    for (String w : rawTitleWords) {
                        if (!w.isEmpty()) titleWords.add(w);
                    }
                }
                if (!titleWords.isEmpty()) {
                    int matchedWords = 0;
                    for (String w : titleWords) {
                        if (w.length() <= 3 ? gotWords.contains(w) : (gotWords.contains(w) || gotTitleFullClean.contains(w))) {
                            matchedWords++;
                        }
                    }
                    int required = titleWords.size() <= 2
                            ? titleWords.size()
                            : Math.max(2, (titleWords.size() + 1) / 2);
                    if (matchedWords < required) {
                        return false;
                    }
                }
            }
        }

        if (!wantArtistRaw.isEmpty() && !wantArtistRaw.matches("^(youtube|unknown|various artists|artist|muchi)$")) {
            String[] artistCandidates = wantArtistRaw
                    .replaceAll("\\s*[\\[(][^)\\]]*[)\\]]", " ")
                    .split("(?i)\\s*(?:,|&|/|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b|\\bx\\b)\\s*");
            boolean anyArtistChecked = false;
            boolean anyArtistMatched = false;
            String combinedNoSpace = combinedMeta.replace(" ", "");
            for (String rawCand : artistCandidates) {
                String candArtist = rawCand != null ? rawCand.replaceAll("[^a-z0-9]+", " ").trim() : "";
                if (candArtist.length() < 2) continue;
                anyArtistChecked = true;
                String candNoSpace = candArtist.replace(" ", "");
                if (combinedMeta.contains(candArtist) || (!candNoSpace.isEmpty() && combinedNoSpace.contains(candNoSpace))) {
                    anyArtistMatched = true;
                    break;
                }
                String[] artTokens = candArtist.split("\\s+");
                int sigArtTokens = 0;
                int matchedArtTokens = 0;
                for (String tok : artTokens) {
                    if (tok.length() >= 3 && !tok.matches("^(the|and|band|dj|mc|lil|young)$")) {
                        sigArtTokens++;
                        if (combinedMeta.contains(tok)) matchedArtTokens++;
                    }
                }
                if (sigArtTokens > 0 && matchedArtTokens == sigArtTokens) {
                    anyArtistMatched = true;
                    break;
                }
            }
            if (anyArtistChecked && !anyArtistMatched) {
                return false;
            }
        }
        return true;
    }

    public static ResolvedStream resolveStreamForDownload(String primaryVid, String candidatesCsv, String title, String artist) {
        return resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, sharedResolvePool);
    }

    public static ResolvedStream resolveStreamForDownload(String primaryVid, String candidatesCsv, String title, String artist, String isrc) {
        return resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, 0L, null, isrc, sharedResolvePool);
    }

    private ResolvedStream resolveYoutubeStreamOnDevice(String primaryVid, String candidatesCsv, String title, String artist) {
        return resolveYoutubeStreamOnDevice(primaryVid, candidatesCsv, title, artist, "");
    }

    private ResolvedStream resolveYoutubeStreamOnDevice(String primaryVid, String candidatesCsv, String title, String artist, String isrc) {
        return resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, currentDurationMs, failedVideoIds, isrc, sharedResolvePool);
    }

    private static ResolvedStream resolveYoutubeStreamStatic(String primaryVid, String candidatesCsv, String title, String artist, ExecutorService pool) {
        return resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, 0L, null, "", pool);
    }

    private static ResolvedStream resolveYoutubeStreamStatic(String primaryVid, String candidatesCsv, String title, String artist, String isrc, ExecutorService pool) {
        return resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, 0L, null, isrc, pool);
    }

    private static ResolvedStream resolveYoutubeStreamStatic(String primaryVid, String candidatesCsv, String title, String artist,
                                                             long expectedDurationMs, Set<String> excludedVids, ExecutorService pool) {
        return resolveYoutubeStreamStatic(primaryVid, candidatesCsv, title, artist, expectedDurationMs, excludedVids, "", pool);
    }

    private static ResolvedStream resolveYoutubeStreamStatic(String primaryVid, String candidatesCsv, String title, String artist,
                                                             long expectedDurationMs, Set<String> excludedVids, String isrc, ExecutorService pool) {
        String qKey = queryCacheKey(title, artist);
        boolean hasExclusions = excludedVids != null && !excludedVids.isEmpty();
        if (primaryVid != null && !primaryVid.trim().isEmpty() && (!hasExclusions || !excludedVids.contains(primaryVid.trim()))) {
            ResolvedStream cachedHit = getCachedStream(primaryVid);
            if (cachedHit != null && isDurationAcceptableStatic(cachedHit.durationMs, expectedDurationMs)) return cachedHit;
        }
        if (!qKey.isEmpty() && !hasExclusions) {
            ResolvedStream cachedQ = getCachedStream(qKey);
            if (cachedQ != null && isDurationAcceptableStatic(cachedQ.durationMs, expectedDurationMs)) return cachedQ;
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
            ResolvedStream cachedCand = getCachedStream(vid);
            if (cachedCand != null && isDurationAcceptableStatic(cachedCand.durationMs, expectedDurationMs)) {
                if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, cachedCand);
                if (!qKey.isEmpty()) putCachedStream(qKey, cachedCand);
                return cachedCand;
            }
        }

        // Always use the unbounded sharedResolvePool for concurrent child tasks so calling
        // from a single-threaded executor (like resolveExecutor) never deadlocks!
        final ExecutorService exec = sharedResolvePool;
        final String cleanTitle = title != null ? title.trim() : "";
        final String cleanArtist = artist != null ? artist.trim() : "";
        final String cleanIsrc = isrc != null ? isrc.trim() : "";

        // Always kick off a fast standard YouTube WEB search concurrently when we have a song title
        // so if primaryVid is empty (iTunes/Deezer) or a gated VEVO/Topic video, playable official
        // audio/lyric videoIds are ready in ~350ms with zero sequential delay!
        java.util.concurrent.Future<List<String>> searchFuture = null;
        if (!cleanTitle.isEmpty()) {
            final String searchQ = (cleanTitle + " " + cleanArtist).trim();
            searchFuture = exec.submit(() -> searchInnertubeVideoIdsStatic(searchQ));
        }

        // Parallelize Cloudflare edge stream probing immediately alongside candidate probing
        java.util.concurrent.Future<ResolvedStream> earlyCfFuture = null;
        if (!cleanTitle.isEmpty() || (primaryVid != null && !primaryVid.trim().isEmpty())) {
            final String earlyVid = (primaryVid != null && !primaryVid.trim().isEmpty()) ? primaryVid.trim() : (!vids.isEmpty() ? vids.get(0) : "");
            final String earlyCands = (candidatesCsv != null && !candidatesCsv.trim().isEmpty())
                    ? candidatesCsv
                    : android.text.TextUtils.join(",", vids.subList(0, Math.min(6, vids.size())));
            earlyCfFuture = exec.submit(() -> probeCloudflareBackendStatic(earlyVid, earlyCands, cleanTitle, cleanArtist, expectedDurationMs, cleanIsrc));
        }

        // Probe available candidate videoIds in parallel (up to 5 concurrently)
        if (!vids.isEmpty()) {
            ResolvedStream directHit = probeMultipleVideoIdsParallel(vids, Math.min(5, vids.size()), expectedDurationMs, cleanTitle, cleanArtist, exec);
            if (directHit != null) {
                if (searchFuture != null) searchFuture.cancel(true);
                if (earlyCfFuture != null) earlyCfFuture.cancel(true);
                if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, directHit);
                if (!qKey.isEmpty()) putCachedStream(qKey, directHit);
                return directHit;
            }
        }

        // Check if parallel Cloudflare probe finished before waiting on long search
        if (earlyCfFuture != null) {
            try {
                ResolvedStream cfEarly = earlyCfFuture.get(160, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (cfEarly != null && cfEarly.url != null && !cfEarly.url.isEmpty()) {
                    if (searchFuture != null) searchFuture.cancel(true);
                    if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, cfEarly);
                    if (!qKey.isEmpty()) putCachedStream(qKey, cfEarly);
                    return cfEarly;
                }
            } catch (Exception ignored) {}
        }

        // Check results from concurrent YouTube search and probe top candidates in parallel
        if (!cleanTitle.isEmpty()) {
            List<String> searched = null;
            if (searchFuture != null) {
                try {
                    searched = searchFuture.get(1600, java.util.concurrent.TimeUnit.MILLISECONDS);
                } catch (Exception ignored) {
                    searchFuture.cancel(true);
                }
            }
            if (earlyCfFuture != null && earlyCfFuture.isDone()) {
                try {
                    ResolvedStream cfReady = earlyCfFuture.get();
                    if (cfReady != null && cfReady.url != null && !cfReady.url.isEmpty()) {
                        if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, cfReady);
                        if (!qKey.isEmpty()) putCachedStream(qKey, cfReady);
                        return cfReady;
                    }
                } catch (Exception ignored) {}
            }
            if (searched == null || searched.isEmpty()) {
                String q = (cleanTitle + " " + cleanArtist).trim();
                searched = searchInnertubeVideoIdsStatic(q);
            }
            List<String> freshSearchVids = new ArrayList<>();
            if (searched != null) {
                for (String svid : searched) {
                    if (svid != null && !svid.isEmpty() && !vids.contains(svid) && !freshSearchVids.contains(svid)
                            && (!hasExclusions || !excludedVids.contains(svid))) {
                        freshSearchVids.add(svid);
                        vids.add(svid);
                    }
                }
            }
            if (!freshSearchVids.isEmpty()) {
                ResolvedStream searchHit = probeMultipleVideoIdsParallel(freshSearchVids, Math.min(8, freshSearchVids.size()), expectedDurationMs, cleanTitle, cleanArtist, exec);
                if (searchHit != null) {
                    if (earlyCfFuture != null) earlyCfFuture.cancel(true);
                    if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, searchHit);
                    if (!qKey.isEmpty()) putCachedStream(qKey, searchHit);
                    return searchHit;
                }
            }
        }

        // Fast parallel fallback: reuse completed/in-flight Cloudflare probe and Piped instances concurrently
        // (Never call SoundCloud or Audius fallbacks here so YouTube/iTunes/Deezer tracks never play remixes)
        if (earlyCfFuture != null) {
            try {
                ResolvedStream cfDone = earlyCfFuture.isDone()
                        ? earlyCfFuture.get()
                        : earlyCfFuture.get(900, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (cfDone != null && cfDone.url != null && !cfDone.url.isEmpty()) {
                    if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, cfDone);
                    if (!qKey.isEmpty()) putCachedStream(qKey, cfDone);
                    return cfDone;
                }
            } catch (Exception ignored) {}
        }
        java.util.concurrent.CompletionService<ResolvedStream> fallbackRace =
                new java.util.concurrent.ExecutorCompletionService<>(exec);
        List<java.util.concurrent.Future<ResolvedStream>> fbFutures = new ArrayList<>();
        final String cfVid = !vids.isEmpty() ? vids.get(0) : (primaryVid != null ? primaryVid.trim() : "");
        final String effectiveCandsCsv = (candidatesCsv != null && !candidatesCsv.trim().isEmpty())
                ? candidatesCsv
                : android.text.TextUtils.join(",", vids.subList(0, Math.min(6, vids.size())));
        fbFutures.add(fallbackRace.submit(() -> probeCloudflareBackendStatic(cfVid, effectiveCandsCsv, cleanTitle, cleanArtist, expectedDurationMs, cleanIsrc)));
        for (int i = 0; i < Math.min(3, vids.size()); i++) {
            final String pVid = vids.get(i);
            fbFutures.add(fallbackRace.submit(() -> probePipedForVideoStatic(pVid, expectedDurationMs, cleanTitle, cleanArtist)));
        }
        try {
            for (int i = 0; i < fbFutures.size(); i++) {
                java.util.concurrent.Future<ResolvedStream> done =
                        fallbackRace.poll(4200, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (done == null) break;
                try {
                    ResolvedStream rs = done.get();
                    if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                        if (primaryVid != null && !primaryVid.trim().isEmpty()) putCachedStream(primaryVid, rs);
                        if (!qKey.isEmpty()) putCachedStream(qKey, rs);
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

    private static ResolvedStream probeMultipleVideoIdsParallel(List<String> videoIds, int maxConcurrent, long expectedDurationMs, String expectedTitle, String expectedArtist, ExecutorService pool) {
        if (videoIds == null || videoIds.isEmpty()) return null;
        int count = Math.min(maxConcurrent, videoIds.size());
        final ExecutorService exec = pool != null ? pool : sharedResolvePool;
        java.util.concurrent.CompletionService<ResolvedStream> race =
                new java.util.concurrent.ExecutorCompletionService<>(exec);
        List<java.util.concurrent.Future<ResolvedStream>> futures = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            final String vid = videoIds.get(i);
            futures.add(race.submit(() -> {
                ResolvedStream cached = getCachedStream(vid);
                if (cached != null && isDurationAcceptableStatic(cached.durationMs, expectedDurationMs)) return cached;
                ResolvedStream r = probeInnertubeForVideoStatic(vid, expectedDurationMs, expectedTitle, expectedArtist, exec);
                if (r != null) putCachedStream(vid, r);
                return r;
            }));
        }
        long deadlineMs = System.currentTimeMillis() + 2600L;
        try {
            // Return the very first valid resolved stream via CompletionService so dead/slow
            // candidate videoIds never block fast winners.
            for (int i = 0; i < count; i++) {
                long waitMs = Math.max(50L, deadlineMs - System.currentTimeMillis());
                java.util.concurrent.Future<ResolvedStream> done =
                        race.poll(waitMs, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (done == null) break;
                try {
                    ResolvedStream rs = done.get();
                    if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                        return rs;
                    }
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {
        } finally {
            for (java.util.concurrent.Future<ResolvedStream> f : futures) {
                f.cancel(true);
            }
        }
        return null;
    }

    private static ResolvedStream probeInnertubeForVideoStatic(String videoId, long expectedDurationMs, String expectedTitle, String expectedArtist, ExecutorService pool) {
        if (videoId == null || videoId.isEmpty()) return null;
        // Tier 1: Race ANDROID_VR (1.61.48 & 1.60.19) and ANDROID_TESTSUITE (1.9) first!
        // Unlike IOS/ANDROID profiles (which enforce a 1MB open-ended Range ceiling on googlevideo),
        // ANDROID_VR and ANDROID_TESTSUITE return full-length streams that play from 0:00 to end
        // without mid-song range cutoffs.
        String[][] primaryProfiles = new String[][] {
            {
                "28",
                "1.61.48",
                "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
                "{\"context\":{\"client\":{\"clientName\":\"ANDROID_VR\",\"clientVersion\":\"1.61.48\",\"androidSdkVersion\":32,\"osName\":\"Android\",\"osVersion\":\"12L\",\"deviceMake\":\"Oculus\",\"deviceModel\":\"Quest 3\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"" + videoId + "\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            },
            {
                "28",
                "1.60.19",
                "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
                "{\"context\":{\"client\":{\"clientName\":\"ANDROID_VR\",\"clientVersion\":\"1.60.19\",\"androidSdkVersion\":32,\"osName\":\"Android\",\"osVersion\":\"12L\",\"deviceMake\":\"Oculus\",\"deviceModel\":\"Quest 3\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"" + videoId + "\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            },
            {
                "30",
                "1.9",
                "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip",
                "{\"context\":{\"client\":{\"clientName\":\"ANDROID_TESTSUITE\",\"clientVersion\":\"1.9\",\"androidSdkVersion\":30,\"osName\":\"Android\",\"osVersion\":\"11\",\"hl\":\"en\",\"gl\":\"US\"}},\"videoId\":\"" + videoId + "\",\"contentCheckOk\":true,\"racyCheckOk\":true}"
            }
        };
        ResolvedStream hit = probeInnertubeBatchStatic(videoId, primaryProfiles, expectedDurationMs, expectedTitle, expectedArtist, sharedResolvePool);
        return hit;
    }

    private static ResolvedStream probeInnertubeBatchStatic(final String videoId, String[][] profiles, final long expectedDurationMs, final String expectedTitle, final String expectedArtist, ExecutorService pool) {
        java.util.concurrent.CompletionService<ResolvedStream> ecs =
                new java.util.concurrent.ExecutorCompletionService<>(pool != null ? pool : sharedResolvePool);
        List<java.util.concurrent.Future<ResolvedStream>> futures = new ArrayList<>();
        for (String[] prof : profiles) {
            final String clientId = prof[0];
            final String clientVer = prof[1];
            final String ua = prof[2];
            final String body = prof[3];
            futures.add(ecs.submit(() -> {
                HttpURLConnection con = null;
                try {
                    con = (HttpURLConnection) new URL("https://www.youtube.com/youtubei/v1/player?prettyPrint=false").openConnection();
                    con.setRequestMethod("POST");
                    con.setConnectTimeout(2500);
                    con.setReadTimeout(3000);
                    con.setDoOutput(true);
                    con.setRequestProperty("Content-Type", "application/json");
                    con.setRequestProperty("X-YouTube-Client-Name", clientId);
                    con.setRequestProperty("X-YouTube-Client-Version", clientVer);
                    con.setRequestProperty("User-Agent", ua);
                    byte[] outBytes = body.getBytes(StandardCharsets.UTF_8);
                    try (OutputStream os = con.getOutputStream()) {
                        os.write(outBytes);
                    }
                    if (con.getResponseCode() == 200) {
                        String jsonStr = readStreamString(con.getInputStream());
                        JSONObject root = new JSONObject(jsonStr);
                        JSONObject playability = root.optJSONObject("playabilityStatus");
                        String status = playability != null ? playability.optString("status", "OK") : "OK";
                        if (!"OK".equals(status)) return null;
                        JSONObject streamingData = root.optJSONObject("streamingData");
                        if (streamingData == null) return null;
                        JSONArray adaptive = streamingData.optJSONArray("adaptiveFormats");
                        if (adaptive == null || adaptive.length() == 0) return null;

                        String bestM4aUrl = "";
                        int bestM4aBitrate = -1;
                        String bestOpusUrl = "";
                        int bestOpusBitrate = -1;

                        for (int i = 0; i < adaptive.length(); i++) {
                            JSONObject fmt = adaptive.optJSONObject(i);
                            if (fmt == null) continue;
                            String u = fmt.optString("url", "");
                            String mime = fmt.optString("mimeType", "").toLowerCase();
                            int br = fmt.optInt("bitrate", 0);
                            if (u.isEmpty() || !mime.startsWith("audio/")) continue;
                            if (mime.contains("mp4") || mime.contains("m4a")) {
                                if (br > bestM4aBitrate) {
                                    bestM4aBitrate = br;
                                    bestM4aUrl = u;
                                }
                            } else if (mime.contains("webm") || mime.contains("opus")) {
                                if (br > bestOpusBitrate) {
                                    bestOpusBitrate = br;
                                    bestOpusUrl = u;
                                }
                            }
                        }

                        // Prefer AAC/M4A (itag 140, ~128kbps) when available (>=96kbps) so ExoPlayer gets an MP4
                        // sidx index for instant range-request seeking and never hits WebM Cues seek stalls.
                        boolean useM4a = !bestM4aUrl.isEmpty() && (bestOpusUrl.isEmpty() || bestM4aBitrate >= 96000);
                        String chosen = useM4a ? bestM4aUrl : (!bestOpusUrl.isEmpty() ? bestOpusUrl : bestM4aUrl);
                        String chosenMime = useM4a || bestOpusUrl.isEmpty() ? "audio/mp4" : "audio/webm";
                        if (!chosen.isEmpty()) {
                            long durMs = 0L;
                            String vdTitle = "";
                            String vdAuthor = "";
                            String vdShortDesc = "";
                            JSONObject vd = root.optJSONObject("videoDetails");
                            if (vd != null) {
                                durMs = vd.optLong("lengthSeconds", 0L) * 1000L;
                                vdTitle = vd.optString("title", "");
                                vdAuthor = vd.optString("author", "");
                                vdShortDesc = vd.optString("shortDescription", "");
                            }
                            if (!isVideoMetadataAcceptableStatic(vdTitle, vdAuthor, vdShortDesc, expectedTitle, expectedArtist)) {
                                return null;
                            }
                            if (durMs <= 0) {
                                durMs = extractDurationMsFromUrl(chosen);
                            }
                            if (!isDurationAcceptableStatic(durMs, expectedDurationMs)) {
                                return null;
                            }
                            return new ResolvedStream(chosen, ua, durMs, chosenMime, videoId);
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (con != null) con.disconnect();
                }
                return null;
            }));
        }

        try {
            for (int i = 0; i < profiles.length; i++) {
                java.util.concurrent.Future<ResolvedStream> done =
                        ecs.poll(3500, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (done == null) break;
                try {
                    ResolvedStream rs = done.get();
                    if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                        return rs;
                    }
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {
        } finally {
            for (java.util.concurrent.Future<ResolvedStream> f : futures) {
                f.cancel(true);
            }
        }
        return null;
    }

    private static List<String> searchInnertubeVideoIdsStatic(String query) {
        List<String> out = new ArrayList<>();
        String cleanQ = query.replaceAll("(?i)\\bofficial\\s+audio\\b", "").replaceAll("\\s+", " ").trim();
        if (cleanQ.isEmpty()) cleanQ = query.trim();
        String safeCleanQ = cleanQ.replace("\\", "\\\\").replace("\"", "\\\"");
        String safeRawQ = (cleanQ + " official audio").replace("\\", "\\\\").replace("\"", "\\\"");

        // 1. Primary: Run YouTube WEB searches ("<cleanQ> official audio" + "<cleanQ> lyrics") concurrently
        //    so official audio/lyric IDs return in a single RTT instead of sequential stalls.
        String normalizedQueryWords = java.text.Normalizer.normalize(cleanQ, java.text.Normalizer.Form.NFD)
                .replaceAll("\\p{M}+", "")
                .toLowerCase(java.util.Locale.ROOT)
                .replaceAll("[^a-z0-9]+", " ")
                .trim();
        final List<String> qTokens = new ArrayList<>();
        for (String tok : normalizedQueryWords.split("\\s+")) {
            if (!tok.isEmpty() && !tok.matches("^(the|and|for|with|from|official|audio|lyrics?)$")) {
                qTokens.add(tok);
            }
        }
        String safeLyricQ = (cleanQ + " lyrics").replace("\\", "\\\\").replace("\"", "\\\"");
        String[] webQueries = safeRawQ.equals(safeCleanQ)
                ? new String[] { safeRawQ, safeLyricQ }
                : new String[] { safeRawQ, safeLyricQ, safeCleanQ };
        List<java.util.concurrent.Future<List<String>>> webSearchFutures = new ArrayList<>();
        for (final String webQuery : webQueries) {
            webSearchFutures.add(sharedResolvePool.submit(() -> {
                List<String> ids = new ArrayList<>();
                List<String> scoredHigh = new ArrayList<>();
                List<String> scoredLow = new ArrayList<>();
                HttpURLConnection con2 = null;
                try {
                    con2 = (HttpURLConnection) new URL("https://www.youtube.com/youtubei/v1/search?prettyPrint=false").openConnection();
                    con2.setRequestMethod("POST");
                    con2.setConnectTimeout(1800);
                    con2.setReadTimeout(2200);
                    con2.setDoOutput(true);
                    con2.setRequestProperty("Content-Type", "application/json");
                    con2.setRequestProperty("Origin", "https://www.youtube.com");
                    con2.setRequestProperty("Referer", "https://www.youtube.com/");
                    con2.setRequestProperty("User-Agent", DEFAULT_UA);
                    String payload = "{\"context\":{\"client\":{\"clientName\":\"WEB\",\"clientVersion\":\"2.20240815.00.00\",\"hl\":\"en\",\"gl\":\"US\"}},\"query\":\"" + webQuery + "\"}";
                    try (OutputStream os = con2.getOutputStream()) {
                        os.write(payload.getBytes(StandardCharsets.UTF_8));
                    }
                    if (con2.getResponseCode() == 200) {
                        String text = readStreamString(con2.getInputStream());
                        java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"videoRenderer\"\\s*:\\s*\\{\\s*\"videoId\"\\s*:\\s*\"([A-Za-z0-9_-]{11})\"").matcher(text);
                        while (m.find() && (scoredHigh.size() + scoredLow.size()) < 10) {
                            String vid = m.group(1);
                            if (vid == null || scoredHigh.contains(vid) || scoredLow.contains(vid)) continue;
                            int endIdx = Math.min(text.length(), m.end() + 700);
                            String snippet = text.substring(m.end(), endIdx)
                                    .replaceAll("[^A-Za-z0-9]+", " ")
                                    .toLowerCase(java.util.Locale.ROOT);
                            Set<String> snipWords = new java.util.HashSet<>(java.util.Arrays.asList(snippet.trim().split("\\s+")));
                            int hits = 0;
                            for (String qt : qTokens) {
                                if (snipWords.contains(qt)) hits++;
                            }
                            if (qTokens.isEmpty() || hits >= Math.min(2, qTokens.size())) {
                                scoredHigh.add(vid);
                            } else {
                                scoredLow.add(vid);
                            }
                        }
                        ids.addAll(scoredHigh);
                        ids.addAll(scoredLow);
                        if (ids.size() > 6) {
                            ids = new ArrayList<>(ids.subList(0, 6));
                        }
                        if (ids.isEmpty()) {
                            java.util.regex.Matcher mAny = java.util.regex.Pattern.compile("\"videoId\"\\s*:\\s*\"([A-Za-z0-9_-]{11})\"").matcher(text);
                            while (mAny.find() && ids.size() < 4) {
                                String vid = mAny.group(1);
                                if (vid != null && !ids.contains(vid)) ids.add(vid);
                            }
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (con2 != null) con2.disconnect();
                }
                return ids;
            }));
        }
        for (java.util.concurrent.Future<List<String>> wf : webSearchFutures) {
            try {
                List<String> chunk = wf.get(2300, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (chunk != null) {
                    for (String vid : chunk) {
                        if (vid != null && !out.contains(vid) && out.size() < 8) {
                            out.add(vid);
                        }
                    }
                }
            } catch (Exception ignored) {
                wf.cancel(true);
            }
        }
        if (out.size() >= 4) return out;

        // 2a. Secondary: YouTube Music WEB_REMIX Songs-shelf search (params: EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D)
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL("https://music.youtube.com/youtubei/v1/search?prettyPrint=false").openConnection();
            con.setRequestMethod("POST");
            con.setConnectTimeout(2200);
            con.setReadTimeout(2600);
            con.setDoOutput(true);
            con.setRequestProperty("Content-Type", "application/json");
            con.setRequestProperty("Origin", "https://music.youtube.com");
            con.setRequestProperty("Referer", "https://music.youtube.com/");
            con.setRequestProperty("User-Agent", DEFAULT_UA);
            String payload = "{\"context\":{\"client\":{\"clientName\":\"WEB_REMIX\",\"clientVersion\":\"1.20240814.01.00\",\"hl\":\"en\",\"gl\":\"US\"}},\"query\":\"" + safeCleanQ + "\",\"params\":\"EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D\"}";
            try (OutputStream os = con.getOutputStream()) {
                os.write(payload.getBytes(StandardCharsets.UTF_8));
            }
            if (con.getResponseCode() == 200) {
                String text = readStreamString(con.getInputStream());
                java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"videoId\"\\s*:\\s*\"([A-Za-z0-9_-]{11})\"").matcher(text);
                while (m.find() && out.size() < 6) {
                    String vid = m.group(1);
                    if (vid != null && !out.contains(vid)) out.add(vid);
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (con != null) con.disconnect();
        }
        return out;
    }

    private static final String CLOUDFLARE_BACKEND_BASE = "https://muchi.twiarimascord.workers.dev";

    private static ResolvedStream probeCloudflareBackendStatic(String primaryVid, String candidatesCsv, String title, String artist, long expectedDurationMs) {
        return probeCloudflareBackendStatic(primaryVid, candidatesCsv, title, artist, expectedDurationMs, "");
    }

    private static ResolvedStream probeCloudflareBackendStatic(String primaryVid, String candidatesCsv, String title, String artist, long expectedDurationMs, String isrc) {
        String vid = primaryVid != null ? primaryVid.trim() : "";
        String cleanTitle = title != null ? title.trim() : "";
        String cleanArtist = artist != null ? artist.trim() : "";
        String cleanIsrc = isrc != null ? isrc.trim() : "";
        if (vid.isEmpty() && cleanTitle.isEmpty() && cleanIsrc.isEmpty()) return null;
        HttpURLConnection con = null;
        try {
            StringBuilder sb = new StringBuilder(CLOUDFLARE_BACKEND_BASE + "/api/yt/stream?allowPreview=0");
            if (!vid.isEmpty()) {
                sb.append("&v=").append(java.net.URLEncoder.encode(vid, "UTF-8"));
            }
            if (!cleanTitle.isEmpty()) {
                sb.append("&title=").append(java.net.URLEncoder.encode(cleanTitle, "UTF-8"));
            }
            if (!cleanArtist.isEmpty()) {
                sb.append("&artist=").append(java.net.URLEncoder.encode(cleanArtist, "UTF-8"));
            }
            if (!cleanIsrc.isEmpty()) {
                sb.append("&isrc=").append(java.net.URLEncoder.encode(cleanIsrc, "UTF-8"));
            }
            if (candidatesCsv != null && !candidatesCsv.trim().isEmpty()) {
                sb.append("&candidates=").append(java.net.URLEncoder.encode(candidatesCsv.trim(), "UTF-8"));
            }
            con = (HttpURLConnection) new URL(sb.toString()).openConnection();
            con.setConnectTimeout(4000);
            con.setReadTimeout(5500);
            con.setRequestProperty("User-Agent", DEFAULT_UA);
            if (con.getResponseCode() == 200) {
                JSONObject root = new JSONObject(readStreamString(con.getInputStream()));
                if (root.optBoolean("isPreview", false)) return null;
                String srcProvider = root.optString("source", "").toLowerCase();
                if ("audius".equals(srcProvider) || "soundcloud".equals(srcProvider)) return null;
                String rawUrl = root.optString("url", "").trim();
                if (rawUrl.isEmpty()) return null;
                String fullUrl = rawUrl.startsWith("/") ? (CLOUDFLARE_BACKEND_BASE + rawUrl) : rawUrl;
                String directUrl = root.optString("directUrl", "").trim();
                String lowCheck = (fullUrl + " " + directUrl).toLowerCase();
                if (lowCheck.contains("sndcdn.com") || lowCheck.contains("audius.co") || lowCheck.contains("open-audio-validator")) {
                    return null;
                }
                if (isOneMinuteCappedGoogleVideoUrl(fullUrl) || isOneMinuteCappedGoogleVideoUrl(directUrl)) {
                    return null;
                }
                long durMs = root.optLong("duration", 0L) * 1000L;
                if (durMs <= 0L) {
                    durMs = extractDurationMsFromUrl(fullUrl);
                }
                if (!isDurationAcceptableStatic(durMs, expectedDurationMs)) return null;
                String mime = root.optString("mimeType", "audio/mp4");
                String resolvedVid = root.optString("videoId", vid);
                return new ResolvedStream(fullUrl, userAgentForStreamUrl(fullUrl), durMs, mime, resolvedVid);
            }
        } catch (Exception ignored) {
        } finally {
            if (con != null) con.disconnect();
        }
        return null;
    }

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
        String wantCore = coreTitle.toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
        String wantArt = coreArtist.toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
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
                    String gotTitle = item.optString("title", "").toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
                    JSONObject user = item.optJSONObject("user");
                    String gotUser = (user != null ? user.optString("username", "") : "").toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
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

    private static ResolvedStream probePipedForVideoStatic(String videoId, long expectedDurationMs, String expectedTitle, String expectedArtist) {
        String[] hosts = new String[] {
            "https://api.piped.private.coffee",
            "https://pipedapi.kavin.rocks",
            "https://pipedapi.adminforge.de"
        };
        for (String h : hosts) {
            HttpURLConnection con = null;
            try {
                con = (HttpURLConnection) new URL(h + "/streams/" + videoId).openConnection();
                con.setConnectTimeout(3500);
                con.setReadTimeout(4500);
                con.setRequestProperty("User-Agent", DEFAULT_UA);
                if (con.getResponseCode() == 200) {
                    JSONObject root = new JSONObject(readStreamString(con.getInputStream()));
                    if (!isVideoMetadataAcceptableStatic(root.optString("title", ""), root.optString("uploader", ""), "", expectedTitle, expectedArtist)) continue;
                    JSONArray streams = root.optJSONArray("audioStreams");
                    if (streams == null || streams.length() == 0) continue;
                    String bestUrl = "";
                    String bestMime = "audio/mp4";
                    int bestBr = -1;
                    String bestM4aUrl = "";
                    int bestM4aBr = -1;
                    for (int i = 0; i < streams.length(); i++) {
                        JSONObject s = streams.optJSONObject(i);
                        if (s == null) continue;
                        String u = s.optString("url", "");
                        String m = s.optString("mimeType", "audio/mp4");
                        int br = s.optInt("bitrate", 0);
                        if (u.isEmpty()) continue;
                        String lowM = m.toLowerCase();
                        if (lowM.contains("mp4") || lowM.contains("m4a") || lowM.contains("aac")) {
                            if (br > bestM4aBr) {
                                bestM4aBr = br;
                                bestM4aUrl = u;
                            }
                        }
                        if (br > bestBr) {
                            bestBr = br;
                            bestUrl = u;
                            bestMime = m;
                        }
                    }
                    if (!bestM4aUrl.isEmpty() && bestM4aBr >= 96000) {
                        bestUrl = bestM4aUrl;
                        bestMime = "audio/mp4";
                    }
                    if (!bestUrl.isEmpty()) {
                        long dur = root.optLong("duration", 0L) * 1000L;
                        if (!isDurationAcceptableStatic(dur, expectedDurationMs)) continue;
                        return new ResolvedStream(bestUrl, DEFAULT_UA, dur, bestMime, videoId);
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (con != null) con.disconnect();
            }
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
            String tok = part.toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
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
        String wantTitle = cleanTitle.toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
        String wantCore = coreTitle.toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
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
                        String gotTitle = rawItemTitle.toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
                        String strippedTitle = rawItemTitle
                                .replaceAll("(?i)\\s*[\\[(][^)\\]]*(?:feat\\.?|ft\\.?|featuring|with|from\\b|official|video|audio|lyric|remaster|version|hd|hq|4k|\\d+kbps|[A-Za-z0-9_-]{11})[^)\\]]*[)\\]]", "")
                                .replaceAll("(?i)\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", "")
                                .trim();
                        String gotCore = strippedTitle.toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
                        String[] dashSegments = strippedTitle.split("\\s+[-–—|]\\s+");
                        JSONObject user = item.optJSONObject("user");
                        String gotArtist = (user != null ? user.optString("name", "") + " " + user.optString("handle", "") : "")
                                .toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
                        String combinedArtistText = (gotArtist + " " + gotTitle).trim();
                        boolean titleMatch = (!wantTitle.isEmpty() && !gotTitle.isEmpty()
                                && (gotTitle.equals(wantTitle) || gotTitle.startsWith(wantTitle + " ")))
                                || (!wantCore.isEmpty() && !gotCore.isEmpty()
                                && (gotCore.equals(wantCore) || gotCore.startsWith(wantCore + " ")));
                        if (!titleMatch) {
                            for (String seg : dashSegments) {
                                String cleanSeg = seg.replaceAll("(?i)\\s+(?:feat\\.?|ft\\.?|featuring)\\s+.*$", "")
                                        .toLowerCase().replaceAll("[^a-z0-9]+", " ").trim();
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
