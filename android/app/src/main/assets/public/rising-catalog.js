(function (root) {
  "use strict";

// MUCHI — Spotify-style handpicked hidden gems, underground radar & country rising playlists.
// Three disjoint editorial shelves:
//   1) independentPlaylists: 10 iTunes-only ("apple") playlists of underrated / rising gems
//   2) undergroundPlaylists: 10 Deezer-only ("deezer") playlists of underground gems with ZERO overlap with #1
//   3) countryRisingPlaylists: 10 country-tailored playlists combining iTunes + Deezer

  const COUNTRY_NAMES = {
    IN: "India", US: "United States", GB: "UK", CA: "Canada", AU: "Australia",
    DE: "Germany", FR: "France", JP: "Japan", KR: "South Korea", BR: "Brazil",
    MX: "Mexico", NG: "Nigeria", ZA: "South Africa", AE: "UAE", SA: "Saudi Arabia",
    PK: "Pakistan", BD: "Bangladesh", ID: "Indonesia", MY: "Malaysia", SG: "Singapore",
    PH: "Philippines", TH: "Thailand", VN: "Vietnam", EG: "Egypt", IT: "Italy",
    ES: "Spain", TR: "Turkey", NZ: "New Zealand", NL: "Netherlands", SE: "Sweden",
    CN: "China", HK: "Hong Kong",
  };
  function regionCode(raw) {
    const gl = String(raw || "IN").toUpperCase();
    return /^[A-Z]{2}$/.test(gl) ? gl : "IN";
  }

// Verified high-res album artwork URLs used when offline/seeded (live API calls supply exact track art)
const VERIFIED_COVERS = [
  "https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/25/d4/96/25d49699-acc0-401f-a7cc-d7697339a474/24UM1IM03751.rgb.jpg/500x500bb.jpg",
  "https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/5a/c6/b1/5ac6b183-8ff1-55e3-fa59-8cce5db3fc87/24UMGIM52751.rgb.jpg/500x500bb.jpg",
  "https://cdn-images.dzcdn.net/images/cover/37a20b62f754b7ff5a9a29a8f2fe9d27/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/6dfa4ea965a74b93870a85daa74b7ca3/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/1c318762a31c79bd28e9f7951bdab5b4/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/ce9daf5b5d41cf2c8e1076b2a1e07787/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/effa6216edf21cfefd5332a2899c6ec0/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/db69f7d3ea280f1155256705735648cd/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/1e8ffbd401303b5693226c12ee0b84fb/500x500-000000-80-0-0.jpg",
  "https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/bd/8c/24/bd8c2468-7978-cace-67b1-e0b3e5a643b8/24UM1IM05583.rgb.jpg/500x500bb.jpg",
  "https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/69/74/ab/6974abd9-0415-aa60-240c-b2fac4c62e1b/23UMGIM23237.rgb.jpg/500x500bb.jpg",
  "https://cdn-images.dzcdn.net/images/cover/4417f9908f6657064dd554e8b64bcf2d/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/b3e3bc9f13817bd7878fb69831a4c307/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/45579005ac5285cb351e5e7414267f82/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/53e9db9663c87b34723c17bcf9c2a8e8/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/e66715b17e490fea982b66506d3a33b8/500x500-000000-80-0-0.jpg",
  "https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/21/6f/68/216f6844-711c-84ea-a041-3f37635f6688/24UM1IM12889.rgb.jpg/500x500bb.jpg",
  "https://cdn-images.dzcdn.net/images/cover/da81d86b3bc191357af8f86da1ad2751/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/ee890cf16d00c684be76b0087c7108c4/500x500-000000-80-0-0.jpg",
  "https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/fc/e8/81/fce8814b-c3c2-3cf1-8294-791326b9801e/cover.jpg/500x500bb.jpg",
  "https://cdn-images.dzcdn.net/images/cover/b68adb6788dfa09a314f594aec287850/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/97ab544fb96d693e44adb0cabda14e43/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/523ac3e61759f365b9306fc44dd53eea/500x500-000000-80-0-0.jpg",
  "https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/69/21/cf/6921cff3-7074-118a-ece2-4012450e6c75/093624839811.jpg/500x500bb.jpg",
  "https://cdn-images.dzcdn.net/images/cover/74a47f9832735b37a41d8fd49cd23354/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/cb415a59a7bc198ec4aab01f02600691/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/e70f7518f5dbe0b0be643cbabc87ca4b/500x500-000000-80-0-0.jpg",
  "https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/2a/cc/48/2acc48c7-e092-6b83-ce65-ff80ac6eb51c/196872520118.jpg/500x500bb.jpg",
  "https://cdn-images.dzcdn.net/images/cover/51d0d130671262611c927bd63c192670/500x500-000000-80-0-0.jpg",
  "https://cdn-images.dzcdn.net/images/cover/f798a866107715dd6dc1049e498ce21f/500x500-000000-80-0-0.jpg",
];

const JUNK_FILTER_RE = /\b(karaoke|instrumental\s+version|ringtone|whatsapp\s+status|8d\s+audio|nightcore|bass\s+boosted|slowed\s+and\s+reverb|tribute\s+to|originally\s+performed\s+by|in\s+the\s+style\s+of|made\s+famous\s+by|podcast|episode\s+\d+|lesson\s+\d+|tutorial|full\s+album)\b/i;

function cleanTitleKey(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\b(feat\.?|ft\.?|with|prod\.?|official|video|audio|music|lyric|lyrics|hd|hq|4k|remastered|version|edit|mix)\b/gi, " ")
    .replace(/[^a-z0-9\u00C0-\u024F\u0400-\u04FF\u0900-\u097F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function primaryArtistKey(artist) {
  const raw = String(artist || "")
    .replace(/\s*[|–—-]\s*topic$/i, "")
    .split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bx\b|\bwith\b|\/)\s*/i)[0] || "";
  return raw.toLowerCase().replace(/[^a-z0-9\u00C0-\u024F\u0400-\u04FF\u0900-\u097F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+/gi, " ").trim();
}

function risingCanonicalSig(t) {
  if (!t) return "";
  const tk = cleanTitleKey(t.title);
  const ak = primaryArtistKey(t.artist);
  if (!tk) return String(t.id || "").toLowerCase();
  return `${tk}|${ak}`;
}

function risingTitleOnlyKey(t) {
  return cleanTitleKey(t && t.title);
}

function isUnwantedIndianForCountry(t, gl) {
  if (!t || gl === "IN" || gl === "PK" || gl === "BD") return false;
  const s = `${t.title || ""} ${t.artist || ""} ${t.album || ""}`;
  if (/[\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0B80-\u0BFF\u0C00-\u0C7F\u0D00-\u0D7F]/.test(s)) return true;
  return /\b(bollywood|hindi|punjabi|bhojpuri|haryanvi|kollywood|tollywood|malayalam|kannada|marathi|gujarati|arijit\s+singh|shreya\s+ghoshal|jubin\s+nautiyal|t-series|zee\s*music|yash\s*raj|saregama|sony\s*music\s*india|pritam|vishal\s+mishra|diljit\s+dosanjh|karan\s+aujla|sidhu\s+moose|ap\s+dhillon|anuv\s+jain|prateek\s+kuhad|the\s+local\s+train|aditya\s+rikhari|seedhe\s+maut|talha\s+anjum|pasoori|kesariya|heeriye|husn\b)\b/i.test(s);
}

function isCleanRisingTrack(t, gl = "US") {
  if (!t || !t.title || !t.artist) return false;
  const title = String(t.title).trim();
  const artist = String(t.artist).trim();
  if (title.length < 2 || artist.length < 2 || title.length > 90) return false;
  if (JUNK_FILTER_RE.test(`${title} ${artist}`)) return false;
  if (/^(unknown|various artists|artist|track\s*\d+|youtube|lumivox)$/i.test(artist)) return false;
  if (t.duration && (t.duration < 60 || t.duration > 700)) return false;
  if (gl && isUnwantedIndianForCountry(t, gl)) return false;
  return true;
}

function makeSeedTrack(tuple, source, idPrefix, idx, defaultGenre, coverIdx = idx) {
  const [title, artist, duration = 195, album = "", artwork = "", genre = defaultGenre, releaseDate = "2025-07-15"] = tuple;
  const src = source === "deezer" ? "deezer" : "apple";
  const art = artwork && /^https?:\/\//i.test(artwork)
    ? artwork
    : VERIFIED_COVERS[coverIdx % VERIFIED_COVERS.length];
  return {
    id: `${src}:${idPrefix}:${idx}`,
    source: src,
    title,
    artist,
    album: album || title,
    duration,
    artwork: art,
    genre: genre || defaultGenre || "indie",
    year: String(releaseDate || "2025").slice(0, 4),
    releaseDate: releaseDate || "2025-07-15",
    playQuery: `${title} ${artist} official audio`.trim(),
    _seedOrder: idx,
  };
}

// ── 1) SHELF 1: 10 Handpicked iTunes Rising / Hidden Gems Playlists (200 distinct songs) ──
const ITUNES_RISING_DEFS = [
  {
    id: "hgem-01",
    title: "Fresh Finds: Bedroom Pop",
    subtitle: "Lo-fi synths & quiet hooks slowly catching fire",
    description: "Intimate, handpicked bedroom-pop discoveries bubbling up across iTunes before they go mainstream.",
    mood: "indie",
    genres: ["indie", "pop", "chill", "bedroom pop"],
    tasteTags: ["bedroom pop", "indie", "chill", "dreamy", "clairo", "men i trust", "beabadoobee", "sombr"],
    query: "bedroom pop indie emerging",
    songs: [
      ["Japanese Denim", "Daniel Caesar", 270, "Pilgrim's Paradise", "", "rnb", "2024-11-12"],
      ["Bags", "Clairo", 260, "Immunity", "", "indie", "2024-10-08"],
      ["Show Me How", "Men I Trust", 215, "Oncle Jazz", "", "indie", "2025-02-11"],
      ["Glue Song", "beabadoobee", 136, "Glue Song", "", "indie", "2025-03-14"],
      ["Loverboy", "A-Wall", 198, "Verge", "", "indie", "2025-04-02"],
      ["Homage", "Mild High Club", 177, "Skiptracing", "", "indie", "2024-12-03"],
      ["telepatía", "Kali Uchis", 160, "Sin Miedo", "", "pop", "2024-11-22"],
      ["Cupid's Chokehold", "Gym Class Heroes", 238, "As Cruel as School Children", "", "pop", "2024-09-18"],
      ["I Love You So", "The Walters", 160, "Songs for Dads", "", "indie", "2025-01-24"],
      ["Mrs Magic", "Strawberry Guy", 215, "Taking My Time to Be", "", "indie", "2025-05-06"],
      ["Chamomile", "Dora Jar", 184, "No Way to Relax", "", "indie", "2025-06-12"],
      ["See You Later (ten years)", "Jenna Raine", 171, "See You Later", "", "pop", "2025-04-19"],
      ["12 to 12", "sombr", 192, "12 to 12", "", "indie", "2025-08-03"],
      ["Pretty Girl", "Clairo", 178, "diary 001", "", "indie", "2024-08-29"],
      ["Hot Rod", "Dayglow", 204, "Fuzzybrain", "", "indie", "2025-02-07"],
      ["Cinnamon", "Jome", 209, "Tunnels", "", "indie", "2025-03-28"],
      ["Dandelion", "grentperez", 183, "When We Were Younger", "", "indie", "2025-07-11"],
      ["Clementine", "grentperez", 175, "Wait For Me", "", "indie", "2025-06-22"],
      ["Peach Scone", "Hobo Johnson", 190, "The Rise of Hobo Johnson", "", "indie", "2025-01-19"],
      ["Always Forever", "Cults", 224, "Static", "", "indie", "2025-05-18"],
    ],
  },
  {
    id: "hgem-02",
    title: "Slow-Burn Indie",
    subtitle: "Word-of-mouth acoustic & indie gems climbing fast",
    description: "Warm guitar lines and heartfelt indie songwriting that listeners share first with close friends.",
    mood: "indie",
    genres: ["indie", "folk", "rock", "chill"],
    tasteTags: ["indie", "folk", "acoustic", "lizzy mcalpine", "gigi perez", "noah kahan", "mt. joy"],
    query: "slow burn indie folk acoustic",
    songs: [
      ["Ceilings", "Lizzy McAlpine", 182, "five seconds flat", "", "indie", "2025-02-14"],
      ["Stick Season", "Noah Kahan", 182, "Stick Season", "", "indie", "2025-01-09"],
      ["Silver Lining", "Mt. Joy", 202, "Mt. Joy", "", "indie", "2024-12-12"],
      ["Scott Street", "Phoebe Bridgers", 305, "Stranger in the Alps", "", "indie", "2024-10-15"],
      ["Matilda", "alt-J", 228, "An Awesome Wave", "", "indie", "2024-11-04"],
      ["Sedona", "Houndmouth", 232, "Little Neon Limelight", "", "indie", "2025-03-07"],
      ["Ends of the Earth", "Lord Huron", 284, "Lonesome Dreams", "", "indie", "2025-04-12"],
      ["Ophelia", "The Lumineers", 160, "Cleopatra", "", "indie", "2025-01-16"],
      ["bloom later", "Jesse", 191, "Factor", "", "indie", "2025-06-05"],
      ["Flume", "Bon Iver", 219, "For Emma, Forever Ago", "", "indie", "2024-09-21"],
      ["Cherry Wine", "Hozier", 240, "Hozier", "", "indie", "2025-02-22"],
      ["Mystery of Love", "Sufjan Stevens", 248, "Call Me by Your Name", "", "indie", "2024-11-30"],
      ["Line Without a Hook", "Ricky Montgomery", 249, "Montgomery Ricky", "", "indie", "2025-03-19"],
      ["Until I Found You", "Stephen Sanchez", 177, "Angel Face", "", "indie", "2025-05-03"],
      ["I Wanna Be Yours", "Arctic Monkeys", 183, "AM", "", "rock", "2025-01-28"],
      ["Francis Forever", "Mitski", 149, "Bury Me at Makeout Creek", "", "indie", "2025-04-21"],
      ["Blue Hair", "TV Girl", 217, "Who Really Cares", "", "indie", "2025-07-02"],
      ["Apocalypse", "Cigarettes After Sex", 290, "Cigarettes After Sex", "", "indie", "2025-02-09"],
      ["Rosyln", "Bon Iver & St. Vincent", 289, "Twilight", "", "indie", "2024-12-19"],
      ["Ribs", "Lorde", 258, "Pure Heroine", "", "indie", "2025-06-14"],
    ],
  },
  {
    id: "hgem-03",
    title: "After-Hours Alt-R&B",
    subtitle: "Velvet midnight grooves just before the hype",
    description: "Smooth, understated alt-R&B sleepers quietly building late-night replay value.",
    mood: "rnb",
    genres: ["rnb", "soul", "chill"],
    tasteTags: ["rnb", "r&b", "soul", "late night", "ravyn lenae", "khamari", "raveena", "snoh aalegra"],
    query: "alt r&b soul emerging artists",
    songs: [
      ["Doctor My Eyes", "Khamari", 184, "A Brief Nirvana", "", "rnb", "2025-05-14"],
      ["Skin Tight", "Ravyn Lenae feat. Steve Lacy", 229, "HYPNOS", "", "rnb", "2025-04-11"],
      ["If I Had", "Raveena", 211, "Where the Butterflies Go", "", "rnb", "2025-06-08"],
      ["Foolish", "RINI", 222, "Constellations", "", "rnb", "2025-03-18"],
      ["Dandelion Tea", "Mac Ayres", 244, "Drive Slow", "", "rnb", "2025-02-26"],
      ["Nothing Even Matters", "SiR", 206, "Chasing Summer", "", "rnb", "2025-07-04"],
      ["Warm Winds", "SZA feat. Isaiah Rashad", 350, "Z", "", "rnb", "2024-11-17"],
      ["Umi Says", "Mos Def", 310, "Black on Both Sides", "", "rnb", "2024-10-03"],
      ["Wait For You", "NIKI", 232, "Nicole", "", "rnb", "2025-05-29"],
      ["Every Summertime", "NIKI", 215, "Shang-Chi", "", "rnb", "2025-01-12"],
      ["All My Friends", "AJ Mitchell", 193, "Slow Dance", "", "rnb", "2025-04-27"],
      ["Honey", "Kehlani", 199, "SweetSexySavage", "", "rnb", "2025-02-02"],
      ["21", "Gracie Abrams", 185, "minor", "", "rnb", "2025-06-19"],
      ["Come Through", "H.E.R. feat. Chris Brown", 214, "Back of My Mind", "", "rnb", "2025-03-09"],
      ["Wasting Time", "Brent Faiyaz feat. Drake", 301, "Wasteland", "", "rnb", "2025-01-21"],
      ["Tadow", "Masego & FKJ", 301, "Lady Lady", "", "rnb", "2025-04-06"],
      ["Slow Dancing in the Dark", "Joji", 209, "BALLADS 1", "", "rnb", "2025-05-12"],
      ["Sanctuary", "Joji", 180, "Nectar", "", "rnb", "2025-07-23"],
      ["Cyanide", "Daniel Caesar", 194, "CASE STUDY 01", "", "rnb", "2025-06-03"],
      ["Get Along Better", "Drake feat. Ty Dolla $ign", 229, "Certified Lover Boy", "", "rnb", "2025-02-17"],
    ],
  },
  {
    id: "hgem-04",
    title: "Daylight Alt-Pop",
    subtitle: "Crisp, off-center pop hooks quietly taking off",
    description: "Bright, catchy alt-pop gems people are just discovering on iTunes.",
    mood: "pop",
    genres: ["pop", "indie", "upbeat"],
    tasteTags: ["pop", "alt-pop", "upbeat", "remy bond", "lorde", "caroline polachek", "magdalena bay"],
    query: "alt pop sleepers emerging",
    songs: [
      ["So Hot You're Hurting My Feelings", "Caroline Polachek", 183, "Pang", "", "pop", "2025-03-10"],
      ["Image", "Magdalena Bay", 212, "Imaginal Disk", "", "pop", "2025-07-18"],
      ["Killing Time", "Magdalena Bay", 233, "Imaginal Disk", "", "pop", "2025-08-05"],
      ["Supercut", "Lorde", 277, "Melodrama", "", "pop", "2024-12-08"],
      ["Green Light", "Lorde", 234, "Melodrama", "", "pop", "2024-11-26"],
      ["Seventeen", "Sharon Van Etten", 265, "Remind Me Tomorrow", "", "pop", "2025-02-20"],
      ["Naked in Manhattan", "Chappell Roan", 211, "Rise and Fall", "", "pop", "2025-06-11"],
      ["Good Graces", "Sabrina Carpenter", 185, "Short n' Sweet", "", "pop", "2025-07-07"],
      ["Feather", "Sabrina Carpenter", 185, "emails i can't send", "", "pop", "2025-04-16"],
      ["Scrawny", "Wallows", 166, "Nothing Happens", "", "pop", "2025-01-31"],
      ["Are You Bored Yet?", "Wallows feat. Clairo", 178, "Nothing Happens", "", "pop", "2025-05-04"],
      ["Peach Pit", "Peach Pit", 282, "Sweet FA", "", "indie", "2025-03-22"],
      ["Daffodil", "Florence + The Machine", 214, "Dance Fever", "", "pop", "2025-06-28"],
      ["Talia", "King Princess", 190, "Make My Bed", "", "pop", "2025-02-14"],
      ["Motion", "Emotional Oranges", 174, "The Juice Vol. I", "", "pop", "2025-04-29"],
      ["West Coast Love", "Emotional Oranges", 164, "The Juice Vol. II", "", "pop", "2025-05-19"],
      ["Daisies", "Benee", 196, "Hey u x", "", "pop", "2025-07-13"],
      ["Supalonely", "Benee feat. Gus Dapperton", 223, "Stella & Steve", "", "pop", "2025-03-04"],
      ["Can I Call You Tonight?", "Dayglow", 278, "Fuzzybrain", "", "indie", "2025-06-01"],
      ["Close to You", "Dayglow", 194, "Harmony House", "", "pop", "2025-07-29"],
    ],
  },
  {
    id: "hgem-05",
    title: "Midnight Synth & Electronic",
    subtitle: "Shimmering synthwave & electronic sleepers on the rise",
    description: "Hypnotic electronic melodies, neon synths, and late-drive rhythms climbing out of niche playlists.",
    mood: "dance",
    genres: ["dance", "electronic", "synth"],
    tasteTags: ["dance", "electronic", "synth", "chill", "odesza", "porter robinson", "caribou", "jamie xx"],
    query: "indie electronic synthwave sleeper",
    songs: [
      ["Say My Name", "ODESZA feat. Zyra", 262, "In Return", "", "dance", "2025-02-18"],
      ["A Moment Apart", "ODESZA", 234, "A Moment Apart", "", "dance", "2025-03-11"],
      ["Everything Goes On", "Porter Robinson", 202, "Everything Goes On", "", "dance", "2025-05-24"],
      ["Look at the Sky", "Porter Robinson", 310, "Nurture", "", "dance", "2025-04-15"],
      ["Breathe", "Fleurie", 195, "Love and War", "", "electronic", "2025-06-06"],
      ["Gosh", "Jamie xx", 291, "In Colour", "", "electronic", "2025-01-29"],
      ["Loud Places", "Jamie xx feat. Romy", 283, "In Colour", "", "electronic", "2025-02-23"],
      ["Can't Do Without You", "Caribou", 236, "Our Love", "", "electronic", "2025-04-04"],
      ["Genesis", "Grimes", 255, "Visions", "", "electronic", "2024-12-10"],
      ["Oblivion", "Grimes", 251, "Visions", "", "electronic", "2024-11-28"],
      ["Midnight City", "M83", 243, "Hurry Up, We're Dreaming", "", "electronic", "2025-03-01"],
      ["Wait", "M83", 343, "Hurry Up, We're Dreaming", "", "electronic", "2025-05-07"],
      ["The Mother We Share", "CHVRCHES", 192, "The Bones of What You Believe", "", "electronic", "2025-06-15"],
      ["Clearest Blue", "CHVRCHES", 233, "Every Open Eye", "", "electronic", "2025-07-01"],
      ["Kisses", "Slowdive", 237, "everything is alive", "", "electronic", "2025-04-18"],
      ["Instant Crush", "Daft Punk feat. Julian Casablancas", 337, "Random Access Memories", "", "electronic", "2025-01-17"],
      ["Veridis Quo", "Daft Punk", 345, "Discovery", "", "electronic", "2025-02-12"],
      ["On Melancholy Hill", "Gorillaz", 233, "Plastic Beach", "", "electronic", "2025-03-27"],
      ["Flashing Lights", "Chase & Status", 214, "No More Idols", "", "dance", "2025-06-22"],
      ["Shelter", "Porter Robinson & Madeon", 219, "Shelter", "", "dance", "2025-07-14"],
    ],
  },
  {
    id: "hgem-06",
    title: "Unheard Rap & Alt-Flows",
    subtitle: "Atmospheric verses & melodic flows gaining heat",
    description: "Sharp lyricists and cloud-laced hip-hop gems spreading quietly by word of mouth.",
    mood: "hiphop",
    genres: ["hiphop", "rap", "alt"],
    tasteTags: ["hiphop", "hip-hop", "rap", "saba", "smino", "little simz", "kenny mason", "isaiah rashad"],
    query: "alternative hip hop emerging",
    songs: [
      ["PROM / KING", "Saba", 451, "CARE FOR ME", "", "hip-hop", "2025-01-14"],
      ["Life", "Saba", 174, "CARE FOR ME", "", "hip-hop", "2025-02-19"],
      ["Wild Irish Roses", "Smino", 176, "blkswn", "", "hip-hop", "2025-03-23"],
      ["Klink", "Smino", 235, "NOIR", "", "hip-hop", "2025-04-08"],
      ["Venom", "Little Simz", 154, "GREY Area", "", "hip-hop", "2025-05-01"],
      ["Introvert", "Little Simz", 362, "Sometimes I Might Be Introvert", "", "hip-hop", "2025-06-13"],
      ["Wat's Wrong", "Isaiah Rashad feat. Zacari", 330, "The Sun's Tirade", "", "hip-hop", "2025-02-27"],
      ["Heavenly Father", "Isaiah Rashad", 280, "Cilvia Demo", "", "hip-hop", "2024-12-16"],
      ["Dance Now", "JID feat. Kenny Mason", 227, "The Forever Story", "", "hip-hop", "2025-07-09"],
      ["151 Rum", "JID", 156, "DiCaprio 2", "", "hip-hop", "2025-03-30"],
      ["Temptation", "Joey Bada$$", 244, "ALL-AMERIKKKAN BADA$$", "", "hip-hop", "2025-01-25"],
      ["Devastated", "Joey Bada$$", 207, "ALL-AMERIKKKAN BADA$$", "", "hip-hop", "2025-04-13"],
      ["PRIDE.", "Kendrick Lamar", 275, "DAMN.", "", "hip-hop", "2025-05-16"],
      ["Self Care", "Mac Miller", 345, "Swimming", "", "hip-hop", "2025-02-05"],
      ["The Spins", "Mac Miller", 195, "K.I.D.S.", "", "hip-hop", "2025-06-27"],
      ["Sistanem", "JID", 369, "The Forever Story", "", "hip-hop", "2025-07-18"],
      ["Hazard Duty Pay!", "JPEGMAFIA", 159, "LP!", "", "hip-hop", "2025-03-14"],
      ["1999 WILDFIRE", "BROCKHAMPTON", 230, "1999 WILDFIRE", "", "hip-hop", "2025-04-24"],
      ["CORSO", "Tyler, The Creator", 146, "CALL ME IF YOU GET LOST", "", "hip-hop", "2025-06-08"],
      ["2009", "Mac Miller", 347, "Swimming", "", "hip-hop", "2025-05-22"],
    ],
  },
  {
    id: "hgem-07",
    title: "Coffeehouse Acoustics",
    subtitle: "Stripped-back voices & intimate acoustic finds",
    description: "Gentle acoustic strums and unhurried storytelling tracks people bookmark on late Sunday mornings.",
    mood: "chill",
    genres: ["acoustic", "indie", "chill", "folk"],
    tasteTags: ["acoustic", "chill", "indie", "folk", "novo amor", "iron & wine", "gregory alan isakov", "sufjan"],
    query: "indie acoustic coffeehouse gems",
    songs: [
      ["Anchor", "Novo Amor", 254, "Bathing Beach", "", "indie", "2025-01-11"],
      ["State Lines", "Novo Amor", 215, "Birthplace", "", "indie", "2025-03-03"],
      ["Flightless Bird, American Mouth", "Iron & Wine", 242, "The Shepherd's Dog", "", "indie", "2024-11-15"],
      ["The Stable Song", "Gregory Alan Isakov", 210, "The Weatherman", "", "indie", "2025-02-20"],
      ["Big Black Car", "Gregory Alan Isakov", 217, "This Empty Northern Hemisphere", "", "indie", "2025-04-09"],
      ["To Build a Home", "The Cinematic Orchestra", 370, "Ma Fleur", "", "indie", "2025-01-30"],
      ["Bloom", "The Paper Kites", 210, "Woodland", "", "indie", "2025-05-11"],
      ["Featherstone", "The Paper Kites", 211, "Woodland", "", "indie", "2025-06-02"],
      ["Holocene", "Bon Iver", 336, "Bon Iver", "", "indie", "2025-03-17"],
      ["Skinny Love", "Bon Iver", 238, "For Emma, Forever Ago", "", "indie", "2025-02-08"],
      ["First Day of My Life", "Bright Eyes", 188, "I'm Wide Awake, It's Morning", "", "indie", "2024-12-22"],
      ["The Night We Met", "Lord Huron", 208, "Strange Trails", "", "indie", "2025-04-28"],
      ["Rivers and Roads", "The Head and the Heart", 284, "The Head and the Heart", "", "indie", "2025-06-17"],
      ["Fast Car", "Tracy Chapman", 296, "Tracy Chapman", "", "indie", "2025-01-18"],
      ["Cleopatra", "The Lumineers", 201, "Cleopatra", "", "indie", "2025-05-25"],
      ["Better Together", "Jack Johnson", 207, "In Between Dreams", "", "indie", "2025-03-29"],
      ["Banana Pancakes", "Jack Johnson", 192, "In Between Dreams", "", "indie", "2025-04-14"],
      ["I Will Follow You into the Dark", "Death Cab for Cutie", 189, "Plans", "", "indie", "2025-07-06"],
      ["Such Great Heights", "Iron & Wine", 250, "The Garden State", "", "indie", "2025-02-15"],
      ["Northern Attitude", "Noah Kahan", 267, "Stick Season", "", "indie", "2025-07-21"],
    ],
  },
  {
    id: "hgem-08",
    title: "Golden Hour Neo-Soul",
    subtitle: "Warm horns, pocket grooves & soulful newcomers",
    description: "Sun-drenched neo-soul cuts and buttery vocal harmonies climbing from independent tastemakers.",
    mood: "rnb",
    genres: ["soul", "rnb", "chill"],
    tasteTags: ["soul", "neo-soul", "rnb", "hiatus kaiyote", "cleo sol", "sault", "moonchild", "leon bridges"],
    query: "neo soul golden hour grooves",
    songs: [
      ["River", "Leon Bridges", 240, "Coming Home", "", "rnb", "2025-01-20"],
      ["Beyond", "Leon Bridges", 240, "Good Thing", "", "rnb", "2025-03-08"],
      ["Why Don't You", "Cleo Sol", 232, "Rose in the Dark", "", "rnb", "2025-04-17"],
      ["When I'm in Your Arms", "Cleo Sol", 316, "Rose in the Dark", "", "rnb", "2025-05-20"],
      ["Nakamarra", "Hiatus Kaiyote", 274, "Tawk Tomahawk", "", "rnb", "2025-02-13"],
      ["Molasses", "Hiatus Kaiyote", 289, "Choose Your Weapon", "", "rnb", "2025-06-07"],
      ["Cure", "Moonchild", 247, "Voyager", "", "rnb", "2025-03-26"],
      ["The List", "Moonchild", 281, "Voyager", "", "rnb", "2025-04-30"],
      ["Don't Miss It", "SAULT", 198, "Untitled (Rise)", "", "rnb", "2025-07-03"],
      ["Wildfires", "SAULT", 207, "Untitled (Black Is)", "", "rnb", "2025-06-14"],
      ["Come Down", "Anderson .Paak", 176, "Malibu", "", "rnb", "2025-01-29"],
      ["Am I Wrong", "Anderson .Paak feat. ScHoolboy Q", 253, "Malibu", "", "rnb", "2025-02-25"],
      ["Electric", "Alina Baraz feat. Khalid", 247, "Urban Flora", "", "rnb", "2025-05-09"],
      ["Fantasy", "Alina Baraz & Galimatias", 218, "Urban Flora", "", "rnb", "2025-03-15"],
      ["Loving Is Easy", "Rex Orange County feat. Benny Sings", 155, "Loving Is Easy", "", "indie", "2025-06-21"],
      ["Sunflower", "Rex Orange County", 252, "Sunflower", "", "indie", "2025-04-22"],
      ["Redbone (Slow Acoustic)", "Amber Mark", 216, "Three Dimensions Deep", "", "rnb", "2025-07-11"],
      ["Worth It", "amber mark", 194, "Three Dimensions Deep", "", "rnb", "2025-05-30"],
      ["Smooth Operator (Session)", "Sade", 258, "Diamond Life", "", "rnb", "2024-12-05"],
      ["Texas Sun", "Khruangbin & Leon Bridges", 252, "Texas Sun", "", "rnb", "2025-07-24"],
    ],
  },
  {
    id: "hgem-09",
    title: "Dreamgaze & Indie Rock",
    subtitle: "Reverb-soaked guitars & rising alternative favorites",
    description: "Atmospheric indie rock and shimmer-guitar tracks slowly building a passionate following.",
    mood: "rock",
    genres: ["rock", "indie", "alt"],
    tasteTags: ["rock", "indie", "dreamgaze", "alvvays", "turnover", "wolf alice", "beach fossils", "diiV"],
    query: "indie rock dreamgaze rising",
    songs: [
      ["Archie, Marry Me", "Alvvays", 197, "Alvvays", "", "indie", "2025-02-04"],
      ["Dreams Tonite", "Alvvays", 196, "Antisocialites", "", "indie", "2025-04-02"],
      ["Dizzy on the Comedown", "Turnover", 257, "Peripheral Vision", "", "rock", "2025-01-16"],
      ["Cutting My Fingers Off", "Turnover", 180, "Peripheral Vision", "", "rock", "2025-03-12"],
      ["Don't Delete the Kisses", "Wolf Alice", 275, "Visions of a Life", "", "rock", "2025-05-06"],
      ["Silk", "Wolf Alice", 243, "My Love Is Cool", "", "rock", "2025-06-18"],
      ["May 1st", "Beach Fossils", 174, "Somersault", "", "indie", "2025-02-22"],
      ["Sleep Apnea", "Beach Fossils", 162, "What a Pleasure", "", "indie", "2025-07-05"],
      ["Doused", "DIIV", 223, "Oshin", "", "rock", "2025-03-25"],
      ["Ode to Viceroy", "Mac DeMarco", 233, "2", "", "indie", "2025-01-27"],
      ["Chamber of Reflection", "Mac DeMarco", 231, "Salad Days", "", "indie", "2025-04-20"],
      ["Kilby Girl", "The Backseat Lovers", 282, "When We Were Friends", "", "rock", "2025-06-10"],
      ["Maple Syrup", "The Backseat Lovers", 216, "When We Were Friends", "", "rock", "2025-05-14"],
      ["Freaks", "Surf Curse", 147, "Buds", "", "rock", "2025-07-19"],
      ["Notion", "The Rare Occasions", 195, "Futureproof", "", "rock", "2025-03-02"],
      ["505", "Arctic Monkeys", 253, "Favourite Worst Nightmare", "", "rock", "2025-02-11"],
      ["Fluorescent Adolescent", "Arctic Monkeys", 177, "Favourite Worst Nightmare", "", "rock", "2025-04-29"],
      ["Young Folks", "Peter Bjorn and John", 276, "Writer's Block", "", "indie", "2025-01-22"],
      ["1901", "Phoenix", 193, "Wolfgang Amadeus Phoenix", "", "indie", "2025-06-25"],
      ["Lisztomania", "Phoenix", 241, "Wolfgang Amadeus Phoenix", "", "indie", "2025-07-16"],
    ],
  },
  {
    id: "hgem-10",
    title: "Low-Key Chillhop & Groove",
    subtitle: "Downtempo beats & crisp groove discoveries",
    description: "Warm beat tapes and laid-back groove discoveries built for focus, walks, and late evenings.",
    mood: "lofi",
    genres: ["lofi", "chill", "dance"],
    tasteTags: ["lofi", "lo-fi", "chill", "groove", "tom misch", "fkj", "honne", "prep", "parcels"],
    query: "chillhop downtempo groove gems",
    songs: [
      ["It Runs Through Me", "Tom Misch feat. De La Soul", 261, "Geography", "", "rnb", "2025-02-06"],
      ["Disco Yes", "Tom Misch feat. Poppy Ajudha", 281, "Geography", "", "dance", "2025-03-19"],
      ["Ylang Ylang", "FKJ", 213, "Ylang Ylang", "", "chill", "2025-04-11"],
      ["Vibin' Out", "FKJ & ((( O )))", 268, "French Kiwi Juice", "", "chill", "2025-05-15"],
      ["Day 1 ◑", "HONNE", 234, "Love Me / Love Me Not", "", "chill", "2025-06-04"],
      ["no song without you", "HONNE", 160, "no song without you", "", "chill", "2025-07-08"],
      ["Cheapest Flight", "PREP", 233, "Futures", "", "chill", "2025-01-24"],
      ["Line by Line", "PREP", 227, "Line by Line", "", "chill", "2025-03-28"],
      ["Tieduprightnow", "Parcels", 250, "Parcels", "", "dance", "2025-04-23"],
      ["Overnight", "Parcels", 218, "Overnight", "", "dance", "2025-02-17"],
      ["Luv(sic) pt3", "Nujabes feat. Shing02", 336, "Modal Soul", "", "lofi", "2024-12-14"],
      ["Aruarian Dance", "Nujabes", 250, "Samurai Champloo", "", "lofi", "2025-01-08"],
      ["Feels Like Summer", "Childish Gambino", 285, "Summer Pack", "", "rnb", "2025-06-20"],
      ["Summertime Magic", "Childish Gambino", 213, "Summer Pack", "", "rnb", "2025-07-12"],
      ["Sunday Morning", "Maroon 5", 242, "Songs About Jane", "", "chill", "2025-02-28"],
      ["Put Your Records On", "Corinne Bailey Rae", 215, "Corinne Bailey Rae", "", "chill", "2025-03-13"],
      ["Easy", "Mac Ayres", 279, "Drive Slow", "", "chill", "2025-05-02"],
      ["Warm Glow", "Hippo Campus", 270, "Warm Glow", "", "indie", "2025-06-11"],
      ["Buttercup", "Jack Stauber", 208, "Pop Food", "", "indie", "2025-04-01"],
      ["So Good at Being in Trouble", "Unknown Mortal Orchestra", 230, "II", "", "indie", "2025-07-22"],
    ],
  },
];

// ── 2) SHELF 2: 10 Handpicked Deezer Underground Playlists (200 DISJOINT songs — ZERO overlap with Shelf 1!) ──
const DEEZER_UNDERGROUND_DEFS = [
  {
    id: "ugem-01",
    title: "Underground Flows",
    subtitle: "Gritty underground bars & leftfield beatmakers",
    description: "Raw lyricism and forward-thinking underground hip-hop curated from Deezer's deeper catalog.",
    mood: "hiphop",
    genres: ["hiphop", "rap", "underground"],
    tasteTags: ["hiphop", "hip-hop", "rap", "underground", "denzel curry", "mf doom", "earl sweatshirt", "vince staples"],
    query: "underground hip hop flows",
    songs: [
      ["Walkin", "Denzel Curry", 280, "Melt My Eyez See Your Future", "", "hip-hop", "2025-03-11"],
      ["RICKY", "Denzel Curry", 147, "ZUU", "", "hip-hop", "2025-02-19"],
      ["Rapp Snitch Knishes", "MF DOOM", 172, "MM..FOOD", "", "hip-hop", "2024-12-08"],
      ["One Beer", "MF DOOM", 258, "MM..FOOD", "", "hip-hop", "2025-01-14"],
      ["Norf Norf", "Vince Staples", 183, "Summertime '06", "", "hip-hop", "2025-04-05"],
      ["BIG FISH", "Vince Staples", 198, "Big Fish Theory", "", "hip-hop", "2025-05-22"],
      ["Chum", "Earl Sweatshirt", 243, "Doris", "", "hip-hop", "2025-03-27"],
      ["Hive", "Earl Sweatshirt feat. Vince Staples", 277, "Doris", "", "hip-hop", "2025-06-14"],
      ["THank God 4 Me", "ScHoolboy Q", 192, "BLUE LIPS", "", "hip-hop", "2025-07-02"],
      ["Man of the Year", "ScHoolboy Q", 216, "Oxymoron", "", "hip-hop", "2025-02-09"],
      ["Wesley's Theory", "Kendrick Lamar feat. George Clinton", 287, "To Pimp a Butterfly", "", "hip-hop", "2025-04-18"],
      ["1985", "Freddie Gibbs & The Alchemist", 152, "Alfredo", "", "hip-hop", "2025-05-07"],
      ["Scottie Beam", "Freddie Gibbs & Rick Ross", 244, "Alfredo", "", "hip-hop", "2025-06-21"],
      ["Skegee", "JID", 204, "The Forever Story", "", "hip-hop", "2025-07-15"],
      ["THUG TEARS", "JPEGMAFIA", 198, "Veteran", "", "hip-hop", "2025-03-04"],
      ["Babylon", "Westside Gunn", 212, "Pray for Paris", "", "hip-hop", "2025-04-29"],
      ["Johnny P's Caddy", "Benny The Butcher & J. Cole", 225, "Tana Talk 4", "", "hip-hop", "2025-05-18"],
      ["Mural", "Lupe Fiasco", 528, "Tetsuo & Youth", "", "hip-hop", "2025-01-29"],
      ["Sir Baudelaire", "Tyler, The Creator", 88, "CALL ME IF YOU GET LOST", "", "hip-hop", "2025-06-03"],
      ["Taboo", "Denzel Curry", 197, "TA13OO", "", "hip-hop", "2025-07-26"],
    ],
  },
  {
    id: "ugem-02",
    title: "Velvet Nocturne",
    subtitle: "Moody, hypnotic underground R&B in the shadows",
    description: "Nocturnal basslines and sultry, lesser-known R&B cuts built for 2 AM listening.",
    mood: "rnb",
    genres: ["rnb", "soul", "chill"],
    tasteTags: ["rnb", "r&b", "dark rnb", "sabrina claudio", "kelela", "6lack", "gallant", "fka twigs"],
    query: "dark underground rnb",
    songs: [
      ["Belong to You", "Sabrina Claudio", 196, "About Time", "", "rnb", "2025-02-10"],
      ["Unravel Me", "Sabrina Claudio", 232, "About Time", "", "rnb", "2025-04-12"],
      ["PRBLMS", "6LACK", 246, "FREE 6LACK", "", "rnb", "2025-03-15"],
      ["Ex Calling", "6LACK", 210, "FREE 6LACK", "", "rnb", "2025-05-04"],
      ["LMK", "Kelela", 218, "Take Me Apart", "", "rnb", "2025-06-16"],
      ["Frontline", "Kelela", 339, "Take Me Apart", "", "rnb", "2025-07-08"],
      ["Two Weeks", "FKA twigs", 247, "LP1", "", "rnb", "2025-01-22"],
      ["Cellophane", "FKA twigs", 204, "MAGDALENE", "", "rnb", "2025-04-28"],
      ["Weight in Gold", "Gallant", 203, "Ology", "", "rnb", "2025-03-01"],
      ["Gentleman", "Gallant", 209, "Sweet Insomnia", "", "rnb", "2025-05-26"],
      ["Often", "The Weeknd", 249, "Beauty Behind the Madness", "", "rnb", "2025-02-16"],
      ["Wicked Games", "The Weeknd", 325, "House of Balloons", "", "rnb", "2025-06-09"],
      ["Recognize", "PARTYNEXTDOOR feat. Drake", 315, "PARTYNEXTDOOR TWO", "", "rnb", "2025-03-21"],
      ["Come and See Me", "PARTYNEXTDOOR feat. Drake", 235, "P3", "", "rnb", "2025-07-01"],
      ["Nights", "Frank Ocean", 307, "Blonde", "", "rnb", "2025-04-03"],
      ["Ivy", "Frank Ocean", 249, "Blonde", "", "rnb", "2025-05-14"],
      ["Call Out My Name", "The Weeknd", 228, "My Dear Melancholy,", "", "rnb", "2025-06-24"],
      ["Could've Been", "H.E.R. feat. Bryson Tiller", 252, "I Used to Know Her", "", "rnb", "2025-02-27"],
      ["Sober", "Mahalia", 184, "Love and Compromise", "", "rnb", "2025-07-17"],
      ["I Wish I Missed My Ex", "Mahalia", 206, "Love and Compromise", "", "rnb", "2025-05-09"],
    ],
  },
  {
    id: "ugem-03",
    title: "Subterranean House & Garage",
    subtitle: "Deep house basslines & UK garage underground cuts",
    description: "Club-tested deep house, 2-step UK garage, and warehouse rollers you won't find on top-40 radio.",
    mood: "dance",
    genres: ["dance", "electronic", "house"],
    tasteTags: ["dance", "house", "uk garage", "bicep", "barry cant swim", "overmono", "kaytranada", "folamour"],
    query: "deep house uk garage underground",
    songs: [
      ["Glue", "Bicep", 269, "Bicep", "", "dance", "2025-03-07"],
      ["Apricots", "Bicep", 246, "Isles", "", "dance", "2025-05-11"],
      ["Sunsleeper", "Barry Can't Swim", 230, "When Will We Land?", "", "dance", "2025-06-18"],
      ["Kimbara", "Barry Can't Swim", 215, "Kimbara", "", "dance", "2025-07-22"],
      ["Good Lies", "Overmono", 162, "Good Lies", "", "dance", "2025-04-14"],
      ["So U Kno", "Overmono", 224, "Good Lies", "", "dance", "2025-02-26"],
      ["10%", "KAYTRANADA feat. Kali Uchis", 186, "BUBBA", "", "dance", "2025-01-31"],
      ["LITE SPOTS", "KAYTRANADA", 230, "99.9%", "", "dance", "2025-03-29"],
      ["Marea (we've lost dancing)", "Fred again.. & The Blessed Madonna", 285, "Actual Life", "", "dance", "2025-05-03"],
      ["Turn On The Lights again..", "Fred again.. & Swedish House Mafia", 268, "USB", "", "dance", "2025-06-27"],
      ["You & Me (Flume Remix)", "Disclosure feat. Eliza Doolittle", 283, "Settle", "", "dance", "2025-02-12"],
      ["When a Fire Starts to Burn", "Disclosure", 283, "Settle", "", "dance", "2025-04-21"],
      ["Starry Night", "Peggy Gou", 235, "Moment EP", "", "dance", "2025-07-04"],
      ["It Makes You Forget (Itgehane)", "Peggy Gou", 238, "Once", "", "dance", "2025-05-19"],
      ["Cola", "CamelPhat & Elderbrook", 224, "Cola", "", "dance", "2025-01-19"],
      ["Losing My Mind", "Chris Lake", 198, "Black Book", "", "dance", "2025-03-24"],
      ["These Are The Days", "Folamour", 252, "The Journey", "", "dance", "2025-06-06"],
      ["Inner City Blues", "DJ Seinfeld", 240, "Mirrors", "", "dance", "2025-04-09"],
      ["Rej", "Âme", 342, "Rej EP", "", "dance", "2025-02-04"],
      ["B.O.T.A. (Baddest Of Them All)", "Eliza Rose & Interplanetary Criminal", 226, "B.O.T.A.", "", "dance", "2025-07-13"],
    ],
  },
  {
    id: "ugem-04",
    title: "Post-Punk & Basement Rock",
    subtitle: "Raw guitars & cult underground rock bands",
    description: "Angular riffs, basement energy, and post-punk newcomers breaking out of the live circuit.",
    mood: "rock",
    genres: ["rock", "indie", "punk"],
    tasteTags: ["rock", "post-punk", "punk", "idles", "wet leg", "interpol", "turnstile", "viagra boys"],
    query: "post punk basement indie rock",
    songs: [
      ["Never Fight a Man with a Perm", "IDLES", 229, "Joy as an Act of Resistance", "", "rock", "2025-02-15"],
      ["Danny Nedelko", "IDLES", 204, "Joy as an Act of Resistance", "", "rock", "2025-03-22"],
      ["Chaise Longue", "Wet Leg", 196, "Wet Leg", "", "rock", "2025-04-11"],
      ["Wet Dream", "Wet Leg", 140, "Wet Leg", "", "rock", "2025-05-18"],
      ["Obstacle 1", "Interpol", 251, "Turn On the Bright Lights", "", "rock", "2025-01-28"],
      ["Evil", "Interpol", 215, "Antics", "", "rock", "2025-06-05"],
      ["BLACKOUT", "Turnstile", 173, "GLOW ON", "", "rock", "2025-07-03"],
      ["HOLIDAY", "Turnstile", 172, "GLOW ON", "", "rock", "2025-03-14"],
      ["Jackie Down The Line", "Fontaines D.C.", 241, "Skinty Fia", "", "rock", "2025-04-26"],
      ["Boys in the Better Land", "Fontaines D.C.", 300, "Dogrel", "", "rock", "2025-02-07"],
      ["Ain't Nice", "Viagra Boys", 211, "Welfare Jazz", "", "rock", "2025-05-29"],
      ["Sports", "Viagra Boys", 238, "Street Worms", "", "rock", "2025-06-19"],
      ["Waiting Room", "Fugazi", 173, "13 Songs", "", "rock", "2024-12-18"],
      ["Disorder", "Joy Division", 209, "Unknown Pleasures", "", "rock", "2025-01-13"],
      ["Age of Consent", "New Order", 315, "Power, Corruption & Lies", "", "rock", "2025-03-09"],
      ["Marquee Moon", "Television", 280, "Marquee Moon", "", "rock", "2025-04-17"],
      ["Debaser", "Pixies", 172, "Doolittle", "", "rock", "2025-05-23"],
      ["Where Is My Mind?", "Pixies", 233, "Surfer Rosa", "", "rock", "2025-06-30"],
      ["Kool Thing", "Sonic Youth", 246, "Goo", "", "rock", "2025-07-11"],
      ["Last Nite", "The Strokes", 193, "Is This It", "", "rock", "2025-02-24"],
    ],
  },
  {
    id: "ugem-05",
    title: "Static & Shoegaze",
    subtitle: "Hazy wall-of-sound textures & dreamy underground picks",
    description: "Reverb-drenched underground shoegaze and dream-pop favorites prized by vinyl diggers.",
    mood: "indie",
    genres: ["indie", "rock", "dream"],
    tasteTags: ["shoegaze", "indie", "rock", "slowdive", "my bloody valentine", "cocteau twins", "whirr", "lush"],
    query: "shoegaze dreampop underground",
    songs: [
      ["When the Sun Hits", "Slowdive", 287, "Souvlaki", "", "indie", "2025-02-11"],
      ["Alison", "Slowdive", 231, "Souvlaki", "", "indie", "2025-04-06"],
      ["When You Sleep", "my bloody valentine", 251, "Loveless", "", "rock", "2025-01-19"],
      ["Only Shallow", "my bloody valentine", 257, "Loveless", "", "rock", "2025-03-23"],
      ["Cherry-coloured Funk", "Cocteau Twins", 192, "Heaven or Las Vegas", "", "indie", "2025-05-12"],
      ["Heaven or Las Vegas", "Cocteau Twins", 298, "Heaven or Las Vegas", "", "indie", "2025-06-14"],
      ["Leave Them All Behind", "Ride", 497, "Going Blank Again", "", "rock", "2025-02-28"],
      ["Vapour Trail", "Ride", 258, "Nowhere", "", "rock", "2025-04-19"],
      ["Leave", "Whirr", 214, "Distressor", "", "rock", "2025-05-25"],
      ["Younger Than You", "Whirr", 219, "Sway", "", "rock", "2025-07-04"],
      ["Ladykillers", "Lush", 194, "Lovelife", "", "rock", "2025-03-16"],
      ["Sweetness and Light", "Lush", 317, "Spooky", "", "indie", "2025-06-02"],
      ["Lazuli", "Beach House", 302, "Bloom", "", "indie", "2025-01-25"],
      ["Myth", "Beach House", 258, "Bloom", "", "indie", "2025-04-29"],
      ["New Person, Same Old Mistakes", "Tame Impala", 363, "Currents", "", "indie", "2025-05-16"],
      ["Breathe Deeper", "Tame Impala", 372, "The Slow Rush", "", "indie", "2025-07-12"],
      ["Fingertips", "Brian Jonestown Massacre", 228, "Take It from the Man!", "", "rock", "2025-03-06"],
      ["Anemone", "The Brian Jonestown Massacre", 334, "Their Satanic Majesties", "", "rock", "2025-06-20"],
      ["Blue Rev", "Alvvays", 165, "Blue Rev", "", "indie", "2025-07-21"],
      ["Starting Over", "LSD and the Search for God", 279, "LSD and the Search for God", "", "rock", "2025-05-05"],
    ],
  },
  {
    id: "ugem-06",
    title: "Experimental Bass & Beats",
    subtitle: "Future beats & leftfield producers reshaping sound",
    description: "Genre-bending producers, UK bass rhythms, and futuristic instrumentals trending underground.",
    mood: "dance",
    genres: ["dance", "electronic", "hiphop"],
    tasteTags: ["electronic", "beats", "bass", "flume", "flying lotus", "four tet", "floating points", "sam gellaitry"],
    query: "experimental bass future beats",
    songs: [
      ["Never Be Like You", "Flume feat. Kai", 233, "Skin", "", "dance", "2025-02-09"],
      ["Rushing Back", "Flume feat. Vera Blue", 226, "Hi This Is Flume", "", "dance", "2025-03-19"],
      ["Never Catch Me", "Flying Lotus feat. Kendrick Lamar", 234, "You're Dead!", "", "electronic", "2025-04-12"],
      ["Zodiac Shit", "Flying Lotus", 164, "Cosmogramma", "", "electronic", "2025-05-20"],
      ["Lush", "Four Tet", 310, "New Energy", "", "electronic", "2025-01-27"],
      ["Two Thousand and Seventeen", "Four Tet", 252, "New Energy", "", "electronic", "2025-06-08"],
      ["Birth4000", "Floating Points", 282, "Cascade", "", "electronic", "2025-07-14"],
      ["Vocoder", "Floating Points", 408, "Vocoder", "", "electronic", "2025-03-04"],
      ["Assumptions", "Sam Gellaitry", 214, "VF VOL II", "", "dance", "2025-04-25"],
      ["Duo", "Sam Gellaitry", 190, "Under the Illusion", "", "dance", "2025-05-30"],
      ["Inner Light", "Elderbrook & Bob Moses", 216, "Little Love", "", "dance", "2025-02-18"],
      ["Tearing Me Up", "Bob Moses", 470, "Days Gone By", "", "electronic", "2025-06-15"],
      ["Sun Models", "ODESZA", 160, "In Return", "", "dance", "2025-07-06"],
      ["Kusanagi", "ODESZA", 208, "In Return", "", "electronic", "2025-03-28"],
      ["Midnight", "Mura Masa", 212, "Someday Somewhere", "", "electronic", "2025-04-16"],
      ["Firefly", "Mura Masa feat. Nao", 255, "Someday Somewhere", "", "electronic", "2025-05-07"],
      ["Lotus Eater", "Mura Masa", 163, "Someday Somewhere", "", "electronic", "2025-06-25"],
      ["Genesis (Live)", "Justice", 234, "Cross", "", "dance", "2025-01-15"],
      ["D.A.N.C.E.", "Justice", 242, "Cross", "", "dance", "2025-07-23"],
      ["Archangel", "Burial", 238, "Untrue", "", "electronic", "2025-02-21"],
    ],
  },
  {
    id: "ugem-07",
    title: "Deep-Cut Soul & Jazz Hop",
    subtitle: "Dusty breaks, neo-jazz warmth & crate-digger gems",
    description: "Rich horns, warm piano loops, and jazz-inflected soul cuts straight out of deep vinyl crates.",
    mood: "rnb",
    genres: ["soul", "rnb", "lofi"],
    tasteTags: ["jazz", "soul", "lofi", "badbadnotgood", "robert glasper", "thundercat", "kamasi washington", "alfa mist"],
    query: "jazz hop neo soul deep cuts",
    songs: [
      ["Them Changes", "Thundercat", 188, "Drunk", "", "rnb", "2025-01-18"],
      ["Funny Thing", "Thundercat", 116, "It Is What It Is", "", "rnb", "2025-03-07"],
      ["Time Moves Slow", "BADBADNOTGOOD feat. Samuel T. Herring", 273, "IV", "", "rnb", "2025-04-14"],
      ["Lavender", "BADBADNOTGOOD feat. Kaytranada", 195, "IV", "", "rnb", "2025-05-22"],
      ["Keep It Together", "Alfa Mist", 296, "Antiphon", "", "lofi", "2025-02-23"],
      ["Galaxy", "Alfa Mist", 312, "Structuralism", "", "lofi", "2025-06-11"],
      ["Afro Blue", "Robert Glasper Experiment feat. Erykah Badu", 307, "Black Radio", "", "rnb", "2025-03-16"],
      ["Black Gold", "Esperanza Spalding", 316, "Radio Music Society", "", "rnb", "2025-04-28"],
      ["The Truth", "Kamasi Washington", 460, "Harmony of Difference", "", "rnb", "2025-07-02"],
      ["On & On", "Erykah Badu", 225, "Baduizm", "", "rnb", "2025-01-30"],
      ["Didn't Cha Know", "Erykah Badu", 238, "Mama's Gun", "", "rnb", "2025-05-10"],
      ["Untitled (How Does It Feel)", "D'Angelo", 430, "Voodoo", "", "rnb", "2025-02-14"],
      ["Brown Sugar", "D'Angelo", 262, "Brown Sugar", "", "rnb", "2025-06-19"],
      ["Ascension (Don't Ever Wonder)", "Maxwell", 346, "Maxwell's Urban Hang Suite", "", "rnb", "2025-03-25"],
      ["Fall in Love", "Slum Village", 229, "Fantastic, Vol. 2", "", "hip-hop", "2025-04-06"],
      ["Electric Relaxation", "A Tribe Called Quest", 226, "Midnight Marauders", "", "hip-hop", "2025-05-15"],
      ["Can I Kick It?", "A Tribe Called Quest", 251, "People's Instinctive Travels", "", "hip-hop", "2025-06-29"],
      ["Feather", "Nujabes feat. Cise Starr", 175, "Modal Soul", "", "lofi", "2025-07-12"],
      ["Counting Sheep", "Yussef Dayes", 242, "Black Classical Music", "", "rnb", "2025-04-19"],
      ["Black Classical Music", "Yussef Dayes", 318, "Black Classical Music", "", "rnb", "2025-07-24"],
    ],
  },
  {
    id: "ugem-08",
    title: "Midnight Synth Underground",
    subtitle: "Darkwave, minimal synth & nocturnal club pulse",
    description: "Cold-wave synths, analog arpeggios, and after-midnight warehouse cuts from the European & global underground.",
    mood: "dance",
    genres: ["electronic", "dance", "synth"],
    tasteTags: ["synth", "darkwave", "electronic", "molchat doma", "boy harsher", "kavinsky", "gesaffelstein", "crystal castles"],
    query: "darkwave minimal synth underground",
    songs: [
      ["Sudno (Boris Ryzhy)", "Molchat Doma", 141, "Etazhi", "", "electronic", "2025-02-05"],
      ["Toska", "Molchat Doma", 189, "Etazhi", "", "electronic", "2025-03-18"],
      ["Pain", "Boy Harsher", 227, "Country Girl", "", "electronic", "2025-04-10"],
      ["Modulations", "Boy Harsher", 241, "Careful", "", "electronic", "2025-05-14"],
      ["Nightcall", "Kavinsky", 258, "OutRun", "", "electronic", "2025-01-24"],
      ["Pursuit", "Gesaffelstein", 248, "Aleph", "", "electronic", "2025-06-07"],
      ["Aleph", "Gesaffelstein", 286, "Aleph", "", "electronic", "2025-07-03"],
      ["Crimewave", "Crystal Castles", 258, "Crystal Castles", "", "electronic", "2025-03-02"],
      ["Kerosene", "Crystal Castles", 192, "Crystal Castles (III)", "", "electronic", "2025-04-21"],
      ["Running Up That Hill (A Deal With God)", "Kate Bush", 298, "Hounds of Love", "", "electronic", "2025-02-19"],
      ["Resonance", "HOME", 212, "Odyssey", "", "electronic", "2025-05-26"],
      ["Little Dark Age", "MGMT", 299, "Little Dark Age", "", "electronic", "2025-06-17"],
      ["Goth", "Sidewalks and Skeletons", 206, "The End of Everything", "", "electronic", "2025-07-09"],
      ["After Dark", "Mr.Kitty", 259, "Time", "", "electronic", "2025-03-29"],
      ["Dark Beach", "Pastel Ghost", 222, "Abyss", "", "electronic", "2025-04-28"],
      ["Shadowplay", "Joy Division", 234, "Unknown Pleasures", "", "rock", "2025-01-31"],
      ["Blue Monday", "New Order", 449, "Substance", "", "electronic", "2025-05-08"],
      ["The Perfect Girl", "Mareux", 194, "The Perfect Girl", "", "electronic", "2025-06-22"],
      ["A Real Hero", "College & Electric Youth", 267, "Drive", "", "electronic", "2025-07-18"],
      ["Bizarre Love Triangle", "New Order", 262, "Brotherhood", "", "electronic", "2025-02-23"],
    ],
  },
  {
    id: "ugem-09",
    title: "Alt-Trap & Cloud Waves",
    subtitle: "Hazy melodic trap & atmospheric underground cuts",
    description: "Reverb-heavy 808s, cloud-rap textures, and leftfield melodic trap rising from underground scenes.",
    mood: "hiphop",
    genres: ["hiphop", "trap", "chill"],
    tasteTags: ["trap", "hiphop", "hip-hop", "yung lean", "bladee", "lancey foux", "lone", "playboi carti"],
    query: "cloud rap alt trap underground",
    songs: [
      ["Ginseng Strip 2002", "Yung Lean", 154, "Lavender", "", "hip-hop", "2025-02-13"],
      ["Kyoto", "Yung Lean", 260, "Unknown Memory", "", "hip-hop", "2025-03-26"],
      ["Be Nice 2 Me", "Bladee", 127, "Icedancer", "", "hip-hop", "2025-04-15"],
      ["Girls just want to have fun", "Bladee & Ecco2k", 136, "Crest", "", "hip-hop", "2025-05-24"],
      ["ILoveUIHateU", "Playboi Carti", 135, "Whole Lotta Red", "", "hip-hop", "2025-06-05"],
      ["Location", "Playboi Carti", 168, "Playboi Carti", "", "hip-hop", "2025-01-21"],
      ["Nights Like This", "The Kid LAROI", 87, "THE FIRST TIME", "", "hip-hop", "2025-07-04"],
      ["HOW U FEEL?", "Destroy Lonely", 233, "If Looks Could Kill", "", "hip-hop", "2025-03-12"],
      ["NOSTYLIST", "Destroy Lonely", 142, "NO STYLIST", "", "hip-hop", "2025-04-27"],
      ["Yale", "Ken Carson", 107, "Teen X", "", "hip-hop", "2025-05-19"],
      ["Overseas", "Ken Carson", 141, "A Great Chaos", "", "hip-hop", "2025-06-28"],
      ["India", "Lancey Foux", 184, "FRIEND OR FOUX", "", "hip-hop", "2025-02-20"],
      ["Psyke", "Lancey Foux", 162, "LIFE IN HELL", "", "hip-hop", "2025-07-11"],
      ["LVL", "A$AP Rocky", 217, "LONG.LIVE.A$AP", "", "hip-hop", "2025-03-07"],
      ["Sandman", "A$AP Rocky", 218, "LIVE.LOVE.A$AP", "", "hip-hop", "2025-04-09"],
      ["90210", "Travis Scott feat. Kacy Hill", 339, "Rodeo", "", "hip-hop", "2025-05-13"],
      ["Astrothunder", "Travis Scott", 142, "ASTROWORLD", "", "hip-hop", "2025-06-14"],
      ["Codeine Crazy", "Future", 364, "Monster", "", "hip-hop", "2025-01-29"],
      ["Solo", "Future", 265, "HNDRXX", "", "hip-hop", "2025-07-20"],
      ["Check", "Young Thug", 230, "Barter 6", "", "hip-hop", "2025-02-26"],
    ],
  },
  {
    id: "ugem-10",
    title: "Unfiltered Indie Voices",
    subtitle: "Distinctive indie storytellers flying under the radar",
    description: "Sharp, idiosyncratic indie tracks from beloved underground songwriters ready for wider discovery.",
    mood: "indie",
    genres: ["indie", "pop", "acoustic"],
    tasteTags: ["indie", "pop", "singer songwriter", "elliott smith", "fiona apple", "big thief", "adrienne lenker", "alex g"],
    query: "underground indie songwriters",
    songs: [
      ["Simulation Swarm", "Big Thief", 252, "Dragon New Warm Mountain", "", "indie", "2025-02-07"],
      ["Vampire Empire", "Big Thief", 191, "Vampire Empire", "", "indie", "2025-03-20"],
      ["anything", "Adrianne Lenker", 202, "songs", "", "indie", "2025-04-12"],
      ["Sadness As A Gift", "Adrianne Lenker", 258, "Bright Future", "", "indie", "2025-05-27"],
      ["Mary", "Alex G", 196, "Trick", "", "indie", "2025-01-17"],
      ["Sarah", "Alex G", 184, "Trick", "", "indie", "2025-06-10"],
      ["Between the Bars", "Elliott Smith", 141, "Either/Or", "", "indie", "2025-02-25"],
      ["Angeles", "Elliott Smith", 176, "Either/Or", "", "indie", "2025-03-31"],
      ["Criminal", "Fiona Apple", 341, "Tidal", "", "indie", "2025-04-18"],
      ["Paper Bag", "Fiona Apple", 219, "When the Pawn...", "", "indie", "2025-05-06"],
      ["Pristine", "Snail Mail", 295, "Lush", "", "indie", "2025-06-22"],
      ["Heat Lightning", "Mitski", 171, "Laurel Hell", "", "indie", "2025-07-05"],
      ["Your Best American Girl", "Mitski", 212, "Puberty 2", "", "indie", "2025-02-14"],
      ["Savior Complex", "Phoebe Bridgers", 241, "Punisher", "", "indie", "2025-03-11"],
      ["Kyoto (Acoustic)", "Phoebe Bridgers", 184, "Punisher", "", "indie", "2025-04-23"],
      ["Fade Into You", "Mazzy Star", 295, "So Tonight That I Might See", "", "indie", "2025-01-23"],
      ["The Suburbs", "Arcade Fire", 315, "The Suburbs", "", "indie", "2025-05-15"],
      ["Wake Up", "Arcade Fire", 335, "Funeral", "", "indie", "2025-06-29"],
      ["Fake Plastic Trees", "Radiohead", 290, "The Bends", "", "rock", "2025-07-16"],
      ["Karma Police", "Radiohead", 264, "OK Computer", "", "rock", "2025-02-28"],
    ],
  },
];

// ── 3) SHELF 3: Country-Specific Combined (iTunes + Deezer) Hidden Gems Pools ──
const REGIONAL_GEM_TRACKS = {
  SOUTH_ASIA: [
    ["Gul", "Anuv Jain", 216, "Gul", "", "indie", "2025-04-10"],
    ["Mazaak", "Anuv Jain", 211, "Mazaak", "", "indie", "2025-05-02"],
    ["cold/mess", "Prateek Kuhad", 275, "cold/mess", "", "indie", "2025-02-19"],
    ["Tune Kaha", "Prateek Kuhad", 224, "cold/mess", "", "indie", "2025-03-11"],
    ["Sage", "Ritviz", 230, "Dev", "", "dance", "2025-06-08"],
    ["Jeet", "Ritviz", 198, "Ved", "", "dance", "2025-04-22"],
    ["Kahaani", "When Chai Met Toast", 214, "When Chai Met Toast", "", "indie", "2025-07-04"],
    ["Khoj (Passing By)", "When Chai Met Toast", 252, "Believe", "", "indie", "2025-05-19"],
    ["Aaftaab", "The Local Train", 230, "Vaaqif", "", "rock", "2025-01-29"],
    ["Mizaaj", "The Local Train", 260, "Vaaqif", "", "rock", "2025-03-06"],
    ["Afsanay", "Young Stunners", 242, "Afsanay", "", "hip-hop", "2025-06-15"],
    ["Gumaan", "Young Stunners", 234, "Gumaan", "", "hip-hop", "2025-07-11"],
    ["Iraaday", "Abdul Hannan & Rovalio", 133, "Iraaday", "", "indie", "2025-02-27"],
    ["Bikhra", "Abdul Hannan & Rovalio", 185, "Bikhra", "", "indie", "2025-04-14"],
    ["Joona", "Hasan Raheem", 174, "Joona", "", "rnb", "2025-05-24"],
    ["Peechay Hutt", "Hasan Raheem, Justin Bibis & Talal Qureshi", 200, "Coke Studio", "", "rnb", "2025-03-19"],
    ["Kana Yaari", "Kaifi Khalil, Eva B & Abdul Wahab Bugti", 228, "Coke Studio", "", "indie", "2025-06-02"],
    ["Kahani Suno 2.0", "Kaifi Khalil", 173, "Kahani Suno", "", "indie", "2025-01-24"],
    ["Nanku's Theme", "Nanku", 168, "Nanku Sharma", "", "hip-hop", "2025-07-18"],
    ["Kohra", "Seedhe Maut", 196, "Nayaab", "", "hip-hop", "2025-08-01"],
    ["Hausla", "Seedhe Maut", 184, "Bayaan", "", "hip-hop", "2025-06-21"],
    ["Tera Chehra (Acoustic)", "Bayaan", 226, "Suno", "", "indie", "2025-04-08"],
    ["Nahin Milta", "Bayaan", 270, "Suno", "", "rock", "2025-05-12"],
    ["Paaro", "Aditya Rikhari", 153, "Paaro", "", "indie", "2025-07-23"],
    ["Sahiba", "Aditya Rikhari", 192, "Sahiba", "", "indie", "2025-08-06"],
    ["Tujhe Bhula Diya (Unplugged)", "Mithoon & Papon", 214, "Acoustic Sessions", "", "chill", "2025-02-11"],
    ["Chaandaniya", "Taba Chake", 219, "Bombay Dreams", "", "indie", "2025-03-28"],
    ["Walk With Me", "Taba Chake", 204, "Bombay Dreams", "", "indie", "2025-05-16"],
    ["Shaayar", "Bharat Chauhan", 268, "Qurbat", "", "indie", "2025-06-26"],
    ["Ghar", "Bharat Chauhan", 254, "Qurbat", "", "indie", "2025-07-14"],
  ],
  EAST_ASIA: [
    ["Plastic Love", "Mariya Takeuchi", 292, "Variety", "", "pop", "2025-02-11"],
    ["Stay With Me", "Miki Matsubara", 312, "Pocket Park", "", "pop", "2025-03-14"],
    ["Night Dancer", "imase", 211, "Bonsai", "", "pop", "2025-05-19"],
    ["Shinunoga E-Wa", "Fujii Kaze", 185, "HELP EVER HURT NEVER", "", "rnb", "2025-04-03"],
    ["Matsuri", "Fujii Kaze", 220, "LOVE ALL SERVE ALL", "", "rnb", "2025-06-12"],
    ["Odoriko", "Vaundy", 230, "replica", "", "indie", "2025-07-05"],
    ["Kaiju no Hanauta", "Vaundy", 224, "strobo", "", "rock", "2025-03-25"],
    ["Betelgeuse", "Yuuri", 230, "Ichi", "", "indie", "2025-02-22"],
    ["Dried Flower", "Yuuri", 285, "Ichi", "", "indie", "2025-04-17"],
    ["Mayonaka no Door", "Miki Matsubara", 310, "City Pop Essentials", "", "rnb", "2025-01-29"],
    ["Seasons", "wave to earth", 256, "0.1 flaws and all.", "", "indie", "2025-06-02"],
    ["bad", "wave to earth", 263, "0.1 flaws and all.", "", "indie", "2025-07-15"],
    ["TOMBOY", "HYUKOH", 242, "23", "", "indie", "2025-03-08"],
    ["Wi Ing Wi Ing", "HYUKOH", 195, "20", "", "indie", "2025-05-11"],
    ["Instagram", "DEAN", 255, "Instagram", "", "rnb", "2025-02-15"],
    ["D (Half Moon)", "DEAN feat. Gaeko", 228, "130 mood : TRBL", "", "rnb", "2025-04-28"],
    ["Through the Night", "IU", 253, "Palette", "", "indie", "2025-01-20"],
    ["Palette", "IU feat. G-DRAGON", 217, "Palette", "", "pop", "2025-06-18"],
    ["Everything", "The Black Skirts", 293, "TEAM BABY", "", "indie", "2025-05-06"],
    ["Antifreeze", "The Black Skirts", 244, "201", "", "indie", "2025-07-21"],
    ["Yume Utsutsu", "Lamp", 271, "Yume", "", "indie", "2025-03-30"],
    ["Hatachi no Koi", "Lamp", 246, "For Lovers", "", "indie", "2025-04-22"],
    ["more than words", "Hitsujibungaku", 266, "12 hugs", "", "rock", "2025-07-08"],
    ["Baka Mitai", "Tatsuro Yamashita", 245, "Sparkle", "", "rnb", "2025-02-09"],
  ],
  AFRICA: [
    ["Essence", "Wizkid feat. Tems", 248, "Made in Lagos", "", "rnb", "2025-02-12"],
    ["Higher", "Tems", 196, "For Broken Ears", "", "rnb", "2025-04-09"],
    ["Crazy Tings", "Tems", 182, "If Orange Was a Place", "", "rnb", "2025-06-15"],
    ["Last Last", "Burna Boy", 172, "Love, Damini", "", "pop", "2025-03-21"],
    ["soso", "Omah Lay", 183, "Boy Alone", "", "rnb", "2025-05-08"],
    ["Understand", "Omah Lay", 174, "Boy Alone", "", "rnb", "2025-07-03"],
    ["Calm Down (Afro)", "Rema", 219, "Rave & Roses", "", "pop", "2025-01-25"],
    ["Charm", "Rema", 204, "Rave & Roses Ultra", "", "dance", "2025-04-18"],
    ["Rush", "Ayra Starr", 185, "19 & Dangerous", "", "pop", "2025-02-27"],
    ["Bloody Samaritan", "Ayra Starr", 187, "19 & Dangerous", "", "dance", "2025-06-22"],
    ["Sparky", "Cruel Santino", 208, "Mandy & The Jungle", "", "indie", "2025-05-14"],
    ["End of the Wicked", "Cruel Santino", 214, "Subaru Boys", "", "indie", "2025-07-11"],
    ["Onye", "The Cavemen.", 232, "Roots", "", "indie", "2025-03-04"],
    ["Anita", "The Cavemen.", 218, "Roots", "", "indie", "2025-04-29"],
    ["Lonely At The Top", "Asake", 157, "Work of Art", "", "dance", "2025-06-07"],
    ["2:30", "Asake", 140, "Work of Art", "", "dance", "2025-07-19"],
    ["Sability", "Ayra Starr", 168, "Sability", "", "dance", "2025-02-18"],
    ["Mnike", "Tyler ICU & Tumelo.za", 392, "Mnike", "", "dance", "2025-05-23"],
    ["Asibe Happy", "Kabza De Small & DJ Maphorisa", 418, "Scorpion Kings", "", "dance", "2025-03-14"],
    ["Water (Acoustic)", "Tyla", 198, "TYLA", "", "rnb", "2025-06-28"],
    ["Truth or Dare", "Tyla", 190, "TYLA", "", "rnb", "2025-07-24"],
    ["Sungba", "Asake feat. Burna Boy", 209, "Ololade Asake", "", "dance", "2025-01-29"],
    ["Ku Lo Sa", "Oxlade", 147, "Oxlade From Africa", "", "rnb", "2025-04-05"],
    ["Finesse", "Pheelz feat. BNXN", 155, "Pheelz Good", "", "pop", "2025-05-30"],
  ],
  LATAM_IBERIA: [
    ["Ojitos Lindos", "Bad Bunny & Bomba Estéreo", 258, "Un Verano Sin Ti", "", "latin", "2025-02-14"],
    ["DÁKITI", "Bad Bunny & Jhayco", 205, "EL ÚLTIMO TOUR DEL MUNDO", "", "latin", "2025-03-22"],
    ["Hasta la Raíz", "Natalia Lafourcade", 222, "Hasta la Raíz", "", "indie", "2025-04-09"],
    ["Nunca Es Suficiente", "Natalia Lafourcade", 237, "Hasta la Raíz", "", "indie", "2025-05-18"],
    ["San Lucas", "Kevin Kaarl", 248, "Hasta el Fin del Mundo", "", "indie", "2025-06-11"],
    ["Vámonos a Marte", "Kevin Kaarl", 214, "Hasta el Fin del Mundo", "", "indie", "2025-07-02"],
    ["Fuentes de Ortiz", "Ed Maverick", 207, "Mix pa Llorar en tu Cuarto", "", "indie", "2025-01-26"],
    ["Acurrucar", "Ed Maverick", 229, "Mix pa Llorar en tu Cuarto", "", "indie", "2025-03-15"],
    ["Tú Con Él", "Rels B", 183, "AfroLOVA'", "", "rnb", "2025-04-28"],
    ["A Mí", "Rels B", 212, "Happy Birthday Flakko", "", "rnb", "2025-06-19"],
    ["Antes de Perderte", "Duki", 177, "Temporada de Reggaetón 2", "", "hip-hop", "2025-05-06"],
    ["Despechá", "ROSALÍA", 157, "MOTOMAMI +", "", "pop", "2025-02-19"],
    ["SAOKO", "ROSALÍA", 137, "MOTOMAMI", "", "dance", "2025-07-12"],
    ["Envolver", "Anitta", 193, "Versions of Me", "", "dance", "2025-03-29"],
    ["Garota de Ipanema", "Tom Jobim & Vinícius", 242, "Getz/Gilberto", "", "chill", "2025-01-19"],
    ["Aquarela", "Toquinho", 252, "Aquarela", "", "indie", "2025-04-12"],
    ["Céu Azul", "Charlie Brown Jr.", 199, "Música Popular Caiçara", "", "rock", "2025-05-24"],
    ["O Sol", "Vitor Kley", 206, "Adrenalizou", "", "pop", "2025-06-27"],
    ["Deixa", "Lagum feat. Ana Gabriela", 184, "Coisas da Geração", "", "indie", "2025-07-18"],
    ["Brisa", "IZA", 193, "Brisa", "", "rnb", "2025-03-03"],
    ["Volta", "O Terno", 245, "<atrás/além>", "", "indie", "2025-04-21"],
    ["Partilhar", "Rubel", 232, "Casas", "", "indie", "2025-06-08"],
    ["Caminhos", "BK'", 210, "ICARUS", "", "hip-hop", "2025-07-23"],
    ["Eres", "Café Tacvba", 268, "Cuatro Caminos", "", "rock", "2025-02-05"],
  ],
  EUROPE: [
    ["Formidable", "Stromae", 213, "Racine Carrée", "", "pop", "2025-02-11"],
    ["Papaoutai", "Stromae", 232, "Racine Carrée", "", "dance", "2025-03-19"],
    ["Balance ton quoi", "Angèle", 189, "Brol", "", "pop", "2025-04-08"],
    ["Bruxelles je t'aime", "Angèle", 228, "Nonante-Cinq", "", "pop", "2025-05-16"],
    ["Peur des filles", "L'Impératrice", 215, "Tako Tsubo", "", "dance", "2025-06-14"],
    ["Agitations tropicales", "L'Impératrice", 250, "Odyssée", "", "dance", "2025-07-04"],
    ["Amour Plastique", "Videoclub", 228, "Euphories", "", "indie", "2025-01-28"],
    ["Tomaten", "AnnenMayKantereit", 198, "Es ist Abend", "", "rock", "2025-03-09"],
    ["Barfuß am Klavier", "AnnenMayKantereit", 189, "Alles Nix Konkretes", "", "indie", "2025-04-23"],
    ["Watershed", "Giant Rooks", 218, "Rookery", "", "indie", "2025-05-29"],
    ["Wild Stare", "Giant Rooks", 222, "Rookery", "", "rock", "2025-06-19"],
    ["Cosa Mi Manchi A Fare", "Calcutta", 174, "Mainstream", "", "indie", "2025-02-15"],
    ["Paracetamolo", "Calcutta", 194, "Evergreen", "", "indie", "2025-07-11"],
    ["Soldi", "Mahmood", 195, "Gioventù Bruciata", "", "rnb", "2025-03-27"],
    ["ZITTI E BUONI", "Måneskin", 194, "Teatro d'ira", "", "rock", "2025-04-14"],
    ["Dancing On My Own", "Robyn", 288, "Body Talk", "", "dance", "2025-05-03"],
    ["Honey", "Robyn", 294, "Honey", "", "dance", "2025-06-24"],
    ["Sunset Jesus", "Avicii", 264, "Stories", "", "dance", "2025-01-19"],
    ["Animals", "Martin Garrix", 304, "Gold Skies", "", "dance", "2025-07-18"],
    ["Gimme! Gimme! Gimme!", "ABBA", 292, "Voulez-Vous", "", "pop", "2025-02-26"],
    ["Riptide (FlicFlac Edit)", "Vance Joy", 204, "Dream Your Life Away", "", "indie", "2025-04-05"],
    ["Raye - Escapism.", "RAYE feat. 070 Shake", 272, "My 21st Century Blues", "", "rnb", "2025-05-22"],
    ["Ghost", "Sam Fender", 242, "Seventeen Going Under", "", "rock", "2025-06-30"],
    ["Hypersonic Missiles", "Sam Fender", 237, "Hypersonic Missiles", "", "rock", "2025-07-23"],
  ],
  MENA_TR: [
    ["Nari", "Saint Levant", 168, "DEIRA", "", "rnb", "2025-03-14"],
    ["Very Few Friends", "Saint Levant", 153, "From Gaza, With Love", "", "rnb", "2025-05-07"],
    ["Olive Branch", "Elyanna", 172, "WOLEDTO", "", "pop", "2025-06-12"],
    ["Tamally Maak", "Elyanna", 195, "Elyanna II", "", "pop", "2025-07-04"],
    ["El Keif", "Cairokee", 246, "Nas w Nas", "", "rock", "2025-02-19"],
    ["Roma", "Cairokee", 232, "Roma", "", "rock", "2025-04-11"],
    ["Shimmy", "Mashrou' Leila", 254, "Raasük", "", "indie", "2025-01-25"],
    ["Raksit Leila", "Mashrou' Leila", 190, "Mashrou' Leila", "", "indie", "2025-03-28"],
    ["El Bakht", "Wegz", 194, "El Bakht", "", "hip-hop", "2025-05-22"],
    ["Dorak Gai", "Wegz & Molotof", 178, "Dorak Gai", "", "hip-hop", "2025-06-29"],
    ["Ghabta", "Marwan Pablo", 184, "CTRL", "", "hip-hop", "2025-07-15"],
    ["Ateez", "Jadal", 236, "Malyoun", "", "rock", "2025-02-08"],
    ["Salma", "Jadal", 248, "El Makina", "", "rock", "2025-04-20"],
    ["Ateş", "Mabel Matiz", 225, "Maya", "", "pop", "2025-03-12"],
    ["Antidepresan", "Mert Demir & Mabel Matiz", 204, "Antidepresan", "", "rnb", "2025-05-18"],
    ["Senden Daha Güzel", "Duman", 214, "Duman II", "", "rock", "2025-06-05"],
    ["Bir Derdim Var", "mor ve ötesi", 209, "Dünya Yalan Söylüyor", "", "rock", "2025-07-09"],
    ["Felaket", "Ezhel", 182, "Felaket", "", "hip-hop", "2025-01-30"],
    ["Geceler", "Ezhel", 220, "Müptezhel", "", "hip-hop", "2025-04-26"],
    ["Kömür", "Melike Şahin", 216, "Akkor", "", "rnb", "2025-07-21"],
  ],
  SEA: [
    ["Mundo", "IV Of Spades", 349, "CLAPCLAPCLAP!", "", "rock", "2025-02-12"],
    ["Kathang Isip", "Ben&Ben", 318, "Limasawa Street", "", "indie", "2025-03-20"],
    ["Leaves", "Ben&Ben", 310, "Limasawa Street", "", "indie", "2025-04-15"],
    ["Raining in Manila", "Lola Amour", 290, "Lola Amour", "", "indie", "2025-05-11"],
    ["Fallen", "Lola Amour", 201, "Lola Amour", "", "rock", "2025-06-22"],
    ["Uhaw", "Dilaw", 241, "Uhaw", "", "indie", "2025-07-08"],
    ["Monokrom", "Tulus", 214, "Monokrom", "", "rnb", "2025-01-24"],
    ["Hati-Hati di Jalan", "Tulus", 242, "Manusia", "", "pop", "2025-03-14"],
    ["Evaluasi", "Hindia", 191, "Menari Dengan Bayangan", "", "indie", "2025-04-28"],
    ["Secukupnya", "Hindia", 205, "Menari Dengan Bayangan", "", "indie", "2025-06-05"],
    ["Kenangan Manis", "Pamungkas", 208, "Walk the Talk", "", "indie", "2025-05-19"],
    ["To the Bone", "Pamungkas", 344, "Flying Solo", "", "indie", "2025-07-16"],
    ["Bertaut", "Nadin Amizah", 315, "Selamat Ulang Tahun", "", "indie", "2025-02-26"],
    ["Lathi", "Weird Genius feat. Sara Fajira", 174, "Lathi", "", "dance", "2025-03-31"],
    ["Lullabies", "Yuna", 246, "Yuna", "", "rnb", "2025-04-09"],
    ["Crush", "Yuna feat. Usher", 242, "Chapters", "", "rnb", "2025-06-14"],
    ["Đưa Nhau Đi Trốn", "Đen Vâu", 240, "Kobukovu", "", "hip-hop", "2025-05-03"],
    ["Lạ Lùng", "Vũ.", 258, "Lạ Lùng", "", "indie", "2025-07-02"],
    ["Black Tie", "Jeff Satur", 198, "Space Shuttle No. 8", "", "rnb", "2025-02-18"],
    ["Fade", "Jeff Satur", 232, "Fade", "", "pop", "2025-07-23"],
  ],
  ANGLO_GLOBAL: [
    ["Golden Hour", "JVKE", 209, "this is what ____ feels like", "", "pop", "2025-02-09"],
    ["Until I Found Her", "Stephen Sanchez & Em Beihold", 176, "Angel Face", "", "indie", "2025-03-17"],
    ["Heather", "Conan Gray", 198, "Kid Krow", "", "pop", "2025-04-04"],
    ["Maniac", "Conan Gray", 185, "Kid Krow", "", "pop", "2025-05-12"],
    ["Notion (Live Session)", "The Rare Occasions", 195, "Big Whoop", "", "rock", "2025-06-09"],
    ["Kilby Girl (Studio)", "The Backseat Lovers", 282, "When We Were Friends", "", "rock", "2025-07-01"],
    ["Way Down We Go", "KALEO", 219, "A/B", "", "rock", "2025-01-22"],
    ["Skin and Bones", "070 Shake", 212, "You Can't Kill Me", "", "rnb", "2025-03-29"],
    ["Morrow", "070 Shake", 243, "Modus Vivendi", "", "hip-hop", "2025-04-21"],
    ["Young and Beautiful", "Lana Del Rey", 236, "The Great Gatsby", "", "indie", "2025-05-09"],
    ["Brooklyn Baby", "Lana Del Rey", 351, "Ultraviolence", "", "indie", "2025-06-18"],
    ["Electric Feel (Justice Remix)", "MGMT", 327, "Oracular Spectacular", "", "dance", "2025-07-14"],
    ["Riptide (Acoustic)", "Vance Joy", 204, "Dream Your Life Away", "", "indie", "2025-02-14"],
    ["Waves", "Dean Lewis", 241, "A Place We Knew", "", "indie", "2025-03-23"],
    ["Royals", "Lorde", 190, "Pure Heroine", "", "pop", "2025-04-18"],
    ["Liability", "Lorde", 171, "Melodrama", "", "indie", "2025-05-28"],
    ["Motion Sickness (Demo)", "Phoebe Bridgers", 229, "Stranger in the Alps", "", "indie", "2025-06-05"],
    ["Lost on You", "LP", 268, "Lost on You", "", "pop", "2025-07-19"],
    ["Heartbreaks & Setbacks", "Thundercat", 195, "Apocalypse", "", "rnb", "2025-02-26"],
    ["Nights Like This (Chill)", "Bryson Tiller", 194, "Trapsoul", "", "rnb", "2025-07-24"],
  ],
};

function regionalBucketForCountry(cc) {
  if (["IN", "PK", "BD"].includes(cc)) return "SOUTH_ASIA";
  if (["JP", "KR", "CN", "HK"].includes(cc)) return "EAST_ASIA";
  if (["NG", "ZA"].includes(cc)) return "AFRICA";
  if (["BR", "MX", "ES"].includes(cc)) return "LATAM_IBERIA";
  if (["GB", "FR", "DE", "IT", "NL", "SE"].includes(cc)) return "EUROPE";
  if (["AE", "SA", "EG", "TR"].includes(cc)) return "MENA_TR";
  if (["PH", "ID", "MY", "SG", "TH", "VN"].includes(cc)) return "SEA";
  return "ANGLO_GLOBAL";
}

function getCountryRisingDefs(gl) {
  const cc = regionCode(gl);
  const cName = COUNTRY_NAMES[cc] || cc;
  return [
    {
      id: `cgem:${cc}:01`,
      title: `${cName} Breakout Radar`,
      subtitle: `Underrated local acts gaining momentum in ${cName}`,
      description: `Handpicked rising songs listeners in ${cName} are just discovering — combined from iTunes & Deezer.`,
      mood: "indie",
      genres: ["indie", "pop", "rising"],
      tasteTags: [cName.toLowerCase(), "breakout", "radar", "indie", "pop"],
      query: `${cName} indie breakout rising`,
    },
    {
      id: `cgem:${cc}:02`,
      title: `${cName} Indie Sleepers`,
      subtitle: `Word-of-mouth indie cuts climbing across ${cName}`,
      description: `Standout indie sleepers from ${cName} and nearby scenes gaining quiet traction.`,
      mood: "indie",
      genres: ["indie", "rock", "chill"],
      tasteTags: [cName.toLowerCase(), "indie", "sleepers", "acoustic", "rock"],
      query: `${cName} indie sleepers`,
    },
    {
      id: `cgem:${cc}:03`,
      title: `Fresh Finds: ${cName}`,
      subtitle: `Emerging voices & new releases around ${cName}`,
      description: `Fresh iTunes & Deezer discoveries from promising artists across ${cName}.`,
      mood: "pop",
      genres: ["pop", "indie", "upbeat"],
      tasteTags: [cName.toLowerCase(), "fresh finds", "pop", "emerging"],
      query: `${cName} emerging artists`,
    },
    {
      id: `cgem:${cc}:04`,
      title: `${cName} Late-Night Gems`,
      subtitle: `Smooth R&B, soul & midnight cuts in ${cName}`,
      description: `Late-night soulful grooves and velvety melodies gaining momentum in ${cName}.`,
      mood: "rnb",
      genres: ["rnb", "soul", "chill"],
      tasteTags: [cName.toLowerCase(), "rnb", "r&b", "soul", "late night", "chill"],
      query: `${cName} rnb soul chill`,
    },
    {
      id: `cgem:${cc}:05`,
      title: `${cName} Underground Pulse`,
      subtitle: `Leftfield beats & cult favorites bubbling in ${cName}`,
      description: `Genre-bending underground tracks shared between music fans in ${cName}.`,
      mood: "dance",
      genres: ["dance", "electronic", "hiphop"],
      tasteTags: [cName.toLowerCase(), "underground", "dance", "electronic", "beats"],
      query: `${cName} underground electronic`,
    },
    {
      id: `cgem:${cc}:06`,
      title: `Next Wave ${cName} Pop`,
      subtitle: `Off-center pop & future anthems from ${cName}`,
      description: `Forward-looking alt-pop tracks quietly winning playlists across ${cName}.`,
      mood: "pop",
      genres: ["pop", "dance", "indie"],
      tasteTags: [cName.toLowerCase(), "pop", "next wave", "upbeat"],
      query: `${cName} alt pop`,
    },
    {
      id: `cgem:${cc}:07`,
      title: `${cName} Lyricists & Flows`,
      subtitle: `Independent rap & lyrical discoveries in ${cName}`,
      description: `Rising flows and storytellers shaping the underground rap wave in ${cName}.`,
      mood: "hiphop",
      genres: ["hiphop", "rap", "trap"],
      tasteTags: [cName.toLowerCase(), "hiphop", "hip-hop", "rap", "flows"],
      query: `${cName} underground hip hop`,
    },
    {
      id: `cgem:${cc}:08`,
      title: `Hidden Acoustics: ${cName}`,
      subtitle: `Stripped-back, heartfelt local gems from ${cName}`,
      description: `Unplugged ballads and warm acoustic storytelling slowly catching fire in ${cName}.`,
      mood: "chill",
      genres: ["acoustic", "indie", "chill"],
      tasteTags: [cName.toLowerCase(), "acoustic", "chill", "folk", "ballad"],
      query: `${cName} acoustic indie`,
    },
    {
      id: `cgem:${cc}:09`,
      title: `${cName} Afterhours Electronic`,
      subtitle: `Rising club cuts & nocturnal synths in ${cName}`,
      description: `Sleek afterhours electronic tracks bubbling up in ${cName} from iTunes and Deezer.`,
      mood: "dance",
      genres: ["dance", "electronic", "house"],
      tasteTags: [cName.toLowerCase(), "electronic", "dance", "house", "synth"],
      query: `${cName} electronic house`,
    },
    {
      id: `cgem:${cc}:10`,
      title: `Best Kept Secrets: ${cName}`,
      subtitle: `Combined iTunes & Deezer deep cuts tailored to ${cName}`,
      description: `The quintessential handpicked mix of undiscovered iTunes & Deezer favorites in ${cName}.`,
      mood: "indie",
      genres: ["indie", "rnb", "pop", "rock"],
      tasteTags: [cName.toLowerCase(), "deep cuts", "hidden gems", "indie", "rnb"],
      query: `${cName} hidden gems`,
    },
  ];
}

// ── 3-Day Rehydration Epoch & Deterministic Rotation Helpers ──
const THREE_DAY_MS = 3 * 86400000;

function risingEpoch3d(nowMs = Date.now()) {
  const n = Number(nowMs);
  return Math.floor((Number.isFinite(n) && n > 0 ? n : Date.now()) / THREE_DAY_MS);
}

function risingHash32(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

const ITUNES_EPOCH_QUERY_SETS = [
  ["indie bedroom pop emerging", "alt r&b neo soul rising", "electronic synthwave indie sleepers"],
  ["dream pop shoegaze emerging", "indie folk acoustic breakout", "alt pop bedroom viral"],
  ["neo jazz chillhop underground", "modern synth pop emerging", "lo-fi indie soul rising"],
  ["underground melodic rap rising", "electro pop indie hidden gems", "indie pop sleeper hits"],
  ["art pop avant indie rising", "future soul r&b discoveries", "post punk indie revival"],
  ["ambient electronic chill beats", "chamber pop folk emerging", "chill r&b nocturnal gems"],
];

const DEEZER_EPOCH_QUERY_SETS = [
  ["alt hip hop neo boom bap", "uk garage deep house indie", "shoegaze post punk alt r&b"],
  ["underground lo-fi jazz beats", "minimal house breakbeat underground", "darkwave synth post punk"],
  ["conscious rap abstract hip hop", "chillhop instrumental beats", "experimental soul electronic"],
  ["boom bap jazz rap underground", "ambient techno melodic house", "dream pop indie shoegaze"],
  ["uk rap grime underground", "deep melodic house sunset", "neo soul underground grooves"],
  ["cloud rap alt trap underground", "indie folk underground acoustic", "psychedelic soul funk"],
];

function getRisingLiveQueriesForEpoch(epoch = risingEpoch3d(), countryCode = "US") {
  const ep = Math.abs(Math.trunc(Number(epoch) || 0));
  const cc = regionCode(countryCode);
  const cName = COUNTRY_NAMES[cc] || cc;
  const countryTags = [
    "indie breakout",
    "underground gems",
    "emerging artists",
    "alt r&b indie",
    "new wave acoustic",
    "electronic underground",
  ];
  return {
    epoch: ep,
    itunes: ITUNES_EPOCH_QUERY_SETS[ep % ITUNES_EPOCH_QUERY_SETS.length],
    deezer: DEEZER_EPOCH_QUERY_SETS[ep % DEEZER_EPOCH_QUERY_SETS.length],
    countryItunes: `${cName} ${countryTags[ep % countryTags.length]}`,
    countryDeezer: `${cName} ${countryTags[(ep + 2) % countryTags.length]}`,
  };
}

// Disjoint rotating iTunes emerging/underrated expansion pool (~70 tracks across moods)
const ITUNES_EPOCH_EXTRA_SONGS = [
  ["Bubble Gum", "Clairo", 174, "Bubble Gum", "", "indie", "2024-09-14"],
  ["Sofia", "Clairo", 188, "Immunity", "", "indie", "2024-10-19"],
  ["Norf Norf (Acoustic)", "Vince Staples", 180, "Acoustic", "", "hip-hop", "2024-11-04"],
  ["Super Rich Kids", "Frank Ocean feat. Earl Sweatshirt", 304, "channel ORANGE", "", "rnb", "2024-11-28"],
  ["Pink + White", "Frank Ocean", 184, "Blonde", "", "rnb", "2025-01-14"],
  ["Nights", "Frank Ocean", 307, "Blonde", "", "rnb", "2025-02-09"],
  ["Best Part", "Daniel Caesar feat. H.E.R.", 209, "Freudian", "", "rnb", "2025-02-21"],
  ["Get You", "Daniel Caesar feat. Kali Uchis", 278, "Freudian", "", "rnb", "2025-03-04"],
  ["After the Storm", "Kali Uchis feat. Tyler, The Creator", 207, "Isolation", "", "rnb", "2025-03-19"],
  ["Moonlight", "Kali Uchis", 187, "Red Moon In Venus", "", "pop", "2025-04-08"],
  ["Space Song", "Beach House", 320, "Depression Cherry", "", "indie", "2025-01-22"],
  ["Myth", "Beach House", 258, "Bloom", "", "indie", "2025-03-12"],
  ["Chamber of Reflection", "Mac DeMarco", 231, "Salad Days", "", "indie", "2025-04-04"],
  ["My Kind of Woman", "Mac DeMarco", 190, "2", "", "indie", "2025-05-11"],
  ["Freaking Out the Neighborhood", "Mac DeMarco", 173, "2", "", "indie", "2025-06-07"],
  ["Loving Is Easy", "Rex Orange County", 155, "Loving Is Easy", "", "pop", "2025-02-17"],
  ["Pluto Projector", "Rex Orange County", 267, "Pony", "", "indie", "2025-04-23"],
  ["Corduroy Dreams", "Rex Orange County", 206, "bcos u will never b free", "", "indie", "2025-05-29"],
  ["Dark Red", "Steve Lacy", 173, "Steve Lacy's Demo", "", "rnb", "2025-03-01"],
  ["Bad Habit", "Steve Lacy", 232, "Gemini Rights", "", "rnb", "2025-06-15"],
  ["C U Girl", "Steve Lacy", 130, "Steve Lacy's Demo", "", "rnb", "2025-01-29"],
  ["Feels Like We Only Go Backwards", "Tame Impala", 192, "Lonerism", "", "rock", "2025-02-26"],
  ["Borderline", "Tame Impala", 237, "The Slow Rush", "", "pop", "2025-04-16"],
  ["Eventually", "Tame Impala", 318, "Currents", "", "electronic", "2025-05-21"],
  ["505", "Arctic Monkeys", 253, "Favourite Worst Nightmare", "", "rock", "2025-03-15"],
  ["Why'd You Only Call Me When You're High?", "Arctic Monkeys", 161, "AM", "", "rock", "2025-05-03"],
  ["Arabella", "Arctic Monkeys", 207, "AM", "", "rock", "2025-06-21"],
  ["Midnight City", "M83", 243, "Hurry Up, We're Dreaming", "", "electronic", "2025-02-05"],
  ["Wait", "M83", 343, "Hurry Up, We're Dreaming", "", "electronic", "2025-04-19"],
  ["veridis quo", "Daft Punk", 345, "Discovery", "", "electronic", "2025-06-02"],
  ["Instant Crush", "Daft Punk feat. Julian Casablancas", 337, "Random Access Memories", "", "electronic", "2025-07-07"],
  ["Sweater Weather", "The Neighbourhood", 240, "I Love You.", "", "rock", "2025-01-31"],
  ["Daddy Issues", "The Neighbourhood", 260, "Wiped Out!", "", "indie", "2025-03-27"],
  ["Apocalypse", "Cigarettes After Sex", 290, "Cigarettes After Sex", "", "chill", "2025-04-11"],
  ["Sunsetz", "Cigarettes After Sex", 215, "Cigarettes After Sex", "", "chill", "2025-05-24"],
  ["K.", "Cigarettes After Sex", 319, "Cigarettes After Sex", "", "chill", "2025-06-28"],
  ["Coffee", "beabadoobee", 126, "Lice", "", "acoustic", "2025-02-13"],
  ["the perfect pair", "beabadoobee", 177, "Beatopia", "", "indie", "2025-05-14"],
  ["Can I Call You Tonight?", "Dayglow", 278, "Fuzzybrain", "", "indie", "2025-03-21"],
  ["Close To You", "Dayglow", 194, "Harmony House", "", "pop", "2025-06-18"],
  ["EARFQUAKE", "Tyler, The Creator", 190, "IGOR", "", "hip-hop", "2025-02-08"],
  ["SEE YOU AGAIN", "Tyler, The Creator feat. Kali Uchis", 180, "Flower Boy", "", "hip-hop", "2025-04-27"],
  ["ARE WE STILL FRIENDS?", "Tyler, The Creator", 265, "IGOR", "", "rnb", "2025-06-09"],
  ["Sober", "Childish Gambino", 252, "Kauai", "", "rnb", "2025-01-24"],
  ["Redbone", "Childish Gambino", 326, "Awaken, My Love!", "", "rnb", "2025-05-18"],
  ["3005", "Childish Gambino", 234, "Because the Internet", "", "hip-hop", "2025-07-11"],
  ["1999 WILDFIRE", "BROCKHAMPTON", 212, "The Best Years", "", "hip-hop", "2025-03-09"],
  ["SUGAR", "BROCKHAMPTON", 204, "GINGER", "", "hip-hop", "2025-06-03"],
  ["Yebba's Heartbreak", "Drake & Yebba", 133, "Certified Lover Boy", "", "rnb", "2025-02-22"],
  ["Motion Sickness", "Phoebe Bridgers", 229, "Stranger in the Alps", "", "indie", "2025-04-06"],
  ["Scott Street", "Phoebe Bridgers", 305, "Stranger in the Alps", "", "acoustic", "2025-05-26"],
  ["Green Light", "Lorde", 234, "Melodrama", "", "pop", "2025-03-17"],
  ["Supercut", "Lorde", 277, "Melodrama", "", "pop", "2025-06-24"],
  ["Ribs", "Lorde", 258, "Pure Heroine", "", "indie", "2025-07-16"],
  ["Youth", "Glass Animals", 230, "How To Be A Human Being", "", "indie", "2025-02-19"],
  ["Gooey", "Glass Animals", 289, "ZABA", "", "electronic", "2025-04-29"],
  ["Heat Waves (Slowed)", "Glass Animals", 238, "Dreamland", "", "pop", "2025-06-11"],
  ["Tadow", "Masego & FKJ", 301, "Lady Lady", "", "chill", "2025-03-05"],
  ["Navajo", "Masego", 191, "Lady Lady", "", "rnb", "2025-05-15"],
  ["Vibez (Chill)", "ZAYN", 163, "Nobody Is Listening", "", "rnb", "2025-07-03"],
  ["Anchor", "Novo Amor", 255, "Birthplace", "", "acoustic", "2025-02-10"],
  ["State Lines", "Novo Amor", 212, "Birthplace", "", "acoustic", "2025-04-21"],
  ["Holocene", "Bon Iver", 336, "Bon Iver", "", "acoustic", "2025-06-04"],
  ["Skinny Love", "Bon Iver", 238, "For Emma, Forever Ago", "", "acoustic", "2025-07-19"],
  ["Bloom", "The Paper Kites", 210, "Woodland", "", "acoustic", "2025-03-23"],
  ["Ophelia", "The Lumineers", 160, "Cleopatra", "", "acoustic", "2025-05-07"],
  ["Riptide", "Vance Joy", 204, "Dream Your Life Away", "", "indie", "2025-06-29"],
  ["Breezeblocks", "alt-J", 227, "An Awesome Wave", "", "rock", "2025-02-27"],
  ["Matilda", "alt-J", 228, "An Awesome Wave", "", "indie", "2025-04-14"],
  ["A-Punk", "Vampire Weekend", 137, "Vampire Weekend", "", "rock", "2025-07-12"],
];

// Disjoint rotating Deezer underground expansion pool (~70 tracks across moods)
const DEEZER_EPOCH_EXTRA_SONGS = [
  ["Nights Like This (Live)", "Kehlani feat. Ty Dolla $ign", 201, "While We Wait", "", "rnb", "2025-01-18"],
  ["Boredom", "Tyler, The Creator", 320, "Flower Boy", "", "hip-hop", "2025-02-16"],
  ["Doves In The Wind", "SZA feat. Kendrick Lamar", 266, "Ctrl", "", "rnb", "2025-03-09"],
  ["Drew Barrymore", "SZA", 231, "Ctrl", "", "rnb", "2025-04-12"],
  ["Garden (Say It Like Dat)", "SZA", 208, "Ctrl", "", "rnb", "2025-05-20"],
  ["The Less I Know The Better", "Tame Impala", 216, "Currents", "", "rock", "2025-06-10"],
  ["Let It Happen", "Tame Impala", 467, "Currents", "", "electronic", "2025-02-02"],
  ["Elephant", "Tame Impala", 211, "Lonerism", "", "rock", "2025-04-26"],
  ["Fluorescent Adolescent", "Arctic Monkeys", 177, "Favourite Worst Nightmare", "", "rock", "2025-03-14"],
  ["R U Mine?", "Arctic Monkeys", 201, "AM", "", "rock", "2025-05-29"],
  ["Kids", "MGMT", 302, "Oracular Spectacular", "", "electronic", "2025-01-27"],
  ["Time to Pretend", "MGMT", 261, "Oracular Spectacular", "", "electronic", "2025-04-04"],
  ["Little Dark Age", "MGMT", 299, "Little Dark Age", "", "electronic", "2025-06-18"],
  ["Genesis", "Grimes", 255, "Visions", "", "electronic", "2025-02-23"],
  ["Oblivion", "Grimes", 251, "Visions", "", "electronic", "2025-05-08"],
  ["Kill V. Maim", "Grimes", 246, "Art Angels", "", "pop", "2025-06-27"],
  ["Midnight Request Line", "Skream", 339, "Skream!", "", "dance", "2025-03-19"],
  ["Archangel", "Burial", 238, "Untrue", "", "electronic", "2025-04-22"],
  ["Innerbloom", "RÜFÜS DU SOL", 578, "Bloom", "", "dance", "2025-05-11"],
  ["On My Knees", "RÜFÜS DU SOL", 261, "Surrender", "", "dance", "2025-07-04"],
  ["Glue", "Bicep", 269, "Bicep", "", "dance", "2025-02-11"],
  ["Apricots", "Bicep", 246, "Isles", "", "dance", "2025-04-17"],
  ["A Moment Apart", "ODESZA", 234, "A Moment Apart", "", "electronic", "2025-06-05"],
  ["Line of Sight", "ODESZA", 237, "A Moment Apart", "", "dance", "2025-07-15"],
  ["Sunset Lover", "Petit Biscuit", 237, "Presence", "", "chill", "2025-03-01"],
  ["Shelter", "Porter Robinson & Madeon", 219, "Shelter", "", "electronic", "2025-05-16"],
  ["Sad Machine", "Porter Robinson", 350, "Worlds", "", "electronic", "2025-06-22"],
  ["Intro", "The xx", 127, "xx", "", "chill", "2025-02-07"],
  ["Crystalised", "The xx", 201, "xx", "", "indie", "2025-04-09"],
  ["Islands", "The xx", 160, "xx", "", "indie", "2025-05-25"],
  ["Breathe Me", "Sia", 272, "Colour the Small One", "", "indie", "2025-03-12"],
  ["Midnight", "Coldplay", 294, "Ghost Stories", "", "chill", "2025-06-14"],
  ["Teardrop", "Massive Attack", 330, "Mezzanine", "", "chill", "2025-01-25"],
  ["Angel", "Massive Attack", 379, "Mezzanine", "", "rock", "2025-04-19"],
  ["Glory Box", "Portishead", 306, "Dummy", "", "chill", "2025-05-27"],
  ["Roads", "Portishead", 302, "Dummy", "", "rnb", "2025-07-08"],
  ["Everything In Its Right Place", "Radiohead", 251, "Kid A", "", "electronic", "2025-02-20"],
  ["Weird Fishes/ Arpeggi", "Radiohead", 318, "In Rainbows", "", "rock", "2025-04-28"],
  ["Nude", "Radiohead", 255, "In Rainbows", "", "indie", "2025-06-11"],
  ["When You Sleep", "my bloody valentine", 251, "Loveless", "", "rock", "2025-03-04"],
  ["Alison", "Slowdive", 231, "Souvlaki", "", "indie", "2025-05-13"],
  ["Sugar for the Pill", "Slowdive", 270, "Slowdive", "", "indie", "2025-07-01"],
  ["Just Like Honey", "The Jesus and Mary Chain", 183, "Psychocandy", "", "rock", "2025-02-14"],
  ["There Is a Light That Never Goes Out", "The Smiths", 244, "The Queen Is Dead", "", "indie", "2025-04-03"],
  ["Disorder", "Joy Division", 209, "Unknown Pleasures", "", "rock", "2025-05-21"],
  ["Blue Monday", "New Order", 449, "Substance", "", "dance", "2025-06-29"],
  ["Bizarre Love Triangle", "New Order", 262, "Brotherhood", "", "pop", "2025-07-18"],
  ["93 'Til Infinity", "Souls of Mischief", 286, "93 'Til Infinity", "", "hip-hop", "2025-02-09"],
  ["Electric Relaxation", "A Tribe Called Quest", 226, "Midnight Marauders", "", "hip-hop", "2025-03-23"],
  ["Can I Kick It?", "A Tribe Called Quest", 251, "People's Instinctive Travels", "", "hip-hop", "2025-05-06"],
  ["Shook Ones, Pt. II", "Mobb Deep", 325, "The Infamous", "", "hip-hop", "2025-06-15"],
  ["The World Is Yours", "Nas", 290, "Illmatic", "", "hip-hop", "2025-01-31"],
  ["Ms. Fat Booty", "Mos Def", 223, "Black on Both Sides", "", "hip-hop", "2025-04-14"],
  ["Do For Love", "2Pac", 282, "R U Still Down?", "", "hip-hop", "2025-05-30"],
  ["Redemption Song (Acoustic)", "Bob Marley", 227, "Uprising", "", "acoustic", "2025-07-06"],
  ["Pink Moon", "Nick Drake", 126, "Pink Moon", "", "acoustic", "2025-02-26"],
  ["River Man", "Nick Drake", 261, "Five Leaves Left", "", "acoustic", "2025-04-24"],
  ["Casimir Pulaski Day", "Sufjan Stevens", 353, "Illinois", "", "acoustic", "2025-06-08"],
  ["Mystery of Love", "Sufjan Stevens", 248, "Call Me By Your Name", "", "acoustic", "2025-07-17"],
  ["Re: Stacks", "Bon Iver", 401, "For Emma, Forever Ago", "", "acoustic", "2025-03-08"],
  ["Flightless Bird, American Mouth", "Iron & Wine", 242, "The Shepherd's Dog", "", "acoustic", "2025-05-01"],
  ["Naked As We Came", "Iron & Wine", 153, "Our Endless Numbered Days", "", "acoustic", "2025-06-21"],
  ["Landslide", "Fleetwood Mac", 199, "Fleetwood Mac", "", "acoustic", "2025-02-18"],
  ["Cranes in the Sky", "Solange", 250, "A Seat at the Table", "", "rnb", "2025-04-07"],
  ["Almeda", "Solange", 236, "When I Get Home", "", "rnb", "2025-05-24"],
  ["Prototype", "Outkast", 326, "Speakerboxxx/The Love Below", "", "rnb", "2025-06-30"],
  ["Hey Ya!", "Outkast", 235, "Speakerboxxx/The Love Below", "", "pop", "2025-07-19"],
  ["Them Changes", "Thundercat", 188, "Drunk", "", "rnb", "2025-03-16"],
  ["Funny Thing", "Thundercat", 116, "It Is What It Is", "", "chill", "2025-05-12"],
  ["Show Me", "Joey Bada$$", 209, "2000", "", "hip-hop", "2025-07-10"],
];

function rotateArrayByOffset(arr, offset) {
  const list = Array.isArray(arr) ? arr : [];
  if (!list.length) return [];
  const off = ((offset % list.length) + list.length) % list.length;
  return list.slice(off).concat(list.slice(0, off));
}

function sortTracksByEpoch(list, epoch, salt) {
  return (Array.isArray(list) ? list : [])
    .map((t, idx) => ({ t, idx, h: risingHash32(`${epoch}|${salt}|${risingCanonicalSig(t) || idx}`) }))
    .sort((a, b) => (a.h - b.h) || (a.idx - b.idx))
    .map((x) => x.t);
}

// ── Taste Scoring & Dynamic Reordering (Spotify-feel personalization) ──
function scoreRisingPlaylistForTaste(pl, taste) {
  if (!pl || !taste) return 0;
  const genresList = Array.isArray(taste.genres) ? taste.genres : [];
  const artistsList = Array.isArray(taste.artists) ? taste.artists : [];
  if (!genresList.length && !artistsList.length) return 0;

  const pGenres = (Array.isArray(pl.genres) ? pl.genres : []).map((x) => String(x).toLowerCase());
  const pTags = (Array.isArray(pl.tasteTags) ? pl.tasteTags : []).map((x) => String(x).toLowerCase());
  const pMood = String(pl.mood || "").toLowerCase();
  const hay = `${String(pl.title || "").toLowerCase()} ${String(pl.subtitle || "").toLowerCase()} ${pMood} ${pGenres.join(" ")} ${pTags.join(" ")}`;

  let score = 0;
  for (const item of genresList) {
    const g = String(Array.isArray(item) ? item[0] : item || "").toLowerCase().trim();
    const w = Array.isArray(item) ? (Number(item[1]) || 1) : 2;
    if (!g) continue;
    const norm = g === "hip-hop" ? "hiphop" : (g === "r&b" ? "rnb" : g);
    if (pMood === norm || pGenres.includes(norm) || pGenres.includes(g)) {
      score += w * 14;
    } else if (pTags.some((t) => t.includes(norm) || norm.includes(t)) || hay.includes(norm)) {
      score += w * 8;
    }
  }

  const tracks = Array.isArray(pl.tracks) ? pl.tracks : [];
  for (const item of artistsList) {
    const a = String(Array.isArray(item) ? item[0] : item || "").toLowerCase().trim();
    const w = Array.isArray(item) ? (Number(item[1]) || 1) : 2;
    if (!a || a.length < 2) continue;
    const aFirst = a.split(" ")[0];
    if (pTags.some((t) => t === a || (a.length >= 3 && t.includes(a)))) {
      score += w * 10;
    }
    for (const tr of tracks) {
      if (!tr) continue;
      const ta = String(tr.artist || "").toLowerCase();
      const tg = String(tr.genre || "").toLowerCase();
      if (ta && (ta === a || ta.includes(a) || (aFirst.length >= 3 && ta.split(" ")[0] === aFirst))) {
        score += w * 6;
      }
      if (tg && hay.includes(tg)) score += 0.5;
    }
  }

  return score;
}

function sortRisingPlaylistsByTaste(playlists, taste) {
  const list = Array.isArray(playlists) ? playlists.slice() : [];
  if (!taste || (!(taste.genres || []).length && !(taste.artists || []).length)) {
    return list;
  }
  return list
    .map((p, idx) => ({ p, idx, s: scoreRisingPlaylistForTaste(p, taste) }))
    .sort((a, b) => (b.s - a.s) || (a.idx - b.idx))
    .map((x) => x.p);
}

// ── Sequence tracks with artist separation & unique cover selection ──
function sequenceRisingTracks(tracks, usedCovers, epoch = risingEpoch3d(), salt = "") {
  const pool = (Array.isArray(tracks) ? tracks : []).filter(Boolean);
  if (!pool.length) return [];

  // Choose an epoch-rotated lead track whose artwork isn't already used as another card cover
  const ep = Math.abs(Math.trunc(Number(epoch) || 0));
  const artIndices = [];
  for (let i = 0; i < pool.length; i++) {
    if (pool[i].artwork && /^https?:\/\//i.test(pool[i].artwork) && !usedCovers.has(pool[i].artwork)) {
      artIndices.push(i);
    }
  }
  let leadIdx = -1;
  if (artIndices.length) {
    const startShift = risingHash32(`${ep}:${salt}:lead`) % artIndices.length;
    leadIdx = artIndices[startShift];
  } else {
    leadIdx = pool.findIndex((t) => t.artwork && /^https?:\/\//i.test(t.artwork));
  }
  if (leadIdx < 0) leadIdx = (ep % pool.length);

  const lead = pool.splice(leadIdx, 1)[0];
  if (lead && lead.artwork) usedCovers.add(lead.artwork);
  const out = [lead];

  const tailOrdered = sortTracksByEpoch(pool, ep, `${salt}:tail`);
  while (tailOrdered.length > 0) {
    const prevArtist = primaryArtistKey(out[out.length - 1] && out[out.length - 1].artist);
    const prev2Artist = out.length >= 2 ? primaryArtistKey(out[out.length - 2] && out[out.length - 2].artist) : "";
    let pickIdx = tailOrdered.findIndex((c) => {
      const ak = primaryArtistKey(c.artist);
      return ak && ak !== prevArtist && ak !== prev2Artist;
    });
    if (pickIdx < 0) {
      pickIdx = tailOrdered.findIndex((c) => primaryArtistKey(c.artist) !== prevArtist);
    }
    if (pickIdx < 0) pickIdx = 0;
    out.push(tailOrdered.splice(pickIdx, 1)[0]);
  }
  return out;
}

function coerceProviderTrack(t, source, idPrefix, idx) {
  if (!t) return null;
  const src = source === "deezer" ? "deezer" : "apple";
  const curSrc = t.source === "itunes" ? "apple" : t.source;
  const cleanId = String(t.id || `${idPrefix}-${idx}`).replace(/^(apple:|itunes:|deezer:|yt:)/, "");
  return {
    ...t,
    id: curSrc === src && t.id ? String(t.id) : `${src}:${idPrefix}:${cleanId}`,
    source: src,
    artwork: (t.artwork && /^https?:\/\//i.test(t.artwork))
      ? t.artwork
      : VERIFIED_COVERS[idx % VERIFIED_COVERS.length],
    playQuery: t.playQuery || `${t.title || ""} ${t.artist || ""} official audio`.trim(),
  };
}

function scoreLiveTrackForDef(t, def) {
  const cleanT = String(t.title || "").trim().toLowerCase();
  if (/^(underground|indie|bedroom pop|neo soul|chillhop)(\s*\(.*\))?$/i.test(cleanT)) return 0;
  const hay = `${t.title || ""} ${t.artist || ""} ${t.album || ""} ${t.genre || ""}`.toLowerCase();
  let s = 0;
  for (const g of def.genres || []) {
    if (g && hay.includes(String(g).toLowerCase())) s += 20;
  }
  for (const tag of def.tasteTags || []) {
    if (tag && hay.includes(String(tag).toLowerCase())) s += 15;
  }
  return s;
}

// ── 1. Curate 10 iTunes-only Hidden Gems & Rising Playlists ──
function curateIndependentItunesPlaylists(liveItunesTracks = [], targetPerPlaylist = 20, taste = null, epoch = risingEpoch3d()) {
  const ep = Math.abs(Math.trunc(Number(epoch) || 0));
  const cleanLive = (Array.isArray(liveItunesTracks) ? liveItunesTracks : [])
    .filter((t) => isCleanRisingTrack(t, "US"))
    .map((t, i) => coerceProviderTrack(t, "apple", "itlive", i));

  const usedGlobalSigs = new Set();
  const usedCovers = new Set();

  const extraPoolAll = ITUNES_EPOCH_EXTRA_SONGS.map((tuple, idx) =>
    makeSeedTrack(tuple, "apple", `hgem-ex`, idx, tuple[5] || "indie", (idx * 3 + ep) % VERIFIED_COVERS.length)
  );
  const seedPoolAll = [];
  ITUNES_RISING_DEFS.forEach((def, defIdx) => {
    def.songs.forEach((tuple, sIdx) => {
      seedPoolAll.push(makeSeedTrack(tuple, "apple", `${def.id}`, defIdx * 25 + sIdx, def.mood, defIdx * 3 + sIdx));
    });
  });

  // Shift which slice of ownSeeds stays vs rotates out with fresh live + extra tracks every 3-day epoch
  const rotatedOwnSeedsByDef = ITUNES_RISING_DEFS.map((def, defIdx) => {
    const rawOwn = def.songs.map((tuple, sIdx) =>
      makeSeedTrack(tuple, "apple", def.id, sIdx, def.mood, defIdx * 3 + sIdx)
    );
    return rotateArrayByOffset(rawOwn, (ep * 7 + defIdx * 3) % Math.max(1, rawOwn.length));
  });

  const playlists = ITUNES_RISING_DEFS.map((def, defIdx) => {
    const picked = [];
    const localSigs = new Set();

    const rotatedOwn = rotatedOwnSeedsByDef[defIdx];
    const liveMatches = cleanLive
      .map((t) => ({
        t,
        score: scoreLiveTrackForDef(t, def) + (risingHash32(`${ep}:${def.id}:${risingCanonicalSig(t)}`) % 7),
        sig: risingCanonicalSig(t),
      }))
      .filter((x) => x.sig && !usedGlobalSigs.has(x.sig) && x.score >= 20)
      .sort((a, b) => b.score - a.score);

    const extraMatches = extraPoolAll
      .map((t, eIdx) => {
        const sc = scoreLiveTrackForDef(t, def);
        const h = risingHash32(`${ep}:ex:${def.id}:${risingCanonicalSig(t)}:${eIdx}`) % 29;
        return { t, score: sc + h, rawScore: sc, sig: risingCanonicalSig(t) };
      })
      .filter((x) => x.sig && !usedGlobalSigs.has(x.sig))
      .sort((a, b) => b.score - a.score);

    const coreCount = Math.min(rotatedOwn.length, Math.max(8, targetPerPlaylist - 8));
    for (const tr of rotatedOwn.slice(0, coreCount)) {
      if (picked.length >= coreCount) break;
      const sig = risingCanonicalSig(tr);
      if (!sig || localSigs.has(sig) || usedGlobalSigs.has(sig)) continue;
      usedGlobalSigs.add(sig);
      localSigs.add(sig);
      picked.push(tr);
    }

    const liveCap = Math.min(picked.length + 5, targetPerPlaylist);
    for (const m of liveMatches) {
      if (picked.length >= liveCap) break;
      if (usedGlobalSigs.has(m.sig) || localSigs.has(m.sig)) continue;
      usedGlobalSigs.add(m.sig);
      localSigs.add(m.sig);
      picked.push(m.t);
    }

    const extraCap = Math.min(picked.length + 6, targetPerPlaylist);
    for (const m of extraMatches) {
      if (picked.length >= extraCap) break;
      if (usedGlobalSigs.has(m.sig) || localSigs.has(m.sig)) continue;
      usedGlobalSigs.add(m.sig);
      localSigs.add(m.sig);
      picked.push(m.t);
    }

    for (const tr of rotatedOwn) {
      if (picked.length >= targetPerPlaylist) break;
      const sig = risingCanonicalSig(tr);
      if (!sig || localSigs.has(sig) || usedGlobalSigs.has(sig)) continue;
      usedGlobalSigs.add(sig);
      localSigs.add(sig);
      picked.push(tr);
    }

    if (picked.length < targetPerPlaylist) {
      const backfill = [...cleanLive, ...rotateArrayByOffset(extraPoolAll, ep * 11 + defIdx * 5), ...rotateArrayByOffset(seedPoolAll, ep * 13 + defIdx * 7)];
      for (const tr of backfill) {
        if (picked.length >= targetPerPlaylist) break;
        const sig = risingCanonicalSig(tr);
        if (!sig || localSigs.has(sig) || usedGlobalSigs.has(sig)) continue;
        usedGlobalSigs.add(sig);
        localSigs.add(sig);
        picked.push(tr);
      }
    }

    const sequenced = sequenceRisingTracks(picked, usedCovers, ep, def.id).slice(0, targetPerPlaylist);
    return {
      id: def.id,
      kind: "playlist",
      title: def.title,
      subtitle: def.subtitle,
      description: def.description,
      badgeLabel: "iTunes",
      providerMode: "apple",
      curatedCollection: true,
      risingEpoch: ep,
      mood: def.mood,
      genres: def.genres,
      tasteTags: def.tasteTags,
      artist: def.subtitle,
      artwork: (sequenced[0] && sequenced[0].artwork) || VERIFIED_COVERS[defIdx % VERIFIED_COVERS.length],
      source: "apple",
      playlistId: "",
      query: def.query,
      tracks: sequenced,
    };
  });

  return {
    playlists: taste ? sortRisingPlaylistsByTaste(playlists, taste) : playlists,
    usedSigs: usedGlobalSigs,
    epoch: ep,
  };
}

// ── 2. Curate 10 Deezer-only Underground Playlists (STRICTLY 0 overlap with Shelf 1) ──
function curateUndergroundDeezerPlaylists(
  liveDeezerTracks = [],
  forbiddenSigs = new Set(),
  targetPerPlaylist = 20,
  taste = null,
  epoch = risingEpoch3d()
) {
  const ep = Math.abs(Math.trunc(Number(epoch) || 0));
  const forbidden = new Set();
  if (forbiddenSigs) {
    for (const s of forbiddenSigs) {
      if (s) forbidden.add(String(s).toLowerCase());
    }
  }
  const isForbidden = (t) => {
    const sig = risingCanonicalSig(t);
    if (!sig) return true;
    if (forbidden.has(sig)) return true;
    const tk = cleanTitleKey(t.title);
    const ak = primaryArtistKey(t.artist);
    for (const fs of forbidden) {
      const [ft, fa] = String(fs).split("|");
      if (ft && tk && ft === tk && (!fa || !ak || fa === ak || fa.includes(ak) || ak.includes(fa))) {
        return true;
      }
    }
    return false;
  };

  const cleanLive = (Array.isArray(liveDeezerTracks) ? liveDeezerTracks : [])
    .filter((t) => isCleanRisingTrack(t, "US") && !isForbidden(t))
    .map((t, i) => coerceProviderTrack(t, "deezer", "dzlive", i));

  const usedUndergroundSigs = new Set();
  const usedCovers = new Set();

  const extraPoolAll = DEEZER_EPOCH_EXTRA_SONGS
    .map((tuple, idx) => makeSeedTrack(tuple, "deezer", "ugem-ex", idx, tuple[5] || "indie", (idx * 5 + ep + 9) % VERIFIED_COVERS.length))
    .filter((tr) => !isForbidden(tr));

  const seedPoolAll = [];
  DEEZER_UNDERGROUND_DEFS.forEach((def, defIdx) => {
    def.songs.forEach((tuple, sIdx) => {
      const tr = makeSeedTrack(tuple, "deezer", def.id, defIdx * 25 + sIdx, def.mood, (defIdx * 5 + sIdx + 10));
      if (!isForbidden(tr)) seedPoolAll.push(tr);
    });
  });

  const playlists = DEEZER_UNDERGROUND_DEFS.map((def, defIdx) => {
    const picked = [];
    const localSigs = new Set();

    const rawOwn = def.songs
      .map((tuple, sIdx) => makeSeedTrack(tuple, "deezer", def.id, sIdx, def.mood, (defIdx * 5 + sIdx + 10)))
      .filter((tr) => !isForbidden(tr));
    const rotatedOwn = rotateArrayByOffset(rawOwn, (ep * 7 + defIdx * 4) % Math.max(1, rawOwn.length));

    const liveMatches = cleanLive
      .map((t) => ({
        t,
        score: scoreLiveTrackForDef(t, def) + (risingHash32(`${ep}:${def.id}:${risingCanonicalSig(t)}`) % 7),
        sig: risingCanonicalSig(t),
      }))
      .filter((x) => x.sig && !usedUndergroundSigs.has(x.sig) && !isForbidden(x.t) && x.score >= 20)
      .sort((a, b) => b.score - a.score);

    const extraMatches = extraPoolAll
      .map((t, eIdx) => {
        const sc = scoreLiveTrackForDef(t, def);
        const h = risingHash32(`${ep}:dzex:${def.id}:${risingCanonicalSig(t)}:${eIdx}`) % 29;
        return { t, score: sc + h, sig: risingCanonicalSig(t) };
      })
      .filter((x) => x.sig && !usedUndergroundSigs.has(x.sig) && !isForbidden(x.t))
      .sort((a, b) => b.score - a.score);

    const coreCount = Math.min(rotatedOwn.length, Math.max(8, targetPerPlaylist - 8));
    for (const tr of rotatedOwn.slice(0, coreCount)) {
      if (picked.length >= coreCount) break;
      const sig = risingCanonicalSig(tr);
      if (!sig || localSigs.has(sig) || usedUndergroundSigs.has(sig)) continue;
      usedUndergroundSigs.add(sig);
      localSigs.add(sig);
      picked.push(tr);
    }

    const liveCap = Math.min(picked.length + 5, targetPerPlaylist);
    for (const m of liveMatches) {
      if (picked.length >= liveCap) break;
      if (usedUndergroundSigs.has(m.sig) || localSigs.has(m.sig) || isForbidden(m.t)) continue;
      usedUndergroundSigs.add(m.sig);
      localSigs.add(m.sig);
      picked.push(m.t);
    }

    const extraCap = Math.min(picked.length + 6, targetPerPlaylist);
    for (const m of extraMatches) {
      if (picked.length >= extraCap) break;
      if (usedUndergroundSigs.has(m.sig) || localSigs.has(m.sig) || isForbidden(m.t)) continue;
      usedUndergroundSigs.add(m.sig);
      localSigs.add(m.sig);
      picked.push(m.t);
    }

    for (const tr of rotatedOwn) {
      if (picked.length >= targetPerPlaylist) break;
      const sig = risingCanonicalSig(tr);
      if (!sig || localSigs.has(sig) || usedUndergroundSigs.has(sig)) continue;
      usedUndergroundSigs.add(sig);
      localSigs.add(sig);
      picked.push(tr);
    }

    if (picked.length < targetPerPlaylist) {
      const backfill = [...cleanLive, ...rotateArrayByOffset(extraPoolAll, ep * 11 + defIdx * 5), ...rotateArrayByOffset(seedPoolAll, ep * 13 + defIdx * 7)];
      for (const tr of backfill) {
        if (picked.length >= targetPerPlaylist) break;
        const sig = risingCanonicalSig(tr);
        if (!sig || localSigs.has(sig) || usedUndergroundSigs.has(sig) || isForbidden(tr)) continue;
        usedUndergroundSigs.add(sig);
        localSigs.add(sig);
        picked.push(tr);
      }
    }

    const sequenced = sequenceRisingTracks(picked, usedCovers, ep, def.id).slice(0, targetPerPlaylist);
    return {
      id: def.id,
      kind: "playlist",
      title: def.title,
      subtitle: def.subtitle,
      description: def.description,
      badgeLabel: "Deezer",
      providerMode: "deezer",
      curatedCollection: true,
      risingEpoch: ep,
      mood: def.mood,
      genres: def.genres,
      tasteTags: def.tasteTags,
      artist: def.subtitle,
      artwork: (sequenced[0] && sequenced[0].artwork) || VERIFIED_COVERS[(defIdx + 10) % VERIFIED_COVERS.length],
      source: "deezer",
      playlistId: "",
      query: def.query,
      tracks: sequenced,
    };
  });

  return taste ? sortRisingPlaylistsByTaste(playlists, taste) : playlists;
}

// ── 3. Curate 10 Country-Specific Combined (iTunes + Deezer) Playlists ──
function curateCountryRisingPlaylists(
  gl,
  liveItunesTracks = [],
  liveDeezerTracks = [],
  seenGlobalSigs = null,
  targetPerPlaylist = 20,
  taste = null,
  epoch = risingEpoch3d()
) {
  const ep = Math.abs(Math.trunc(Number(epoch) || 0));
  const cc = regionCode(gl);
  const defs = getCountryRisingDefs(cc);
  const bucketKey = regionalBucketForCountry(cc);
  const rawReg = REGIONAL_GEM_TRACKS[bucketKey] || REGIONAL_GEM_TRACKS.ANGLO_GLOBAL;
  const secondaryReg = REGIONAL_GEM_TRACKS.ANGLO_GLOBAL;

  const cleanItLive = (Array.isArray(liveItunesTracks) ? liveItunesTracks : [])
    .filter((t) => isCleanRisingTrack(t, cc))
    .map((t, i) => coerceProviderTrack(t, "apple", `cit:${cc}`, i));

  const cleanDzLive = (Array.isArray(liveDeezerTracks) ? liveDeezerTracks : [])
    .filter((t) => isCleanRisingTrack(t, cc))
    .map((t, i) => coerceProviderTrack(t, "deezer", `cdz:${cc}`, i));

  // Build balanced regional Apple + Deezer seed items (using regional + global gem pools, filtered for cc)
  const regSeedIt = [];
  const regSeedDz = [];
  const regSeen = new Set();

  const pushTuple = (tuple, idx, isPrimary) => {
    const sig = cleanTitleKey(tuple[0]) + "|" + primaryArtistKey(tuple[1]);
    if (!sig || regSeen.has(sig)) return;
    if (!isPrimary && isUnwantedIndianForCountry({ title: tuple[0], artist: tuple[1], album: tuple[3] }, cc)) return;
    regSeen.add(sig);
    // Alternate whether tuple seeds into Apple or Deezer bucket (rotates parity per 3-day epoch too)
    if ((idx + ep) % 2 === 0) {
      regSeedIt.push(makeSeedTrack(tuple, "apple", `cgem-it:${cc}`, idx, tuple[5] || "indie", idx + 4));
    } else {
      regSeedDz.push(makeSeedTrack(tuple, "deezer", `cgem-dz:${cc}`, idx, tuple[5] || "indie", idx + 7));
    }
  };

  rotateArrayByOffset(rawReg, (ep * 5) % Math.max(1, rawReg.length)).forEach((tuple, i) => pushTuple(tuple, i, true));
  rotateArrayByOffset(secondaryReg, (ep * 3) % Math.max(1, secondaryReg.length)).forEach((tuple, i) => pushTuple(tuple, rawReg.length + i, false));

  // Include both core defs and epoch extra pools in regional overflow so country playlists evolve every 3 days
  const overflowIt = [];
  const overflowDz = [];
  ITUNES_RISING_DEFS.forEach((d, dIdx) => {
    d.songs.forEach((tuple, sIdx) => {
      const tr = makeSeedTrack(tuple, "apple", `ovf-it:${cc}`, dIdx * 20 + sIdx, d.mood, dIdx + sIdx);
      if (isCleanRisingTrack(tr, cc) && !regSeen.has(risingCanonicalSig(tr))) {
        overflowIt.push(tr);
      }
    });
  });
  ITUNES_EPOCH_EXTRA_SONGS.forEach((tuple, idx) => {
    const tr = makeSeedTrack(tuple, "apple", `ovf-itex:${cc}`, idx, tuple[5] || "indie", idx + 2);
    if (isCleanRisingTrack(tr, cc) && !regSeen.has(risingCanonicalSig(tr))) {
      overflowIt.push(tr);
    }
  });
  DEEZER_UNDERGROUND_DEFS.forEach((d, dIdx) => {
    d.songs.forEach((tuple, sIdx) => {
      const tr = makeSeedTrack(tuple, "deezer", `ovf-dz:${cc}`, dIdx * 20 + sIdx, d.mood, dIdx + sIdx + 12);
      if (isCleanRisingTrack(tr, cc) && !regSeen.has(risingCanonicalSig(tr))) {
        overflowDz.push(tr);
      }
    });
  });
  DEEZER_EPOCH_EXTRA_SONGS.forEach((tuple, idx) => {
    const tr = makeSeedTrack(tuple, "deezer", `ovf-dzex:${cc}`, idx, tuple[5] || "indie", idx + 5);
    if (isCleanRisingTrack(tr, cc) && !regSeen.has(risingCanonicalSig(tr))) {
      overflowDz.push(tr);
    }
  });

  const allItCandidates = [...cleanItLive, ...regSeedIt, ...rotateArrayByOffset(overflowIt, (ep * 17) % Math.max(1, overflowIt.length))];
  const allDzCandidates = [...cleanDzLive, ...regSeedDz, ...rotateArrayByOffset(overflowDz, (ep * 19) % Math.max(1, overflowDz.length))];
  const usedAcrossCountry = new Set();
  const usedCovers = new Set();

  // Track preference ordering using epoch-seeded variance so each 3-day window shifts songs cleanly
  const pickNextForProvider = (candidates, def, plIdx, localSigs, preferFreshFromCountryOnly) => {
    const scored = [];
    for (let i = 0; i < candidates.length; i++) {
      const t = candidates[i];
      const sig = risingCanonicalSig(t);
      if (!sig || localSigs.has(sig)) continue;
      if (preferFreshFromCountryOnly && usedAcrossCountry.has(sig)) continue;
      let sc = scoreLiveTrackForDef(t, def);
      const isLiveOrRegional = String(t.id || "").includes(`:${cc}:`) || String(t.id || "").includes(`-${cc}:`);
      if (isLiveOrRegional) sc += 30;
      if (seenGlobalSigs && seenGlobalSigs.has(sig) && !isLiveOrRegional) sc -= 12;
      sc += (risingHash32(`${ep}:${cc}:${plIdx}:${sig}`) % 27);
      scored.push({ t, sig, sc });
    }
    scored.sort((a, b) => b.sc - a.sc);
    return scored[0] || null;
  };

  const playlists = defs.map((def, defIdx) => {
    const picked = [];
    const localSigs = new Set();
    const half = Math.ceil(targetPerPlaylist / 2);
    let itCount = 0;
    let dzCount = 0;

    // Interleave iTunes ("apple") and Deezer ("deezer") 50/50 for a true combined shelf
    for (let step = 0; step < targetPerPlaylist; step++) {
      const wantApple = step % 2 === 0 ? (itCount < half) : (dzCount >= targetPerPlaylist - half);
      const primaryPool = wantApple ? allItCandidates : allDzCandidates;
      const secondaryPool = wantApple ? allDzCandidates : allItCandidates;

      let chosen = pickNextForProvider(primaryPool, def, defIdx, localSigs, true);
      if (!chosen) chosen = pickNextForProvider(primaryPool, def, defIdx, localSigs, false);
      if (!chosen) chosen = pickNextForProvider(secondaryPool, def, defIdx, localSigs, false);
      if (!chosen) break;

      localSigs.add(chosen.sig);
      usedAcrossCountry.add(chosen.sig);
      const finalTrack = wantApple
        ? coerceProviderTrack(chosen.t, "apple", `cgem:${cc}:${defIdx}`, step)
        : coerceProviderTrack(chosen.t, "deezer", `cgem:${cc}:${defIdx}`, step);
      if (finalTrack.source === "apple") itCount++;
      else dzCount++;
      picked.push(finalTrack);
    }

    const sequenced = sequenceRisingTracks(picked, usedCovers, ep, def.id).slice(0, targetPerPlaylist);
    return {
      id: def.id,
      kind: "playlist",
      title: def.title,
      subtitle: def.subtitle,
      description: def.description,
      badgeLabel: `${cc} Mix`,
      providerMode: "apple_deezer",
      curatedCollection: true,
      risingEpoch: ep,
      country: cc,
      mood: def.mood,
      genres: def.genres,
      tasteTags: def.tasteTags,
      artist: def.subtitle,
      artwork: (sequenced[0] && sequenced[0].artwork) || VERIFIED_COVERS[(defIdx + 5) % VERIFIED_COVERS.length],
      source: "apple",
      playlistId: "",
      query: def.query,
      tracks: sequenced,
    };
  });

  return taste ? sortRisingPlaylistsByTaste(playlists, taste) : playlists;
}

function resolveRisingPlaylistById(id, gl = "US", liveItunesTracks = [], liveDeezerTracks = [], epoch = risingEpoch3d()) {
  const s = String(id || "");
  if (s.startsWith("hgem-")) {
    const { playlists } = curateIndependentItunesPlaylists(liveItunesTracks, 20, null, epoch);
    return playlists.find((p) => p.id === s) || playlists[0] || null;
  }
  if (s.startsWith("ugem-")) {
    const { usedSigs } = curateIndependentItunesPlaylists(liveItunesTracks, 20, null, epoch);
    const playlists = curateUndergroundDeezerPlaylists(liveDeezerTracks, usedSigs, 20, null, epoch);
    return playlists.find((p) => p.id === s) || playlists[0] || null;
  }
  if (s.startsWith("cgem:")) {
    const parts = s.split(":");
    const cc = regionCode(parts[1] || gl);
    const playlists = curateCountryRisingPlaylists(cc, liveItunesTracks, liveDeezerTracks, null, 20, null, epoch);
    return playlists.find((p) => p.id === s) || playlists[0] || null;
  }
  return null;
}

  const api = {
    THREE_DAY_MS,
    risingEpoch3d,
    getRisingLiveQueriesForEpoch,
    risingCanonicalSig,
    sortRisingPlaylistsByTaste,
    curateIndependentItunesPlaylists,
    curateUndergroundDeezerPlaylists,
    curateCountryRisingPlaylists,
    resolveRisingPlaylistById,
  };
  root.MuchiRisingCatalog = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
