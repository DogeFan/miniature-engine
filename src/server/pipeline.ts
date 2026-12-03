// Analysis queue: download → transcribe → detect ads → refine boundaries.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Db } from "./db.ts";
import { detectSilences, downloadAudio, probeDuration, type Silence } from "./audio.ts";
import type { SpeakerTurn, Transcriber, Transcript, TranscriptSegment } from "./transcribe.ts";
import type { Detector } from "./detect.ts";
import { refine } from "./boundaries.ts";

export interface PipelineDeps {
  db: Db;
  dataDir: string;
  transcribe: Transcriber;
  detect: Detector;
  silences?: (file: string) => Promise<Silence[]>;
  /** Optional speaker-change detection; omitted when models aren't installed. */
  diarize?: (file: string) => Promise<SpeakerTurn[]>;
  log?: (msg: string) => void;
}

export function createPipeline(deps: PipelineDeps) {
  const { db, dataDir } = deps;
  const log = deps.log ?? ((m) => console.log(`[pipeline] ${m}`));
  const silences = deps.silences ?? detectSilences;
  const queue: number[] = [];
  let running = false;
  let current: number | null = null;
  const idleWaiters: (() => void)[] = [];

  const downloads = new Map<number, Promise<string>>();

  /** Download once; concurrent callers (player + analyzer) share the same promise. */
  function ensureAudio(id: number): Promise<string> {
    const existing = db.getAudioFile(id);
    if (existing && fs.existsSync(existing)) return Promise.resolve(existing);
    let p = downloads.get(id);
    if (!p) {
      p = download(id).finally(() => downloads.delete(id));
      downloads.set(id, p);
    }
    return p;
  }

  async function download(id: number): Promise<string> {
    const ep = db.getEpisode(id)!;
    // Dynamic ad insertion: a fresh download may hold different ads at different
    // offsets, so any earlier transcript/ads no longer apply.
    const hadResults = ep.status === "done";
    db.resetAnalysis(id);
    if (hadResults) db.setStatus(id, "none");
    if (ep.status === "queued") db.setStatus(id, "downloading");
    const ext = path.extname(new URL(ep.audioUrl).pathname).slice(0, 5) || ".mp3";
    const name = createHash("sha1").update(`${ep.podcastId}:${ep.guid}`).digest("hex") + ext;
    const file = path.join(dataDir, "audio", name);
    await downloadAudio(ep.audioUrl, file);
    db.setAudioFile(id, file, await probeDuration(file));
    if (hadResults) api.enqueue(id); // re-scan the new bytes
    return file;
  }

  async function analyze(id: number) {
    const ep = db.getEpisode(id);
    if (!ep) return;
    const podcast = db.getPodcast(ep.podcastId);
    const file = await ensureAudio(id);

    const stored = db.getTranscript<Transcript | TranscriptSegment[]>(id);
    let transcript: Transcript | null = Array.isArray(stored) ? { segments: stored } : stored;
    if (!transcript) {
      db.setStatus(id, "transcribing");
      log(`transcribing #${id} ${ep.title} (${deps.transcribe.engine ?? "custom"})`);
      const t0 = Date.now();
      transcript = { segments: await deps.transcribe(file), engine: deps.transcribe.engine };
      log(`#${id}: transcribed in ${Math.round((Date.now() - t0) / 1000)}s`);
      db.setTranscript(id, transcript);
    }
    if (deps.diarize && !transcript.turns) {
      try {
        transcript.turns = await deps.diarize(file);
        db.setTranscript(id, transcript);
      } catch (err) {
        log(`#${id}: speaker detection skipped: ${err instanceof Error ? err.message : err}`);
      }
    }
    const segments = transcript.segments;

    db.setStatus(id, "detecting");
    log(`detecting ads #${id} (${segments.length} segments)`);
    const [det, quiet] = await Promise.all([
      deps.detect(segments, {
        podcastTitle: podcast?.title ?? "",
        episodeTitle: ep.title,
        description: ep.description,
        turns: transcript.turns,
      }),
      silences(file).catch(() => [] as Silence[]),
    ]);
    // Only trust the real file length; feed durations are often wrong.
    const duration = await probeDuration(file);
    const ads = refine(det, segments, quiet, duration, transcript.turns);
    db.setAds(id, ads);
    log(`#${id}: ${ads.length} ad(s), ${Math.round(ads.reduce((s, a) => s + a.end - a.start, 0))}s total`);
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const id = queue.shift()!;
        current = id;
        try {
          await analyze(id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`#${id} failed: ${msg}`);
          db.setStatus(id, "error", msg);
        } finally {
          current = null;
        }
      }
    } finally {
      running = false;
      idleWaiters.splice(0).forEach((r) => r());
    }
  }

  const api = {
    enqueue(id: number) {
      const ep = db.getEpisode(id);
      if (!ep || queue.includes(id) || current === id || ep.status === "done") return;
      db.setStatus(id, "queued");
      queue.push(id);
      void drain();
    },
    /** Re-run detection (keeps the cached audio and transcript). */
    reanalyze(id: number) {
      if (queue.includes(id) || current === id) return;
      db.setStatus(id, "queued");
      queue.push(id);
      void drain();
    },
    ensureAudio,
    resume() {
      for (const id of db.pendingJobs()) {
        if (!queue.includes(id)) queue.push(id);
      }
      void drain();
    },
    idle(): Promise<void> {
      return running || queue.length ? new Promise((r) => idleWaiters.push(r)) : Promise.resolve();
    },
  };
  return api;
}

export type Pipeline = ReturnType<typeof createPipeline>;
