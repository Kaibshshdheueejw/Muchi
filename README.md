<p align="center">
  <a href="https://github.com/Kaibshshdheueejw/Muchi/releases">
    <img src="assets/muchi-banner-final.png" alt="Muchi BETA banner" width="100%" />
  </a>
</p>

<p align="center">
  Open-source music player for <strong>Web, Android, iOS, and Windows (<code>.exe</code>)</strong> — built with a liquid-glass interface, word-by-word lyrics, 6-format downloads, DSP/EQ, and universal backups, still in beta because Mochi has lots more plans and room to improve :3
</p>

<p align="center">
  <a href="https://github.com/Kaibshshdheueejw/Muchi/releases"><img src="https://img.shields.io/github/downloads/Kaibshshdheueejw/Muchi/total?style=flat-square&label=Downloads&color=2ea043" alt="GitHub Downloads" /></a>
  <a href="https://github.com/Kaibshshdheueejw/Muchi/stargazers"><img src="https://img.shields.io/github/stars/Kaibshshdheueejw/Muchi?style=flat-square&label=Stars&color=2d333b" alt="GitHub Stars" /></a>
  <a href="https://github.com/Kaibshshdheueejw/Muchi/network/members"><img src="https://img.shields.io/github/forks/Kaibshshdheueejw/Muchi?style=flat-square&label=Forks&color=2d333b" alt="GitHub Forks" /></a>
  <a href="https://github.com/Kaibshshdheueejw/Muchi/releases"><img src="https://img.shields.io/github/v/release/Kaibshshdheueejw/Muchi?style=flat-square&label=Release&color=1f6feb" alt="Latest Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Kaibshshdheueejw/Muchi?style=flat-square&label=License&color=8957e5" alt="License GPL-3.0" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Web-Browser-0ea5e9?style=flat-square" alt="Web" />
  <img src="https://img.shields.io/badge/Android-7.0%2B-3ddc84?style=flat-square" alt="Android 7.0+" />
  <img src="https://img.shields.io/badge/iOS-15.0%2B-111111?style=flat-square" alt="iOS 15.0+" />
  <img src="https://img.shields.io/badge/Windows-x64%20.exe-0078d4?style=flat-square" alt="Windows x64" />
</p>

<p align="center">
  <strong>Live Web App:</strong> <a href="https://muchi.twiarimascord.workers.dev">muchi.twiarimascord.workers.dev</a>
</p>

> [!WARNING]
> Muchi is still in beta (lots of room to grow and more plans ahead!), so expect a few bugs! Reporting issues helps a lot <3

