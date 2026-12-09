import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { classifyYouTubeMusicItem, ytTrack } from "../src/parse.js";
import { handleYoutubeData } from "../src/oauth.js";
import { sessionToken } from "../src/auth.js";

test("classifyYouTubeMusicItem mirrors YouTube Music category, Knowledge Graph topic, and Shorts/Reels/non-music rules", () => {
  // 1. Official YouTube Music category (10) song
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: {
        title: "Kendrick Lamar - Not Like Us",
        channelTitle: "Kendrick Lamar",
        categoryId: "10",
      },
      contentDetails: { duration: "PT4M34S" },
      topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Hip_hop_music", "https://en.wikipedia.org/wiki/Music"] },
    }).isMusic,
    true
  );

  // 2. YouTube Music auto-generated "- Topic" art track even if categoryId omitted
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: {
        title: "Electric Feel",
        channelTitle: "MGMT - Topic",
        categoryId: "10",
      },
      contentDetails: { duration: "PT3M49S" },
    }).isMusic,
    true
  );

  // 3. Official song uploaded under Entertainment ("24") with Music topic + Official Audio signal
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: {
        title: "Blinding Lights (Official Audio)",
        channelTitle: "TheWeekndVEVO",
        categoryId: "24",
      },
      contentDetails: { duration: "PT3M22S" },
      topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Pop_music"] },
    }).isMusic,
    true
  );

  // 4. People & Blogs ("22") vlog saved to Watch Later -> MUST be classified non-music
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: {
        title: "24 Hours in Tokyo",
        channelTitle: "Travel Creator",
        categoryId: "22",
      },
      contentDetails: { duration: "PT12M40S" },
      topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Lifestyle_(sociology)"] },
    }).isMusic,
    false
  );

  // 5. YouTube Shorts / Reels (#shorts / #reels / <=61s clip outside Music category)
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: {
        title: "Crazy basketball trick #shorts",
        channelTitle: "SportsClips",
        categoryId: "17",
      },
      contentDetails: { duration: "PT32S" },
    }).isMusic,
    false
  );
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: {
        title: "Acoustic snippet #reels",
        channelTitle: "Creator",
        categoryId: "10",
      },
      contentDetails: { duration: "PT45S" },
    }).isMusic,
    false
  );
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: {
        title: "Quick kitchen hack",
        channelTitle: "DailyTips",
        categoryId: "26",
      },
      contentDetails: { duration: "PT48S" },
    }).isMusic,
    false
  );

  // 6. Gaming, News, Comedy, Tech, and Long Podcasts (>20m)
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: { title: "Minecraft Hardcore Survival Ep 1", channelTitle: "GamerPro", categoryId: "20" },
      contentDetails: { duration: "PT18M12S" },
    }).isMusic,
    false
  );
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: { title: "Evening News Update", channelTitle: "Global News", categoryId: "25" },
      contentDetails: { duration: "PT6M10S" },
    }).isMusic,
    false
  );
  assert.equal(
    classifyYouTubeMusicItem({
      snippet: { title: "Music Producers Podcast Episode 42", channelTitle: "StudioCast", categoryId: "10" },
      contentDetails: { duration: "PT1H14M00S" },
    }).isMusic,
    false
  );
});

