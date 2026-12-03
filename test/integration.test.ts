import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/server/db.ts";
import { createPipeline } from "../src/server/pipeline.ts";
import { createApp } from "../src/server/app.ts";
import { detectSilences } from "../src/server/audio.ts";
import { AD_END, AD_START, fakeDetector, fakeTranscriber, startPublisher } from "./fixtures.ts";
import type { Episode, Podcast } from "../src/shared/types.ts";

let pub: Awaited<ReturnType<typeof startPublisher>>;
let dataDir: string;

beforeAll(async () => {
  pub = await startPublisher();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "adless-data-"));
});
afterAll(async () => {
  await pub.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("silence detection on real audio", () => {
  it("finds the gaps around the inserted ad", async () => {
    const { makeEpisodeMp3 } = await import("./fixtures.ts");
    const s = await detectSilences(makeEpisodeMp3(dataDir));
    expect(s.some((x) => Math.abs(x.start - 20) < 0.3)).toBe(true);
    expect(s.some((x) => Math.abs(x.start - 35) < 0.3)).toBe(true);
  });
});

describe("subscribe → auto-analyze → serve", () => {
  const db = openDb(":memory:");
  let pipeline: ReturnType<typeof createPipeline>;
  let app: ReturnType<typeof createApp>["app"];

  beforeAll(() => {
    pipeline = createPipeline({ db, dataDir, transcribe: fakeTranscriber, detect: fakeDetector, log: () => {} });
    app = createApp({ db, pipeline, autoAnalyzeLatest: 1 }).app;
  });

  it("finds the ad and snaps its edges to the real silences", async () => {
    const res = await app.request("/api/podcasts", { method: "POST", body: JSON.stringify({ feedUrl: pub.feedUrl }), headers: { "content-type": "application/json" } });
    expect(res.status).toBe(201);
    const pod = (await res.json()) as Podcast;
    await pipeline.idle();

    const { episodes } = (await (await app.request(`/api/podcasts/${pod.id}/episodes`)).json()) as { episodes: Episode[] };
    expect(episodes).toHaveLength(1);
    const ep = episodes[0]!;
    expect(ep.status).toBe("done");
    expect(ep.ads).toHaveLength(1);
    const ad = ep.ads![0]!;
    // ASR said 19 → 36.5; the actual ad audio is 21 → 35 with silences at 20–21 and 35–36.
    expect(Math.abs(ad.start - AD_START)).toBeLessThan(0.3);
    expect(Math.abs(ad.end - AD_END)).toBeLessThan(0.3);
    expect(ad.advertiser).toBe("Acme");
  });

  it("serves the cached file (not the publisher's) with byte ranges", async () => {
    const before = pub.downloads();
    const full = await app.request("/api/episodes/1/audio");
    expect(full.status).toBe(200);
    const size = Number(full.headers.get("content-length"));
    expect(size).toBeGreaterThan(1000);
    await full.arrayBuffer();

    const part = await app.request("/api/episodes/1/audio", { headers: { range: "bytes=100-199" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 100-199/${size}`);
    expect((await part.arrayBuffer()).byteLength).toBe(100);

    const bad = await app.request("/api/episodes/1/audio", { headers: { range: `bytes=${size + 5}-` } });
    expect(bad.status).toBe(416);
    expect(pub.downloads()).toBe(before); // no re-download
  });

  it("re-analysis reuses audio and transcript", async () => {
    let calls = 0;
    const p2 = createPipeline({ db, dataDir, transcribe: async (f) => (calls++, fakeTranscriber(f)), detect: fakeDetector, log: () => {} });
    p2.reanalyze(1);
    await p2.idle();
    expect(calls).toBe(0);
    expect(db.getEpisode(1)!.status).toBe("done");
  });

  it("records failures without crashing the queue", async () => {
    const p3 = createPipeline({ db, dataDir, transcribe: fakeTranscriber, detect: async () => { throw new Error("boom"); }, log: () => {} });
    p3.reanalyze(1);
    await p3.idle();
    expect(db.getEpisode(1)).toMatchObject({ status: "error", error: "boom" });
  });

  it("saves playback position and validates input", async () => {
    const put = (sec: unknown) => app.request("/api/episodes/1/position", { method: "PUT", body: JSON.stringify({ sec }), headers: { "content-type": "application/json" } });
    expect((await put(42.5)).status).toBe(204);
    expect(db.getEpisode(1)!.positionSec).toBe(42.5);
    expect((await put(-1)).status).toBe(400);
  });
});

describe("hardening", () => {
  const db = openDb(":memory:");
  let pipeline: ReturnType<typeof createPipeline>;
  let app: ReturnType<typeof createApp>["app"];
  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(dataDir, "h-"));
    pipeline = createPipeline({ db, dataDir: dir, transcribe: fakeTranscriber, detect: fakeDetector, log: () => {} });
    app = createApp({ db, pipeline, autoAnalyzeLatest: 0 }).app;
  });

  it("rejects cross-site style requests", async () => {
    const plain = await app.request("/api/podcasts", { method: "POST", body: JSON.stringify({ feedUrl: pub.feedUrl }), headers: { "content-type": "text/plain" } });
    expect(plain.status).toBe(415);
    const foreign = await app.request("http://localhost:8787/api/podcasts", {
      method: "POST", body: "{}", headers: { "content-type": "application/json", origin: "https://evil.example", host: "localhost:8787" },
    });
    expect(foreign.status).toBe(403);
  });

  it("re-downloading audio discards stale ads and re-scans", async () => {
    await app.request("/api/podcasts", { method: "POST", body: JSON.stringify({ feedUrl: pub.feedUrl }), headers: { "content-type": "application/json" } });
    pipeline.enqueue(1);
    await pipeline.idle();
    expect(db.getEpisode(1)).toMatchObject({ status: "done", error: null });
    db.setAds(1, [{ start: 1, end: 9, category: "sponsor", confidence: 1, advertiser: "Stale" }]);
    fs.rmSync(db.getAudioFile(1)!);
    expect((await app.request("/api/episodes/1/audio")).status).toBe(200);
    await pipeline.idle();
    const ep = db.getEpisode(1)!;
    expect(ep.status).toBe("done");
    expect(ep.ads?.[0]?.advertiser).toBe("Acme");
  });
});
