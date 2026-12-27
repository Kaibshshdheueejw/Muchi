import overrides from "./artist-verification-overrides.json" with { type: "json" };

export const ARTIST_VERIFICATION_CONFIG = {
  label: "Muchi Verified",
  deezerMinFans: 10000,
  deezerMinAlbums: 1,
  deezerRequireRadio: true,
  wikidataMinPlatformIds: 2,
  verifiedTtlMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  unverifiedTtlMs: 24 * 60 * 60 * 1000, // 24 hours
  timeoutMs: 3500,
  userAgent: "MuchiMusic/1.10.5 (https://muchi.app; keyless-artist-verification)",
  platformProperties: [
    { id: "P1902", key: "spotify", label: "Spotify" },
    { id: "P2397", key: "youtube", label: "YouTube" },
    { id: "P2722", key: "deezer", label: "Deezer" },
    { id: "P2671", key: "google_kg", label: "Google KG" },
  ],
};

const MUSIC_INSTANCE_IDS = new Set([
  "Q215380",  // musical group
  "Q2088357", // musical ensemble
  "Q5741069", // rock band
  "Q9212979", // music duo
  "Q105756498", // musical collective
  "Q1616075", // band (broad)
]);

const MUSIC_OCCUPATION_IDS = new Set([
  "Q177220",  // singer
  "Q639669",  // musician
  "Q753110",  // songwriter
  "Q36834",   // composer
  "Q2252262", // rapper
  "Q183945",  // record producer
  "Q130857",  // disc jockey
  "Q488205",  // singer-songwriter
  "Q2865819", // music artist / opera singer
  "Q4964182", // rapper/performer fallback (rare)
  "Q158852",  // conductor
  "Q855091",  // guitarist
  "Q386854",  // drummer
  "Q486748",  // pianist
]);

const REJECT_INSTANCE_IDS = new Set([
  "Q7366",    // song
  "Q134556",  // single
  "Q482994",  // album
  "Q169930",  // EP
  "Q11424",   // film
  "Q4830453", // business
  "Q783794",  // company
  "Q5398426", // TV series
  "Q7725634", // literary work
  "Q7397",    // software
  "Q43229",   // organization
]);

const PROTECTED_SINGLE_NAMES = [
  "tyler, the creator",
  "earth, wind & fire",
  "crosby, stills, nash & young",
  "crosby, stills & nash",
  "peter, paul and mary",
  "florence + the machine",
  "daryl hall & john oates",
  "hall & oates",
  "simon & garfunkel",
  "tears for fears",
  "brooks & dunn",
  "mumford & sons",
  "tegan and sara",
  "hootie & the blowfish",
  "bob marley & the wailers",
  "bob marley and the wailers",
  "tom petty and the heartbreakers",
  "nick cave & the bad seeds",
  "bruce springsteen & the e street band",
  "huey lewis & the news",
  "sly & the family stone",
  "kool & the gang",
  "kc & the sunshine band",
  "iron & wine",
  "angus & julia stone",
  "she & him",
  "above & beyond",
  "chase & status",
  "camo & krooked",
  "macklemore & ryan lewis",
  "sonny & cher",
  "ike & tina turner",
  "captain & tennille",
  "ashford & simpson",
  "dan + shay",
  "chloe x halle",
  "ac/dc",
  "echo & the bunnymen",
  "echo and the bunnymen",
  "mike + the mechanics",
  "fitz and the tantrums",
  "portugal. the man",
  "twenty one pilots",
];

const NON_MUSIC_DESC_RE = /\b(song|single|album|ep|film|movie|television|tv series|video game|company|corporation|brand|software|app|book|novel|politician|footballer|athlete|actor only|municipality|city|village|river|disambiguation|wikimedia)\b/i;
const MUSIC_DESC_RE = /\b(singer|rapper|musician|music artist|recording artist|band|musical group|musical duo|musical trio|musical ensemble|rock group|pop group|hip[- ]?hop group|k-pop|composer|songwriter|singer-songwriter|record producer|music producer|dj|disc jockey|vocalist|instrumentalist|boy band|girl group)\b/i;
const MULTI_ARTIST_DELIM_RE = /\s*(?:,|;|&|\+|\b(?:feat\.?|ft\.?|featuring|with)\b)\s*|\s+(?:x|×)\s+/i;
const NOISE_ARTIST_RE = /^(?:various artists?|unknown artist|official audio|official video|topic|youtube|live radio|artist)$/i;
const NON_WIKIPEDIA_SITELINK_RE = /^(?:commons|wikidata|species|meta|mediawiki|incubator|outreach|foundation|sources|wikivoyage|wiktionary|wikiquote|wikibooks|wikisource|wikinews|wikiversity)wiki$/i;

