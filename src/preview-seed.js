// MUCHI — PREVIEW-ONLY sample data (dev seed).
//
// This module exists so the Arena/workspace preview can be exercised even
// though the sandbox has NO egress to the real providers (YouTube, iTunes,
// Audius, Google, Piped). It is GUARDED by `env.MUCHI_PREVIEW_SEED`, which is
// set only in the locally git-ignored `.dev.vars` — it is NEVER set as a
// Cloudflare secret, so it cannot influence the deployed/production Worker.
//
// When the flag is set, the /api handlers return these curated, real-song
// records (title/artist/duration/source) so the UI shows populated shelves,
// search results, artist pages, and a working playback pipeline. Each record
// carries `streamUrl` pointing at /api/preview/audio, a locally-served tone,
// so tapping a song actually plays audio in the preview. Production always
// uses the real providers (this file is inert there).
//
// NOTE: durations/artwork are illustrative; tracks play a short local tone in
// the preview only, and the sample title set below is real song metadata.

import { FY_MOOD_PROFILES, VIRAL_QUERIES, curatedForYouTracksForMood, curatedViralTracksForTaste, regionCode, utcWeekKey, weekSeedOffset } from "./data.js";
import { curateCountryTrendingPlaylists } from "./aggregate.js";
import {
  risingEpoch3d,
  curateIndependentItunesPlaylists,
  curateUndergroundDeezerPlaylists,
  curateCountryRisingPlaylists,
  resolveRisingPlaylistById,
} from "./rising-playlists.js";

