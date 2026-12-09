import test from "node:test";
import assert from "node:assert/strict";
import {
  THREE_DAY_MS,
  risingEpoch3d,
  getRisingLiveQueriesForEpoch,
  curateIndependentItunesPlaylists,
  curateUndergroundDeezerPlaylists,
  curateCountryRisingPlaylists,
  resolveRisingPlaylistById,
  sortRisingPlaylistsByTaste,
  risingCanonicalSig,
} from "../src/rising-playlists.js";
import { previewHome, previewShelf } from "../src/preview-seed.js";

test("Shelf 1: curates 10 iTunes-only Hidden Gems playlists with 20 tracks each and zero duplicates", () => {
  const { playlists, usedSigs } = curateIndependentItunesPlaylists([], 20);
  assert.equal(playlists.length, 10);
  const plIds = new Set();
  const plTitles = new Set();
  const trackSigs = new Set();

  for (const pl of playlists) {
    assert.ok(pl.id.startsWith("hgem-"), `Expected hgem-* id, got ${pl.id}`);
    assert.equal(pl.providerMode, "apple");
    assert.equal(pl.curatedCollection, true);
    assert.equal(pl.tracks.length, 20, `${pl.id} should have 20 tracks`);
    assert.equal(plIds.has(pl.id), false, `Duplicate playlist id ${pl.id}`);
    assert.equal(plTitles.has(pl.title), false, `Duplicate playlist title ${pl.title}`);
    plIds.add(pl.id);
    plTitles.add(pl.title);

    for (const tr of pl.tracks) {
      assert.equal(tr.source, "apple", `Expected iTunes/apple source in ${pl.id}, got ${tr.source}`);
      assert.match(String(tr.artwork || ""), /^https?:\/\//i, `Expected https artwork for ${tr.title}`);
      const sig = risingCanonicalSig(tr);
      assert.ok(sig, `Missing canonical signature for ${tr.title}`);
      assert.equal(trackSigs.has(sig), false, `Duplicate song across Shelf 1: ${sig}`);
      trackSigs.add(sig);
    }
  }
  assert.equal(usedSigs.size, 200);
});

test("Shelf 2: curates 10 Deezer-only Underground Radar playlists with strictly 0 overlap with Shelf 1", () => {
  const { playlists: itPls, usedSigs } = curateIndependentItunesPlaylists([], 20);
  // Deliberately inject Shelf 1 tracks & remix/variant titles into live Deezer pool to test anti-overlap guard
  const hostileLiveDeezer = [
    {
      id: "dz-leak-1",
      source: "deezer",
      title: `${itPls[0].tracks[0].title} (Acoustic Version)`,
      artist: `${itPls[0].tracks[0].artist} feat. Guest`,
      duration: 210,
      artwork: "https://cdn-images.dzcdn.net/images/cover/37a20b62f754b7ff5a9a29a8f2fe9d27/500x500-000000-80-0-0.jpg",
      genre: "indie",
    },
    {
      id: "dz-leak-2",
      source: "deezer",
      title: itPls[1].tracks[2].title,
      artist: itPls[1].tracks[2].artist,
      duration: 198,
      artwork: "https://cdn-images.dzcdn.net/images/cover/6dfa4ea965a74b93870a85daa74b7ca3/500x500-000000-80-0-0.jpg",
      genre: "indie",
    },
    {
      id: "dz-valid-live",
      source: "deezer",
      title: "Midnight Static Club",
      artist: "Velvet Arcade",
      duration: 204,
      artwork: "https://cdn-images.dzcdn.net/images/cover/1c318762a31c79bd28e9f7951bdab5b4/500x500-000000-80-0-0.jpg",
      genre: "electronic",
    },
  ];

  const dzPls = curateUndergroundDeezerPlaylists(hostileLiveDeezer, usedSigs, 20);
  assert.equal(dzPls.length, 10);
  const dzSigs = new Set();

  for (const pl of dzPls) {
    assert.ok(pl.id.startsWith("ugem-"), `Expected ugem-* id, got ${pl.id}`);
    assert.equal(pl.providerMode, "deezer");
    assert.equal(pl.curatedCollection, true);
    assert.equal(pl.tracks.length, 20, `${pl.id} should have 20 tracks`);
    for (const tr of pl.tracks) {
      assert.equal(tr.source, "deezer", `Expected deezer source in ${pl.id}, got ${tr.source}`);
      const sig = risingCanonicalSig(tr);
      assert.equal(usedSigs.has(sig), false, `Overlap detected between Shelf 1 and Shelf 2: ${sig}`);
      assert.equal(dzSigs.has(sig), false, `Duplicate song within Shelf 2: ${sig}`);
      dzSigs.add(sig);
    }
  }
});

test("Shelf 3: curates 10 country-tailored playlists combining both iTunes and Deezer per country", () => {
  const { usedSigs } = curateIndependentItunesPlaylists([], 20);
  for (const cc of ["IN", "US", "JP", "KR", "NG", "GB", "BR", "DE"]) {
    const pls = curateCountryRisingPlaylists(cc, [], [], usedSigs, 20);
    assert.equal(pls.length, 10, `${cc}: expected 10 playlists`);
    for (const pl of pls) {
      assert.ok(pl.id.startsWith(`cgem:${cc}:`), `${cc}: expected cgem:${cc}: id, got ${pl.id}`);
      assert.equal(pl.country, cc);
      assert.equal(pl.providerMode, "apple_deezer");
      assert.equal(pl.tracks.length, 20, `${cc} ${pl.id} should have 20 tracks`);
      const appleCount = pl.tracks.filter((t) => t.source === "apple").length;
      const deezerCount = pl.tracks.filter((t) => t.source === "deezer").length;
      assert.ok(appleCount >= 8 && deezerCount >= 8, `${cc} ${pl.id} must combine iTunes (${appleCount}) + Deezer (${deezerCount})`);
      if (cc === "US" || cc === "JP" || cc === "GB") {
        for (const t of pl.tracks) {
          assert.equal(/\b(bollywood|hindi|arijit\s+singh|punjabi|diljit)\b/i.test(`${t.title} ${t.artist}`), false, `${cc} leaked regional Indian track ${t.title}`);
        }
      }
    }
  }
});

test("Taste adaptation: sortRisingPlaylistsByTaste dynamically surfaces matching mood and artist playlists", () => {
  const { playlists } = curateIndependentItunesPlaylists([], 20);
  const hiphopOrder = sortRisingPlaylistsByTaste(playlists, { genres: [["hiphop", 5]], artists: [] });
  assert.ok(
    hiphopOrder.slice(0, 2).some((p) => (p.genres || []).includes("hiphop") || p.mood === "hiphop"),
    "Hip-hop listener should see hip-hop rising playlist surface to front"
  );
  const synthOrder = sortRisingPlaylistsByTaste(playlists, { genres: [["electronic", 5], ["synthwave", 3]], artists: [] });
  assert.ok(
    synthOrder.slice(0, 2).some((p) => p.id === "hgem-05" || (p.genres || []).includes("electronic")),
    "Electronic listener should see Midnight Synth & Electronic surface to front"
  );
});

test("resolveRisingPlaylistById and previewHome/previewShelf maintain shapes and zero Shelf1/Shelf2 overlap", () => {
  const r1 = resolveRisingPlaylistById("hgem-01", "US");
  const r2 = resolveRisingPlaylistById("ugem-01", "US");
  const r3 = resolveRisingPlaylistById("cgem:JP:2", "JP");
  assert.ok(r1 && r1.tracks.length === 20 && r1.tracks.every((t) => t.source === "apple"));
  assert.ok(r2 && r2.tracks.length === 20 && r2.tracks.every((t) => t.source === "deezer"));
  assert.ok(r3 && r3.tracks.length === 20 && r3.country === "JP");

  const home = previewHome("IN");
  assert.equal(home.independentPlaylists.length, 10);
  assert.equal(home.undergroundPlaylists.length, 10);
  assert.equal(home.countryRisingPlaylists.length, 10);
  assert.ok("audius" in home && "underground" in home && "radio" in home);

  const s1 = new Set(home.independentPlaylists.flatMap((p) => p.tracks.map(risingCanonicalSig)));
  for (const p of home.undergroundPlaylists) {
    for (const tr of p.tracks) {
      assert.equal(s1.has(risingCanonicalSig(tr)), false);
    }
  }

  const sh1 = previewShelf("hgem-01", "", "US");
  const sh2 = previewShelf("ugem-01", "", "US");
  const sh3 = previewShelf("cgem:JP:0", "", "JP");
  assert.equal(sh1.tracks.length, 20);
  assert.equal(sh2.tracks.length, 20);
  assert.equal(sh3.tracks.length, 20);
});

test("3-day epoch rollover rotates songs across all 3 shelves while keeping 0 Shelf1/Shelf2 overlap", () => {
  assert.equal(THREE_DAY_MS, 3 * 86400000);
  const t0 = 6807 * THREE_DAY_MS;
  const ep0 = risingEpoch3d(t0);
  const epSame = risingEpoch3d(t0 + (2 * 86400000));
  const epNext = risingEpoch3d(t0 + THREE_DAY_MS);
  assert.equal(epSame, ep0, "Epoch must stay identical within a 3-day window");
  assert.equal(epNext, ep0 + 1, "Epoch must advance by 1 after 3 days");

  const q0 = getRisingLiveQueriesForEpoch(ep0, "US");
  const q1 = getRisingLiveQueriesForEpoch(epNext, "US");
  assert.notEqual(q0.itunes[0], q1.itunes[0], "iTunes live search query should rotate on new 3-day epoch");
  assert.notEqual(q0.deezer[0], q1.deezer[0], "Deezer live search query should rotate on new 3-day epoch");

  const cur0 = curateIndependentItunesPlaylists([], 20, null, ep0);
  const cur1 = curateIndependentItunesPlaylists([], 20, null, epNext);
  assert.equal(cur0.usedSigs.size, 200);
  assert.equal(cur1.usedSigs.size, 200);

  const dz0 = curateUndergroundDeezerPlaylists([], cur0.usedSigs, 20, null, ep0);
  const dz1 = curateUndergroundDeezerPlaylists([], cur1.usedSigs, 20, null, epNext);
  const cr0 = curateCountryRisingPlaylists("US", [], [], cur0.usedSigs, 20, null, ep0);
  const cr1 = curateCountryRisingPlaylists("US", [], [], cur1.usedSigs, 20, null, epNext);

  let s1NewSongs = 0;
  for (const sig of cur1.usedSigs) {
    if (!cur0.usedSigs.has(sig)) s1NewSongs++;
  }
  assert.ok(s1NewSongs >= 30, `Expected significant Shelf 1 song rotation on new epoch, got ${s1NewSongs}`);

  const dzSigs0 = new Set(dz0.flatMap((p) => p.tracks.map(risingCanonicalSig)));
  const dzSigs1 = new Set(dz1.flatMap((p) => p.tracks.map(risingCanonicalSig)));
  let s2NewSongs = 0;
  for (const sig of dzSigs1) {
    assert.equal(cur1.usedSigs.has(sig), false, `Epoch ${epNext} leaked Shelf 1 track into Shelf 2`);
    if (!dzSigs0.has(sig)) s2NewSongs++;
  }
  assert.ok(s2NewSongs >= 30, `Expected significant Shelf 2 song rotation on new epoch, got ${s2NewSongs}`);

  const crSigs0 = new Set(cr0.flatMap((p) => p.tracks.map(risingCanonicalSig)));
  const crSigs1 = new Set(cr1.flatMap((p) => p.tracks.map(risingCanonicalSig)));
  let s3NewSongs = 0;
  for (const sig of crSigs1) {
    if (!crSigs0.has(sig)) s3NewSongs++;
  }
  assert.ok(s3NewSongs >= 30, `Expected significant Shelf 3 song rotation on new epoch, got ${s3NewSongs}`);
});

test("Client UMD bundle public/rising-catalog.js stays in full parity with src/rising-playlists.js", async () => {
  const { readFileSync } = await import("node:fs");
  const { join, dirname, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { runInNewContext } = await import("node:vm");
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const srcCode = readFileSync(join(rootDir, "public/rising-catalog.js"), "utf8");
  const vmRoot = { window: {} };
  vmRoot.globalThis = vmRoot;
  vmRoot.self = vmRoot;
  runInNewContext(srcCode, vmRoot);
  const clientCat = vmRoot.MuchiRisingCatalog;
  assert.ok(clientCat && typeof clientCat.curateIndependentItunesPlaylists === "function");
  assert.equal(clientCat.THREE_DAY_MS, THREE_DAY_MS);
  assert.equal(clientCat.risingEpoch3d(1764460800000), risingEpoch3d(1764460800000));

  const srv1 = curateIndependentItunesPlaylists([], 20, null, 6900);
  const cli1 = clientCat.curateIndependentItunesPlaylists([], 20, null, 6900);
  assert.equal(cli1.playlists.length, 10);
  assert.equal(JSON.stringify(cli1.playlists.map((p) => p.id)), JSON.stringify(srv1.playlists.map((p) => p.id)));
  assert.equal(JSON.stringify(cli1.playlists.map((p) => p.title)), JSON.stringify(srv1.playlists.map((p) => p.title)));
  assert.equal(
    JSON.stringify(cli1.playlists[0].tracks.map(clientCat.risingCanonicalSig)),
    JSON.stringify(srv1.playlists[0].tracks.map(risingCanonicalSig)),
    "Client and server playlist tracks must stay identical per 3-day epoch"
  );

  const cli2 = clientCat.curateUndergroundDeezerPlaylists([], cli1.usedSigs, 20, null, 6900);
  assert.equal(cli2.length, 10);
  for (const pl of cli2) {
    assert.equal(pl.tracks.length, 20);
    for (const tr of pl.tracks) {
      assert.equal(tr.source, "deezer");
      assert.equal(cli1.usedSigs.has(clientCat.risingCanonicalSig(tr)), false);
    }
  }

  const cli3 = clientCat.curateCountryRisingPlaylists("US", [], [], cli1.usedSigs, 20, null, 6900);
  assert.equal(cli3.length, 10);
  assert.equal(cli3[0].country, "US");
  const resolved = clientCat.resolveRisingPlaylistById("hgem-03", "US", 6900);
  assert.ok(resolved && resolved.tracks.length === 20);
});

