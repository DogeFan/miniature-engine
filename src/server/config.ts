import path from "node:path";

import fs from "node:fs";
import os from "node:os";

const num = (v: string | undefined, fallback: number) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : fallback);

if (fs.existsSync(".env")) process.loadEnvFile(".env");
const env = process.env;

export const config = {
  port: num(env.PORT, 8787),
  // Localhost only by default: the API has no auth and can spend API credits.
  host: env.HOST ?? "127.0.0.1",
  allowPrivateHosts: env.ALLOW_PRIVATE_HOSTS === "1",
  dataDir: path.resolve(env.DATA_DIR ?? "./data"),
  adModel: env.AD_MODEL ?? "claude-opus-5-5",
  // auto = local Parakeet if its model is downloaded, else whisper.cpp if
  // configured, else the OpenAI API (the only option that costs money).
  transcriber: (env.TRANSCRIBER ?? "auto") as "auto" | "parakeet" | "whispercpp" | "openai" | "none",
  modelsDir: path.resolve(env.MODELS_DIR ?? "./models"),
  localThreads: Math.max(1, num(env.LOCAL_THREADS, Math.max(1, Math.min(8, os.availableParallelism() - 1)))),
  // Speaker-change detection (local, free). Set SPEAKERS=off to save CPU.
  speakers: env.SPEAKERS !== "off",
  speakerThreshold: num(env.SPEAKER_THRESHOLD, 0.8),
  // OpenAI bills per audio minute; speeding audio up before upload cuts the bill
  // proportionally (1.5 → 33% cheaper) with little accuracy loss. 1 disables.
  openaiSpeedup: Math.min(2, Math.max(1, num(env.OPENAI_SPEEDUP, 1.5))),
  openaiKey: env.OPENAI_API_KEY ?? "",
  openaiTranscribeModel: env.OPENAI_TRANSCRIBE_MODEL ?? "whisper-1",
  whisperCppBin: env.WHISPER_CPP_BIN ?? "whisper-cli",
  whisperCppModel: env.WHISPER_CPP_MODEL ?? "./models/ggml-base.en.bin",
  autoAnalyzeLatest: num(env.AUTO_ANALYZE_LATEST, 2),
  userAgent: "AdlessPodcastPlayer/0.1",
};
