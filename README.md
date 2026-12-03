# Adless

A podcast player that finds the ads in each episode and skips them as you listen.

## How ad skipping works

1. **Pin the audio.** Most podcast ads are dynamically inserted, so each download of an episode can carry different ads at different offsets. The server downloads the episode once, and the player streams that same file. Ad timestamps only match the bytes they came from.
2. **Transcribe, locally and free.** NVIDIA's Parakeet TDT 0.6B v2 runs on your own CPU through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). It handles about 14× realtime on 4 cores, so a 1-hour episode takes about 4 minutes. The audio is cut into windows of 30 s or less at the quietest moment, and words are timed individually. Transcription falls back to whisper.cpp (also free) and then to the OpenAI API, the only paid option. Before upload to OpenAI, audio is sped up 1.5×, which cuts that bill by a third.
3. **Detect speaker changes, locally.** pyannote segmentation 3.0 and TitaNet work out who spoke when. Inserted ads are usually a different voice, so speaker labels (S1, S2…) go into the transcript Claude reads. A speaker change is also used as a cut point when there's no silence near an ad's edge.
4. **Classify.** Claude reads the numbered transcript together with the show notes, which often name the sponsors. It returns each ad break as a segment range with a category (`sponsor`, `self_promo`, `cross_promo`), a confidence and the advertiser. It is told to include lead-ins like "we'll be right back" and hand-backs like "now back to the show", and to merge back-to-back spots.
5. **Fix the boundaries.** Each edge is moved to the midpoint of the nearest silence (ffmpeg `silencedetect`, ±2.5 s). If no silence is close, it moves to the nearest speaker change. Ads less than 4 s apart are merged, ads shorter than 5 s are dropped, and pre-rolls and post-rolls are stretched to the start or end of the file.
6. **Skip during playback.** The player checks on every `timeupdate` and also sets a timer for the exact start of the next ad. One seek clears a whole break. A toast reports what was skipped and offers **Undo**. If you drag the scrubber into an ad yourself, that ad plays. Skip-forward/back and next/prev-track are wired to the Media Session API, so lock-screen, headphone and car buttons work.

New episodes of subscribed shows are checked every 30 minutes, and the newest `AUTO_ANALYZE_LATEST` episodes are scanned in advance, so they're usually ready before you press play. If you play an episode that hasn't been scanned, scanning starts right away and skipping turns on once the results arrive.

Settings let you turn skipping on or off per category and set a minimum confidence. The settings page also shows how much time skipping has saved you.

## Run it

Requirements: Node ≥ 22.13 and ffmpeg/ffprobe on `PATH`.

```sh
npm install
npm run models              # free local speech models, ~680 MB (one time)
cp .env.example .env        # add your Anthropic key
npm run build && npm start  # http://localhost:8787
# or, for development: npm run dev  (Vite on :5173, API on :8787)
```

Credentials:
- **Claude** (ad detection): set `ANTHROPIC_API_KEY`, or run `ant auth login` on your machine.
- **Transcription:** none needed once `npm run models` has run. `OPENAI_API_KEY` is only a fallback.

## Cost per episode hour (list prices, approximate)

| Step | Default | Cost |
|---|---|---|
| Transcription | **Parakeet, local (default)** | **$0** (~4 CPU-min) |
| Speaker changes | pyannote + TitaNet, local | $0 (~4 CPU-min) |
| Transcription | whisper.cpp, local | $0 (slower) |
| Transcription | OpenAI `whisper-1`, sped up 1.5× (fallback) | ~$0.24 |
| Ad detection | `claude-opus-5-5` (~15k tokens in) | ~$0.07 |

To cut detection cost, set `AD_MODEL` to a cheaper model. That trades away some accuracy, mostly on host-read ads.

## Field test: Big Technology Podcast, Dec 2 2026 (35.8 min)

"Jensen Huang Goes To Washington — With Josh Rogin" ran through the real pipeline on a 4-core CPU at no API cost:

| Step | Result |
|---|---|
| Download (4 tracking redirects → Megaphone CDN) | OK |
| Parakeet transcription | 155 s (14× realtime), accurate, including sponsor names and URLs |
| Speaker detection | 172 s. Found host, guest and the pre-roll ad's voice; the voice switches at 0:29.5 against a true boundary of 0:30 |
| Ad edges, with ads labeled by hand from the transcript | pre-roll 0:00–0:29.9 (snapped to silence) · host-read mid-roll 23:29.5–24:35.8 · post-roll 34:50.6–35:47.5. 153 s of ads in total |

Lessons that changed the code:
- Node's `fetch` ignores `HTTPS_PROXY`, so the app now routes through the proxy when one is set.
- The default speaker threshold went from 0.5 to 0.8. At 0.5, this two-person episode was split into 18 "speakers".

The Claude detection step has not been run on this episode yet because no API key was available. The test does not yet show that Claude finds these three ads.

## Tests

```sh
npm test               # unit + integration (uses real ffmpeg on a generated episode)
npm run build && npm run e2e   # Chromium plays an episode and must skip the ad, undo, etc.
```

The fixtures (`test/fixtures.ts`) stand in a fake transcriber and detector, so the tests don't call any paid API. A test that checks detection quality against real episodes is not written yet.

## Layout

```
src/server   Hono API, SQLite (node:sqlite), feed parsing, download/transcribe/detect pipeline
src/shared   types + pure skip logic used by the client (unit-tested)
src/web      vanilla TS client (Vite)
test/        vitest suites, fixtures, Playwright e2e
```

## Known limits

- One user, no accounts. The server listens on 127.0.0.1 by default. Set `HOST=0.0.0.0` only behind your own auth, such as a VPN or reverse proxy. Feed and audio fetches refuse private addresses.
- Episodes must be downloaded before playback starts, so the first play of an unscanned episode waits for the download.
- Ads are found from the transcript and voices. Music-only ads may be missed. Parakeet v2 is English-only.
- The local models load the whole episode into memory as 16 kHz audio, about 230 MB per hour.
- Detection has not yet been measured against a labeled set of real episodes.

## Model licenses

- **Parakeet TDT 0.6B v2** (NVIDIA): the Hugging Face card lists CC-BY-4.0, but NVIDIA's build.nvidia.com page names the NVIDIA Community Model License. Check before redistributing.
- **pyannote segmentation 3.0:** MIT.
- **TitaNet small** (NVIDIA NeMo): check its model card.
- **sherpa-onnx:** Apache-2.0.

The models are downloaded at setup and are not stored in this repo.
