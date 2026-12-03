// Free, on-machine speech processing via sherpa-onnx:
//  - NVIDIA Parakeet TDT 0.6B v2 (int8) for English transcription with token timestamps
//  - pyannote segmentation 3.0 + TitaNet embeddings for "who spoke when"
// Models are fetched by scripts/fetch-models.sh.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { config } from "./config.ts";
import type { SpeakerTurn, TranscriptSegment } from "./transcribe.ts";

const require = createRequire(import.meta.url);
const SR = 16000;

const PARAKEET = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8";
const SEGMENTATION = "sherpa-onnx-pyannote-segmentation-3-0/model.onnx";
const EMBEDDING = "nemo_en_titanet_small.onnx";
const m = (p: string) => path.join(config.modelsDir, p);

export const parakeetAvailable = () =>
  ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"].every((f) => fs.existsSync(m(`${PARAKEET}/${f}`)));
export const diarizationAvailable = () => fs.existsSync(m(SEGMENTATION)) && fs.existsSync(m(EMBEDDING));

let sherpa: any;
const lib = () => (sherpa ??= require("sherpa-onnx-node"));

/** Whole file as 16 kHz mono float32 (≈230 MB per hour of audio). */
export function decodePcm(file: string): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => chunks.push(d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg decode failed: ${err.slice(-300)}`));
      const buf = Buffer.concat(chunks);
      chunks = []; // let the pieces be collected before the (rare) aligned copy
      const n = buf.length >> 2;
      if (buf.byteOffset % 4 === 0) return resolve(new Float32Array(buf.buffer, buf.byteOffset, n));
      const out = new Float32Array(n);
      new Uint8Array(out.buffer).set(buf.subarray(0, n * 4));
      resolve(out);
    });
  });
}

/**
 * Split points for ASR windows: each window is at most `maxSec`, cut at the
 * quietest 50 ms frame in its last `searchSec` so we never cut a word.
 */
export function chunkBounds(pcm: Float32Array, maxSec = 30, searchSec = 6): number[] {
  const frame = SR / 20;
  const bounds = [0];
  let start = 0;
  while (pcm.length - start > maxSec * SR) {
    const hi = start + maxSec * SR;
    let best = hi;
    let bestE = Infinity;
    for (let f = hi - searchSec * SR; f + frame <= hi; f += frame) {
      let e = 0;
      for (let i = f; i < f + frame; i++) e += pcm[i]! * pcm[i]!;
      if (e < bestE) (bestE = e), (best = f + frame / 2);
    }
    bounds.push(best);
    start = best;
  }
  bounds.push(pcm.length);
  return bounds;
}

export interface Word {
  start: number;
  end: number;
  text: string;
}

/** Parakeet BPE tokens → words. A leading space marks a new word. */
export function tokensToWords(tokens: string[], times: number[], durations: number[] | undefined, offset: number): Word[] {
  const words: Word[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const t = times[i]! + offset;
    const end = t + (durations?.[i] ?? 0.08);
    const last = words[words.length - 1];
    if (!last || tok.startsWith(" ")) {
      words.push({ start: t, end, text: tok.trim() });
    } else {
      last.text += tok;
      last.end = Math.max(last.end, end);
    }
  }
  return words.filter((w) => w.text);
}

/** Words → sentence-ish segments for the classifier (short enough for precise edges). */
export function wordsToSegments(words: Word[], maxSec = 15, gapSec = 1.0): TranscriptSegment[] {
  const segs: TranscriptSegment[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (cur.length) segs.push({ start: cur[0]!.start, end: cur[cur.length - 1]!.end, text: cur.map((w) => w.text).join(" ") });
    cur = [];
  };
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && (w.start - prev.end >= gapSec || w.end - cur[0]!.start > maxSec)) flush();
    cur.push(w);
    if (/[.?!]["”']?$/.test(w.text) && w.end - cur[0]!.start >= 2) flush();
  }
  flush();
  return segs;
}

let recognizer: Promise<any> | null = null;
function getRecognizer() {
  const dir = m(PARAKEET);
  recognizer ??= lib().OfflineRecognizer.createAsync({
    featConfig: { sampleRate: SR, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: `${dir}/encoder.int8.onnx`,
        decoder: `${dir}/decoder.int8.onnx`,
        joiner: `${dir}/joiner.int8.onnx`,
      },
      tokens: `${dir}/tokens.txt`,
      modelType: "nemo_transducer",
      numThreads: config.localThreads,
    },
  });
  recognizer!.catch(() => (recognizer = null)); // retry the load next time
  return recognizer!;
}

export async function parakeetTranscribe(pcm: Float32Array): Promise<TranscriptSegment[]> {
  const rec = await getRecognizer();
  const bounds = chunkBounds(pcm);
  const words: Word[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const stream = rec.createStream();
    stream.acceptWaveform({ sampleRate: SR, samples: pcm.subarray(bounds[i], bounds[i + 1]) });
    const r = await rec.decodeAsync(stream);
    words.push(...tokensToWords(r.tokens ?? [], r.timestamps ?? [], r.durations, bounds[i]! / SR));
  }
  return wordsToSegments(words);
}

const diarizers = new Map<number, any>();
export async function diarize(pcm: Float32Array, threshold = config.speakerThreshold): Promise<SpeakerTurn[]> {
  if (!diarizers.has(threshold)) diarizers.set(threshold, new (lib().OfflineSpeakerDiarization)({
    segmentation: { pyannote: { model: m(SEGMENTATION) }, numThreads: config.localThreads },
    embedding: { model: m(EMBEDDING), numThreads: config.localThreads },
    // Larger = fewer speakers. 0.5 split a 2-person interview into 18; 0.8 gave host, guest + ad voices.
    clustering: { numClusters: -1, threshold },
    minDurationOn: 0.3,
    minDurationOff: 0.5,
  }));
  const diarizer = diarizers.get(threshold);
  const addon = require("sherpa-onnx-node/addon.js");
  const turns: { start: number; end: number; speaker: number }[] = await addon.offlineSpeakerDiarizationProcessAsync(
    diarizer.handle,
    pcm,
    () => 0, // progress callback (processed, total) → 0 = continue
  );
  return turns.map((t) => ({ start: t.start, end: t.end, speaker: t.speaker }));
}