// ── Curated catalog (real English hits, mood-tagged) ─────────────────────
// [title, artist, duration, moodTags...] — a track belongs to the moods it is
// tagged with, so each "Made for you" playlist draws its own distinct set.
const CATALOG = [
  // Pop
  ["Blinding Lights", "The Weeknd", 200, "pop", "trending"],
  ["As It Was", "Harry Styles", 174, "pop", "trending"],
  ["Levitating", "Dua Lipa", 203, "pop", "dance", "workout"],
  ["Uptown Funk", "Mark Ronson feat. Bruno Mars", 270, "pop", "dance", "throwback"],
  ["Shape of You", "Ed Sheeran", 234, "pop", "trending"],
  ["Shake It Off", "Taylor Swift", 219, "pop", "workout", "throwback"],
  ["Flowers", "Miley Cyrus", 193, "pop", "trending"],
  ["As It Was (Live)", "Harry Styles", 178, "pop"],
  ["Stay", "The Kid LAROI & Justin Bieber", 141, "pop", "trending"],
  ["Watermelon Sugar", "Harry Styles", 174, "pop", "chill"],
  ["Bad Guy", "Billie Eilish", 194, "pop", "trending"],
  ["Dance Monkey", "Tones and I", 209, "pop", "dance", "trending"],
  ["Happier", "Ed Sheeran", 205, "pop", "chill"],
  ["Counting Stars", "OneRepublic", 257, "pop", "workout", "throwback"],
  ["Shivers", "Ed Sheeran", 207, "pop", "trending"],
  ["Hold Me Closer", "Elton John & Britney Spears", 202, "pop", "dance"],
  ["Heat Waves", "Glass Animals", 226, "pop", "chill", "indie"],
  ["Sunroof", "Nicky Youre & dazy", 168, "pop", "chill", "trending"],
  ["Radioactive", "Imagine Dragons", 187, "pop", "rock", "workout"],
  ["Believer", "Imagine Dragons", 204, "pop", "rock", "workout"],
  // Hip-Hop
  ["Sicko Mode", "Travis Scott", 312, "hiphop", "trending"],
  ["HUMBLE.", "Kendrick Lamar", 177, "hiphop", "workout"],
  ["God's Plan", "Drake", 198, "hiphop", "trending"],
  ["Lose Yourself", "Eminem", 326, "hiphop", "workout", "throwback"],
  ["Old Town Road", "Lil Nas X", 193, "hiphop", "trending"],
  ["Alright", "Kendrick Lamar", 219, "hiphop"],
  ["Industry Baby", "Lil Nas X & Jack Harlow", 212, "hiphop", "workout"],
  ["Going Bad", "Meek Mill feat. Drake", 207, "hiphop"],
  ["Rockstar", "Post Malone feat. 21 Savage", 218, "hiphop", "trending"],
  ["I Like It", "Cardi B, Bad Bunny & J Balvin", 253, "hiphop", "dance"],
  ["Chun-Li", "Nicki Minaj", 178, "hiphop"],
  ["XO Tour Llif3", "Lil Uzi Vert", 182, "hiphop", "trending"],
  ["Money in the Grave", "Drake", 205, "hiphop", "workout"],
  ["Wow.", "Post Malone", 149, "hiphop", "workout"],
  ["No Role Modelz", "J. Cole", 292, "hiphop", "chill"],
  ["Rack City", "Tyga", 203, "hiphop"],
  ["Pain", "Pusha T", 262, "hiphop"],
  ["Bodak Yellow", "Cardi B", 190, "hiphop", "workout"],
  ["Mask Off", "Future", 198, "hiphop", "trending"],
  ["Look At Me!", "XXXTENTACION", 137, "hiphop"],
  // R&B
  ["Leave the Door Open", "Bruno Mars & Anderson .Paak", 242, "rnb", "chill"],
  ["Peaches", "Justin Bieber feat. Daniel Caesar", 198, "rnb", "trending"],
  ["Kiss Me More", "Doja Cat feat. SZA", 208, "rnb", "trending"],
  ["CUFF IT", "Beyoncé", 224, "rnb", "dance"],
  ["Snooze", "SZA", 208, "rnb", "chill"],
  ["Blinding Lights (Remix)", "The Weeknd", 203, "rnb"],
  ["Good Days", "SZA", 283, "rnb", "chill"],
  ["I Fall Apart", "Post Malone", 221, "rnb", "chill"],
  ["Redbone", "Childish Gambino", 332, "rnb", "chill"],
  ["Best Part", "Daniel Caesar & H.E.R.", 210, "rnb", "chill"],
  ["Off the Grid", "Kanye West", 246, "rnb", "hiphop"],
  ["Girls Need Love", "Summer Walker", 182, "rnb", "chill"],
  ["Focus", "H.E.R.", 204, "rnb"],
  ["Adorn", "Miguel", 212, "rnb", "chill"],
  ["Blame It", "Jamie Foxx feat. T-Pain", 264, "rnb", "throwback"],
  ["Show Me", "Kid Ink feat. Chris Brown", 216, "rnb"],
  ["Dark Red", "Steve Lacy", 169, "rnb", "indie", "chill"],
  ["Break from Toronto", "PARTYNEXTDOOR", 200, "rnb", "chill"],
  ["In My Feelings", "Drake", 217, "rnb", "dance"],
  ["Needed Me", "Rihanna", 191, "rnb"],
  // Rock
  ["Mr. Brightside", "The Killers", 222, "rock", "throwback", "workout"],
  ["Seven Nation Army", "The White Stripes", 231, "rock", "workout"],
  ["Smells Like Teen Spirit", "Nirvana", 278, "rock", "throwback"],
  ["Livin' on a Prayer", "Bon Jovi", 249, "rock", "throwback"],
  ["Highway to Hell", "AC/DC", 208, "rock", "workout"],
  ["Take Me Out", "Franz Ferdinand", 237, "rock", "indie"],
  ["Do I Wanna Know?", "Arctic Monkeys", 272, "rock", "indie"],
  ["R U Mine?", "Arctic Monkeys", 201, "rock", "indie"],
  ["Somebody to Love", "Queen", 296, "rock", "throwback"],
  ["Don't Stop Believin'", "Journey", 251, "rock", "throwback"],
  ["Everlong", "Foo Fighters", 250, "rock", "throwback"],
  ["Zombie", "The Cranberries", 311, "rock", "throwback"],
  ["Believer (Remix)", "Imagine Dragons", 166, "rock", "workout"],
  ["Sweater Weather", "The Neighbourhood", 240, "rock", "indie", "chill"],
  ["Ocean Eyes", "Billie Eilish", 200, "rock", "indie"],
  ["Rollercoaster", "Bleachers", 204, "rock", "indie"],
  ["Girls Like You", "Maroon 5", 216, "rock", "pop"],
  ["Sugar", "Maroon 5", 235, "rock", "pop"],
  ["Best Day of My Life", "American Authors", 194, "rock", "workout"],
  ["Shut Up and Dance", "Walk the Moon", 195, "rock", "dance", "workout"],
  // Dance / Electronic
  ["One Kiss", "Calvin Harris & Dua Lipa", 214, "dance", "workout"],
  ["Titanium", "David Guetta feat. Sia", 245, "dance", "workout"],
  ["Clarity", "Zedd feat. Foxes", 271, "dance"],
  ["Wake Me Up", "Avicii", 271, "dance", "throwback"],
  ["Levels", "Avicii", 218, "dance", "throwback"],
  ["This Is What You Came For", "Calvin Harris & Rihanna", 222, "dance"],
  ["Don't Start Now", "Dua Lipa", 183, "dance", "workout", "trending"],
  ["Physical", "Dua Lipa", 193, "dance", "workout"],
  ["Pepas", "Farruko", 289, "dance", "workout"],
  ["The Business", "Tiësto", 183, "dance", "workout"],
  ["Dancin (Krono Remix)", "Aaron Smith", 205, "dance", "chill"],
  ["Staying Alive", "Bee Gees", 236, "dance", "throwback"],
  ["I Wanna Dance with Somebody", "Whitney Houston", 299, "dance", "throwback"],
  ["All Night Long", "Lionel Richie", 269, "dance", "throwback"],
  ["Party in the U.S.A.", "Miley Cyrus", 201, "dance", "pop", "trending"],
  ["Blinding Lights (Live)", "The Weeknd", 177, "dance"],
  ["Faded", "Alan Walker", 211, "dance", "chill"],
  ["Alone", "Marshmello", 261, "dance"],
  ["Closer", "The Chainsmokers feat. Halsey", 244, "dance", "chill"],
  ["Taki Taki", "DJ Snake feat. Selena Gomez", 212, "dance", "hiphop"],
  // Indie / Alternative
  ["Heat Waves (Piano)", "Glass Animals", 202, "indie", "chill"],
  ["Riptide", "Vance Joy", 204, "indie", "chill"],
  ["Dog Days Are Over", "Florence + The Machine", 252, "indie", "chill"],
  ["Somebody Else", "The 1975", 338, "indie", "chill"],
  ["Motion Sickness", "Phoebe Bridgers", 225, "indie"],
  ["Cigarette Daydreams", "Cage the Elephant", 233, "indie", "chill"],
  ["Tongue Tied", "Grouplove", 203, "indie", "workout"],
  ["Electric Feel", "MGMT", 220, "indie", "chill"],
  ["Little Talks", "Of Monsters and Men", 261, "indie", "chill"],
  ["Ho Hey", "The Lumineers", 163, "indie", "chill"],
  ["Crazy", "Gnarls Barkley", 178, "indie", "throwback"],
  ["Happy", "Pharrell Williams", 232, "pop", "indie", "workout"],
  ["Passionfruit", "Drake", 299, "indie", "rnb", "chill"],
  ["Lost", "Frank Ocean", 270, "indie", "rnb", "chill"],
  ["Sofia", "Clairo", 200, "indie", "chill"],
  ["Paris", "The 1975", 273, "indie", "chill"],
  ["Space Song", "Beach House", 342, "indie", "chill"],
  ["Meet Me in the Middle", "Twin Peaks", 221, "indie"],
  ["Time to Pretend", "MGMT", 181, "indie"],
  ["Stolen Dance", "Milky Chance", 320, "indie", "chill"],
  // Pop
  ["Anti-Hero", "Taylor Swift", 200, "pop", "trending"],
  ["Cruel Summer", "Taylor Swift", 171, "pop", "trending"],
  ["Espresso", "Sabrina Carpenter", 175, "pop", "trending"],
  ["Die With A Smile", "Lady Gaga & Bruno Mars", 251, "pop", "trending"],
  ["Birds of a Feather", "Billie Eilish", 210, "pop", "chill"],
  ["Good 4 U", "Olivia Rodrigo", 178, "pop", "workout"],
  ["Kill Bill", "SZA", 173, "pop", "rnb"],
  ["Calm Down", "Rema & Selena Gomez", 219, "pop", "dance"],
  // Hip-Hop
  ["Stronger", "Kanye West", 312, "hiphop", "workout", "throwback"],
  ["Crank That (Soulja Boy)", "Soulja Boy", 208, "hiphop", "throwback"],
  ["In Da Club", "50 Cent", 213, "hiphop", "workout", "throwback"],
  ["Broke In A Minute", "Tory Lanez", 177, "hiphop"],
  ["Sticky", "Tyler, The Creator", 240, "hiphop"],
  ["Like That", "Future, Metro Boomin & Kendrick Lamar", 227, "hiphop", "trending"],
  ["Not Like Us", "Kendrick Lamar", 274, "hiphop", "trending"],
  ["HUMBLE. (Remix)", "Kendrick Lamar", 180, "hiphop", "workout"],
  // R&B
  ["Hrs & Hrs", "Muni Long", 211, "rnb", "chill"],
  ["Sure Thing", "Miguel", 211, "rnb", "chill"],
  ["Woman", "Doja Cat", 162, "rnb", "pop", "dance"],
  ["Nights Like This", "Kehlani", 210, "rnb", "chill"],
  ["Get You", "Daniel Caesar", 272, "rnb", "chill"],
  ["Karma", "Summer Walker", 223, "rnb", "chill"],
  ["Location", "Khalid", 200, "rnb", "chill"],
  ["Better", "Khalid", 200, "rnb", "chill"],
  // Rock
  ["Back In Black", "AC/DC", 255, "rock", "workout", "throwback"],
  ["Sweet Child O' Mine", "Guns N' Roses", 356, "rock", "throwback"],
  ["Bohemian Rhapsody", "Queen", 354, "rock", "throwback"],
  ["Losing My Religion", "R.E.M.", 266, "rock", "indie"],
  ["Wonderwall", "Oasis", 258, "rock", "indie", "throwback"],
  ["Every Rose Has Its Thorn", "Poison", 260, "rock", "throwback"],
  ["Under Pressure", "Queen & David Bowie", 241, "rock", "throwback"],
  ["Paradise City", "Guns N' Roses", 410, "rock", "workout"],
  // Dance / Electronic
  ["Cold Heart", "Elton John & Dua Lipa", 200, "dance", "pop", "trending"],
  ["Moth To A Flame", "Swedish House Mafia & The Weeknd", 220, "dance", "workout"],
  ["Savage", "Megan Thee Stallion", 160, "dance", "hiphop"],
  ["Head & Heart", "Joel Corry feat. MNEK", 160, "dance", "workout"],
  ["Goosebumps", "Travis Scott", 214, "dance", "hiphop"],
  ["Sunflower", "Post Malone & Swae Lee", 158, "dance", "pop", "chill"],
  ["Pepas (Remix)", "Farruko", 200, "dance", "workout"],
  ["Watch Me (Whip/Nae Nae)", "Silentó", 200, "dance", "workout"],
  // Indie / Alternative
  ["The Less I Know The Better", "Tame Impala", 216, "indie", "chill"],
  ["Youth", "Daughter", 210, "indie", "chill"],
  ["Electric Love", "BØRNS", 200, "indie", "dance"],
  ["Loving Is Easy", "Rex Orange County", 200, "indie", "chill"],
  ["Someone New", "Hozier", 200, "indie", "pop"],
  ["I Will Follow You Into The Dark", "Death Cab for Cutie", 210, "indie", "chill"],
  ["Loverboy", "A-Wall", 190, "indie", "chill"],
  ["Night Owl", "Galimatias", 190, "indie", "chill"],
  // Trending
  ["Barbie World", "Nicki Minaj & Ice Spice", 120, "trending", "hiphop", "dance"],
  ["Dance The Night", "Dua Lipa", 178, "trending", "pop", "dance"],
  ["Paint The Town Red", "Doja Cat", 200, "trending", "hiphop"],
  ["Seven", "Jung Kook feat. Latto", 200, "trending", "pop"],
  ["What Was I Made For?", "Billie Eilish", 200, "trending", "chill"],
  ["Vampire", "Olivia Rodrigo", 200, "trending", "pop"],
  ["Fast Car", "Luke Combs", 201, "trending", "pop"],
  ["Summer", "Calvin Harris", 200, "trending", "dance"],
  // Chill
  ["Sunset Lover", "Petit Biscuit", 200, "chill"],
  ["The Night We Met", "Lord Huron", 220, "chill", "indie"],
  ["Catch & Release", "Matt Simons", 200, "chill", "pop"],
  ["Let Her Go", "Passenger", 253, "chill", "pop", "throwback"],
  ["Young Dumb & Broke", "Khalid", 224, "chill", "rnb", "pop"],
  ["Snooze (Acoustic)", "SZA", 208, "chill", "rnb"],
  ["Blinding Lights (Instrumental)", "The Weeknd", 200, "chill"],
  ["As It Was (Acoustic)", "Harry Styles", 174, "chill", "pop"],
  // Workout
  ["Eye of the Tiger", "Survivor", 244, "workout", "throwback"],
  ["Stronger", "Kelly Clarkson", 204, "workout", "pop"],
  ["Till I Collapse", "Eminem", 297, "workout", "hiphop"],
  ["Can't Hold Us", "Macklemore & Ryan Lewis", 258, "workout", "hiphop", "throwback"],
  ["Power", "Kanye West", 280, "workout", "hiphop"],
  ["Bangarang", "Skrillex", 214, "workout", "dance"],
  ["Born to Run", "Bruce Springsteen", 270, "workout", "rock", "throwback"],
  ["The Champion", "Carrie Underwood feat. Ludacris", 210, "workout", "pop"],
  // Throwback
  ["I Want It That Way", "Backstreet Boys", 200, "throwback", "pop"],
  ["Wannabe", "Spice Girls", 150, "throwback", "pop", "dance"],
  ["...Baby One More Time", "Britney Spears", 200, "throwback", "pop"],
  ["Say My Name", "Destiny's Child", 240, "throwback", "rnb", "dance"],
  ["No Scrubs", "TLC", 244, "throwback", "rnb"],
  ["Crazy in Love", "Beyoncé feat. Jay-Z", 235, "throwback", "rnb", "dance"],
  ["Toxic", "Britney Spears", 200, "throwback", "pop", "dance"],
  ["Genie in a Bottle", "Christina Aguilera", 197, "throwback", "pop"],
];

