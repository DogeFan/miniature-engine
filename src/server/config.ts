import path from "node:path";

import fs from "node:fs";

if (fs.existsSync(".env")) process.loadEnvFile(".env");
const env = process.env;

export const config = {
  port: Number(env.PORT ?? 8787),
  dataDir: path.resolve(env.DATA_DIR ?? "./data"),
  adModel: env.AD_MODEL ?? "claude-opus-5-5",
  transcriber: (env.TRANSCRIBER ?? (env.OPENAI_API_KEY ? "openai" : "whispercpp")) as
    | "openai"
    | "whispercpp"
    | "none",
  openaiKey: env.OPENAI_API_KEY ?? "",
  openaiTranscribeModel: env.OPENAI_TRANSCRIBE_MODEL ?? "whisper-1",
  whisperCppBin: env.WHISPER_CPP_BIN ?? "whisper-cli",
  whisperCppModel: env.WHISPER_CPP_MODEL ?? "./models/ggml-base.en.bin",
  autoAnalyzeLatest: Number(env.AUTO_ANALYZE_LATEST ?? 2),
  userAgent: "AdlessPodcastPlayer/0.1",
};
