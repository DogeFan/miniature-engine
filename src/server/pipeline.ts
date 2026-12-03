// Analysis queue: download → transcribe → detect ads → refine boundaries.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Db } from "./db.ts";
import { detectSilences, downloadAudio, probeDuration, type Silence } from "./audio.ts";
import type { Transcriber, TranscriptSegment } from "./transcribe.ts";
import type { Detector } from "./detect.ts";
import { refine } from "./boundaries.ts";

export interface PipelineDeps {
  db: Db;
  dataDir: string;
  transcribe: Transcriber;
  detect: Detector;
  silences?: (file: string) => Promise<Silence[]>;
  log?: (msg: string) => void;
}

export function createPipeline(deps: PipelineDeps) {
  const { db, dataDir } = deps;
  const log = deps.log ?? ((m) => console.log(`[pipeline] ${m}`));
  const silences = deps.silences ?? detectSilences;
  const queue: number[] = [];
  let running = false;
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
    if (ep.status === "queued") db.setStatus(id, "downloading");
    const ext = path.extname(new URL(ep.audioUrl).pathname).slice(0, 5) || ".mp3";
    const name = createHash("sha1").update(`${ep.podcastId}:${ep.guid}`).digest("hex") + ext;
    const file = path.join(dataDir, "audio", name);
    await downloadAudio(ep.audioUrl, file);
    db.setAudioFile(id, file, await probeDuration(file));
    return file;
  }

  async function analyze(id: number) {
    const ep = db.getEpisode(id);
    if (!ep) return;
    const podcast = db.getPodcast(ep.podcastId);
    const file = await ensureAudio(id);

    let segments = db.getTranscript<TranscriptSegment[]>(id);
    if (!segments) {
      db.setStatus(id, "transcribing");
      log(`transcribing #${id} ${ep.title}`);
      segments = await deps.transcribe(file);
      db.setTranscript(id, segments);
    }

    db.setStatus(id, "detecting");
    log(`detecting ads #${id} (${segments.length} segments)`);
    const [det, quiet] = await Promise.all([
      deps.detect(segments, {
        podcastTitle: podcast?.title ?? "",
        episodeTitle: ep.title,
        description: ep.description,
      }),
      silences(file).catch(() => [] as Silence[]),
    ]);
    const duration = db.getEpisode(id)!.durationSec;
    const ads = refine(det, segments, quiet, duration);
    db.setAds(id, ads);
    log(`#${id}: ${ads.length} ad(s), ${Math.round(ads.reduce((s, a) => s + a.end - a.start, 0))}s total`);
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const id = queue.shift()!;
        try {
          await analyze(id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`#${id} failed: ${msg}`);
          db.setStatus(id, "error", msg);
        }
      }
    } finally {
      running = false;
      idleWaiters.splice(0).forEach((r) => r());
    }
  }

  return {
    enqueue(id: number) {
      const ep = db.getEpisode(id);
      if (!ep || queue.includes(id) || ep.status === "done") return;
      db.setStatus(id, "queued");
      queue.push(id);
      void drain();
    },
    /** Re-run detection (keeps the cached audio and transcript). */
    reanalyze(id: number) {
      if (queue.includes(id)) return;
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
}

export type Pipeline = ReturnType<typeof createPipeline>;