// The 10 "Made for you" mood playlists. `tags` lists the mood tags (from the
// catalog above) that populate each playlist; `count` is how many songs it
// shows (20). Cover art = the first song's artwork (per customer request).
const FY_MOODS = [
  { id: "mod:pop",      title: "Pop Hits",       subtitle: "Top English pop",          tags: ["pop"],         count: 20, cover: "/covers/cover-pop.jpg" },
  { id: "mod:hiphop",   title: "Hip-Hop",        subtitle: "Fresh flows",              tags: ["hiphop"],      count: 20, cover: "/covers/cover-hiphop.jpg" },
  { id: "mod:rnb",      title: "R&B",            subtitle: "Smooth grooves",           tags: ["rnb"],         count: 20, cover: "/covers/cover-rnb.jpg" },
  { id: "mod:rock",     title: "Rock",           subtitle: "Earworms",                 tags: ["rock"],        count: 20, cover: "/covers/cover-rock.jpg" },
  { id: "mod:dance",    title: "Dance Hits",     subtitle: "Party starters",           tags: ["dance"],       count: 20, cover: "/covers/cover-dance.jpg" },
  { id: "mod:indie",    title: "Indie",          subtitle: "New discoveries",          tags: ["indie"],       count: 20, cover: "/covers/cover-indie.jpg" },
  { id: "mod:trending", title: "Trending",       subtitle: "What the world is playing", tags: ["trending"],   count: 20, cover: "/covers/cover-trending.jpg" },
  { id: "mod:chill",    title: "Chill Vibes",    subtitle: "Easy listening, all day",  tags: ["chill"],       count: 20, cover: "/covers/cover-chill.jpg" },
  { id: "mod:workout",  title: "Workout Energy", subtitle: "Push through the burn",     tags: ["workout"],     count: 20, cover: "/covers/cover-workout.jpg" },
  { id: "mod:throw",    title: "Throwback",      subtitle: "90s & 2000s classics",      tags: ["throwback"],   count: 20, cover: "/covers/cover-throwback.jpg" },
];

