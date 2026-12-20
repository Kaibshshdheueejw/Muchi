package app.muchi.music;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.MimeTypeMap;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * MUCHI real-download bridge.
 *
 * Downloads a track to a REAL, user-visible audio file on disk rather than an
 * in-app blob:
 *   - Android 10+ (API 29+): written to the shared Music collection via
 *     MediaStore.Audio so it appears in the user's music library with its
 *     title / artist / album metadata (the same file-backed metadata the
 *     system scanner reads, which is what "tagged audio" means on Android).
 *   - Android 9 and below: written to the app's Music folder
 *     (getExternalFilesDir), which persists and is visible via USB.
 *
 * JS API:
 *   startDownload({id, url, filename, title, artist, album, genre, artwork, mime})
 *   cancelDownload({id})
 *   removeDownload({id})     -> deletes the file from disk
 *   getPath({id})            -> returns the saved content URI / file path
 * Events:
 *   progress  {id, bytes, total, progress (0..1)}
 *   done      {id, uri}
 *   error     {id, message}
 */
@CapacitorPlugin(
        name = "MuchiDownload",
        permissions = {
                @Permission(strings = { Manifest.permission.READ_MEDIA_AUDIO }, alias = "media_audio"),
                @Permission(strings = { Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE }, alias = "storage")
        }
)
public class MuchiDownloadPlugin extends Plugin {