test("handleYoutubeData (/api/youtube/playlist & /api/youtube/liked) classifies Watch Later/playlists non-destructively with zero deletions", async () => {
  const secret = "test-session-secret-with-at-least-32-chars-ok";
  const sid = "sid_yt_filter_test";
  const token = sessionToken(sid, secret);
  const env = {
    MUCHI_SESSION_SECRET: secret,
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csec",
    GOOGLE_REDIRECT_URI: "https://muchi.test/cb",
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return {
                  payload: JSON.stringify({
                    sid,
                    email: "user@example.com",
                    name: "User",
                    yt: { access: "yt_access_tok", refresh: "yt_ref", expiresAt: Date.now() + 3600_000, at: Date.now() },
                  }),
                };
              },
              async run() { return { success: true }; },
            };
          },
        };
      },
    },
  };

  const fetchLog = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String((init && init.method) || "GET").toUpperCase();
    fetchLog.push({ url: u, method });
    assert.notEqual(method, "DELETE", "Must NEVER send DELETE to YouTube while reading Watch Later or playlists");
    assert.equal(u.includes("videos/rate"), false, "Must NEVER modify ratings while reading playlists");

    if (u.includes("playlistItems?")) {
      return new Response(JSON.stringify({
        items: [
          {
            id: "PLI_SONG_1",
            snippet: {
              title: "Midnight City",
              channelTitle: "M83",
              resourceId: { videoId: "vid_song_1" },
              thumbnails: { high: { url: "https://i.ytimg.com/vi/vid_song_1/hqdefault.jpg" } },
            },
            contentDetails: { videoId: "vid_song_1" },
          },
          {
            id: "PLI_VLOG_2",
            snippet: {
              title: "My Morning Routine in NYC",
              channelTitle: "DailyCreator",
              resourceId: { videoId: "vid_vlog_2" },
              thumbnails: { high: { url: "https://i.ytimg.com/vi/vid_vlog_2/hqdefault.jpg" } },
            },
            contentDetails: { videoId: "vid_vlog_2" },
          },
          {
            id: "PLI_SHORT_3",
            snippet: {
              title: "Funny dog #shorts",
              channelTitle: "PetsChannel",
              resourceId: { videoId: "vid_short_3" },
              thumbnails: { high: { url: "https://i.ytimg.com/vi/vid_short_3/hqdefault.jpg" } },
            },
            contentDetails: { videoId: "vid_short_3" },
          },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (u.includes("videos?") && u.includes("id=")) {
      assert.ok(u.includes("topicDetails"), "Playlist batch lookup must request topicDetails & snippet & contentDetails");
      return new Response(JSON.stringify({
        items: [
          {
            id: "vid_song_1",
            snippet: { title: "Midnight City", channelTitle: "M83", categoryId: "10" },
            contentDetails: { duration: "PT4M03S" },
            topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Electronic_music"] },
          },
          {
            id: "vid_vlog_2",
            snippet: { title: "My Morning Routine in NYC", channelTitle: "DailyCreator", categoryId: "22" },
            contentDetails: { duration: "PT11M20S" },
            topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Lifestyle_(sociology)"] },
          },
          {
            id: "vid_short_3",
            snippet: { title: "Funny dog #shorts", channelTitle: "PetsChannel", categoryId: "15" },
            contentDetails: { duration: "PT28S" },
            topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Pet"] },
          },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (u.includes("videos?") && u.includes("myRating=like")) {
      assert.ok(u.includes("topicDetails"), "Liked lookup must request topicDetails");
      return new Response(JSON.stringify({
        items: [
          {
            id: "vid_like_song",
            snippet: { title: "Let It Happen", channelTitle: "Tame Impala - Topic", categoryId: "10" },
            contentDetails: { duration: "PT7M47S" },
            topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Psychedelic_pop"] },
          },
          {
            id: "vid_like_podcast",
            snippet: { title: "Tech Founder Interview #99", channelTitle: "PodShow", categoryId: "28" },
            contentDetails: { duration: "PT45M00S" },
            topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Technology"] },
          },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    return new Response("{}", { status: 404 });
  };

  try {
    const wlReq = new Request("https://muchi.test/api/youtube/playlist?id=WL&refresh=1", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const wlRes = await handleYoutubeData(wlReq, env, new URL(wlReq.url), "/api/youtube/playlist");
    assert.equal(wlRes.status, 200);
    const wlBody = await wlRes.json();

    // ALL 3 Watch Later items are preserved on the response (nothing deleted/dropped destructively)
    assert.equal(wlBody.tracks.length, 3);
    assert.equal(wlBody.tracks[0].isMusic, true);
    assert.equal(wlBody.tracks[0].playlistItemId, "PLI_SONG_1");
    assert.equal(wlBody.tracks[1].isMusic, false);
    assert.equal(wlBody.tracks[1].playlistItemId, "PLI_VLOG_2");
    assert.equal(wlBody.tracks[2].isMusic, false);
    assert.equal(wlBody.tracks[2].playlistItemId, "PLI_SHORT_3");

    const likedReq = new Request("https://muchi.test/api/youtube/liked?refresh=1", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const likedRes = await handleYoutubeData(likedReq, env, new URL(likedReq.url), "/api/youtube/liked");
    assert.equal(likedRes.status, 200);
    const likedBody = await likedRes.json();
    assert.equal(likedBody.tracks.length, 2);
    assert.equal(likedBody.tracks[0].isMusic, true);
    assert.equal(likedBody.tracks[1].isMusic, false);

    assert.ok(fetchLog.length >= 3);
    assert.ok(fetchLog.every((entry) => entry.method === "GET"), "Every YouTube playlist/liked sync fetch must be strictly GET");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Web, Android, and iOS hide non-music YouTube items non-destructively and require confirmation before removing from YouTube", () => {
  const targets = [
    { path: "public/app.js", isNative: false },
    { path: "native-shell/android/public/app.js", isNative: true },
    { path: "native-shell/ios/public/app.js", isNative: true },
  ];

  const between = (src, startMarker, endMarker) => {
    const start = src.indexOf(startMarker);
    assert.ok(start >= 0, `Missing marker: ${startMarker}`);
    const end = src.indexOf(endMarker, start + startMarker.length);
    assert.ok(end > start, `Missing end marker after ${startMarker}: ${endMarker}`);
    return src.slice(start, end);
  };

  for (const target of targets) {
    const src = fs.readFileSync(path.resolve(target.path), "utf8");
    const libHelpersAndRender = between(src, "  function cloneFixedPlaylistTrack(t, addedAt) {", "\n    const f = state.libFilter ||");
    const ytActionsCode = between(
      src,
      "  // Remove/unlike a song from the connected user's YouTube Liked Videos",
      "\n  // Pick one of the user's YouTube playlists"
    );

    const modalCalls = [];
    const apiCalls = [];
    const state = {
      view: "library",
      activePlaylist: "yt-pl:WL",
      auth: { signedIn: true, youtube: { connected: true } },
      prefs: { ytShowAllLiked: false, ytShowAllPl: false, trackSort: "newest", libSort: "recents" },
      playlists: [],
      liked: [],
      downloads: [],
      ytLiked: {
        tracks: [
          { id: "ytlike:s1", videoId: "s1", title: "Real Song", artist: "Artist", duration: 200, isMusic: true },
          { id: "ytlike:v1", videoId: "v1", title: "Random Vlog #shorts", artist: "Creator", duration: 30, isMusic: false },
        ],
        loading: false,
      },
      ytOpen: {
        id: "WL",
        title: "Watch Later",
        artwork: "",
        tracks: [
          { id: "ytpl:WL:s1", videoId: "s1", playlistItemId: "PLI1", title: "Real Song", artist: "Artist", duration: 200, isMusic: true },
          { id: "ytpl:WL:v1", videoId: "v1", playlistItemId: "PLI2", title: "Travel Vlog", artist: "Vlogger", duration: 640, isMusic: false },
        ],
        loading: false,
      },
    };

    const sandbox = {
      state,
      IS_NATIVE: target.isNative,
      isNativeApp: () => target.isNative,
      asArray: (v) => Array.isArray(v) ? v : [],
      current: () => null,
      isSaved: () => false,
      hasOfflineLyrics: () => false,
      hasOfflineTimedLyrics: () => false,
      hasOfflineSyncedLyrics: () => false,
      explicitBadgeHTML: () => "",
      artUrl: () => "/cover-default.jpg",
      playlistArt: () => "/cover-default.jpg",
      safeImageUrl: (v, d = "") => v || d,
      escapeHTML: (s) => String(s || ""),
      escapeAttr: (s) => String(s || ""),
      fmt: (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`,
      LIBRARY_COVER_ART: { liked: "/cover-default.jpg", downloads: "/cover-default.jpg" },
      trackStats: (arr) => `${arr.length} songs`,
      emptyLib: () => `<div class="empty">Nothing here</div>`,
      healPlaylistCoversClient: () => {},
      isCountryTrendPlId: () => false,
      tastePlaylistSection: () => "",
      section: () => "",
      plRecs: { key: "", tracks: [], loading: false },
      libTrackHTML: (t) => `<div class="track-row" data-id="${t.id}">${t.title}</div>`,
      renderLibTableShell: (rows) => `<div class="list">${rows}</div>`,
      nativePlaylistBarHTML: () => `<div class="native-pl-bar"></div>`,
      trackKey: (t) => t && t.id,
      ytConnected: () => true,
      toast: () => {},
      render: () => {},
      loadYtLiked: () => {},
      loadYtPlaylists: () => {},
      showModal: (cfg) => { modalCalls.push(cfg); },
      api: async (url, _timeout, opts) => { apiCalls.push({ url, opts }); return { ok: true }; },
    };

    runInNewContext(`${libHelpersAndRender}\n  }\n${ytActionsCode}`, sandbox);

    // Non-music Watch Later video is hidden from view by default WITHOUT deleting from state.ytOpen.tracks
    const hiddenHtml = sandbox.renderLibrary();
    assert.ok(hiddenHtml.includes("Real Song"), `${target.path}: music track should be visible`);
    assert.equal(hiddenHtml.includes("Travel Vlog"), false, `${target.path}: non-music Watch Later video should be hidden`);
    assert.ok(hiddenHtml.includes("1 non-music hidden"), `${target.path}: must report hidden count`);
    assert.ok(hiddenHtml.includes('id="toggleYtPlFilter"') && hiddenHtml.includes("Show all (2)"), `${target.path}: must offer non-destructive Show all toggle`);
    assert.equal(state.ytOpen.tracks.length, 2, `${target.path}: underlying tracks array must never be deleted`);

    // Toggling ytShowAllPl reveals hidden non-music videos
    state.prefs.ytShowAllPl = true;
    const allHtml = sandbox.renderLibrary();
    assert.ok(allHtml.includes("Travel Vlog"), `${target.path}: Show all reveals non-music item`);
    assert.ok(allHtml.includes("Filter non-music"), `${target.path}: Show all allows re-enabling filter`);

    // Calling ytRemoveFromPlaylist does NOT hit /api/youtube/playlist/remove until user confirms modal
    sandbox.ytRemoveFromPlaylist(state.ytOpen.tracks[1], "yt-pl:WL");
    assert.equal(apiCalls.length, 0, `${target.path}: must NOT remove from YouTube playlist without modal confirmation`);
    assert.equal(modalCalls.length, 1, `${target.path}: must prompt user confirmation modal`);
    assert.equal(modalCalls[0].ok, "Remove");
  }
});