// Stable sub-set of the catalog for the genre "shelves" (pop/hiphop/etc).
const SHELVES = [
  { id: "today",   title: "Today's Top Hits",   tags: ["trending", "pop", "dance"] },
  { id: "pop",     title: "Pop",                tags: ["pop"] },
  { id: "hiphop",  title: "Hip-Hop",            tags: ["hiphop"] },
  { id: "rnb",     title: "R&B",                tags: ["rnb"] },
  { id: "rock",    title: "Rock",               tags: ["rock"] },
  { id: "dance",   title: "Dance & Electronic", tags: ["dance"] },
  { id: "indie",   title: "Indie",              tags: ["indie"] },
];
const SHELF_BY_ID = {}; for (const s of SHELVES) SHELF_BY_ID[s.id] = s;

const AUDIO_URL = "/api/preview/audio";
// The sandbox has NO egress to real music providers, so the preview plays a
// locally-generated WAV tone for the SAME length as the track's real duration,
// so the progress bar/seek behave like a real song.
const streamUrlFor = (duration) => `${AUDIO_URL}?dur=${Number(duration) || 30}`;
const ARTWORK = "/cover-default.jpg";

let seq = 0;
function mkTrack([title, artist, duration], tag = "") {
  seq += 1;
  // `tag` may be a single string or a comma-separated list of mood tags.
  const tags = String(tag).split(",").map((x) => x.trim()).filter(Boolean);
  return {
    id: `pv:${seq}`,
    source: "preview",
    title,
    artist,
    album: "",
    duration,
    artwork: ARTWORK,
    streamUrl: streamUrlFor(duration),
    playQuery: `${title} ${artist} official audio`,
    genre: tags[0] || "",        // primary mood — drives the taste profile
    _tag: tags.join(","),        // full mood set
  };
}

