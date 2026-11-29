# Prompt for Gemini 4 Hydrogen
## Fix only Muchi's two Web features

Use the current workspace project. Do not rewrite the project or copy the entire GitHub renderer.

The only requested features are:

1. Web switching from the current song to the next song.
2. Web phone-speaker DSP.

The original GitHub repository implementation is the desired baseline:

`https://github.com/Kaibshshdheueejw/Muchi`

Observed repository baseline: `main`, commit `3b5f877d7aff647a268e9b20dc193f989728c661`, package version 1.10.2.

## Web phone DSP: restore exactly

In the Web renderer's `hookSound()` `phone` branch, use the repository branch exactly. Do not redesign it and do not change native files.

Effective values:

- Bass lowshelf: 92 Hz, +11.2 dB
- Sub: 64 Hz, +6.2 dB
- Body: 118 Hz, +4.8 dB
- Scoop: 420 Hz, -2.8 dB
- Presence: 2850 Hz, +3.2 dB
- Air: 9200 Hz, +3.4 dB
- Harmonic band-pass: 68 Hz
- Harmonic high-pass: 88 Hz
- Harmonic low-pass: 340 Hz
- Waveshaper final curve: `Math.tanh(4.2 * x) * 0.65 + x * Math.abs(x) * 0.35`
- Waveshaper oversample: 2x
- Wet gain: 0.92; retain the repository's earlier `0.72` assignment followed by the effective `0.92` assignment
- Punch compressor: threshold -18 dB, knee 14, ratio 4.0, attack 0.005, release 0.14
- Limiter: threshold -0.6 dB, knee 1.5, ratio 20, attack 0.002, release 0.08
- Output gain: 1.60

Keep `if (IS_NATIVE) return;`. Do not copy this Web graph into native Android/iOS playback paths. Do not "improve" these values back to the workspace headroom profile; these higher-gain values are intentional because the repository is the requested baseline.

The restored repository phone branch has SHA-256 `024d53cba1a2e745df2bbe14e689a7508c95d383411ea31ceea73fbdbee8dbbf`.

## Web next-song switching: restore the repository flow exactly

Use the repository flow through `warmTrack()`, `getWarmStream()`, `resolveYouTubePlay()`, `playCurrent()`, and the existing `playAudioWeb()` sink.

The desired Web behavior is:

- Metadata-only rows resolve through `resolveYouTubePlay()`.
- `warmTrack()` uses the existing `getWarmStream()` path after metadata/video resolution.
- The next item is warmed through the repository's normal post-play path.
- A resolved YouTube row uses the existing `playYouTube(t, reset)` route on Web.
- Web candidate selection follows the repository order: artist-matching rows first, then non-remix rows, then the raw result list. Do not use the later workspace title/artist preference on Web.
- Existing `playGen`, `audioPlaySeq`, fallback, preview filtering, and proxy retry behavior stay intact.

Do not add or restore these experimental Web-only additions:

- `resolveWebDirectStream()`
- `webHasUsableStream`
- `webDirectStream`
- `webDirectWarm`
- `prefetchWeb()` or a `Range: bytes=0-131071` prefetch
- immediate `warmTrack(upcoming)` at the click/skip handoff
- an extra Web `index + 2` warm
- Web direct-stream/metadata `Promise.any()` racing

Do not change native queue ownership, native preload sequencing, Android/iOS audio services, or the backend API.

## Scope rules

- Web-only source edits in `public/app.js` are allowed.
- Do not modify native renderer copies, Android Java, iOS Swift, Worker/backend, or unrelated UI.
- Do not alter unrelated DSP modes; this request is for the Web `phone` mode only.
- Do not fix this by changing tests to hide a runtime failure. Update targeted assertions only if they still describe the superseded implementation.
- Do not infer that the old WebAudio graph text inside a native renderer is active native DSP; native execution exits at `if (IS_NATIVE) return;`.

## Required verification

Run:

```bash
node --check public/app.js
npm test
node test/native-background-e2e.mjs
npm run native:check
npm run check:release
npm run desktop:check
```

Confirm that:

- Web phone DSP contains the repository values above.
- Web playback has no direct-stream race/prefetch symbols listed above.
- Native renderer/service/plugin files are unchanged.
- Selecting the next Web song does not double-start, stay on the old song, or leave stale audio playing.
- The live preview is open and available for manual testing.