> [!WARNING]
> **Only download Muchi from this official repo (`https://github.com/Kaibshshdheueejw/Muchi`) and its [Releases page](https://github.com/Kaibshshdheueejw/Muchi/releases).** Avoid unknown links, third-party APK sites, random MediaFire/Telegram uploads, or impersonator sites. Muchi is a third-party music client and does **not** host, store, or officially provide copyrighted audio / FLAC / Hi-Res files.

---

## How to install? <3

1. Go to the [latest release](https://github.com/Kaibshshdheueejw/Muchi/releases) on GitHub (current version: **`1.10.6`**).
2. Download the build for your device:
   - **Android (`.apk`)**: Open the downloaded `Muchi.apk` (or `Muchi-1.10.6.apk`) file. If Android asks, allow installs from unknown sources for your browser or file manager, then tap **Install**.
   - **Windows (`.exe`)**: Run `Muchi-Setup-1.10.6-x64.exe` and follow the installer (per-user install, no admin prompt required). You can verify it with `Muchi-Windows-SHA256SUMS.txt` on the release page.
   - **iOS**: The release workflow currently outputs an **unsigned** Xcode archive (`Muchi-v1.10.6-ios.xcarchive.zip`). Build and sign it in Xcode (or with your own Apple signing workflow) to install an `.ipa` on iPhone or iPad.
   - **Web**: Open the live web app at [muchi.twiarimascord.workers.dev](https://muchi.twiarimascord.workers.dev) in any modern browser — no install needed :D

| Build | Use it when |
| :--- | :--- |
| **Android (universal `.apk`)** | Installing on Android phones/tablets. The current repo config (`android/app/build.gradle`) builds a single universal APK (plus an AAB) without `arm64-v8a` ABI splits yet. |
| **Windows (`Muchi-Setup-1.10.6-x64.exe`)** | Running Muchi as a standalone Windows x64 desktop app with an embedded local backend and full offline transcoding support. |
| **iOS (`Muchi-v1.10.6-ios.xcarchive.zip`)** | Building/signing for iPhone or iPad via Xcode (unsigned archive in CI until Apple signing secrets are configured). |
| **Web ([Live Web App](https://muchi.twiarimascord.workers.dev))** | Instant music listening straight from your browser with zero installation. |

> [!TIP]
> Always download strictly from [`https://github.com/Kaibshshdheueejw/Muchi/releases`](https://github.com/Kaibshshdheueejw/Muchi/releases) so your account and logins stay safe.

> [!NOTE]
> Supported OS versions verified directly from this repository:
> - **Android:** Android 7.0+ (`minSdkVersion = 24`, `targetSdkVersion = 36`, `versionCode 59`)
> - **iOS:** iOS 15.0+ (`IPHONEOS_DEPLOYMENT_TARGET = 15.0`, build `52`)
> - **Windows:** Windows x64 NSIS installer (`asInvoker`, Electron `^35.1.5`)
> - **Note on Android signing:** Release CI builds use the repository's keystore secrets (`MUCHI_KEYSTORE_B64`); if those secrets are unset, CI falls back to a debug-signed APK for testing only.

---

## FAQ

**Q: Is it safe to log in?**
Yes! You don't have to log in at all to search, play music, read lyrics, or download tracks (in `FLAC`, `WAV`, `ALAC`, `M4A`, `MP3`, or `Opus`). Optional Google / YouTube sign-in opens Google's real sign-in page directly — you never type your password into a Muchi form — so you can access your own YouTube likes and playlists right away and sync your library across devices. **Spotify** playlists aren't synced via login; instead, import them via public playlist/album/track link in **Library → Spotify Import** or **Settings → Spotify Integration → Import from Spotify**, or move your library using universal backup files (`.zip` / `.json` / `.csv` / `.m3u8`) in **Settings → Storage & Backups** (exported files never include login tokens, cookies, or passwords). Everything is open-source under GPL-3.0 so you can inspect it yourself :D

**Q: Why does it say beta?**
Because Muchi is brand new, Mochi has tons more plans for it, and there's always room to polish and improve <3

**Q: Does it have Liquid Glass UI?**
Yes! **Glass UI** (`ui: "glass"`) is the default theme across Muchi, featuring translucent liquid-glass surfaces, floating liquid-glass bottom navigation, smooth popover/drawer transitions, and the liquid-glass first-launch **Muchi Setup** wizard (plus Material, Winter, Christmas, Autumn, and Genshin themes in Settings) :3

**Q: Does it have word-by-word lyrics?**
Yes! Muchi includes a synced lyrics engine with genuine word- and syllable-level timing (it never fakes karaoke sweeps on line-only lyrics), tap-to-seek lines and words, `±50ms` timing offset calibration, RTL Arabic & Indic shaping safeguards, and clickable provider attribution for `lrc.red`, `Unison` (with submitter credit), `Better Lyrics`, `LRCLIB`, `KuGou`, `LyricsPlus`, `Binimum Lyrics`, and `lyrics.ovh` <3

---

## Screenshots

### Home Dashboard
<img src=".github/screenshots/home-dashboard.png" alt="Muchi Home Dashboard" width="100%" />

<sub>Home screen with featured queue banner, frosted mood & mix cards, live Now Playing panel, lyrics preview, and Up Next queue.</sub>

### Explore by Era
<img src=".github/screenshots/explore-by-era.png" alt="Muchi Explore by Era" width="100%" />

<sub>Discover music across 1920–2026 with era filters, Random Era, and tailored playlists.</sub>

### Now Playing & Synced Lyrics
<img src=".github/screenshots/now-playing-lyrics.png" alt="Muchi Now Playing and Synced Lyrics" width="100%" />

<sub>Fullscreen synced lyrics with dynamic artwork backdrop and About the Artist bio card.</sub>

### Artist Profile
<img src=".github/screenshots/artist-profile.png" alt="Muchi Artist Profile" width="100%" />

<sub>Artist pages with Muchi Verified badge, catalog counts, follow controls, and top tracks.</sub>

### Player Options & Offline Lyrics
<img src=".github/screenshots/player-options.png" alt="Muchi Player Options and Offline Lyrics" width="100%" />

<sub>Listening quality picker, song downloads, offline `.LRC` lyrics controls, playlist/artist actions, and sleep timer over word-synced lyrics.</sub>

---

## Legal, Branding & Credits

- **Source Code License:** Licensed under the **[GNU General Public License v3.0 (GPL-3.0)](LICENSE)** — `Copyright (C) 2026 Mochi`.
- **Name, Logo, Icons & Backend Policy:** **All Rights Reserved** — see **[TRADEMARK_AND_BRANDING.md](TRADEMARK_AND_BRANDING.md)**. Please request prior written permission from **Mochi** at `Marcusaurencio@gmail.com` before using the Muchi name, logos, icons, artwork, or hosted backend.
- **Unofficial Project Disclaimer:** Muchi is an independent, unofficial open-source music client and is **not affiliated with, endorsed by, sponsored by, or associated with** YouTube, Google, Spotify, Apple, SoundCloud, Audius, Deezer, or Tidal. Muchi does not host, store, or distribute copyrighted audio files.
- **Third-Party Credits:** See **[NOTICE](NOTICE)** for upstream open-source attributions (`InnerTubeX`, `QuackJS`, `faraday`, `NewPipeExtractor`, `FFmpeg.wasm`, `TAndroidLame`, `Concentus`, `LAME-xcframework`).
- **Policies:** [Privacy Policy](public/privacy.html) · [Terms of Service](public/terms.html)

<p align="center">
  crafted by Mochi :3
</p>
