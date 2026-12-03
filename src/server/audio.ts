// Audio download, probing and ffmpeg helpers.
//
// Why we cache the file: most podcast ads are dynamically inserted (DAI), so
// two downloads of the same episode can contain different ads at different
// offsets. Ad timestamps are only valid for the exact bytes we analyzed, so
// the player streams our cached copy rather than the publisher's URL.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import path from "node:path";
import { safeFetch } from "./net.ts";

export function run(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-500)}`)),
    );
  });
}

export async function downloadAudio(url: string, dest: string): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await safeFetch(url, 30 * 60_000);
  if (!res.ok || !res.body) throw new Error(`Audio download failed: HTTP ${res.status}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
}

export async function probeDuration(file: string): Promise<number | null> {
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
    const n = Number(stdout.trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Mono 16 kHz audio is all speech recognition needs and keeps uploads small. */
export async function toSpeechChunks(file: string, outDir: string, chunkSec: number, format: "mp3" | "wav", speed = 1) {
  fs.mkdirSync(outDir, { recursive: true });
  const codec = format === "mp3" ? ["-c:a", "libmp3lame", "-b:a", "32k"] : ["-c:a", "pcm_s16le"];
  const tempo = speed !== 1 ? ["-af", `atempo=${speed}`] : [];
  await run("ffmpeg", [
    "-v", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", ...tempo, ...codec,
    "-f", "segment", "-segment_time", String(chunkSec), "-reset_timestamps", "1",
    path.join(outDir, `chunk-%04d.${format}`),
  ]);
  return fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith("chunk-"))
    .sort()
    .map((f) => path.join(outDir, f));
}

export interface Silence {
  start: number;
  end: number;
}

/** Quiet gaps; ad breaks almost always begin and end on one. */
export async function detectSilences(file: string, noiseDb = -35, minSec = 0.3): Promise<Silence[]> {
  const { stderr } = await run("ffmpeg", [
    "-hide_banner", "-nostats", "-i", file, "-af", `silencedetect=noise=${noiseDb}dB:d=${minSec}`, "-f", "null", "-",
  ]);
  return parseSilences(stderr);
}

export function parseSilences(ffmpegStderr: string): Silence[] {
  const out: Silence[] = [];
  let start: number | null = null;
  for (const line of ffmpegStderr.split("\n")) {
    const s = line.match(/silence_start: (-?[\d.]+)/);
    if (s) start = Math.max(0, Number(s[1]));
    const e = line.match(/silence_end: ([\d.]+)/);
    if (e && start !== null) {
      out.push({ start, end: Number(e[1]) });
      start = null;
    }
  }
  return out;
}
