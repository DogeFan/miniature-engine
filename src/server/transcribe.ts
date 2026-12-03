// Speech-to-text with timestamps. Backends, cheapest first:
//  - parakeet:   local NVIDIA Parakeet via sherpa-onnx (free, ~14× realtime on 4 CPU cores)
//  - whispercpp: local whisper.cpp CLI (free, slower)
//  - openai:     hosted Whisper API (paid per minute; audio is sped up first to cut the bill)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.ts";
import { run, toSpeechChunks } from "./audio.ts";
import { decodePcm, parakeetAvailable, parakeetTranscribe } from "./local.ts";

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface SpeakerTurn {
  start: number;
  end: number;
  speaker: number;
}

export interface Transcript {
  segments: TranscriptSegment[];
  turns?: SpeakerTurn[];
  engine?: string;
}

export type Transcriber = ((audioFile: string) => Promise<TranscriptSegment[]>) & { engine?: string };

// 20 min of 32 kbps mono MP3 ≈ 4.8 MB, well under the API's 25 MB upload cap.
const CHUNK_SEC = 20 * 60;

async function withChunks(
  file: string,
  format: "mp3" | "wav",
  each: (chunk: string) => Promise<TranscriptSegment[]>,
  opts: { speed?: number } = {},
): Promise<TranscriptSegment[]> {
  const speed = opts.speed ?? 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adless-"));
  try {
    // Chunk length is in *output* time, so each chunk covers CHUNK_SEC × speed of the original.
    const chunks = await toSpeechChunks(file, dir, CHUNK_SEC, format, speed);
    const out: TranscriptSegment[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const offset = i * CHUNK_SEC;
      for (const s of await each(chunks[i]!)) {
        out.push({ start: (s.start + offset) * speed, end: (s.end + offset) * speed, text: s.text.trim() });
      }
    }
    return out.filter((s) => s.text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const openaiTranscriber: Transcriber = (file) =>
  withChunks(
    file,
    "mp3",
    async (chunk) => {
      const form = new FormData();
      form.set("file", new Blob([fs.readFileSync(chunk)], { type: "audio/mpeg" }), path.basename(chunk));
      form.set("model", config.openaiTranscribeModel);
      form.set("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "segment");
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { authorization: `Bearer ${config.openaiKey}` },
        body: form,
        signal: AbortSignal.timeout(10 * 60_000),
      });
      if (!res.ok) throw new Error(`Transcription failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      const body = (await res.json()) as { segments?: { start: number; end: number; text: string }[] };
      return (body.segments ?? []).map((s) => ({ start: s.start, end: s.end, text: s.text }));
    },
    { speed: config.openaiSpeedup },
  );
openaiTranscriber.engine = "openai";

export const whisperCppTranscriber: Transcriber = (file) =>
  withChunks(file, "wav", async (chunk) => {
    const base = chunk.replace(/\.wav$/, "");
    await run(config.whisperCppBin, ["-m", config.whisperCppModel, "-f", chunk, "-oj", "-of", base, "-np"]);
    const json = JSON.parse(fs.readFileSync(`${base}.json`, "utf8")) as {
      transcription: { offsets: { from: number; to: number }; text: string }[];
    };
    return json.transcription.map((t) => ({ start: t.offsets.from / 1000, end: t.offsets.to / 1000, text: t.text }));
  });
whisperCppTranscriber.engine = "whispercpp";

export const parakeetTranscriber: Transcriber = async (file) => parakeetTranscribe(await decodePcm(file));
parakeetTranscriber.engine = "parakeet";

const whisperCppAvailable = () => fs.existsSync(config.whisperCppModel);

const failing = (msg: string): Transcriber =>
  Object.assign(
    async () => {
      throw new Error(msg);
    },
    { engine: "none" },
  );

/** Picks the cheapest available engine. Never throws: problems surface per job. */
export function defaultTranscriber(): Transcriber {
  const t = config.transcriber;
  if (t === "parakeet" || (t === "auto" && parakeetAvailable())) {
    return parakeetAvailable() ? parakeetTranscriber : failing("Parakeet model missing: run npm run models");
  }
  if (t === "whispercpp" || (t === "auto" && whisperCppAvailable())) return whisperCppTranscriber;
  if (t === "openai" || (t === "auto" && config.openaiKey)) {
    return config.openaiKey ? openaiTranscriber : failing("TRANSCRIBER=openai needs OPENAI_API_KEY");
  }
  return failing("No transcriber available: run npm run models (free) or set OPENAI_API_KEY");
}
