// A fake publisher: serves an RSS feed and a generated MP3 whose middle
// section is a "dynamically inserted ad" (different tone, bracketed by silence).
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Detector } from "../src/server/detect.ts";
import type { Transcriber } from "../src/server/transcribe.ts";

export const AD_START = 20.5; // seconds
export const AD_END = 35.5;
export const DURATION = 60;

export function makeEpisodeMp3(dir: string): string {
  const file = path.join(dir, "episode.mp3");
  const tone = (f: number, d: number) => `sine=frequency=${f}:duration=${d}:sample_rate=44100`;
  const quiet = (d: number) => `anullsrc=r=44100:cl=mono,atrim=duration=${d}`;
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", tone(440, 20),
    "-f", "lavfi", "-i", quiet(1),
    "-f", "lavfi", "-i", tone(880, 14),
    "-f", "lavfi", "-i", quiet(1),
    "-f", "lavfi", "-i", tone(440, 24),
    "-filter_complex", "[0][1][2][3][4]concat=n=5:v=0:a=1[a]", "-map", "[a]",
    "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", file,
  ]);
  return file;
}

export async function startPublisher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adless-pub-"));
  const mp3 = makeEpisodeMp3(dir);
  let downloads = 0;
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    if (req.url === "/feed.xml") {
      res.setHeader("content-type", "application/rss+xml");
      res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
        <title>Fixture Show</title><itunes:author>Tester</itunes:author>
        <item><title>Episode One</title><guid>ep1</guid><pubDate>Mon, 01 Dec 2025 00:00:00 GMT</pubDate>
        <enclosure url="${base}/ep1.mp3" type="audio/mpeg"/><itunes:duration>60</itunes:duration>
        <description>Thanks to our sponsor Acme.</description></item>
      </channel></rss>`);
    } else if (req.url === "/ep1.mp3") {
      downloads++;
      res.setHeader("content-type", "audio/mpeg");
      fs.createReadStream(mp3).pipe(res);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  return {
    feedUrl: `http://127.0.0.1:${port}/feed.xml`,
    downloads: () => downloads,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Transcript with slightly-off timestamps, like real ASR output. */
export const fakeTranscriber: Transcriber = async () => [
  { start: 0, end: 10, text: "Welcome to the show." },
  { start: 10, end: 19, text: "Today we talk about tones." },
  { start: 19, end: 28, text: "This episode is brought to you by Acme. Use code SHOW." },
  { start: 28, end: 36.5, text: "Acme dot com slash show. And now back to the show." },
  { start: 36.5, end: 48, text: "So, about that 440 hertz tone." },
  { start: 48, end: 60, text: "Thanks for listening." },
];

export const fakeDetector: Detector = async () => ({
  ads: [{ first_segment: 2, last_segment: 3, category: "sponsor", confidence: 0.95, advertiser: "Acme", evidence: "promo code" }],
});
