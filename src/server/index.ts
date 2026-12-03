import path from "node:path";
import { serve } from "@hono/node-server";
import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { createPipeline } from "./pipeline.ts";
import { defaultTranscriber } from "./transcribe.ts";
import { decodePcm, diarizationAvailable, diarize } from "./local.ts";
import { claudeDetector } from "./detect.ts";
import { createApp } from "./app.ts";

const transcriber = defaultTranscriber();
const db = openDb(path.join(config.dataDir, "adless.db"));
const pipeline = createPipeline({
  db,
  dataDir: config.dataDir,
  transcribe: transcriber,
  diarize: config.speakers && diarizationAvailable() ? async (file) => diarize(await decodePcm(file)) : undefined,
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
  console.log(`Adless listening on http://${config.host}:${info.port} (transcriber: ${transcriber.engine}, speakers: ${config.speakers && diarizationAvailable() ? "on" : "off"}, model: ${config.adModel})`);
});
