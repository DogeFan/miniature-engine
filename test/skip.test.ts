import { describe, expect, it } from "vitest";
import { activeAds, adAt, DEFAULT_PREFS, nextAdStart } from "../src/shared/skip.ts";
import type { AdSegment } from "../src/shared/types.ts";

const ad = (start: number, end: number, extra: Partial<AdSegment> = {}): AdSegment => ({
  start, end, category: "sponsor", confidence: 0.9, advertiser: null, ...extra,
});

describe("activeAds", () => {
  it("filters by category, confidence and master switch, sorted", () => {
    const ads = [ad(100, 130), ad(10, 40, { category: "self_promo" }), ad(200, 230, { confidence: 0.3 })];
    expect(activeAds(ads, DEFAULT_PREFS).map((a) => a.start)).toEqual([10, 100]);
    expect(activeAds(ads, { ...DEFAULT_PREFS, categories: { ...DEFAULT_PREFS.categories, self_promo: false } })).toHaveLength(1);
    expect(activeAds(ads, { ...DEFAULT_PREFS, enabled: false })).toEqual([]);
  });
});

describe("adAt", () => {
  const ads = [ad(0, 30), ad(100, 130), ad(130.5, 160), ad(300, 320)];
  it("returns null outside ads", () => {
    expect(adAt(50, ads, new Set())).toBeNull();
  });
  it("skips pre-roll from the very start", () => {
    expect(adAt(0, ads, new Set())?.seekTo).toBe(30);
  });
  it("chains back-to-back ads into one seek", () => {
    expect(adAt(101, ads, new Set())?.seekTo).toBe(160);
  });
  it("respects ads the listener allowed", () => {
    expect(adAt(101, ads, new Set([1]))).toBeNull();
    expect(adAt(101, ads, new Set([2]))?.seekTo).toBe(130);
  });
  it("does not re-trigger at the tail of an ad", () => {
    expect(adAt(319.9, ads, new Set())).toBeNull();
  });
  it("nextAdStart finds the next unskipped ad", () => {
    expect(nextAdStart(50, ads, new Set())).toBe(50);
    expect(nextAdStart(50, ads, new Set([1, 2]))).toBe(250);
    expect(nextAdStart(400, ads, new Set())).toBeNull();
  });
});