    @PluginMethod
    public void ensureStoragePermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33) {
            if (!"granted".equals(getPermissionState("media_audio"))) {
                requestPermissionForAliases(new String[] { "media_audio" }, call, "ensureStorageCallback");
                return;
            }
        } else if (Build.VERSION.SDK_INT < 29) {
            if (!"granted".equals(getPermissionState("storage"))) {
                requestPermissionForAliases(new String[] { "storage" }, call, "ensureStorageCallback");
                return;
            }
        }
        JSObject ret = new JSObject();
        ret.put("granted", true);
        call.resolve(ret);
    }

    @PermissionCallback
    private void ensureStorageCallback(PluginCall call) {
        boolean granted = (Build.VERSION.SDK_INT >= 33)
                ? "granted".equals(getPermissionState("media_audio"))
                : (Build.VERSION.SDK_INT >= 29 || "granted".equals(getPermissionState("storage")));
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    private final ExecutorService io = Executors.newFixedThreadPool(3);
    private final Map<String, Future<?>> active = new ConcurrentHashMap<>();
    private final Map<String, String> uris = new ConcurrentHashMap<>();
    private final Map<String, PluginCall> calls = new ConcurrentHashMap<>();
    private volatile Uri pendingInstallUri = null;

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        final Uri pending = pendingInstallUri;
        if (pending != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (getContext().getPackageManager().canRequestPackageInstalls()) {
                pendingInstallUri = null;
                android.app.Activity act = getActivity();
                if (act != null) {
                    act.runOnUiThread(() -> {
                        try {
                            launchPackageInstaller(pending);
                        } catch (Exception ignored) {}
                    });
                }
            }
        }
    }

    @PluginMethod
    public void downloadTrack(PluginCall call) {
        startDownload(call);
    }

    private static String resolveDownloadQualityTier(String explicitQuality, String targetFormat) {
        String q = explicitQuality == null ? "" : explicitQuality.trim().toLowerCase(java.util.Locale.ROOT);
        if (!q.isEmpty() && !"auto".equals(q)) {
            return q;
        }
        String fmt = MuchiAudioTranscoderTag.normalizeTargetFormat(targetFormat);
        if ("flac".equals(fmt) || "wav".equals(fmt) || "alac".equals(fmt)) return "lossless";
        if ("m4a".equals(fmt)) return "high_m4a";
        if ("mp3".equals(fmt)) return "standard";
        if ("opus".equals(fmt)) return "data_saver";
        return "auto";
    }

    private static final class DownloadOptions {
        final String isrc;
        final String quality;
        final String targetFormat;
        final String artwork;
        final String artworkData;
        final String lyrics;
        final String releaseDate;
        final int trackTotal;
        final int discNumber;
        final int discTotal;
        final boolean embedMetadata;
        final boolean includeLyrics;

        DownloadOptions(String isrc, String quality, String targetFormat, String artwork, String artworkData,
                        String lyrics, String releaseDate, int trackTotal, int discNumber, int discTotal,
                        boolean embedMetadata, boolean includeLyrics) {
            this.isrc = nonNullStr(isrc);
            this.quality = nonNullStr(quality, "auto");
            this.targetFormat = nonNullStr(targetFormat);
            this.artwork = nonNullStr(artwork);
            this.artworkData = nonNullStr(artworkData);
            this.lyrics = nonNullStr(lyrics);
            this.releaseDate = nonNullStr(releaseDate);
            this.trackTotal = trackTotal;
            this.discNumber = discNumber;
            this.discTotal = discTotal;
            this.embedMetadata = embedMetadata;
            this.includeLyrics = includeLyrics;
        }
    }

    @PluginMethod
    public void startDownload(PluginCall call) {
        if (call == null) return;
        String rawId = call.getString("id", UUID.randomUUID().toString());
        String id = (rawId != null && !rawId.isEmpty()) ? rawId : UUID.randomUUID().toString();
        final String url = nonNullStr(call.getString("url", ""));
        final String filename = sanitize(nonNullStr(call.getString("filename", "track.m4a"), "track.m4a"));
        final String title = nonNullStr(call.getString("title", ""));
        final String artist = nonNullStr(call.getString("artist", ""));
        final String album = nonNullStr(call.getString("album", ""));
        final String genre = nonNullStr(call.getString("genre", ""));
        final String mime = nonNullStr(call.getString("mime", ""));
        final String videoId = nonNullStr(call.getString("videoId", ""));
        final String candidates = nonNullStr(call.getString("candidates", ""));
        final int trackNumber = call.getInt("trackNumber", 0);
        final int year = call.getInt("year", 0);
        final String albumArtist = nonNullStr(call.getString("albumArtist", ""));

        final String isrc = nonNullStr(call.getString("isrc", ""));
        final String rawQuality = nonNullStr(call.getString("quality", "auto"), "auto");
        final String targetFormat = nonNullStr(call.getString("targetFormat", call.getString("format", "")));
        final String effectiveQuality = resolveDownloadQualityTier(rawQuality, targetFormat);
        final String artwork = nonNullStr(call.getString("artwork", ""));
        final String artworkData = nonNullStr(call.getString("artworkData", ""));
        final String rawLyrics = call.getString("lyrics", "");
        final String lyrics = nonNullStr((rawLyrics != null && !rawLyrics.isEmpty()) ? rawLyrics : call.getString("lrc", ""));
        final String releaseDate = nonNullStr(call.getString("releaseDate", ""));
        final int trackTotal = call.getInt("trackTotal", 0);
        final int discNumber = call.getInt("discNumber", 0);
        final int discTotal = call.getInt("discTotal", 0);
        final Boolean embedBool = call.getBoolean("embedMetadata");
        final Boolean lrcBool = call.getBoolean("includeLyrics");
        final boolean embedMetadata = embedBool == null || embedBool;
        final boolean includeLyrics = lrcBool == null || lrcBool;
        final DownloadOptions opts = new DownloadOptions(isrc, effectiveQuality, targetFormat, artwork, artworkData,
                lyrics, releaseDate, trackTotal, discNumber, discTotal, embedMetadata, includeLyrics);

        if (url.isEmpty() && videoId.isEmpty() && title.isEmpty() && isrc.isEmpty()) {
            call.reject("MuchiDownload: missing url");
            return;
        }

        // Item 7 — ask for storage permission before writing to shared storage
        // on Android 9 and below. Android 10+ uses scoped MediaStore (no
        // permission). If not granted yet, request it and resume; the user
        // sees the OS dialog at the moment of the first save.
        if (Build.VERSION.SDK_INT < 29 && !"granted".equals(getPermissionState("storage"))) {
            requestPermissionForAliases(new String[] { "storage" }, call, "storagePermissionCallback");
            return;
        }

        final String finalId = id;
        calls.put(id, call);
        final Future<?> f = io.submit(() -> {
            try {
                DownloadOutcome out = downloadFile(finalId, url, videoId, candidates, filename, title, artist, album, genre, mime, trackNumber, year, albumArtist, opts);
                uris.put(finalId, out.uri.toString());
                JSObject done = new JSObject();
                done.put("id", finalId);
                done.put("uri", out.uri.toString());
                done.put("bytes", out.bytes);
                done.put("mime", out.mime);
                if (out.lrcUri != null && !out.lrcUri.isEmpty()) {
                    done.put("lrcUri", out.lrcUri);
                }
                notifyListeners("done", done);
                call.resolve(done);
            } catch (Exception e) {
                String msg = (e.getMessage() == null || e.getMessage().isEmpty()) ? "download failed" : e.getMessage();
                JSObject err = new JSObject();
                err.put("id", finalId);
                err.put("message", msg);
                notifyListeners("error", err);
                call.reject(msg, e);
            } finally {
                active.remove(finalId);
                calls.remove(finalId);
            }
        });
        active.put(id, f);
    }

    /* Item 7 — resume a download after the storage-permission dialog resolves. */
    @PermissionCallback
    private void storagePermissionCallback(PluginCall call) {
        if (!"granted".equals(getPermissionState("storage"))) {
            call.reject("storage permission denied");
            return;
        }
        startDownload(call);
    }

    /* Item 6 — download the app's own update APK in-app (no browser redirect).
       Writes to the app's external files/cache directory (for FileProvider
       installation) AND copies to public Downloads/Muchi so the user also has
       the APK visible in device storage, then launches the system package
       installer directly. */
    @PluginMethod
    public void downloadUpdate(PluginCall call) {
        final String url = call.getString("url", "");
        final String version = call.getString("version", "");
        if (url.isEmpty()) {
            call.reject("MuchiDownload: missing update url");
            return;
        }
        final String id = "update_" + System.currentTimeMillis();
        calls.put(id, call);
        Future<?> f = io.submit(() -> {
            try {
                String cleanVer = (version == null || version.isEmpty()) ? "1.6.5" : version.replaceFirst("^[vV]", "");
                String name = "Muchi-" + cleanVer + ".apk";
                Uri uri = downloadApk(id, url, cleanVer, name);
                uris.put(id, uri.toString());
                uris.put("latest_update", uri.toString());
                JSObject done = new JSObject();
                done.put("id", id);
                done.put("uri", uri.toString());
                done.put("savedPath", "Downloads/Muchi/" + name);
                notifyListeners("done", done);
                call.resolve(done);
            } catch (Exception e) {
                String msg = e.getMessage() == null ? "update download failed" : e.getMessage();
                JSObject err = new JSObject();
                err.put("id", id);
                err.put("message", msg);
                notifyListeners("error", err);
                call.reject(msg, e);
            } finally {
                active.remove(id);
                calls.remove(id);
            }
        });
        active.put(id, f);
    }

    private HttpURLConnection openFollowingRedirects(String urlStr, String version, String accept) throws IOException {
        URL currentUrl = new URL(urlStr);
        for (int redirects = 0; redirects < 10; redirects++) {
            HttpURLConnection con = (HttpURLConnection) currentUrl.openConnection();
            con.setConnectTimeout(25000);
            con.setReadTimeout(60000);
            con.setInstanceFollowRedirects(true);
            con.setRequestProperty("User-Agent", "Muchi/" + (version == null || version.isEmpty() ? "1.6.5" : version));
            con.setRequestProperty("Accept", accept);
            int code = con.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM ||
                code == HttpURLConnection.HTTP_MOVED_TEMP ||
                code == HttpURLConnection.HTTP_SEE_OTHER ||
                code == 307 || code == 308) {
                String loc = con.getHeaderField("Location");
                if (loc != null && !loc.isEmpty()) {
                    currentUrl = new URL(currentUrl, loc);
                    con.disconnect();
                    continue;
                }
            }
            return con;
        }
        throw new IOException("Too many redirects while downloading update");
    }

    private String resolveFallbackGithubApkUrl(String version) {
        HttpURLConnection con = null;
        try {
            con = openFollowingRedirects("https://api.github.com/repos/Kaibshshdheueejw/Muchi/releases", version, "application/vnd.github+json");
            if (con.getResponseCode() >= 200 && con.getResponseCode() < 300) {
                try (InputStream in = con.getInputStream()) {
                    byte[] buf = new byte[64 * 1024];
                    StringBuilder sb = new StringBuilder();
                    int n;
                    while ((n = in.read(buf)) > 0 && sb.length() < 256 * 1024) {
                        sb.append(new String(buf, 0, n, "UTF-8"));
                    }
                    String json = sb.toString();
                    java.util.regex.Matcher m = java.util.regex.Pattern
                            .compile("\"browser_download_url\"\\s*:\\s*\"([^\"]+\\.apk)\"", java.util.regex.Pattern.CASE_INSENSITIVE)
                            .matcher(json);
                    if (m.find()) {
                        return m.group(1);
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (con != null) con.disconnect();
        }
        return "";
    }

    private Uri downloadApk(String id, String url, String version, String name) throws IOException {
        HttpURLConnection con = null;
        try {
            con = openFollowingRedirects(url, version, "application/vnd.android.package-archive,application/octet-stream,*/*");
            int code = con.getResponseCode();
            String ctype = con.getContentType() != null ? con.getContentType().toLowerCase() : "";
            if (code < 200 || code >= 300 || ctype.contains("text/html") || ctype.contains("application/json")) {
                con.disconnect();
                con = null;
                String altUrl = resolveFallbackGithubApkUrl(version);
                if (!altUrl.isEmpty() && !altUrl.equals(url)) {
                    con = openFollowingRedirects(altUrl, version, "application/vnd.android.package-archive,application/octet-stream,*/*");
                    code = con.getResponseCode();
                    ctype = con.getContentType() != null ? con.getContentType().toLowerCase() : "";
                }
            }
            if (con == null || code < 200 || code >= 300) {
                throw new IOException("Update package not found on server (HTTP " + code + "). Ensure the release APK is published.");
            }
            if (ctype.contains("text/html") || ctype.contains("application/json")) {
                throw new IOException("Server returned webpage instead of APK package.");
            }

            File baseDir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (baseDir == null) baseDir = getContext().getExternalCacheDir();
            if (baseDir == null) baseDir = getContext().getCacheDir();
            File updateDir = new File(baseDir, "updates");
            if (!updateDir.exists()) updateDir.mkdirs();
            File outFile = new File(updateDir, name);
            if (outFile.exists()) outFile.delete();

            long total = con.getContentLengthLong();
            try (OutputStream out = new FileOutputStream(outFile)) {
                copyTracked(id, con, out, total);
            }

            if (!outFile.exists() || outFile.length() < 100 * 1024) {
                if (outFile.exists()) outFile.delete();
                throw new IOException("Downloaded file is incomplete or invalid (<100 KB).");
            }

            // Also copy to public Downloads/Muchi folder so user can see it in their device's Files / Downloads app
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentResolver resolver = getContext().getContentResolver();
                    try {
                        resolver.delete(
                                MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY),
                                MediaStore.Downloads.DISPLAY_NAME + "=?",
                                new String[] { name }
                        );
                    } catch (Exception ignored) {}
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    values.put(MediaStore.Downloads.MIME_TYPE, "application/vnd.android.package-archive");
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Muchi");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    Uri item = resolver.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
                    if (item != null) {
                        try (InputStream in = new FileInputStream(outFile);
                             OutputStream out = resolver.openOutputStream(item)) {
                            if (out != null) {
                                byte[] buf = new byte[64 * 1024];
                                int n;
                                while ((n = in.read(buf)) > 0) {
                                    out.write(buf, 0, n);
                                }
                            }
                        }
                        ContentValues doneVals = new ContentValues();
                        doneVals.put(MediaStore.Downloads.IS_PENDING, 0);
                        resolver.update(item, doneVals, null, null);
                    }
                } else {
                    File pubDl = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (pubDl != null) {
                        File muchiDl = new File(pubDl, "Muchi");
                        if (!muchiDl.exists()) muchiDl.mkdirs();
                        File pubFile = new File(muchiDl, name);
                        try (InputStream in = new FileInputStream(outFile);
                             OutputStream out = new FileOutputStream(pubFile)) {
                            byte[] buf = new byte[64 * 1024];
                            int n;
                            while ((n = in.read(buf)) > 0) {
                                out.write(buf, 0, n);
                            }
                        }
                    }
                }
            } catch (Exception ignored) {}

            return FileProvider.getUriForFile(getContext(),
                    getContext().getPackageName() + ".fileprovider", outFile);
        } finally {
            if (con != null) con.disconnect();
        }
    }

    private void copyTracked(String id, HttpURLConnection con, OutputStream out, long total) throws IOException {
        try (InputStream in = con.getInputStream()) {
            byte[] buf = new byte[64 * 1024];
            int n;
            long written = 0;
            long lastNotify = 0;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                written += n;
                long now = System.currentTimeMillis();
                if (now - lastNotify > 200) {
                    lastNotify = now;
                    JSObject prog = new JSObject();
                    prog.put("id", id);
                    prog.put("bytes", written);
                    prog.put("total", total > 0 ? total : 0);
                    notifyListeners("progress", prog);
                }
            }
            JSObject prog = new JSObject();
            prog.put("id", id);
            prog.put("bytes", written);
            prog.put("total", written);
            notifyListeners("progress", prog);
        }
    }

    private void copy(HttpURLConnection con, OutputStream out) throws IOException {
        try (InputStream in = con.getInputStream()) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        }
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        String id = call.getString("id", "");
        Future<?> f = active.remove(id);
        if (f != null) f.cancel(true);
        // Reject the original promise if the task never ran/finished, so the
        // web layer's await resolves instead of hanging forever.
        PluginCall original = calls.remove(id);
        if (original != null) {
            try { original.reject("cancelled"); } catch (Exception ignored) {}
        }
        call.resolve();
    }

    @PluginMethod
    public void removeDownload(PluginCall call) {
        String id = call.getString("id", "");
        String uriStr = uris.remove(id);
        try {
            if (uriStr != null && uriStr.startsWith("content://")) {
                getContext().getContentResolver().delete(Uri.parse(uriStr), null, null);
            } else if (uriStr != null && uriStr.startsWith("file:")) {
                File f = new File(Uri.parse(uriStr).getPath());
                if (f.exists()) f.delete();
            } else if (uriStr != null) {
                File f = new File(uriStr);
                if (f.exists()) f.delete();
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void getPath(PluginCall call) {
        String id = call.getString("id", "");
        JSObject o = new JSObject();
        o.put("uri", uris.get(id) == null ? "" : uris.get(id));
        call.resolve(o);
    }

    private void launchPackageInstaller(Uri apkUri) {
        Intent view = new Intent(Intent.ACTION_VIEW);
        view.setDataAndType(apkUri, "application/vnd.android.package-archive");
        view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        view.putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true);
        android.app.Activity act = getActivity();
        if (act != null) {
            act.startActivity(view);
        } else {
            getContext().startActivity(view);
        }
    }

    /**
     * v1.6.5 — hand a freshly-downloaded update APK to the system package
     * installer on the main UI thread so the user lands on the real "Install"
     * sheet immediately, and auto-resume installation if they needed to grant
     * "Install unknown apps" permission first.
     */
    @PluginMethod
    public void installUpdate(PluginCall call) {
        String uriStr = call.getString("uri", "");
        if (uriStr.isEmpty()) {
            uriStr = uris.getOrDefault("latest_update", "");
        }
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("MuchiDownload: missing uri");
            return;
        }
        final String finalUriStr = uriStr;
        android.app.Activity act = getActivity();
        Runnable task = () -> {
            try {
                Uri apkUri = Uri.parse(finalUriStr);
                if ("file".equals(apkUri.getScheme())) {
                    File f = new File(apkUri.getPath());
                    if (!f.exists()) throw new IOException("the downloaded APK file is missing");
                    apkUri = FileProvider.getUriForFile(getContext(),
                            getContext().getPackageName() + ".fileprovider", f);
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    if (!getContext().getPackageManager().canRequestPackageInstalls()) {
                        pendingInstallUri = apkUri;
                        Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + getContext().getPackageName()));
                        settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        if (act != null) act.startActivity(settings);
                        else getContext().startActivity(settings);
                        JSObject res = new JSObject();
                        res.put("needsPermission", true);
                        res.put("uri", apkUri.toString());
                        call.resolve(res);
                        return;
                    }
                }

                pendingInstallUri = null;
                launchPackageInstaller(apkUri);
                JSObject res = new JSObject();
                res.put("installed", true);
                res.put("uri", apkUri.toString());
                call.resolve(res);
            } catch (ActivityNotFoundException notAllowed) {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + getContext().getPackageName()));
                        settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        if (act != null) act.startActivity(settings);
                        else getContext().startActivity(settings);
                    }
                    call.reject("Allow “Install unknown apps” for Muchi in settings, then tap Install.");
                } catch (Exception ignored) {
                    call.reject("Could not open the installer — enable “Install unknown apps” for Muchi in settings.");
                }
            } catch (Exception e) {
                call.reject("install failed: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        };
        if (act != null) {
            act.runOnUiThread(task);
        } else {
            task.run();
        }
    }

    /* ── internals ─────────────────────────────────────────────────── */

    private static class DownloadOutcome {
        final Uri uri;
        final long bytes;
        final String mime;
        final String lrcUri;
        DownloadOutcome(Uri uri, long bytes, String mime, String lrcUri) {
            this.uri = uri;
            this.bytes = bytes;
            this.mime = mime;
            this.lrcUri = lrcUri;
        }
    }

    private static String extractQueryParam(String url, String key) {
        if (url == null || key == null) return "";
        try {
            int qIdx = url.indexOf('?');
            if (qIdx < 0) return "";
            String qs = url.substring(qIdx + 1);
            for (String part : qs.split("&")) {
                int eq = part.indexOf('=');
                if (eq > 0 && key.equals(part.substring(0, eq))) {
                    return java.net.URLDecoder.decode(part.substring(eq + 1), "UTF-8");
                }
            }
        } catch (Exception ignored) {}
        return "";
    }

    private DownloadOutcome downloadFile(String id, String url, String videoId, String candidates,
                                         String filename, String title, String artist, String album,
                                         String genre, String mime, int trackNumber, int year, String albumArtist,
                                         DownloadOptions opts) throws IOException {
        String vid = videoId != null ? videoId.trim() : "";
        String safeTitle = title != null ? title : "";
        String safeArtist = artist != null ? artist : "";
        if (vid.isEmpty() && id != null && id.startsWith("yt:")) {
            vid = id.substring(3).trim();
        }
        if (vid.isEmpty() && url != null && url.startsWith("yt:")) {
            vid = url.substring(3).trim();
        }
        if (vid.isEmpty()) {
            vid = extractQueryParam(url, "v");
            if (vid.isEmpty()) vid = extractQueryParam(url, "videoId");
        }

        String targetUrl = url != null ? url : "";
        String userAgent = "Muchi/1.10.4";
        String resolvedMime = mime != null && !mime.isEmpty() ? mime : "audio/mp4";
        String effQuality = opts != null ? opts.quality : "auto";
        String effIsrc = opts != null ? opts.isrc : "";

        // Resolve YouTube/catalog/lossless tracks directly on the user's residential phone IP
        // via MuchiAudioService so downloads never hit datacenter IP blocks or preview fallbacks.
        boolean isYtOrProxy = !vid.isEmpty()
                || targetUrl.isEmpty()
                || targetUrl.startsWith("yt:")
                || targetUrl.contains("/api/download")
                || targetUrl.contains("/api/stream")
                || targetUrl.contains("googlevideo.com")
                || "lossless".equals(effQuality);
        if (isYtOrProxy && (!vid.isEmpty() || !safeTitle.isEmpty() || !effIsrc.isEmpty())) {
            MuchiAudioService.ResolvedStream rs =
                    MuchiAudioService.resolveStreamForDownload(vid, candidates, safeTitle, safeArtist, effIsrc, effQuality);
            if (rs != null && rs.url != null && !rs.url.isEmpty()) {
                targetUrl = rs.url;
                if (rs.userAgent != null && !rs.userAgent.isEmpty()) {
                    userAgent = rs.userAgent;
                }
                if (rs.mimeType != null && !rs.mimeType.isEmpty()) {
                    resolvedMime = rs.mimeType;
                }
            }
        }

        if (targetUrl.isEmpty() || targetUrl.startsWith("yt:")) {
            throw new IOException("Could not resolve full audio stream for download");
        }

        // For googlevideo.com adaptive streams, download in 960 KB byte-range chunks
        // (< 1 MB ceiling for IOS/ANDROID googlevideo streams) with fallback to proxy URL.
        if (targetUrl.contains("googlevideo.com")) {
            try {
                return downloadChunkedToMediaStore(id, targetUrl, userAgent, filename, title, artist, album, genre, resolvedMime, trackNumber, year, albumArtist, opts);
            } catch (IOException directErr) {
                if (url != null && !url.isEmpty() && !url.startsWith("yt:") && !url.equals(targetUrl)) {
                    targetUrl = url;
                    userAgent = "Muchi/1.10.4";
                } else {
                    throw directErr;
                }
            }
        }

        HttpURLConnection con = (HttpURLConnection) new URL(targetUrl).openConnection();
        con.setConnectTimeout(20000);
        con.setReadTimeout(30000);
        con.setInstanceFollowRedirects(true);
        con.setRequestProperty("User-Agent", userAgent);
        con.setRequestProperty("Accept", "audio/*,*/*");
        con.setRequestProperty("Range", "bytes=0-");
        try {
            int code = con.getResponseCode();
            if (code == 403 || code >= 500) {
                con.disconnect();
                return downloadChunkedToMediaStore(id, targetUrl, userAgent, filename, title, artist, album, genre, resolvedMime, trackNumber, year, albumArtist, opts);
            }
            if (code >= 400) throw new IOException("download failed (" + code + ")");
            String muchiSrc = con.getHeaderField("X-Muchi-Source");
            if (muchiSrc != null && (muchiSrc.contains("preview") || muchiSrc.contains("seed"))) {
                throw new IOException("Refusing preview stream for full song download");
            }
            long total = con.getContentLengthLong();
            if (total < 0 && con.getHeaderField("Content-Range") != null) {
                String cr = con.getHeaderField("Content-Range");
                int slash = cr.indexOf('/');
                if (slash >= 0) {
                    try { total = Long.parseLong(cr.substring(slash + 1).trim()); } catch (Exception ignored) {}
                }
            }
            String contentType = con.getContentType();
            if (contentType != null) {
                String ctLow = contentType.toLowerCase();
                if (ctLow.contains("application/json") || ctLow.contains("text/html")) {
                    throw new IOException("Refusing non-audio or synthetic stream (" + contentType + ")");
                }
            }
            try {
                return writeToMediaStore(id, con, total, filename, title, artist, album, genre, contentType != null ? contentType : resolvedMime, trackNumber, year, albumArtist, opts);
            } catch (IOException streamErr) {
                con.disconnect();
                return downloadChunkedToMediaStore(id, targetUrl, userAgent, filename, title, artist, album, genre, resolvedMime, trackNumber, year, albumArtist, opts);
            }
        } finally {
            con.disconnect();
        }
    }

    private DownloadOutcome finalizeAndPublishDownloadedFile(File dir, File srcFile, String baseFilename, String srcMime,
                                                             String title, String artist, String album, String genre,
                                                             int trackNumber, int year, String albumArtist,
                                                             DownloadOptions opts) throws IOException {
        MuchiAudioTranscoderTag.TagMetadata meta = new MuchiAudioTranscoderTag.TagMetadata();
        meta.title = nonNullStr(title);
        meta.artist = nonNullStr(artist);
        meta.album = nonNullStr(album);
        meta.albumArtist = nonNullStr(albumArtist);
        meta.genre = nonNullStr(genre);
        meta.year = year;
        meta.trackNumber = trackNumber;
        if (opts != null) {
            meta.releaseDate = opts.releaseDate;
            meta.isrc = opts.isrc;
            meta.lyrics = opts.lyrics;
            meta.trackTotal = opts.trackTotal;
            meta.discNumber = opts.discNumber;
            meta.discTotal = opts.discTotal;
            if (opts.embedMetadata) {
                meta.artworkBytes = MuchiAudioTranscoderTag.fetchArtworkBytes(opts.artwork, opts.artworkData);
            }
        }

        boolean embedMeta = opts == null || opts.embedMetadata;
        String targetFmt = opts != null ? opts.targetFormat : "";
        String baseNoExt = sanitize(stripExt(baseFilename));
        if (baseNoExt.isEmpty()) baseNoExt = "track";

        MuchiAudioTranscoderTag.ProcessResult processed =
                MuchiAudioTranscoderTag.transcodeAndTag(srcFile, dir, baseNoExt, srcMime, targetFmt, embedMeta, meta);
        File plainFile = processed.file;
        String safeName = plainFile.getName();
        String realMime = processed.mime;

        publishFileToMediaStore(plainFile, safeName, realMime, title, artist, album, genre, year, trackNumber, albumArtist);

        String lrcUri = "";
        if (opts != null && opts.includeLyrics && opts.lyrics != null && !opts.lyrics.trim().isEmpty()) {
            try {
                File lrcFile = new File(dir, stripExt(safeName) + ".lrc");
                String lrcText = buildLrcText(title, artist, album, opts.lyrics);
                try (OutputStream lrcOut = new FileOutputStream(lrcFile)) {
                    lrcOut.write(lrcText.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                }
                publishLyricsToMediaStore(lrcFile, lrcFile.getName());
                lrcUri = Uri.fromFile(lrcFile).toString();
            } catch (Exception e) {
                android.util.Log.w("MuchiDownload", "Failed to save LRC sidecar: " + e.getMessage());
            }
        }

        return new DownloadOutcome(Uri.fromFile(plainFile), plainFile.length(), realMime, lrcUri);
    }

    private static String buildLrcText(String title, String artist, String album, String lyrics) {
        String trimmed = lyrics == null ? "" : lyrics.trim();
        StringBuilder sb = new StringBuilder();
        if (title != null && !title.trim().isEmpty() && !trimmed.contains("[ti:")) {
            sb.append("[ti:").append(title.trim()).append("]\n");
        }
        if (artist != null && !artist.trim().isEmpty() && !trimmed.contains("[ar:")) {
            sb.append("[ar:").append(artist.trim()).append("]\n");
        }
        if (album != null && !album.trim().isEmpty() && !trimmed.contains("[al:")) {
            sb.append("[al:").append(album.trim()).append("]\n");
        }
        if (sb.length() > 0) sb.append("\n");
        sb.append(trimmed).append("\n");
        return sb.toString();
    }

    private void publishLyricsToMediaStore(File lrcFile, String lrcName) {
        if (lrcFile == null || !lrcFile.isFile()) return;
        if (Build.VERSION.SDK_INT >= 29) {
            ContentResolver resolver = getContext().getContentResolver();
            // Android 10+ scoped storage forbids Music/ in MediaStore.Downloads;
            // publish .lrc sidecars to Documents/Muchi via MediaStore.Files with Download/Muchi fallback.
            String[] relDirs = {
                    Environment.DIRECTORY_DOCUMENTS + "/Muchi",
                    Environment.DIRECTORY_DOWNLOADS + "/Muchi"
            };
            Uri[] collections = {
                    MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY),
                    MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            };
            for (int i = 0; i < collections.length; i++) {
                try {
                    try {
                        resolver.delete(
                                collections[i],
                                MediaStore.MediaColumns.DISPLAY_NAME + "=? AND " + MediaStore.MediaColumns.RELATIVE_PATH + "=?",
                                new String[] { lrcName, relDirs[i] + "/" }
                        );
                    } catch (Exception ignored) {}
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.DISPLAY_NAME, lrcName);
                    values.put(MediaStore.MediaColumns.MIME_TYPE, "text/plain");
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH, relDirs[i]);
                    values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                    Uri item = resolver.insert(collections[i], values);
                    if (item != null) {
                        try (InputStream in = new FileInputStream(lrcFile);
                             OutputStream out = resolver.openOutputStream(item)) {
                            if (out != null) {
                                byte[] buf = new byte[16 * 1024];
                                int n;
                                while ((n = in.read(buf)) > 0) {
                                    out.write(buf, 0, n);
                                }
                            }
                        }
                        ContentValues doneVals = new ContentValues();
                        doneVals.put(MediaStore.MediaColumns.IS_PENDING, 0);
                        resolver.update(item, doneVals, null, null);
                        return;
                    }
                } catch (Exception e) {
                    android.util.Log.w("MuchiDownload", "MediaStore LRC publish failed (" + relDirs[i] + "): " + e.getMessage());
                }
            }
        } else {
            try {
                File pubDocs = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS);
                if (pubDocs != null) {
                    File muchiDocs = new File(pubDocs, "Muchi");
                    if (!muchiDocs.exists()) muchiDocs.mkdirs();
                    File pubLrc = new File(muchiDocs, lrcName);
                    try (InputStream in = new FileInputStream(lrcFile);
                         OutputStream out = new FileOutputStream(pubLrc)) {
                        byte[] buf = new byte[16 * 1024];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    }
                }
            } catch (Exception e) {
                android.util.Log.w("MuchiDownload", "Legacy LRC publish failed: " + e.getMessage());
            }
        }
    }

    private DownloadOutcome downloadChunkedToMediaStore(String id, String targetUrl, String userAgent,
                                                        String filename, String title, String artist,
                                                        String album, String genre, String fallbackMime,
                                                        int trackNumber, int year, String albumArtist,
                                                        DownloadOptions opts) throws IOException {
        long clen = -1L;
        String clenStr = extractQueryParam(targetUrl, "clen");
        if (!clenStr.isEmpty()) {
            try { clen = Long.parseLong(clenStr); } catch (Exception ignored) {}
        }
        String realMime = fallbackMime != null && !fallbackMime.isEmpty() ? fallbackMime.split(";")[0].trim() : "audio/mp4";
        String ext = extensionFor(realMime);
        String safeName = filename;
        String nameExt = extForName(safeName);
        if (safeName.indexOf('.') <= 0 || !nameExt.equals(ext)) {
            safeName = stripExt(safeName) + "." + ext;
        }

        File dir = new File(getContext().getExternalFilesDir(Environment.DIRECTORY_MUSIC), "Muchi");
        if (!dir.exists() && !dir.mkdirs()) {
            dir = new File(getContext().getFilesDir(), "music");
            if (!dir.exists()) dir.mkdirs();
        }
        File tempRawFile = new File(dir, ".tmp_" + UUID.randomUUID().toString() + "." + ext);
        long done = 0L;
        final long chunkSize = 983040L; // 960 KB range chunks (< 1 MB Googlevideo IOS/ANDROID limit)
        boolean isNativeYtClient = userAgent != null && userAgent.startsWith("com.google.");
        int chunkRn = 1;

        try (OutputStream out = new FileOutputStream(tempRawFile)) {
            while (true) {
                if (Thread.currentThread().isInterrupted()) {
                    throw new IOException("Download cancelled");
                }
                long end = (clen > 0) ? Math.min(clen - 1, done + chunkSize - 1) : (done + chunkSize - 1);
                long chunkRead = 0L;
                IOException lastChunkErr = null;
                boolean fullResponse200 = false;

                for (int attempt = 0; attempt < 3; attempt++) {
                    boolean useQueryRange = (attempt == 1 && targetUrl.contains("googlevideo.com"));
                    String reqUrl = useQueryRange
                            ? (targetUrl + (targetUrl.contains("?") ? "&" : "?") + "range=" + done + "-" + end + "&rn=" + chunkRn)
                            : targetUrl;
                    HttpURLConnection con = (HttpURLConnection) new URL(reqUrl).openConnection();
                    con.setConnectTimeout(15000);
                    con.setReadTimeout(25000);
                    con.setInstanceFollowRedirects(true);
                    con.setRequestProperty("User-Agent", userAgent);
                    if (!isNativeYtClient && targetUrl.contains("googlevideo.com")) {
                        con.setRequestProperty("Origin", "https://www.youtube.com");
                        con.setRequestProperty("Referer", "https://www.youtube.com/");
                    }
                    con.setRequestProperty("Accept", "*/*");
                    if (!useQueryRange) {
                        con.setRequestProperty("Range", "bytes=" + done + "-" + end);
                    }
                    try {
                        int code = con.getResponseCode();
                        if (code >= 400) {
                            lastChunkErr = new IOException("Stream chunk failed (" + code + ")");
                            continue;
                        }
                        String ctype = con.getContentType();
                        if (ctype != null) {
                            String ctLow = ctype.toLowerCase();
                            if (ctLow.contains("application/json") || ctLow.contains("text/html")) {
                                lastChunkErr = new IOException("Server returned non-audio response (" + ctype + ")");
                                break;
                            }
                            if (done == 0L && ctLow.contains("audio/")) {
                                realMime = ctLow.split(";")[0].trim();
                            }
                        }
                        if (clen <= 0) {
                            String cr = con.getHeaderField("Content-Range");
                            if (cr != null && cr.indexOf('/') >= 0) {
                                try {
                                    clen = Long.parseLong(cr.substring(cr.indexOf('/') + 1).trim());
                                } catch (Exception ignored) {}
                            }
                            if (clen <= 0 && code == 200 && !useQueryRange) {
                                clen = con.getContentLengthLong();
                            }
                        }
                        try (InputStream in = con.getInputStream()) {
                            byte[] buf = new byte[64 * 1024];
                            int n;
                            while ((n = in.read(buf)) > 0) {
                                if (Thread.currentThread().isInterrupted()) {
                                    throw new IOException("Download cancelled");
                                }
                                out.write(buf, 0, n);
                                done += n;
                                chunkRead += n;
                                if (done % (256 * 1024) == 0 || (clen > 0 && done >= clen)) {
                                    JSObject p = new JSObject();
                                    p.put("id", id);
                                    p.put("bytes", done);
                                    p.put("total", clen <= 0 ? done : clen);
                                    p.put("progress", clen <= 0 ? 0f : (float) done / (float) clen);
                                    notifyListeners("progress", p);
                                }
                            }
                        }
                        if (code == 200 && !useQueryRange) {
                            fullResponse200 = true;
                        }
                        lastChunkErr = null;
                        break;
                    } catch (IOException attemptErr) {
                        if ("Download cancelled".equals(attemptErr.getMessage())) throw attemptErr;
                        lastChunkErr = attemptErr;
                    } finally {
                        con.disconnect();
                    }
                }
                if (lastChunkErr != null && chunkRead <= 0) {
                    throw lastChunkErr;
                }
                chunkRn++;
                if (fullResponse200) break;
                if (chunkRead <= 0) break;
                if (clen > 0 && done >= clen) break;
            }
        } catch (Exception e) {
            if (tempRawFile.exists()) tempRawFile.delete();
            throw (e instanceof IOException) ? (IOException) e : new IOException(e);
        }

        if (!tempRawFile.exists() || tempRawFile.length() < 64 * 1024 || (clen > 0 && tempRawFile.length() < clen)) {
            long got = tempRawFile.exists() ? tempRawFile.length() : 0L;
            if (tempRawFile.exists()) tempRawFile.delete();
            throw new IOException("Downloaded audio file is incomplete (" + got + "/" + clen + " bytes)");
        }

        try {
            return finalizeAndPublishDownloadedFile(dir, tempRawFile, safeName, realMime, title, artist, album, genre, trackNumber, year, albumArtist, opts);
        } finally {
            if (tempRawFile.exists()) tempRawFile.delete();
        }
    }

    private void publishFileToMediaStore(File plainFile, String safeName, String mimeType,
                                         String title, String artist, String album,
                                         String genre, int year, int trackNumber, String albumArtist) {
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                ContentResolver resolver = getContext().getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Audio.Media.DISPLAY_NAME, safeName);
                values.put(MediaStore.Audio.Media.MIME_TYPE, mimeType);
                values.put(MediaStore.Audio.Media.TITLE, title.isEmpty() ? stripExt(safeName) : title);
                if (!artist.isEmpty()) values.put(MediaStore.Audio.Media.ARTIST, artist);
                if (!album.isEmpty()) values.put(MediaStore.Audio.Media.ALBUM, album);
                if (trackNumber > 0) values.put(MediaStore.Audio.Media.TRACK, trackNumber);
                if (year > 0) values.put(MediaStore.Audio.Media.YEAR, year);
                if (genre != null && !genre.isEmpty()) values.put("genre", genre);
                if (albumArtist != null && !albumArtist.isEmpty()) values.put("album_artist", albumArtist);
                values.put(MediaStore.Audio.Media.IS_MUSIC, 1);
                values.put(MediaStore.Audio.Media.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/Muchi");
                values.put(MediaStore.Audio.Media.BUCKET_DISPLAY_NAME, "Muchi");
                values.put(MediaStore.Audio.Media.IS_PENDING, 1);
                values.put(MediaStore.Audio.Media.DATE_ADDED, System.currentTimeMillis() / 1000);
                values.put(MediaStore.Audio.Media.DATE_TAKEN, System.currentTimeMillis());
                Uri outputUri = resolver.insert(MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
                if (outputUri != null) {
                    try (OutputStream mediaOut = resolver.openOutputStream(outputUri);
                         InputStream fileIn = new FileInputStream(plainFile)) {
                        if (mediaOut != null) {
                            byte[] copyBuf = new byte[64 * 1024];
                            int r;
                            while ((r = fileIn.read(copyBuf)) > 0) {
                                mediaOut.write(copyBuf, 0, r);
                            }
                        }
                    }
                    ContentValues doneValues = new ContentValues();
                    doneValues.put(MediaStore.Audio.Media.IS_PENDING, 0);
                    resolver.update(outputUri, doneValues, null, null);
                }
            } catch (Exception e) {
                android.util.Log.w("MuchiDownload", "MediaStore audio publish failed: " + e.getMessage());
            }
        }
    }

    private DownloadOutcome writeToMediaStore(String id, HttpURLConnection con, long total,
                                              String filename, String title, String artist, String album,
                                              String genre, String contentType,
                                              int trackNumber, int year, String albumArtist,
                                              DownloadOptions opts) throws IOException {
        String realMime = contentType == null || contentType.isEmpty() ? "audio/mp4" : contentType.split(";")[0].trim();
        String ext = extensionFor(realMime);
        String safeName = filename;
        String nameExt = extForName(safeName);
        if (safeName.indexOf('.') <= 0 || !nameExt.equals(ext)) {
            safeName = stripExt(safeName) + "." + ext;
        }

        File dir = new File(getContext().getExternalFilesDir(Environment.DIRECTORY_MUSIC), "Muchi");
        if (!dir.exists() && !dir.mkdirs()) {
            dir = new File(getContext().getFilesDir(), "music");
            if (!dir.exists()) dir.mkdirs();
        }
        File tempRawFile = new File(dir, ".tmp_" + UUID.randomUUID().toString() + "." + ext);
        OutputStream out = new FileOutputStream(tempRawFile);

        try (InputStream in = con.getInputStream()) {
            byte[] buf = new byte[64 * 1024];
            long done = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                if (Thread.currentThread().isInterrupted()) break;
                out.write(buf, 0, n);
                done += n;
                if (done % (256 * 1024) == 0 || done == total) {
                    JSObject p = new JSObject();
                    p.put("id", id);
                    p.put("bytes", done);
                    p.put("total", total <= 0 ? done : total);
                    p.put("progress", total <= 0 ? 0f : (float) done / (float) total);
                    notifyListeners("progress", p);
                }
            }
        } catch (Exception e) {
            try { out.close(); } catch (Exception ignored) {}
            if (tempRawFile.exists()) tempRawFile.delete();
            throw e;
        } finally {
            try { out.close(); } catch (Exception ignored) {}
        }

        if (!tempRawFile.exists() || tempRawFile.length() < 64 * 1024 || (total > 0 && tempRawFile.length() < total)) {
            long got = tempRawFile.exists() ? tempRawFile.length() : 0L;
            if (tempRawFile.exists()) tempRawFile.delete();
            throw new IOException("Downloaded audio file is incomplete (" + got + "/" + total + " bytes)");
        }

        try {
            return finalizeAndPublishDownloadedFile(dir, tempRawFile, safeName, realMime, title, artist, album, genre, trackNumber, year, albumArtist, opts);
        } finally {
            if (tempRawFile.exists()) tempRawFile.delete();
        }
    }

    private void destError(String id, String msg) {
        JSObject err = new JSObject();
        err.put("id", id);
        err.put("message", msg);
        notifyListeners("error", err);
    }

    private static String sanitize(String s) {
        if (s == null) return "";
        return s.replaceAll("[\\\\/:*?\"<>|]", " ").replaceAll("\\s+", " ").trim();
    }

    private static String stripExt(String name) {
        int i = name.lastIndexOf('.');
        return i > 0 ? name.substring(0, i) : name;
    }

    private static String extensionFor(String mime) {
        String m = mime == null ? "" : mime.toLowerCase();
        if (m.contains("mpeg") || m.contains("mp3")) return "mp3";
        if (m.contains("flac")) return "flac";
        if (m.contains("wav") || m.contains("wave")) return "wav";
        if (m.contains("alac") || m.contains("mp4") || m.contains("m4a") || m.contains("aac")) return "m4a";
        if (m.contains("opus") || m.contains("ogg")) return "opus";
        return "webm";
    }

    private static String extForName(String name) {
        if (name == null) return "";
        int i = name.lastIndexOf('.');
        return i > 0 ? name.substring(i + 1).toLowerCase() : "";
    }

    private static String guessMime(String name) {
        String ext = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1).toLowerCase() : "";
        String t = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return t == null ? "audio/webm" : t;
    }

    private static String nonNullStr(String value) {
        return nonNullStr(value, "");
    }

    private static String nonNullStr(String value, String fallback) {
        return value != null ? value : (fallback != null ? fallback : "");
    }

    /**
     * Saves a user-exported library backup (ZIP/JSON/CSV/M3U8) into Documents/Muchi/Backups
     * (with Download/Muchi/Backups fallback) and optionally launches Android's Share Sheet.
     */
    @PluginMethod
    public void saveBackupFile(PluginCall call) {
        String rawName = nonNullStr(call.getString("filename"), "muchi-backup.json");
        String safeName = rawName.replaceAll("[<>:\"/\\\\|?*\\u0000-\\u001f]", "_").trim();
        if (safeName.isEmpty() || safeName.equals(".") || safeName.equals("..")) {
            safeName = "muchi-backup.json";
        }
        String mimeType = nonNullStr(call.getString("mimeType"), "application/octet-stream");
        String base64 = call.getString("base64");
        boolean shareAfter = Boolean.TRUE.equals(call.getBoolean("share", false));
        if (base64 == null || base64.isEmpty()) {
            call.reject("Backup payload is empty");
            return;
        }
        final String fName = safeName;
        final String fMime = mimeType;
        final String fB64 = base64;
        io.execute(() -> {
            try {
                byte[] bytes = Base64.decode(fB64, Base64.DEFAULT);
                Context ctx = getContext();
                if (ctx == null) {
                    call.reject("Android context unavailable");
                    return;
                }
                Uri savedUri = null;
                String displayPath = "";
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = ctx.getContentResolver();
                    ContentValues cv = new ContentValues();
                    cv.put(MediaStore.MediaColumns.DISPLAY_NAME, fName);
                    cv.put(MediaStore.MediaColumns.MIME_TYPE, fMime);
                    cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOCUMENTS + "/Muchi/Backups");
                    cv.put(MediaStore.MediaColumns.IS_PENDING, 1);
                    try {
                        savedUri = resolver.insert(MediaStore.Files.getContentUri("external"), cv);
                        if (savedUri != null) {
                            try (OutputStream os = resolver.openOutputStream(savedUri)) {
                                if (os != null) os.write(bytes);
                            }
                            cv.clear();
                            cv.put(MediaStore.MediaColumns.IS_PENDING, 0);
                            resolver.update(savedUri, cv, null, null);
                            displayPath = "Documents/Muchi/Backups/" + fName;
                        }
                    } catch (Exception ignored) {
                        savedUri = null;
                    }
                    if (savedUri == null) {
                        cv.clear();
                        cv.put(MediaStore.MediaColumns.DISPLAY_NAME, fName);
                        cv.put(MediaStore.MediaColumns.MIME_TYPE, fMime);
                        cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Muchi/Backups");
                        cv.put(MediaStore.MediaColumns.IS_PENDING, 1);
                        savedUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                        if (savedUri != null) {
                            try (OutputStream os = resolver.openOutputStream(savedUri)) {
                                if (os != null) os.write(bytes);
                            }
                            cv.clear();
                            cv.put(MediaStore.MediaColumns.IS_PENDING, 0);
                            resolver.update(savedUri, cv, null, null);
                            displayPath = "Download/Muchi/Backups/" + fName;
                        }
                    }
                }
                File shareFile = null;
                if (savedUri == null || shareAfter) {
                    File extDir = new File(ctx.getCacheDir(), "backups");
                    if (!extDir.exists()) extDir.mkdirs();
                    shareFile = new File(extDir, fName);
                    try (FileOutputStream fos = new FileOutputStream(shareFile)) {
                        fos.write(bytes);
                    }
                    if (savedUri == null) {
                        savedUri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", shareFile);
                        displayPath = "Muchi/Backups/" + fName;
                    }
                }
                if (shareAfter && shareFile != null) {
                    final Uri shareUri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", shareFile);
                    final android.app.Activity act = getActivity();
                    if (act != null) {
                        act.runOnUiThread(() -> {
                            try {
                                Intent share = new Intent(Intent.ACTION_SEND);
                                share.setType(fMime);
                                share.putExtra(Intent.EXTRA_STREAM, shareUri);
                                share.putExtra(Intent.EXTRA_SUBJECT, fName);
                                share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                act.startActivity(Intent.createChooser(share, "Export Muchi Backup"));
                            } catch (Exception ignored) {}
                        });
                    }
                }
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("uri", savedUri != null ? savedUri.toString() : "");
                res.put("path", displayPath);
                res.put("bytes", bytes.length);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Backup save failed: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()), e);
            }
        });
    }
}