const memCache = new Map();
const MEM_CACHE_MAX = 500;

export function normalizeArtistVerificationKey(raw) {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\$/g, "s")
    .replace(/p!nk/g, "pink")
    .replace(/\s*[|–—-]\s*topic$/i, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isSingleArtistCandidate(rawName) {
  const clean = String(rawName || "").replace(/\s*[|–—-]\s*topic$/i, "").trim();
  if (!clean || clean.length < 2) return false;
  if (NOISE_ARTIST_RE.test(clean)) return false;
  const lower = clean.toLowerCase().replace(/\s+/g, " ");
  if (PROTECTED_SINGLE_NAMES.includes(lower)) return true;
  if (MULTI_ARTIST_DELIM_RE.test(clean)) return false;
  return true;
}

function getOverrideSets(customOverrides) {
  const src = customOverrides && typeof customOverrides === "object" ? customOverrides : overrides;
  const verifiedSet = new Set(
    (Array.isArray(src && src.verified) ? src.verified : [])
      .map(normalizeArtistVerificationKey)
      .filter(Boolean)
  );
  const blockedSet = new Set(
    (Array.isArray(src && src.blocked) ? src.blocked : [])
      .map(normalizeArtistVerificationKey)
      .filter(Boolean)
  );
  return { verifiedSet, blockedSet };
}

function buildResult({ verified, reason, signals = [], source = "none", checkedAt = new Date().toISOString() }) {
  return {
    verified: Boolean(verified),
    label: ARTIST_VERIFICATION_CONFIG.label,
    reason: String(reason || ""),
    signals: Array.isArray(signals) ? signals : [],
    source,
    checkedAt,
  };
}

function claimIds(entity, prop) {
  const list = (entity && entity.claims && entity.claims[prop]) || [];
  const out = [];
  for (const st of list) {
    const id = st && st.mainsnak && st.mainsnak.datavalue && st.mainsnak.datavalue.value && st.mainsnak.datavalue.value.id;
    if (id) out.push(String(id));
  }
  return out;
}

function hasClaimValue(entity, prop) {
  const list = (entity && entity.claims && entity.claims[prop]) || [];
  return list.some((st) => {
    const val = st && st.mainsnak && st.mainsnak.datavalue && st.mainsnak.datavalue.value;
    return val !== undefined && val !== null && String(val).trim() !== "";
  });
}

function getEntityLabels(entity) {
  const out = [];
  const enLabel = entity && entity.labels && entity.labels.en && entity.labels.en.value;
  if (enLabel) out.push(String(enLabel));
  const enAliases = entity && entity.aliases && Array.isArray(entity.aliases.en) ? entity.aliases.en : [];
  for (const a of enAliases) {
    if (a && a.value) out.push(String(a.value));
  }
  return out;
}

function isMusicEntity(entity) {
  const desc = String((entity && entity.descriptions && entity.descriptions.en && entity.descriptions.en.value) || "");
  const p31 = claimIds(entity, "P31");
  const p106 = claimIds(entity, "P106");
  if (p31.some((id) => REJECT_INSTANCE_IDS.has(id))) return false;
  if (NON_MUSIC_DESC_RE.test(desc) && !MUSIC_DESC_RE.test(desc)) return false;
  const isMusicGroup = p31.some((id) => MUSIC_INSTANCE_IDS.has(id));
  const hasMusicOccupation = p106.some((id) => MUSIC_OCCUPATION_IDS.has(id));
  if (isMusicGroup || hasMusicOccupation) return true;
  if (MUSIC_DESC_RE.test(desc)) return true;
  return false;
}

function hasWikipediaSitelink(entity) {
  const sitelinks = (entity && entity.sitelinks) || {};
  const keys = Object.keys(sitelinks);
  if (sitelinks.enwiki && sitelinks.enwiki.title) return true;
  return keys.some((k) => k.endsWith("wiki") && !NON_WIKIPEDIA_SITELINK_RE.test(k));
}

function evaluateWikidataEntities(entities, targetKey, deezerArtistId, config = ARTIST_VERIFICATION_CONFIG) {
  if (!entities || typeof entities !== "object") return null;
  const wantDzId = deezerArtistId ? String(deezerArtistId).replace(/[^\d]/g, "") : "";

  for (const entity of Object.values(entities)) {
    if (!entity || entity.missing !== undefined) continue;
    if (!isMusicEntity(entity)) continue;

    const labels = getEntityLabels(entity);
    const exactNameMatch = labels.some((l) => normalizeArtistVerificationKey(l) === targetKey);
    const dzClaims = ((entity.claims && entity.claims.P2722) || [])
      .map((st) => String((st && st.mainsnak && st.mainsnak.datavalue && st.mainsnak.datavalue.value) || "").trim())
      .filter(Boolean);
    const exactDzIdMatch = Boolean(wantDzId && dzClaims.includes(wantDzId));
    if (!exactNameMatch && !exactDzIdMatch) continue;

    const linkedPlatforms = [];
    for (const p of config.platformProperties) {
      if (hasClaimValue(entity, p.id)) linkedPlatforms.push(p);
    }
    const hasWiki = hasWikipediaSitelink(entity);

    if (hasWiki || linkedPlatforms.length >= config.wikidataMinPlatformIds) {
      const signals = [];
      if (hasWiki) signals.push("Wikipedia");
      for (const p of linkedPlatforms) signals.push(p.label);
      const reason = linkedPlatforms.length >= 2
        ? `Matched across ${linkedPlatforms.map((p) => p.label).join(", ")} links`
        : hasWiki
          ? (linkedPlatforms.length
              ? `Matched via Wikipedia & ${linkedPlatforms.map((p) => p.label).join(", ")}`
              : "Matched via Wikipedia music artist record")
          : "Verified music artist record";
      return buildResult({ verified: true, reason, signals, source: "wikidata" });
    }
  }
  return null;
}

export function evaluateDeezerTraction(dzArtist, targetKey, config = ARTIST_VERIFICATION_CONFIG) {
  if (!dzArtist || typeof dzArtist !== "object") return null;
  const candKey = normalizeArtistVerificationKey(dzArtist.name || "");
  if (!candKey || candKey !== targetKey) return null;
  const fans = Number(dzArtist.nb_fan);
  const albums = Number(dzArtist.nb_album);
  const radio = dzArtist.radio;
  if (!Number.isFinite(fans) || !Number.isFinite(albums) || typeof radio !== "boolean") return null;
  if (
    fans >= config.deezerMinFans &&
    albums >= config.deezerMinAlbums &&
    (!config.deezerRequireRadio || radio === true)
  ) {
    return buildResult({
      verified: true,
      reason: "Rising artist traction on Deezer",
      signals: ["Deezer traction"],
      source: "deezer",
    });
  }
  return null;
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs, userAgent) {
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
  try {
    const res = await fetchImpl(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": userAgent,
      },
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getEdgeCache(cacheKey) {
  const mem = memCache.get(cacheKey);
  if (mem && Date.now() < mem.expiresAt) return mem.value;
  try {
    if (typeof caches !== "undefined" && caches.default) {
      const hit = await caches.default.match(new Request(`https://muchi-verify.internal/${encodeURIComponent(cacheKey)}`));
      if (hit && hit.ok) {
        const parsed = await hit.json();
        if (parsed && typeof parsed.verified === "boolean") {
          return parsed;
        }
      }
    }
  } catch {}
  return null;
}

async function setEdgeCache(cacheKey, value, ttlMs) {
  memCache.set(cacheKey, { value, expiresAt: Date.now() + ttlMs });
  if (memCache.size > MEM_CACHE_MAX) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
  try {
    if (typeof caches !== "undefined" && caches.default) {
      const maxAgeSec = Math.max(60, Math.floor(ttlMs / 1000));
      const resp = new Response(JSON.stringify(value), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${maxAgeSec}`,
        },
      });
      await caches.default.put(new Request(`https://muchi-verify.internal/${encodeURIComponent(cacheKey)}`), resp);
    }
  } catch {}
}

export async function verifyArtist(name, opts = {}) {
  const config = opts.config || ARTIST_VERIFICATION_CONFIG;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const useCache = opts.useCache !== false;
  const rawName = String(name || "").trim();
  const targetKey = normalizeArtistVerificationKey(rawName);

  // Fail closed on empty, noise ("Various Artists"), or unsplit multi-artist strings
  if (!targetKey || !isSingleArtistCandidate(rawName)) {
    return buildResult({ verified: false, reason: "Not eligible for automatic verification", source: "rejected" });
  }

  // Manual override list takes precedence
  const { verifiedSet, blockedSet } = getOverrideSets(opts.overrides);
  if (blockedSet.has(targetKey)) {
    return buildResult({ verified: false, reason: "Verification disabled by override", source: "override" });
  }
  if (verifiedSet.has(targetKey)) {
    return buildResult({ verified: true, reason: "Verified by Muchi allow-list", signals: ["Override"], source: "override" });
  }

  const cacheKey = `artist-verify:v1:${targetKey}`;
  const dzArtist = opts.deezerArtist || null;
  const dzIdHint = String((dzArtist && dzArtist.id) || opts.deezerArtistId || "").replace(/[^\d]/g, "");

  // Rule B (fast path if Deezer stats are already present — runs before reading unverified cache)
  const dzDirectResult = evaluateDeezerTraction(dzArtist, targetKey, config);
  if (dzDirectResult) {
    if (useCache) await setEdgeCache(cacheKey, dzDirectResult, config.verifiedTtlMs);
    return dzDirectResult;
  }

  if (useCache) {
    const cachedHit = await getEdgeCache(cacheKey);
    if (cachedHit) return cachedHit;
  }

  if (typeof fetchImpl !== "function") {
    return buildResult({ verified: false, reason: "Verification unavailable", source: "none" });
  }

  // Rule A: Wikidata Action API (wbsearchentities + wbgetentities, NO SPARQL)
  let wdResult = null;
  try {
    const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(rawName.slice(0, 80))}&language=en&format=json&limit=5`;
    const searchJson = await fetchJsonWithTimeout(searchUrl, fetchImpl, config.timeoutMs, config.userAgent);
    const hits = Array.isArray(searchJson && searchJson.search) ? searchJson.search : [];
    const candidateIds = [];
    for (const h of hits) {
      if (!h || !h.id) continue;
      const desc = String(h.description || "");
      if (NON_MUSIC_DESC_RE.test(desc) && !MUSIC_DESC_RE.test(desc)) continue;
      const lblKey = normalizeArtistVerificationKey(h.label || "");
      const matchAlias = Array.isArray(h.aliases) && h.aliases.some((a) => normalizeArtistVerificationKey(a) === targetKey);
      if (lblKey === targetKey || matchAlias || MUSIC_DESC_RE.test(desc)) {
        candidateIds.push(String(h.id));
      }
      if (candidateIds.length >= 5) break;
    }
    if (candidateIds.length > 0) {
      const entityUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(candidateIds.join("|"))}&props=claims|sitelinks|labels|descriptions|aliases&languages=en&format=json`;
      const entityJson = await fetchJsonWithTimeout(entityUrl, fetchImpl, config.timeoutMs, config.userAgent);
      wdResult = evaluateWikidataEntities(entityJson && entityJson.entities, targetKey, dzIdHint, config);
    }
  } catch {}

  if (wdResult && wdResult.verified) {
    if (useCache) await setEdgeCache(cacheKey, wdResult, config.verifiedTtlMs);
    return wdResult;
  }

  // Rule B fallback: if we have a Deezer artist ID but lacked nb_album/radio, fetch /artist/{id} once
  if (dzIdHint && (!dzArtist || typeof dzArtist.nb_album !== "number" || typeof dzArtist.radio !== "boolean")) {
    try {
      const dzFull = await fetchJsonWithTimeout(
        `https://api.deezer.com/artist/${encodeURIComponent(dzIdHint)}`,
        fetchImpl,
        config.timeoutMs,
        config.userAgent
      );
      if (dzFull && dzFull.id) {
        const dzFallbackResult = evaluateDeezerTraction(dzFull, targetKey, config);
        if (dzFallbackResult) {
          if (useCache) await setEdgeCache(cacheKey, dzFallbackResult, config.verifiedTtlMs);
          return dzFallbackResult;
        }
      }
    } catch {}
  }

  const unverified = buildResult({ verified: false, reason: "Not yet verified across public music records", source: "none" });
  if (useCache) await setEdgeCache(cacheKey, unverified, config.unverifiedTtlMs);
  return unverified;
}
