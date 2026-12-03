import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { chunkBounds, decodePcm, diarizationAvailable, diarize, parakeetAvailable, tokensToWords, wordsToSegments } from "../src/server/local.ts";
import { parakeetTranscriber } from "../src/server/transcribe.ts";
import { refine, speakerChanges, snapEdge } from "../src/server/boundaries.ts";
import { detectSilences } from "../src/server/audio.ts";
import { renderTranscript } from "../src/server/detect.ts";

describe("token and segment assembly", () => {
  it("joins BPE pieces into words using leading spaces", () => {
    const w = tokensToWords([" Well", ",", " I", " don", "'", "t", " w", "ish", "."], [0.5, 0.6, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.4], [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1], 10);
    expect(w.map((x) => x.text)).toEqual(["Well,", "I", "don't", "wish."]);
    expect(w[2]).toMatchObject({ start: 10.9 });
    expect(w[2]!.end).toBeCloseTo(11.2);
  });
  it("splits segments at sentence ends, long pauses and max length", () => {
    const words = [
      { start: 0, end: 1, text: "Hello" }, { start: 1, end: 2.5, text: "there." },
      { start: 2.6, end: 3, text: "After" }, { start: 5, end: 6, text: "pause" },
    ];
    expect(wordsToSegments(words).map((s) => s.text)).toEqual(["Hello there.", "After", "pause"]);
    const many = Array.from({ length: 40 }, (_, i) => ({ start: i, end: i + 0.9, text: "w" }));
    expect(Math.max(...wordsToSegments(many).map((s) => s.end - s.start))).toBeLessThanOrEqual(15);
  });
  it("cuts ASR windows at the quietest frame", () => {
    const sr = 16000;
    const pcm = new Float32Array(70 * sr).map((_, i) => Math.sin(i / 5) * 0.5);
    pcm.fill(0, 27 * sr, 27.2 * sr); // a short pause before the 30 s limit
    const b = chunkBounds(pcm);
    expect(b[0]).toBe(0);
    expect(Math.abs(b[1]! / sr - 27.1)).toBeLessThan(0.1);
    expect(b[b.length - 1]).toBe(pcm.length);
    for (let i = 1; i < b.length; i++) expect(b[i]! - b[i - 1]!).toBeLessThanOrEqual(30 * sr);
  });
  it("snaps to a speaker change when no silence is near", () => {
    const changes = speakerChanges([{ start: 0, end: 10, speaker: 0 }, { start: 10.4, end: 20, speaker: 1 }, { start: 20, end: 30, speaker: 1 }]);
    expect(changes).toEqual([10.2]);
    expect(snapEdge(11, [], changes)).toBe(10.2);
    expect(snapEdge(11, [{ start: 11.4, end: 11.6 }], changes)).toBe(11.5); // silence wins
    expect(snapEdge(15, [], changes)).toBe(15);
  });
  it("labels speakers in the prompt only when there is more than one", () => {
    const segs = [{ start: 0, end: 5, text: "hi" }, { start: 5, end: 9, text: "ad" }];
    expect(renderTranscript(segs, [{ start: 0, end: 5, speaker: 0 }, { start: 5, end: 9, speaker: 1 }])).toBe("[0] (0:00) S1: hi\n[1] (0:05) S2: ad");
    expect(renderTranscript(segs, [{ start: 0, end: 9, speaker: 0 }])).toBe("[0] (0:00) hi\n[1] (0:05) ad");
  });
});

// Real models on a synthetic two-voice episode (host → ad in another voice → host).
const FIX = "test/fixtures/speech-episode";
const truth = JSON.parse(fs.readFileSync(`${FIX}.json`, "utf8")) as { adStart: number; adEnd: number; duration: number };

