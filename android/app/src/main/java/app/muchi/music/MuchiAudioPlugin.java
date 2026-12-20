package app.muchi.music;

import android.Manifest;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.concurrent.ConcurrentLinkedQueue;

/**
 * MUCHI native background audio bridge (JS ↔ {@link MuchiAudioService}).
 *
 * JS API:
 *   play({url,title,artist,artwork,duration})  duration in ms
 *   pause()  resume()  stop()
 *   seekTo({position})                          ms
 *   emit({action,...})                          simple action passthrough
 *   checkNotificationPermission()
 *   requestNotificationPermission()
 *
 * Events emitted to JS:
 *   muchiControls  {message: play|pause|next|previous|seek|ended|error|stop, position}
 *   muchiProgress  {positionMs, durationMs, playing}
 */
@CapacitorPlugin(
        name = "MuchiAudio",
        permissions = {
                @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications"),
                @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "muchi_audio")
        }
)
public class MuchiAudioPlugin extends Plugin implements MuchiAudioService.PluginListener {

    public static final String NOTIFICATIONS_ALIAS = "notifications";
    private static final long BIND_TIMEOUT_MS = 8000;
    private static final java.util.Set<MuchiAudioPlugin> activeInstances =
            java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<>());

    private MuchiAudioService.LocalBinder service;
    private boolean bound = false;

    // Controls that arrive before the service is bound are replayed in order
    // on onServiceConnected so none is dropped when the user taps quickly.
    private final ConcurrentLinkedQueue<Runnable> pending = new ConcurrentLinkedQueue<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private PluginCall pendingPlay;
    private long pendingPlayAt = 0L;
    private Runnable bindTimeout;
    private volatile boolean playTimedOut = false;
    private volatile boolean appInForeground = true;

    private final ServiceConnection conn = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder ibinder) {
            service = (MuchiAudioService.LocalBinder) ibinder;
            service.setListener(MuchiAudioPlugin.this);
            bound = true;
            // Flush any queued controls in arrival order.
            Runnable r;
            while ((r = pending.poll()) != null) {
                try { r.run(); } catch (Exception ignored) {}
            }
            // Resolve a play() that was waiting on the bind.
            if (pendingPlay != null) {
                PluginCall pc = pendingPlay;
                pendingPlay = null;
                main.removeCallbacks(bindTimeout);
                pc.resolve();
            } else if (playTimedOut) {
                playTimedOut = false;
            }
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            service = null;
            bound = false;
        }
    };

    @Override
    public void load() {
        super.load();
        appInForeground = true;
        activeInstances.add(this);
        MuchiAudioService.setStaticListener(this);
        ensureService(null);
    }

    @Override
    protected void handleOnResume() {
        appInForeground = true;
        super.handleOnResume();
    }

    @Override
    protected void handleOnPause() {
        appInForeground = false;
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        activeInstances.remove(this);
        if (bindTimeout != null) main.removeCallbacks(bindTimeout);
        if (pendingPlay != null) {
            PluginCall pc = pendingPlay;
            pendingPlay = null;
            try { pc.resolve(); } catch (Exception ignored) {}
        }
        if (activeInstances.isEmpty()) {
            MuchiAudioService.setStaticListener(null);
        }
        if (service != null && activeInstances.isEmpty()) {
            try {
                service.setListener(null);
            } catch (Exception ignored) {}
        }
        if (bound) {
            try {
                getContext().unbindService(conn);
            } catch (Exception ignored) {}
            bound = false;
        }
        service = null;
        pending.clear();
    }

    private void ensureService(Runnable onBound) {
        MuchiAudioService.setStaticListener(this);
        if (service != null) {
            if (onBound != null) onBound.run();
            return;
        }
        if (onBound != null) pending.offer(onBound);
        if (bound) return;
        try {
            getContext().bindService(new Intent(getContext(), MuchiAudioService.class), conn, Context.BIND_AUTO_CREATE);
        } catch (Exception ignored) {
            pending.clear();
        }
    }

    private boolean startService(Intent i) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                ctx.startForegroundService(i);
                return true;
            } catch (Exception ignored) {
            }
        }
        try {
            ctx.startService(i);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static long readLong(PluginCall call, String key, long defaultValue) {
        if (call == null || call.getData() == null) return defaultValue;
        Object raw = call.getData().opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).longValue();
        }
        if (raw instanceof String) {
            try {
                return Math.round(Double.parseDouble((String) raw));
            } catch (Exception ignored) {}
        }
        Long val = call.getLong(key, defaultValue);
        return val != null ? val : defaultValue;
    }

    @PluginMethod
    public void play(PluginCall call) {
        String url = call.getString("url", "");
        String videoId = call.getString("videoId", "");
        String rawTitle = call.getString("title", "");
        if (url.isEmpty() && (!videoId.isEmpty() || !rawTitle.isEmpty())) {
            url = "yt:" + videoId;
        }
        if (url.isEmpty()) {
            call.reject("MuchiAudio: missing url");
            return;
        }
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_PLAY);
        i.putExtra(MuchiAudioService.EXTRA_URL, url);
        i.putExtra(MuchiAudioService.EXTRA_VIDEO_ID, videoId);
        i.putExtra(MuchiAudioService.EXTRA_CANDIDATES, call.getString("candidates", ""));
        i.putExtra(MuchiAudioService.EXTRA_ISRC, call.getString("isrc", ""));
        if (url.startsWith("content://")) {
            try {
                i.setData(android.net.Uri.parse(url));
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) {}
        }
        i.putExtra(MuchiAudioService.EXTRA_TITLE, call.getString("title", "Muchi"));
        i.putExtra(MuchiAudioService.EXTRA_ARTIST, call.getString("artist", ""));
        i.putExtra(MuchiAudioService.EXTRA_ARTWORK, call.getString("artwork", ""));
        i.putExtra(MuchiAudioService.EXTRA_DURATION_MS, readLong(call, "duration", 0L));
        i.putExtra(MuchiAudioService.EXTRA_POSITION_MS, readLong(call, "position", 0L));
        if (call.hasOption("volume")) {
            Double v = call.getDouble("volume", 100.0);
            i.putExtra(MuchiAudioService.EXTRA_VOLUME, v != null ? v.floatValue() : 100f);
        }
        if (call.hasOption("normalize")) {
            Boolean norm = call.getBoolean("normalize", false);
            i.putExtra(MuchiAudioService.EXTRA_NORMALIZE, norm != null && norm);
        }
        if (call.hasOption("speed")) {
            Double spd = call.getDouble("speed", 1.0);
            i.putExtra(MuchiAudioService.EXTRA_SPEED, spd != null ? spd.floatValue() : 1.0f);
        }
        if (call.hasOption("spatial")) {
            i.putExtra(MuchiAudioService.EXTRA_SPATIAL, call.getString("spatial", "phone"));
        }
        if (call.hasOption("quality")) {
            i.putExtra(MuchiAudioService.EXTRA_QUALITY, call.getString("quality", "auto"));
        }

        if (service != null) {
            try {
                if (!service.isForegroundStarted()) {
                    if (!startService(i)) {
                        service.playIntent(i);
                    }
                } else {
                    service.playIntent(i);
                }
                call.resolve();
                return;
            } catch (Exception ignored) {
                service = null; // binder dead — fall through to the cold path
            }
        }

        // Cold path: service not yet bound; start with full ACTION_PLAY intent.
        startService(i);

        // Resolve once the service connects; reject on timeout so web falls back.
        pendingPlay = call;
        pendingPlayAt = System.currentTimeMillis();
        playTimedOut = false;
        ensureService(null);
        if (bindTimeout != null) main.removeCallbacks(bindTimeout);
        bindTimeout = new Runnable() {
            @Override
            public void run() {
                bindTimeout = null;
                if (pendingPlay != null) {
                    PluginCall pc = pendingPlay;
                    pendingPlay = null;
                    playTimedOut = true;
                    try { pc.reject("muchi audio service did not connect"); } catch (Exception ignored) {}
                }
            }
        };
        main.postDelayed(bindTimeout, BIND_TIMEOUT_MS);
    }

    @PluginMethod
    public void preload(PluginCall call) {
        String videoId = call.getString("videoId", "");
        String candidates = call.getString("candidates", "");
        String title = call.getString("title", "");
        String artist = call.getString("artist", "");
        String isrc = call.getString("isrc", "");
        String quality = call.getString("quality", "auto");
        MuchiAudioService.preloadStream(videoId, candidates, title, artist, isrc, quality);
        call.resolve();
    }

    @PluginMethod
    public void setNextTrack(PluginCall call) {
        String url = call.getString("url", "");
        String videoId = call.getString("videoId", "");
        String title = call.getString("title", "");
        String artist = call.getString("artist", "");
        String artwork = call.getString("artwork", "");
        String candidates = call.getString("candidates", "");
        String isrc = call.getString("isrc", "");
        long duration = readLong(call, "duration", 0L);
        long sequence = Math.max(0L, readLong(call, "sequence", 0L));
        Boolean shouldPreload = call.getBoolean("preload", true);
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_NEXT_TRACK);
        i.putExtra(MuchiAudioService.EXTRA_URL, url);
        i.putExtra(MuchiAudioService.EXTRA_VIDEO_ID, videoId);
        i.putExtra(MuchiAudioService.EXTRA_TITLE, title);
        i.putExtra(MuchiAudioService.EXTRA_ARTIST, artist);
        i.putExtra(MuchiAudioService.EXTRA_ARTWORK, artwork);
        i.putExtra(MuchiAudioService.EXTRA_CANDIDATES, candidates);
        i.putExtra(MuchiAudioService.EXTRA_ISRC, isrc);
        i.putExtra(MuchiAudioService.EXTRA_DURATION_MS, duration);
        i.putExtra(MuchiAudioService.EXTRA_NEXT_SEQUENCE, sequence);
        i.putExtra(MuchiAudioService.EXTRA_PRELOAD, shouldPreload == null || shouldPreload);
        if (call.hasOption("quality")) {
            i.putExtra(MuchiAudioService.EXTRA_QUALITY, call.getString("quality", "auto"));
        }
        startService(i);
        ensureService(() -> {
            if (service != null) service.nextTrackIntent(i);
        });
        call.resolve();
    }

    @PluginMethod
    public void syncSession(PluginCall call) {
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_SESSION);
        i.putExtra(MuchiAudioService.EXTRA_TITLE, call.getString("title", "Muchi"));
        i.putExtra(MuchiAudioService.EXTRA_ARTIST, call.getString("artist", ""));
        i.putExtra(MuchiAudioService.EXTRA_ARTWORK, call.getString("artwork", ""));
        i.putExtra(MuchiAudioService.EXTRA_DURATION_MS, readLong(call, "duration", 0L));
        i.putExtra(MuchiAudioService.EXTRA_POSITION_MS, readLong(call, "position", 0L));
        Boolean playing = call.getBoolean("playing", true);
        i.putExtra(MuchiAudioService.EXTRA_PLAYING, playing == null || playing);
        startService(i);
        ensureService(() -> {
            if (service != null) service.sessionIntent(i);
        });
        call.resolve();
    }

    @PluginMethod
    public void setAudioPrefs(PluginCall call) {
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_PREFS);
        if (call.hasOption("volume")) {
            Double v = call.getDouble("volume", 100.0);
            i.putExtra(MuchiAudioService.EXTRA_VOLUME, v != null ? v.floatValue() : 100f);
        }
        if (call.hasOption("normalize")) {
            Boolean norm = call.getBoolean("normalize", false);
            i.putExtra(MuchiAudioService.EXTRA_NORMALIZE, norm != null && norm);
        }
        if (call.hasOption("speed")) {
            Double spd = call.getDouble("speed", 1.0);
            i.putExtra(MuchiAudioService.EXTRA_SPEED, spd != null ? spd.floatValue() : 1.0f);
        }
        if (call.hasOption("spatial")) {
            i.putExtra(MuchiAudioService.EXTRA_SPATIAL, call.getString("spatial", "phone"));
        }
        if (call.hasOption("quality")) {
            i.putExtra(MuchiAudioService.EXTRA_QUALITY, call.getString("quality", "auto"));
        }
        ensureService(() -> {
            if (service != null) service.prefsIntent(i);
        });
        call.resolve();
    }

    @PluginMethod
    public void setQuality(PluginCall call) {
        String quality = call.getString("quality", "auto");
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_PREFS);
        i.putExtra(MuchiAudioService.EXTRA_QUALITY, quality);
        ensureService(() -> {
            if (service != null) service.prefsIntent(i);
        });
        call.resolve();
    }

    @PluginMethod
    public void switchQuality(PluginCall call) {
        String quality = call.getString("quality", "auto");
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_SWITCH_QUALITY);
        i.putExtra(MuchiAudioService.EXTRA_QUALITY, quality);
        if (call.hasOption("videoId")) i.putExtra(MuchiAudioService.EXTRA_VIDEO_ID, call.getString("videoId", ""));
        if (call.hasOption("candidates")) i.putExtra(MuchiAudioService.EXTRA_CANDIDATES, call.getString("candidates", ""));
        if (call.hasOption("title")) i.putExtra(MuchiAudioService.EXTRA_TITLE, call.getString("title", ""));
        if (call.hasOption("artist")) i.putExtra(MuchiAudioService.EXTRA_ARTIST, call.getString("artist", ""));
        if (call.hasOption("isrc")) i.putExtra(MuchiAudioService.EXTRA_ISRC, call.getString("isrc", ""));
        if (call.hasOption("duration")) i.putExtra(MuchiAudioService.EXTRA_DURATION_MS, readLong(call, "duration", 0L));
        if (call.hasOption("position")) i.putExtra(MuchiAudioService.EXTRA_POSITION_MS, readLong(call, "position", 0L));
        ensureService(() -> {
            if (service != null) service.switchQualityIntent(i);
        });
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("quality", quality);
        call.resolve(ret);
    }

    @PluginMethod
    public void pause(PluginCall call) {
        ensureService(() -> { if (service != null) service.pausePlayback(); });
        call.resolve();
    }

    @PluginMethod
    public void resume(PluginCall call) {
        if (service != null && service.isForegroundStarted()) {
            service.resumePlayback();
            call.resolve();
            return;
        }
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_RESUME);
        startService(i);
        ensureService(() -> { if (service != null) service.resumePlayback(); });
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        doStop();
        call.resolve();
    }

    private void doStop() {
        if (service != null) {
            service.stopAll();
        } else {
            Intent i = new Intent(getContext(), MuchiAudioService.class);
            i.setAction(MuchiAudioService.ACTION_STOP);
            startService(i);
        }
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        long position = readLong(call, "position", 0L);
        ensureService(() -> { if (service != null) service.seekToPlayback(position); });
        call.resolve();
    }

    @PluginMethod
    public void nextTrack(PluginCall call) {
        if (service != null) {
            service.nextTrack();
            call.resolve();
            return;
        }
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_NEXT);
        startService(i);
        call.resolve();
    }

    @PluginMethod
    public void prevTrack(PluginCall call) {
        if (service != null) {
            service.prevTrack();
            call.resolve();
            return;
        }
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_PREV);
        startService(i);
        call.resolve();
    }

    @PluginMethod
    public void setQueue(PluginCall call) {
        org.json.JSONArray tracks = call.getArray("tracks");
        String queueJson = tracks != null ? tracks.toString() : "[]";
        int index = call.getInt("index", 0);
        Boolean shuffle = call.getBoolean("shuffle", false);
        String repeat = call.getString("repeat", "off");
        long sequence = Math.max(0L, readLong(call, "sequence", 0L));
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_SET_QUEUE);
        i.putExtra(MuchiAudioService.EXTRA_QUEUE_JSON, queueJson);
        i.putExtra(MuchiAudioService.EXTRA_QUEUE_INDEX, index);
        i.putExtra(MuchiAudioService.EXTRA_SHUFFLE, shuffle != null && shuffle);
        i.putExtra(MuchiAudioService.EXTRA_REPEAT, repeat != null ? repeat : "off");
        i.putExtra(MuchiAudioService.EXTRA_NEXT_SEQUENCE, sequence);
        if (service != null) {
            try {
                service.setQueueIntent(i);
                call.resolve();
                return;
            } catch (Exception ignored) {}
        }
        ensureService(() -> {
            if (service != null) service.setQueueIntent(i);
        });
        call.resolve();
    }

    @PluginMethod
    public void updateQueuePrefs(PluginCall call) {
        Boolean shuffle = call.getBoolean("shuffle", false);
        String repeat = call.getString("repeat", "off");
        Intent i = new Intent(getContext(), MuchiAudioService.class);
        i.setAction(MuchiAudioService.ACTION_UPDATE_QUEUE_PREFS);
        if (call.hasOption("shuffle")) {
            i.putExtra(MuchiAudioService.EXTRA_SHUFFLE, shuffle != null && shuffle);
        }
        if (call.hasOption("repeat")) {
            i.putExtra(MuchiAudioService.EXTRA_REPEAT, repeat != null ? repeat : "off");
        }
        ensureService(() -> {
            if (service != null) service.updateQueuePrefsIntent(i);
        });
        call.resolve();
    }

    @PluginMethod
    public void getPlaybackSnapshot(PluginCall call) {
        if (service != null) {
            try {
                String json = service.getPlaybackSnapshotJson();
                if (json != null && !json.isEmpty()) {
                    call.resolve(new JSObject(json));
                    return;
                }
            } catch (Exception ignored) {}
        }
        try {
            String diskJson = MuchiAudioService.readPersistedSnapshotJson(getContext());
            if (diskJson != null && !diskJson.isEmpty()) {
                call.resolve(new JSObject(diskJson));
                return;
            }
        } catch (Exception ignored) {}
        JSObject empty = new JSObject();
        empty.put("active", false);
        empty.put("playing", false);
        empty.put("index", -1);
        empty.put("positionMs", 0L);
        empty.put("durationMs", 0L);
        empty.put("shuffle", false);
        empty.put("repeat", "off");
        empty.put("queue", new org.json.JSONArray());
        call.resolve(empty);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject ret = new JSObject();
        if (service != null) {
            try {
                ret.put("positionMs", service.getCurrentPositionMs());
                ret.put("durationMs", service.getCurrentDurationMs());
                ret.put("playing", service.getIsPlaying());
                call.resolve(ret);
                return;
            } catch (Exception ignored) {}
        }
        ret.put("positionMs", 0L);
        ret.put("durationMs", 0L);
        ret.put("playing", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void emit(PluginCall call) {
        String action = call.getString("action", "");
        if ("stop".equals(action)) doStop();
        call.resolve();
    }

    private static final String[] ICON_IDS = new String[] {
        "default",
        "anime_cyber",
        "anime_kawaii",
        "anime_mecha",
        "anime_sakura",
        "anime_shonen",
        "anime_ninja",
        "anime_chibi",
        "blurple_gamer",
        "gem_booster",
        "matrix_terminal",
        "pixel_arcade",
        "solar_flare",
        "vaporwave",
        "synthwave",
        "cosmic_nebula",
        "ruby_crimson",
        "emerald_jade",
        "holographic",
        "y2k_chrome",
        "midnight_stealth",
        "sunset_lofi",
        "ocean_abyss",
        "citrus_burst",
        "royal_amethyst"
    };

    private String normalizeIconId(String raw) {
        if (raw == null || raw.isEmpty()) return "default";
        for (String id : ICON_IDS) {
            if (id.equals(raw)) return id;
        }
        return "default";
    }

    @PluginMethod
    public void setAppIcon(PluginCall call) {
        String requested = normalizeIconId(call.getString("icon", "default"));
        Context ctx = getContext();
        try {
            ctx.getSharedPreferences("muchi_prefs", Context.MODE_PRIVATE)
                    .edit()
                    .putString("app_icon", requested)
                    .apply();
            PackageManager pm = ctx.getPackageManager();
            String pkg = ctx.getPackageName();

            ComponentName targetComp = new ComponentName(pkg, pkg + ".MainActivityAlias_" + requested);
            int targetState = pm.getComponentEnabledSetting(targetComp);
            boolean targetAlreadyEnabled = (targetState == PackageManager.COMPONENT_ENABLED_STATE_ENABLED)
                    || ("default".equals(requested) && targetState == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT);

            boolean anyOtherEnabled = false;
            for (String id : ICON_IDS) {
                if (id.equals(requested)) continue;
                ComponentName comp = new ComponentName(pkg, pkg + ".MainActivityAlias_" + id);
                int curState = pm.getComponentEnabledSetting(comp);
                boolean isDefaultAlias = "default".equals(id);
                if (curState == PackageManager.COMPONENT_ENABLED_STATE_ENABLED ||
                        (isDefaultAlias && curState == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT)) {
                    anyOtherEnabled = true;
                    break;
                }
            }

            if (!targetAlreadyEnabled || anyOtherEnabled) {
                // Enable the newly selected launcher alias first so the app always
                // has an active launcher entry during the transition.
                pm.setComponentEnabledSetting(
                        targetComp,
                        PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                        PackageManager.DONT_KILL_APP
                );

                // Disable all other launcher aliases.
                for (String id : ICON_IDS) {
                    if (id.equals(requested)) continue;
                    ComponentName comp = new ComponentName(pkg, pkg + ".MainActivityAlias_" + id);
                    int curState = pm.getComponentEnabledSetting(comp);
                    boolean isDefaultAlias = "default".equals(id);
                    if (curState == PackageManager.COMPONENT_ENABLED_STATE_ENABLED ||
                            (isDefaultAlias && curState == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT)) {
                        pm.setComponentEnabledSetting(
                                comp,
                                PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                                PackageManager.DONT_KILL_APP
                        );
                    }
                }
            }

            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("icon", requested);
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("icon", requested);
            ret.put("error", e.getMessage() != null ? e.getMessage() : "failed to switch launcher icon");
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void getAppIcon(PluginCall call) {
        Context ctx = getContext();
        String cur = ctx.getSharedPreferences("muchi_prefs", Context.MODE_PRIVATE)
                .getString("app_icon", "default");
        JSObject ret = new JSObject();
        ret.put("icon", normalizeIconId(cur));
        call.resolve(ret);
    }

    @PluginMethod
    public void checkNotificationPermission(PluginCall call) {
        boolean granted = true;
        if (Build.VERSION.SDK_INT >= 33) {
            granted = ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        }
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias(NOTIFICATIONS_ALIAS, call, "notificationPermCallback");
    }

    @PermissionCallback
    private void notificationPermCallback(PluginCall call) {
        boolean granted = Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    /* ── service → web ─────────────────────────────────────────────── */

    @Override
    public void onControls(String message, long positionMs) {
        onQualityControls(message, positionMs, "", false, "");
    }

    @Override
    public void onQualityControls(String message, long positionMs, String quality, boolean lossless, String format) {
        JSObject data = new JSObject();
        data.put("message", message);
        data.put("position", positionMs);
        if (quality != null && !quality.isEmpty()) data.put("quality", quality);
        if ("quality-switched".equals(message)) {
            data.put("lossless", lossless);
            if (format != null && !format.isEmpty()) data.put("format", format);
        }
        notifyListeners("muchiControls", data);
        for (MuchiAudioPlugin inst : activeInstances) {
            if (inst != null && inst != this) {
                try { inst.notifyListeners("muchiControls", data); } catch (Exception ignored) {}
            }
        }
        try {
            MuchiAudioPlugin host = this;
            if ((host.getBridge() == null || host.getBridge().getWebView() == null) && !activeInstances.isEmpty()) {
                for (MuchiAudioPlugin inst : activeInstances) {
                    if (inst != null && inst.getBridge() != null && inst.getBridge().getWebView() != null) {
                        host = inst;
                        break;
                    }
                }
            }
            if (host.getBridge() != null && host.getBridge().getWebView() != null) {
                final android.webkit.WebView wv = host.getBridge().getWebView();
                final String safeMsg = message != null ? message.replace("\\", "\\\\").replace("'", "\\'") : "";
                final String safeQ = quality != null ? quality.replace("\\", "\\\\").replace("'", "\\'") : "";
                final String safeFmt = format != null ? format.replace("\\", "\\\\").replace("'", "\\'") : "";
                final String extra = "quality:'" + safeQ + "',lossless:" + (lossless ? "true" : "false") + ",format:'" + safeFmt + "'";
                final String js = "try{if(window._onMuchiNativeControls)window._onMuchiNativeControls({message:'"
                        + safeMsg + "',position:" + positionMs + "," + extra + "});}catch(e){}";
                wv.post(() -> {
                    try {
                        wv.evaluateJavascript(js, null);
                    } catch (Exception ignored) {}
                });
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onProgress(long positionMs, long durationMs, boolean playing) {
        JSObject data = new JSObject();
        data.put("positionMs", positionMs);
        data.put("durationMs", durationMs);
        data.put("playing", playing);
        notifyListeners("muchiProgress", data);
        for (MuchiAudioPlugin inst : activeInstances) {
            if (inst != null && inst != this) {
                try { inst.notifyListeners("muchiProgress", data); } catch (Exception ignored) {}
            }
        }
        if (!appInForeground) return;
        try {
            MuchiAudioPlugin host = this;
            if ((host.getBridge() == null || host.getBridge().getWebView() == null) && !activeInstances.isEmpty()) {
                for (MuchiAudioPlugin inst : activeInstances) {
                    if (inst != null && inst.getBridge() != null && inst.getBridge().getWebView() != null) {
                        host = inst;
                        break;
                    }
                }
            }
            if (host.getBridge() != null && host.getBridge().getWebView() != null) {
                final android.webkit.WebView wv = host.getBridge().getWebView();
                final String js = "try{if(window._onMuchiNativeProgress)window._onMuchiNativeProgress({positionMs:"
                        + positionMs + ",durationMs:" + durationMs + ",playing:" + (playing ? "true" : "false") + "});}catch(e){}";
                wv.post(() -> {
                    try {
                        wv.evaluateJavascript(js, null);
                    } catch (Exception ignored) {}
                });
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onStateSync(String stateJson) {
        if (stateJson == null || stateJson.isEmpty()) return;
        JSObject data;
        try {
            data = new JSObject(stateJson);
        } catch (Exception ignored) {
            return;
        }
        notifyListeners("muchiState", data);
        for (MuchiAudioPlugin inst : activeInstances) {
            if (inst != null && inst != this) {
                try { inst.notifyListeners("muchiState", data); } catch (Exception ignored) {}
            }
        }
        try {
            MuchiAudioPlugin host = this;
            if ((host.getBridge() == null || host.getBridge().getWebView() == null) && !activeInstances.isEmpty()) {
                for (MuchiAudioPlugin inst : activeInstances) {
                    if (inst != null && inst.getBridge() != null && inst.getBridge().getWebView() != null) {
                        host = inst;
                        break;
                    }
                }
            }
            if (host.getBridge() != null && host.getBridge().getWebView() != null) {
                final android.webkit.WebView wv = host.getBridge().getWebView();
                final String js = "try{if(window._onMuchiNativeState)window._onMuchiNativeState(" + stateJson + ");}catch(e){}";
                wv.post(() -> {
                    try {
                        wv.evaluateJavascript(js, null);
                    } catch (Exception ignored) {}
                });
            }
        } catch (Exception ignored) {}
    }
}
