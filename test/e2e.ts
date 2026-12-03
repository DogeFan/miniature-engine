// Browser test: real Chromium plays the fixture episode and must skip the ad.
// Run: npm run build && npm run e2e
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { openDb } from "../src/server/db.ts";
import { createPipeline } from "../src/server/pipeline.ts";
import { createApp } from "../src/server/app.ts";
import { AD_END, AD_START, fakeDetector, fakeTranscriber, startPublisher } from "./fixtures.ts";

const { chromium } = createRequire(import.meta.url)("playwright");

const pub = await startPublisher();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "adless-e2e-"));
const db = openDb(":memory:");
const pipeline = createPipeline({ db, dataDir, transcribe: fakeTranscriber, detect: fakeDetector, log: () => {} });
const { app } = createApp({ db, pipeline, autoAnalyzeLatest: 1, staticDir: path.resolve("dist") });
const server = serve({ fetch: app.fetch, port: 0 });
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage();
const time = () => page.evaluate(() => (document.getElementById("audio") as HTMLAudioElement).currentTime);
const setTime = (t: number) => page.evaluate((t: number) => ((document.getElementById("audio") as HTMLAudioElement).currentTime = t), t);
const step = (name: string) => console.log(`✓ ${name}`);

try {
  // Subscribe through the UI.
  await page.goto(`${base}/#/search`);
  await page.fill("input[name=q]", pub.feedUrl);
  await page.click("text=Search");
  await page.click("text=Subscribe");
  await page.waitForSelector("text=Episode One");
  await pipeline.idle();
  await page.reload();
  await page.waitForSelector(".badge.ok");
  step("subscribed and episode auto-analyzed");

  await page.click("[data-play]");
  await page.waitForFunction(() => (document.getElementById("audio") as HTMLAudioElement).currentTime > 0.2);
  assert.equal(await page.locator(".p-ad").count(), 1, "ad marker drawn on the progress bar");
  step("playing with ad marker");

  // Play into the ad: it must be skipped.
  await setTime(AD_START - 1.5);
  await page.waitForFunction((end: number) => (document.getElementById("audio") as HTMLAudioElement).currentTime >= end - 0.1, AD_END, { timeout: 8000 });
  const toast = await page.textContent("#toast");
  assert.match(toast ?? "", /Skipped 0:1\d ad \(Acme\)/);
  step(`ad skipped (${toast?.replace("Undo", "").trim()})`);

  // −15 s right after a skipped ad lands 15 s of program earlier, not inside the ad.
  await page.click("#p-back");
  const tb = await time();
  assert.ok(tb < AD_START - 10 && tb > AD_START - 20, `rewind skips over the ad, got ${tb}`);
  step("rewind counts program time, not ad time");

  // Undo: jumps back to the ad and lets it play.
  await page.click("#toast button");
  const t0 = await time();
  assert.ok(Math.abs(t0 - AD_START) < 0.5, `undo returned to ad start, got ${t0}`);
  await page.waitForTimeout(1500);
  const t1 = await time();
  assert.ok(t1 > t0 + 0.8 && t1 < AD_END - 5, `ad plays after undo, got ${t1}`);
  step("undo replays the ad");

  // Clicking the scrubber into the ad is treated as intent to hear it.
  await page.reload();
  await page.click("[data-play]");
  await page.waitForFunction(() => (document.getElementById("audio") as HTMLAudioElement).duration > 0);
  const bar = (await page.locator("#p-bar").boundingBox())!;
  await page.mouse.click(bar.x + bar.width * ((AD_START + 3) / 60), bar.y + bar.height / 2);
  await page.waitForTimeout(1200);
  const t2 = await time();
  assert.ok(t2 > AD_START + 2 && t2 < AD_END - 5, `scrubbed-to ad not skipped, got ${t2}`);
  step("manual scrub into an ad is respected");

  // Turning skipping off in settings stops skipping.
  await page.goto(`${base}/#/settings`);
  await page.uncheck("#enabled");
  await setTime(AD_START - 0.5);
  await page.evaluate(() => (document.getElementById("audio") as HTMLAudioElement).play());
  await page.waitForTimeout(1500);
  const t3 = await time();
  assert.ok(t3 > AD_START && t3 < AD_END - 5, `no skip when disabled, got ${t3}`);
  step("skipping can be turned off");

  await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR ?? os.tmpdir(), "adless-e2e.png") });
  console.log("E2E passed");
} finally {
  await browser.close();
  server.close();
  await pub.close();
}
