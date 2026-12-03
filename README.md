# Adless

A podcast player that finds the ads in each episode and skips them as you listen.

## How ad skipping works

1. **Pin the audio.** Most podcast ads are dynamically inserted, so each download of an episode can carry different ads at different offsets. The server downloads the episode once, and the player streams that same file. Ad timestamps only match the bytes they came from.
2. **Transcribe.** The audio is converted to 16 kHz mono, split into 20‑minute chunks, and transcribed with segment timestamps. You can use the OpenAI Whisper API or a local [whisper.cpp](https://github.com/ggml-org/whisper.cpp).
3. **Classify.** Claude reads the numbered transcript together with the show notes, which often name the sponsors. It returns each ad break as a segment range with a category (`sponsor`, `self_promo`, `cross_promo`), a confidence and the advertiser. It is told to include lead-ins like "we'll be right back" and hand-backs like "now back to the show", and to merge back-to-back spots.
4. **Fix the boundaries.** ASR timestamps are often a second or two off. Each edge is moved to the midpoint of the nearest silence (ffmpeg `silencedetect`, ±2.5 s). Ads less than 4 s apart are merged, ads shorter than 5 s are dropped, and pre-rolls and post-rolls are stretched to the start or end of the file.
5. **Skip during playback.** The player checks on every `timeupdate` and also sets a timer for the exact start of the next ad. One seek clears a whole break. A toast reports what was skipped and offers **Undo**. If you drag the scrubber into an ad yourself, that ad plays. Skip-forward/back and next/prev-track are wired to the Media Session API, so lock-screen, headphone and car buttons work.

New episodes of subscribed shows are checked every 30 minutes, and the newest `AUTO_ANALYZE_LATEST` episodes are scanned in advance, so they're usually ready before you press play. If you play an episode that hasn't been scanned, scanning starts right away and skipping turns on once the results arrive.

Settings let you turn skipping on or off per category and set a minimum confidence. The settings page also shows how much time skipping has saved you.

## Run it

Requirements: Node ≥ 22.13 and ffmpeg/ffprobe on `PATH`.

```sh
npm install
cp .env.example .env        # fill in keys (see below)
npm run build && npm start  # http://localhost:8787
# or, for development: npm run dev  (Vite on :5173, API on :8787)
```

Credentials:
- **Claude** (ad detection): set `ANTHROPIC_API_KEY`, or run `ant auth login` on your machine.
- **Transcription:** either `TRANSCRIBER=openai` with `OPENAI_API_KEY`, or `TRANSCRIBER=whispercpp` with `WHISPER_CPP_BIN` and `WHISPER_CPP_MODEL` pointing at a ggml model (for example `ggml-base.en.bin`).

## Cost per episode hour (list prices, approximate)

| Step | Default | Cost |
|---|---|---|
| Transcription | OpenAI `whisper-1` | ~$0.36 ($0.006/min) |
| Transcription | whisper.cpp (local) | $0 (CPU time) |
| Ad detection | `claude-opus-5-5` (~15k tokens in) | ~$0.07 |

To cut detection cost, set `AD_MODEL` to a cheaper model. That trades away some accuracy, mostly on host-read ads.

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
- Ads are found from the transcript only. Music-only or non-English ads may be missed.
- Detection has not yet been measured against a labeled set of real episodes.