describe.skipIf(!parakeetAvailable())("Parakeet transcription (local model)", () => {
  it("transcribes with timestamps accurate enough to locate the ad", async () => {
    const segs = await parakeetTranscriber(`${FIX}.mp3`);
    const text = segs.map((s) => s.text).join(" ").toLowerCase();
    expect(text).toContain("brought to you by");
    expect(text).toMatch(/acme/);
    expect(text).toContain("back to the radios");
    const adFirst = segs.findIndex((s) => /brought to you/i.test(s.text));
    const adLast = segs.findIndex((s) => /back to the radios/i.test(s.text)) - 1;
    expect(Math.abs(segs[adFirst]!.start - truth.adStart)).toBeLessThan(0.6);
    expect(Math.abs(segs[adLast]!.end - truth.adEnd)).toBeLessThan(0.6);

    // Full refinement with a detector that marks exactly those segments.
    const ads = refine(
      { ads: [{ first_segment: adFirst, last_segment: adLast, category: "sponsor", confidence: 0.9, advertiser: "Acme", evidence: "" }] },
      segs,
      await detectSilences(`${FIX}.mp3`),
      truth.duration,
    );
    expect(ads).toHaveLength(1);
    expect(Math.abs(ads[0]!.start - truth.adStart)).toBeLessThan(0.5);
    expect(Math.abs(ads[0]!.end - truth.adEnd)).toBeLessThan(0.5);
  }, 120_000);
});

describe.skipIf(!diarizationAvailable())("speaker-change detection (local model)", () => {
  it("finds the voice change at both ad edges", async () => {
    // Both fixture voices come from one TTS model and are far more alike than
    // real people; they only separate below the default threshold (0.8, which
    // was calibrated on a real episode), so this test uses 0.6.
    const turns = await diarize(await decodePcm(`${FIX}.mp3`), 0.6);
    expect(new Set(turns.map((t) => t.speaker)).size).toBeGreaterThanOrEqual(2);
    const changes = speakerChanges(turns);
    expect(changes.some((c) => Math.abs(c - truth.adStart) < 1)).toBe(true);
    expect(changes.some((c) => Math.abs(c - truth.adEnd) < 1)).toBe(true);
  }, 120_000);
});

describe.skipIf(!parakeetAvailable() || !diarizationAvailable())("pipeline with local models", () => {
  it("stores transcript + speaker turns and passes speaker labels to the detector", async () => {
    const os = await import("node:os");
    const path = await import("node:path");
    const { openDb } = await import("../src/server/db.ts");
    const { createPipeline } = await import("../src/server/pipeline.ts");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "adless-local-"));
    const db = openDb(":memory:");
    const pod = db.upsertPodcast({ feedUrl: "http://x/feed", title: "Tinkering Hour", author: null, imageUrl: null, description: null });
    const [id] = db.upsertEpisodes(pod.id, [{ guid: "g", title: "Radios", publishedAt: null, durationSec: null, audioUrl: "http://x/a.mp3", description: null, imageUrl: null }]);
    db.setAudioFile(id!, path.resolve(`${FIX}.mp3`), truth.duration);
    let prompt = "";
    const p = createPipeline({
      db, dataDir, log: () => {},
      transcribe: parakeetTranscriber,
      diarize: async (f) => diarize(await decodePcm(f), 0.6), // see note above
      detect: async (segs, ctx) => {
        prompt = renderTranscript(segs, ctx.turns);
        const first = segs.findIndex((s) => /brought to you/i.test(s.text));
        const last = segs.findIndex((s) => /back to the radios/i.test(s.text)) - 1;
        return { ads: [{ first_segment: first, last_segment: last, category: "sponsor", confidence: 0.9, advertiser: "Acme", evidence: "" }] };
      },
    });
    p.enqueue(id!);
    await p.idle();
    const ep = db.getEpisode(id!)!;
    expect(ep.status).toBe("done");
    expect(prompt).toMatch(/S1: .*S2: .*brought to you/s);
    expect(db.getTranscript<{ engine: string; turns: unknown[] }>(id!)).toMatchObject({ engine: "parakeet" });
    expect(Math.abs(ep.ads![0]!.start - truth.adStart)).toBeLessThan(0.5);
    expect(Math.abs(ep.ads![0]!.end - truth.adEnd)).toBeLessThan(0.5);
  }, 180_000);
});

describe("speakerChanges", () => {
  it("ignores short interjections contained in a longer turn", () => {
    expect(speakerChanges([{ start: 0, end: 100, speaker: 0 }, { start: 50, end: 52, speaker: 1 }, { start: 100.5, end: 120, speaker: 2 }])).toEqual([100.25]);
  });
});