// Return up to `n` distinct catalog songs whose mood tag is in `tags`. If there
// are fewer than `n` direct matches, top up with the rest of the catalog so a
// mood playlist always has a full set of latest English hits (distinct per mood
// via tag priority, but never empty). Deterministic & stable.
function moodTracks(tags, n) {
  const match = CATALOG.filter((c) => c.slice(3).some((t) => tags.includes(t)));
  const rest = CATALOG.filter((c) => !c.slice(3).some((t) => tags.includes(t)));
  // Interleave rest deterministically starting at 0 so secondary playlists are
  // distinct, not identical to the primary list.
  const picks = [];
  const seen = new Set();
  for (const c of [...match, ...rest]) {
    const key = `${c[0]}|${c[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picks.push(c);
    if (picks.length >= n) break;
  }
  return picks.slice(0, n).map((p) => mkTrack([p[0], p[1], p[2]], p.slice(3).join(",")));
}

// Plain (untagged) user taste mix — used by /api/for-you and /api/discover.
function allTracks() {
  return CATALOG.map((p) => mkTrack([p[0], p[1], p[2]], p.slice(3).join(",")));
}

function catalogTracks() {
  return allTracks().map((t) => ({ ...t }));
}

// Partition the whole catalog into 10 DISJOINT pools of exactly `per` songs,
// one per mood, so no two "Made for you" playlists share a single song.
//
// Coherence strategy: each song's FIRST tag is its primary mood. Moods with
// >= per primary songs give per of them to themselves and donate the rest to a
// shared donor pool; moods with fewer primary songs keep all of theirs and then
// draw from the donor pool, preferring donated songs that also carry their own
// tag. Because the 6 primary-heavy moods (pop/hiphop/rnb/rock/dance/indie)
// overflow by exactly the 4 undersupplied moods' shortfall (48), this fills
// every pool to exactly `per` while keeping each playlist dominated by its
// mood and guaranteeing zero cross-playlist repeats.
function fyMoodPools(per = 20, weekKey = "") {
  const wk = weekKey || utcWeekKey();
  const used = new Set();
  const key = (c) => `${String(c[0] || "").toLowerCase()}|${String(c[1] || "").toLowerCase()}`;
  const primaryArt = (a) => String(a || "").split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bx\b)\s*/i)[0].trim().toLowerCase();

  return FY_MOODS.map((m) => {
    const tag = m.tags[0] === "throw" ? "throwback" : m.tags[0];
    const prof = FY_MOOD_PROFILES[tag];
    const rawPool = prof && Array.isArray(prof.curatedSongs) && prof.curatedSongs.length
      ? prof.curatedSongs.map(([title, artist, dur, _album, coverUrl]) => [title, artist, dur, tag, coverUrl])
      : CATALOG.filter((c) => c.slice(3).includes(tag));
    const offset = rawPool.length ? (weekSeedOffset(wk, tag) % rawPool.length) : 0;
    const rotated = rawPool.slice(offset).concat(rawPool.slice(0, offset));

    // Sequence with artist spacing (no back-to-back same artist, max 2 per artist)
    const remaining = rotated.filter((c) => !used.has(key(c)));
    const sequenced = [];
    const artCounts = new Map();
    while (sequenced.length < per && remaining.length > 0) {
      const lastArt = sequenced.length ? primaryArt(sequenced[sequenced.length - 1][1]) : "";
      let idx = remaining.findIndex((c) => {
        const a = primaryArt(c[1]);
        return a !== lastArt && (artCounts.get(a) || 0) < 2;
      });
      if (idx < 0) idx = remaining.findIndex((c) => primaryArt(c[1]) !== lastArt);
      if (idx < 0) idx = 0;
      const [picked] = remaining.splice(idx, 1);
      used.add(key(picked));
      const a = primaryArt(picked[1]);
      artCounts.set(a, (artCounts.get(a) || 0) + 1);
      sequenced.push(picked);
    }
    return sequenced;
  });
}

// Build a "Made for you" playlist object from a pre-partitioned song pool.
function fyPlaylistFrom(mood, pool) {
  const tracks = pool.map((c) => {
    const t = mkTrack([c[0], c[1], c[2]], c[3] || mood.tags.join(","));
    return { ...t, artwork: (c[4] && String(c[4]).startsWith("http")) ? c[4] : mood.cover };
  });
  return {
    id: mood.id,
    title: mood.title,
    subtitle: mood.subtitle,
    query: mood.tags.join(" "),
    artwork: (tracks[0] && tracks[0].artwork) || mood.cover,
    playlistId: "",
    kind: "yt",
    mood: mood.id,
    genres: mood.tags,
    tracks,
  };
}

// A "Trending in <country>" / "Global trending playlists" card: cover art is
// the FIRST song inside the playlist and it carries the full song list, so the
// card shows the real song count and opens with everything already present.
function shelfPlaylistCard(card, mood) {
  const tracks = (card && card.tracks) || [];
  return {
    title: (card && card.title) || (mood && mood.title) || "Daily mix",
    artist: "Daily mix",
    artwork: (tracks[0] && tracks[0].artwork) || (card && card.artwork) || ARTWORK,
    query: (mood && mood.tags && mood.tags.join(" ")) || "",
    tracks,
  };
}

function tracksForShelf(shelfId) {
  const s = SHELF_BY_ID[shelfId];
  if (!s) return [];
  if (shelfId === "today") {
    // Mix a few from every genre.
    return CATALOG.filter((_, i) => i % 3 === 0).map((p) => mkTrack([p[0], p[1], p[2]], p.slice(3).join(",")));
  }
  return moodTracks(s.tags, 20);
}

function playlistTracks(q) {
  const needle = String(q || "").toLowerCase();
  // Use the SAME disjoint mood pool the "Made for you" card shows, so opening a
  // card re-fetches exactly the 20 songs that were displayed (no drift).
  const pools = fyMoodPools(20);
  const idx = FY_MOODS.findIndex((m) => m.tags.some((t) => needle.includes(t)));
  if (idx >= 0) return fyPlaylistFrom(FY_MOODS[idx], pools[idx]).tracks;
  return moodTracks(["pop"], 20);
}

function withMixedSources(tracks) {
  return (tracks || []).map((t, idx) => {
    const mod = idx % 3;
    if (mod === 1) {
      return {
        ...t,
        id: `apple:preview:${t.id || idx}`,
        source: "apple",
        previewUrl: t.previewUrl || t.streamUrl || `/api/preview/audio?dur=${t.duration || 30}`,
        playQuery: `${t.title || ""} ${t.artist || ""} official audio`.trim(),
      };
    }
    if (mod === 2) {
      return {
        ...t,
        id: `deezer:preview:${t.id || idx}`,
        source: "deezer",
        previewUrl: t.previewUrl || t.streamUrl || `/api/preview/audio?dur=${t.duration || 30}`,
        playQuery: `${t.title || ""} ${t.artist || ""} official audio`.trim(),
      };
    }
    return {
      ...t,
      source: "youtube",
    };
  });
}

// ── /api/home ───────────────────────────────────────────────────────────
export function previewHome(gl, taste) {
  const shelves = SHELVES.map((s) => ({
    id: s.id,
    title: s.title,
    query: s.tags.join(" "),
    tracks: withMixedSources(tracksForShelf(s.id)),
  }));
  const moods = (FY_MOODS.filter((m) => !m.tags.includes("trending"))).map((m, i) => ({
    id: m.tags[0],
    title: m.title,
    query: m.tags.join(" "),
    color: ["#90e0ef", "#e9c46a", "#c084fc", "#fb7185", "#4cc9f0", "#80ed99"][i % 6],
  }));
  // Taste-adaptive: when the user has a taste profile (artists/genres they have
  // been listening to), reorder the "Made for you" playlists so the moods that
  // match their top genres surface first. This is what makes the section change
  // as they keep listening.
  // Each card gets its own DISJOINT 20-song pool from fyMoodPools(), so the 10
  // playlists never share a song and each is a genuinely different mood.
  const wk = utcWeekKey();
  const pools = fyMoodPools(20, wk);
  let cards = FY_MOODS.map((m, i) => {
    const card = fyPlaylistFrom(m, pools[i]);
    card.week = wk;
    card.country = regionCode(gl || "IN");
    card.tracks = withMixedSources(card.tracks);
    return card;
  });
  if (taste && (taste.genres || []).length) {
    const g = taste.genres.map((x) => (Array.isArray(x) ? x[0] : x)).filter(Boolean);
    const key = new Set(g.map((x) => String(x).toLowerCase()));
    cards = cards.slice().sort((a, b) => {
      const am = (a.genres || []).filter((t) => key.has(t)).length;
      const bm = (b.genres || []).filter((t) => key.has(t)).length;
      return bm - am;
    });
  }
  const mixedPool = withMixedSources(allTracks());
  const cc = regionCode(gl || "IN");
  const curatedCountryPlaylists = curateCountryTrendingPlaylists(cc, [], 20).map((pl) => ({
    ...pl,
    tracks: (pl.tracks || []).map((t) => ({
      ...t,
      streamUrl: t.streamUrl || `/api/preview/audio?dur=${t.duration || 30}`,
      previewUrl: t.previewUrl || `/api/preview/audio?dur=${t.duration || 30}`,
    })),
  }));
  const attachPreviewAudio = (pl) => ({
    ...pl,
    tracks: (pl.tracks || []).map((t) => ({
      ...t,
      streamUrl: t.streamUrl || `/api/preview/audio?dur=${t.duration || 30}`,
      previewUrl: t.previewUrl || `/api/preview/audio?dur=${t.duration || 30}`,
    })),
  });
  const ep3d = risingEpoch3d();
  const curatedIt = curateIndependentItunesPlaylists([], 20, taste, ep3d);
  const independentPlaylists = curatedIt.playlists.map(attachPreviewAudio);
  const undergroundPlaylists = curateUndergroundDeezerPlaylists([], curatedIt.usedSigs, 20, taste, ep3d).map(attachPreviewAudio);
  const countryRisingPlaylists = curateCountryRisingPlaylists(cc, [], [], curatedIt.usedSigs, 20, taste, ep3d).map(attachPreviewAudio);

  const previewSongSig = (t) => `${String((t && t.title) || "").toLowerCase().replace(/[^a-z0-9]+/g, "")}__${String((t && t.artist) || "").toLowerCase().split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0].replace(/[^a-z0-9]+/g, "")}`;
  const fySigs = new Set();
  for (const c of cards) {
    for (const t of c.tracks || []) {
      const sig = previewSongSig(t);
      if (sig) fySigs.add(sig);
    }
  }
  const previewViralPlaylists = buildPreviewViralPlaylists(cc, wk, fySigs, taste);

  const countryTop25 = (curatedCountryPlaylists[0] && curatedCountryPlaylists[0].tracks.length)
    ? [
        ...curatedCountryPlaylists[0].tracks,
        ...((curatedCountryPlaylists[1] && curatedCountryPlaylists[1].tracks) || []),
      ].slice(0, 25)
    : [...mixedPool, ...mixedPool].slice(0, 25);

  return {
    country: cc,
    day: new Date().toISOString().slice(0, 10),
    week: wk,
    risingEpoch: ep3d,
    localQuery: "popular songs",
    moods,
    shelves,
    youtubeCharts: mixedPool.slice(0, 25),
    youtubeIndia: countryTop25,
    youtubeLocal: countryTop25,
    countryPlaylists: curatedCountryPlaylists.slice(0, 17),
    globalPlaylists: [1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2].map((i) => {
      const sc = shelfPlaylistCard(cards[i], FY_MOODS[i]);
      sc.tracks = withMixedSources(sc.tracks);
      return sc;
    }),
    // 10 curated "Made for you" cards, each with its first song's art + 20 songs.
    forYouPlaylists: cards,
    // 10 distinct "Viral & trending this week" cards, strictly disjoint from Made for you.
    viralPlaylists: previewViralPlaylists,
    independentPlaylists: independentPlaylists.slice(0, 10),
    undergroundPlaylists: undergroundPlaylists.slice(0, 10),
    countryRisingPlaylists: countryRisingPlaylists.slice(0, 10),
    audius: [],
    underground: mixedPool.slice(0, 8),
    radio: [],
  };
}

function buildPreviewViralPlaylists(gl, weekKey = "", excludeSigs = null, taste = null) {
  const cc = regionCode(gl || "US");
  const wk = weekKey || utcWeekKey();
  const used = new Set(excludeSigs instanceof Set ? excludeSigs : []);
  const sigOf = (t) => `${String((t && t.title) || "").toLowerCase().replace(/[^a-z0-9]+/g, "")}__${String((t && t.artist) || "").toLowerCase().split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0].replace(/[^a-z0-9]+/g, "")}`;
  const cooldownArr = taste && Array.isArray(taste.cooldown) ? taste.cooldown : [];
  const cooldownSet = new Set(cooldownArr.map((s) => String(s || "").toLowerCase().trim()).filter(Boolean));
  return VIRAL_QUERIES.map((f, i) => {
    const rawTracks = curatedViralTracksForTaste(f.taste, wk, 24, used);
    const ordered = cooldownSet.size
      ? rawTracks.slice().sort((a, b) => (cooldownSet.has(sigOf(a)) ? 1 : 0) - (cooldownSet.has(sigOf(b)) ? 1 : 0))
      : rawTracks;
    const tracks = withMixedSources(ordered.slice(0, 20).map((t) => ({
      ...t,
      streamUrl: t.streamUrl || `/api/preview/audio?dur=${t.duration || 185}`,
      previewUrl: t.previewUrl || `/api/preview/audio?dur=${t.duration || 185}`,
    })));
    for (const t of tracks) {
      const s = sigOf(t);
      if (s) used.add(s);
    }
    return {
      id: `viral-${i}`,
      title: f.title,
      subtitle: f.subtitle,
      artwork: (tracks[0] && tracks[0].artwork) || ARTWORK,
      playlistId: "",
      query: f.query,
      taste: f.taste,
      week: wk,
      country: cc,
      kind: "yt",
      tracks,
    };
  });
}

export function previewViral(gl, targetTaste = "", weekKey = "", taste = null) {
  const cc = regionCode(gl || "US");
  const wk = weekKey || utcWeekKey();
  const fyExclude = new Set();
  const sigOf = (t) => `${String((t && t.title) || "").toLowerCase().replace(/[^a-z0-9]+/g, "")}__${String((t && t.artist) || "").toLowerCase().split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0].replace(/[^a-z0-9]+/g, "")}`;
  for (const m of FY_MOODS) {
    const tag = m.tags[0] === "throw" ? "throwback" : m.tags[0];
    for (const c of curatedForYouTracksForMood(tag, wk, 24)) {
      const s = sigOf(c);
      if (s) fyExclude.add(s);
    }
  }
  const playlists = buildPreviewViralPlaylists(cc, wk, fyExclude, taste);
  const cleanTaste = String(targetTaste || "").toLowerCase().trim();
  if (cleanTaste) {
    const match = playlists.find((p) => p.taste === cleanTaste);
    if (match) {
      return {
        week: wk,
        country: cc,
        taste: match.taste,
        playlistTitle: match.title,
        tracks: match.tracks,
        playlists,
      };
    }
  }
  return { week: wk, country: cc, playlists };
}

// ── /api/shelf ───────────────────────────────────────────────────────────
export function previewShelf(id, q, gl) {
  if (id && (String(id).startsWith("hgem-") || String(id).startsWith("ugem-") || String(id).startsWith("cgem:"))) {
    const matched = resolveRisingPlaylistById(String(id), gl || "IN", [], [], risingEpoch3d());
    if (matched) {
      return {
        id: matched.id || id,
        title: matched.title || q || "Hidden Gems",
        subtitle: matched.subtitle || "",
        description: matched.description || "",
        providerMode: matched.providerMode || "",
        curatedCollection: true,
        risingEpoch: matched.risingEpoch || risingEpoch3d(),
        query: matched.query || q || "",
        tracks: (matched.tracks || []).map((t) => ({
          ...t,
          streamUrl: t.streamUrl || `/api/preview/audio?dur=${t.duration || 30}`,
          previewUrl: t.previewUrl || `/api/preview/audio?dur=${t.duration || 30}`,
        })),
      };
    }
  }
  if (id && String(id).startsWith("ctrend:")) {
    const parts = String(id).split(":");
    const cc = regionCode(parts[1] || gl || "IN");
    const role = parts[2] || "";
    const curatedAll = curateCountryTrendingPlaylists(cc, [], 20);
    const matched = curatedAll.find((p) => p.id === id || p.role === role) || curatedAll[0];
    return {
      id: matched ? matched.id : id,
      title: matched ? matched.title : (q || "Trending"),
      subtitle: matched ? matched.subtitle : "",
      description: matched ? matched.description : "",
      query: (matched && matched.query) || q || "",
      tracks: ((matched && matched.tracks) || []).map((t) => ({
        ...t,
        streamUrl: t.streamUrl || `/api/preview/audio?dur=${t.duration || 30}`,
        previewUrl: t.previewUrl || `/api/preview/audio?dur=${t.duration || 30}`,
      })),
    };
  }
  if (id && SHELF_BY_ID[id]) {
    const s = SHELF_BY_ID[id];
    return { id, title: s.title, query: s.tags.join(" "), tracks: withMixedSources(tracksForShelf(id)) };
  }
  const mood = FY_MOODS.find((m) =>
    String(q || "").toLowerCase() === m.tags[0] ||
    String(q || "").toLowerCase().includes(m.title.toLowerCase().split(" ")[0])
  );
  const tracks = withMixedSources((mood ? moodTracks(mood.tags, mood.count) : playlistTracks(q)).map((t) => ({
    ...t,
    artwork: (mood && mood.cover) || ARTWORK,
  })));
  return { id: "", title: (mood && mood.title) || q || "Songs", query: q || "", tracks };
}

// ── /api/search + /api/youtube/search ────────────────────────────────────
function matchTracks(q) {
  const rawNeedle = String(q || "").toLowerCase().trim();
  if (!rawNeedle) return allTracks().slice(0, 24);
  const needle = rawNeedle
    .replace(/\b(official|audio|video|lyrics|lyric|music|hd|hq|remastered|version)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim() || rawNeedle;
  const wantedTag = ["pop", "hiphop", "rnb", "rock", "dance", "indie"].find((t) => needle.includes(t)) || "";
  const words = needle.split(/\s+/).filter(Boolean);
  const exact = allTracks().filter((t) => {
    const hay = `${t.title} ${t.artist} ${t._tag}`.toLowerCase();
    if (wantedTag && t._tag === wantedTag) return true;
    return words.length > 0 && words.every((w) => hay.includes(w));
  }).slice(0, 24);
  if (exact.length) return exact;
  const partial = allTracks().filter((t) => {
    const hay = `${t.title} ${t.artist} ${t._tag}`.toLowerCase();
    return words.some((w) => w.length >= 2 && hay.includes(w));
  }).slice(0, 24);
  return partial.length ? partial : allTracks().slice(0, 12);
}

export function previewSearch(q) {
  const tracks = matchTracks(q);
  const needle = String(q || "").toLowerCase().trim();
  const pool = tracks.length ? tracks : allTracks().slice(0, 24);
  const rawCatalog = catalogTracks().filter((t) =>
    !needle || `${t.title} ${t.artist}`.toLowerCase().includes(needle)
  );
  const matched = rawCatalog.length ? rawCatalog : pool;
  const apple = matched.map((t, i) => ({
    ...t,
    id: `apple:preview:${i}:${t.id || i}`,
    source: "apple",
    streamUrl: t.streamUrl || t.previewUrl || "/api/preview/audio?dur=" + (t.duration || 30),
    previewUrl: t.previewUrl || "/api/preview/audio?dur=" + (t.duration || 30),
    playQuery: `${t.title || ""} ${t.artist || ""} official audio`.trim(),
  }));
  const deezer = matched.map((t, i) => ({
    ...t,
    id: `deezer:preview:${i}:${t.id || i}`,
    source: "deezer",
    streamUrl: t.streamUrl || t.previewUrl || "/api/preview/audio?dur=" + (t.duration || 30),
    previewUrl: t.previewUrl || "/api/preview/audio?dur=" + (t.duration || 30),
    playQuery: `${t.title || ""} ${t.artist || ""} official audio`.trim(),
  }));
  const audius = matched.map((t, i) => ({
    ...t,
    id: `audius:preview:${i}:${t.id || i}`,
    trackId: `track_${i}_${t.id || i}`,
    source: "audius",
    previewUrl: t.previewUrl || "/api/preview/audio?dur=" + (t.duration || 30),
    streamUrl: t.previewUrl || "/api/preview/audio?dur=" + (t.duration || 30),
  }));
  const artists = [];
  const seenArt = new Set();
  for (const t of matched) {
    if (!t || !t.artist) continue;
    const k = String(t.artist).toLowerCase().trim();
    if (!k || seenArt.has(k)) continue;
    seenArt.add(k);
    artists.push({
      id: `artist:apple:${t.artist}`,
      kind: "artist",
      name: t.artist,
      artwork: t.artwork || ARTWORK,
      source: "apple",
      query: t.artist,
    });
  }
  if (needle && !artists.some((a) => a.name.toLowerCase().includes(needle))) {
    const titleCase = String(q || "").trim().replace(/\b\w/g, (c) => c.toUpperCase());
    artists.unshift({
      id: `artist:apple:${titleCase}`,
      kind: "artist",
      name: titleCase,
      artwork: ARTWORK,
      source: "apple",
      query: titleCase,
    });
  }
  return {
    query: q,
    tracks: tracks.slice(0, 20),
    youtube: tracks.slice(0, 20),
    apple,
    itunes: apple,
    deezer,
    audius,
    artists: artists.slice(0, 20),
    playlists: [],
  };
}

export function previewYtSearch(q) {
  return { tracks: matchTracks(q).slice(0, 80) };
}

// ── /api/artist ───────────────────────────────────────────────────────────
export function previewArtist(name) {
  const tracks = matchTracks(name);
  const songs = tracks.length ? tracks : allTracks().slice(0, 16);
  return {
    name: name || songs[0].artist,
    artwork: ARTWORK,
    songs: songs.slice(0, 500),
    albums: [],
    tracks: songs.slice(0, 16),
    latest: songs[0] || null,
  };
}

// ── /api/related + /api/discover + /api/for-you ──────────────────────────
export function previewRelated(title, artist = "", opts = {}) {
  const seedTitle = String(title || "").toLowerCase().trim();
  const seedArtist = String(artist || "").toLowerCase().trim();
  const skipRaw = String((opts && opts.skip) || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const skipSet = new Set(skipRaw);

  const pool = allTracks();
  const matched = matchTracks(`${title || ""} ${artist || ""}`.trim());
  const candidates = [...matched, ...pool];

  const seenSongs = new Set();
  const unique = [];
  for (const t of candidates) {
    if (!t || !t.title) continue;
    const tNorm = String(t.title || "").toLowerCase().trim();
    const aNorm = String(t.artist || "").toLowerCase().trim();
    const sig = `${tNorm}__${aNorm}`;
    if (seedTitle && tNorm === seedTitle && (!seedArtist || aNorm === seedArtist)) continue;
    if (skipSet.has(sig) || skipSet.has(String(t.id || "").toLowerCase())) continue;
    if (seenSongs.has(sig)) continue;
    seenSongs.add(sig);
    unique.push(t);
  }

  // Score: same artist -> related matches -> broader discovery, then sequence with artist spacing
  const scored = unique.map((t, idx) => {
    const aNorm = String(t.artist || "").toLowerCase().trim();
    const inMatched = idx < matched.length;
    let score = inMatched ? 30 : 12;
    if (seedArtist && aNorm === seedArtist) score += 25;
    else if (seedArtist && (aNorm.includes(seedArtist) || seedArtist.includes(aNorm))) score += 18;
    return { track: t, artistNorm: aNorm, score };
  });
  scored.sort((a, b) => b.score - a.score);

  const sequenced = [];
  const artistCounts = new Map();
  const remaining = scored.slice();
  while (sequenced.length < 24 && remaining.length > 0) {
    const lastArtist = sequenced.length ? sequenced[sequenced.length - 1].artistNorm : seedArtist;
    let pickIdx = remaining.findIndex(
      (c) => c.artistNorm !== lastArtist && (artistCounts.get(c.artistNorm) || 0) < 2
    );
    if (pickIdx < 0) {
      pickIdx = remaining.findIndex((c) => c.artistNorm !== lastArtist);
    }
    if (pickIdx < 0) pickIdx = 0;
    const [picked] = remaining.splice(pickIdx, 1);
    sequenced.push(picked);
    artistCounts.set(picked.artistNorm, (artistCounts.get(picked.artistNorm) || 0) + 1);
  }

  return {
    tracks: withMixedSources(sequenced.map((x) => x.track)),
    vibe: {
      genre: (opts && opts.genre) || "pop",
      mood: (opts && opts.mood) || "upbeat",
      tempo: (opts && opts.tempo) || "mid",
      style: (opts && opts.style) || "modern",
    },
  };
}

// Taste-adaptive discovery / "for you" mix. We use the same English catalog and
// PROMOTE songs by artists the user has been listening to (from the taste
// profile), then gradually explore related tracks without back-to-back artist repeats.
export function previewDiscover(gl, taste) {
  const cc = regionCode(gl || "US");
  const wk = (taste && taste.week) || utcWeekKey();
  const pool = allTracks();
  const artists = taste && taste.artists ? taste.artists.map((x) => (Array.isArray(x) ? x[0] : x)).filter(Boolean) : [];
  const skipArr = taste && Array.isArray(taste.skip) ? taste.skip : [];
  const cooldownArr = taste && Array.isArray(taste.cooldown) ? taste.cooldown : [];
  const skipSet = new Set(skipArr.map((s) => String(s || "").toLowerCase().trim()).filter(Boolean));
  const cooldownSet = new Set(cooldownArr.map((s) => String(s || "").toLowerCase().trim()).filter(Boolean));
  const artistSet = new Set(artists.map((x) => String(x).toLowerCase().trim()));
  const targetMood = String((taste && taste.mood) || "").toLowerCase().replace(/^mod:/, "").trim();
  const sigOf = (t) => `${String((t && t.title) || "").toLowerCase().replace(/[^a-z0-9]+/g, "")}__${String((t && t.artist) || "").toLowerCase().split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0].replace(/[^a-z0-9]+/g, "")}`;

  const pools = fyMoodPools(20, wk);
  const playlists = FY_MOODS.map((m, i) => {
    const card = fyPlaylistFrom(m, pools[i]);
    const ordered = cooldownSet.size
      ? (card.tracks || []).slice().sort((a, b) => (cooldownSet.has(sigOf(a)) ? 1 : 0) - (cooldownSet.has(sigOf(b)) ? 1 : 0))
      : (card.tracks || []);
    return {
      ...card,
      week: wk,
      country: cc,
      tracks: withMixedSources(ordered.map((t) => ({
        ...t,
        streamUrl: t.streamUrl || `/api/preview/audio?dur=${t.duration || 185}`,
        previewUrl: t.previewUrl || `/api/preview/audio?dur=${t.duration || 185}`,
      }))),
    };
  });

  if (targetMood) {
    const matched = playlists.find((p) => p.mood === targetMood || (targetMood === "throw" && p.mood === "throwback"));
    if (matched) {
      return {
        week: wk,
        country: cc,
        title: "Discovery Mix",
        mood: matched.mood,
        playlistTitle: matched.title,
        tracks: matched.tracks,
        playlists,
      };
    }
  }

  const seenSongs = new Set();
  const scored = [];
  for (const t of pool) {
    if (!t || !t.title) continue;
    const tNorm = String(t.title || "").toLowerCase().trim();
    const aNorm = String(t.artist || "").toLowerCase().trim();
    const sig = `${tNorm}__${aNorm}`;
    const cSig = sigOf(t);
    if (seenSongs.has(sig) || skipSet.has(sig)) continue;
    seenSongs.add(sig);
    const isFavArtist = artistSet.has(aNorm);
    const sc = (isFavArtist ? 40 : 15) - (cSig && cooldownSet.has(cSig) ? 25 : 0);
    scored.push({ track: t, artistNorm: aNorm, score: sc });
  }
  scored.sort((a, b) => b.score - a.score);

  const sequenced = [];
  const artistCounts = new Map();
  const remaining = scored.slice();
  while (sequenced.length < 30 && remaining.length > 0) {
    const lastArtist = sequenced.length ? sequenced[sequenced.length - 1].artistNorm : "";
    let pickIdx = remaining.findIndex(
      (c) => c.artistNorm !== lastArtist && (artistCounts.get(c.artistNorm) || 0) < 2
    );
    if (pickIdx < 0) pickIdx = remaining.findIndex((c) => c.artistNorm !== lastArtist);
    if (pickIdx < 0) pickIdx = 0;
    const [picked] = remaining.splice(pickIdx, 1);
    sequenced.push(picked);
    artistCounts.set(picked.artistNorm, (artistCounts.get(picked.artistNorm) || 0) + 1);
  }

  return { week: wk, country: cc, title: "Discovery Mix", tracks: withMixedSources(sequenced.map((x) => x.track)), playlists };
}

// ── /api/radio ───────────────────────────────────────────────────────────
export function previewRadio(q) {
  return { tracks: matchTracks(q).slice(0, 36) };
}

// ── /api/lyrics ──────────────────────────────────────────────────────────
export function previewLyrics(title, artist) {
  // Matches the contract the client (public/app.js loadLyrics) reads:
  // { lyrics: <string>, synced: <array> }.
  return {
    title: title || "Song",
    artist: artist || "Artist",
    lyrics: [
      `♪ ${title || "This song"} ♪`,
      "",
      `— ${artist || "Artist"}`,
      "",
      "(Preview lyrics shown for testing.)",
    ].join("\n"),
    synced: [],
  };
}

// ── /api/preview/audio — a pleasant local tone (WAV) ────────────────────
// 16-bit PCM mono WAV. The tone length is taken from the request (?dur=) so a
// tapped song plays for its REAL duration (progress bar/seek behave like a real
// track) instead of a jarring 6-second blip.
const WAV_SAMPLE_RATE = 16000;
const WAV_MAX_SEC = 360;
let wavCache = { key: null, buf: null };
export function previewAudioWav(durArg) {
  const dur = Math.min(Math.max(Number(durArg) || 30, 5), WAV_MAX_SEC);
  const key = String(dur);
  if (wavCache.key === key && wavCache.buf) return wavCache.buf;
  const sr = WAV_SAMPLE_RATE;
  const n = Math.floor(sr * dur);
  const data = new Int16Array(n);
  const freqs = [261.63, 329.63, 392.0, 523.25, 659.25, 783.99];
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const tnote = t % 0.5;
    const step = Math.floor(t / 0.5) % freqs.length;
    const f = freqs[step];
    const attack = Math.min(1, tnote / 0.02);
    const decay = Math.exp(-tnote * 5);
    const env = attack * decay * 0.5 * (1 + 0.02 * Math.sin(2 * Math.PI * 5 * t));
    data[i] = Math.max(-32768, Math.min(32767, Math.round(env * 32767 * Math.sin(2 * Math.PI * f * t))));
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + n * 2, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(sr * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(n * 2, 40);
  const buf = Buffer.concat([header, Buffer.from(data.buffer)]);
  wavCache = { key, buf };
  return buf;
}
