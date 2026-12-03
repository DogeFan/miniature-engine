import path from "node:path";
import { serve } from "@hono/node-server";
import { config } from "./config.ts";
import "./net.ts"; // installs the proxy dispatcher before any fetch
import { openDb } from "./db.ts";
import { createPipeline } from "./pipeline.ts";
import { defaultTranscriber, parakeetTranscriber, type Transcriber } from "./transcribe.ts";
import { decodePcm, diarizationAvailable, diarize, parakeetTranscribe } from "./local.ts";
import { claudeDetector } from "./detect.ts";
import { createApp } from "./app.ts";

const transcriber = defaultTranscriber();
const speakers = config.speakers && diarizationAvailable();

// Decode each episode once and share the samples between transcription and
// speaker detection (≈230 MB per hour of audio).
let shared: { file: string; pcm: Float32Array } | null = null;
const transcribe: Transcriber =
  transcriber === parakeetTranscriber
    ? Object.assign(
        async (file: string) => {
          const pcm = await decodePcm(file);
          if (speakers) shared = { file, pcm };
          return parakeetTranscribe(pcm);
        },
        { engine: transcriber.engine },
      )
    : transcriber;
const db = openDb(path.join(config.dataDir, "adless.db"));
const pipeline = createPipeline({
  db,
  dataDir: config.dataDir,
  transcribe,
  diarize: speakers
    ? async (file) => {
        const pcm = shared?.file === file ? shared.pcm : await decodePcm(file);
        shared = null;
        return diarize(pcm);
      }
    : undefined,
  detect: claudeDetector,
});
const { app, refreshAll } = createApp({
  db,
  pipeline,
  autoAnalyzeLatest: config.autoAnalyzeLatest,
  staticDir: path.resolve("dist"),
});

pipeline.resume();
// Check feeds periodically so new episodes are analyzed before you press play.
setInterval(() => void refreshAll(), 30 * 60 * 1000).unref();

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`Adless listening on http://${config.host}:${info.port} (transcriber: ${transcriber.engine}, speakers: ${speakers ? "on" : "off"}, model: ${config.adModel})`);
});
