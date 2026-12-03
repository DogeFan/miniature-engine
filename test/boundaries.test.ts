import { describe, expect, it } from "vitest";
import { mergeAds, refine, snap, toTimeRanges } from "../src/server/boundaries.ts";
import type { TranscriptSegment } from "../src/server/transcribe.ts";

const segs: TranscriptSegment[] = Array.from({ length: 20 }, (_, i) => ({ start: i * 10, end: i * 10 + 10, text: `s${i}` }));
const det = (first: number, last: number, extra = {}) => ({
  first_segment: first, last_segment: last, category: "sponsor" as const, confidence: 0.9, advertiser: null, evidence: "", ...extra,
});

describe("toTimeRanges", () => {
  it("maps indices to times and clamps bad ranges", () => {
    const r = toTimeRanges({ ads: [det(2, 4), det(18, 99), det(7, 5), det(50, 60)] }, segs);
    expect(r.map((a) => [a.start, a.end])).toEqual([[20, 50], [180, 200], [50, 80]]);
  });
  it("clamps confidence and blanks empty advertiser", () => {
    const [a] = toTimeRanges({ ads: [det(1, 1, { confidence: 3, advertiser: "  " })] }, segs);
    expect(a!.confidence).toBe(1);
    expect(a!.advertiser).toBeNull();
  });
});

describe("snap", () => {
  it("moves to the nearest silence midpoint within the window", () => {
    expect(snap(20, [{ start: 18.5, end: 19.5 }, { start: 30, end: 31 }])).toBe(19);
  });
  it("leaves the edge alone when no silence is close", () => {
    expect(snap(20, [{ start: 25, end: 26 }])).toBe(20);
  });
});

describe("mergeAds", () => {
  it("merges same-category ads separated by a small gap", () => {
    const m = mergeAds([
      { start: 10, end: 40, category: "sponsor", confidence: 0.9, advertiser: "A" },
      { start: 42, end: 50, category: "sponsor", confidence: 0.7, advertiser: "B" },
      { start: 52, end: 60, category: "self_promo", confidence: 0.8, advertiser: null },
      { start: 100, end: 120, category: "sponsor", confidence: 0.8, advertiser: null },
    ]);
    expect(m.map((a) => [a.start, a.end, a.category])).toEqual([[10, 50, "sponsor"], [52, 60, "self_promo"], [100, 120, "sponsor"]]);
    expect(m[0]).toMatchObject({ confidence: 0.9, advertiser: "A, B" });
  });
});

describe("refine", () => {
  it("snaps, extends pre-roll/post-roll, and drops tiny ads", () => {
    const out = refine(
      { ads: [det(0, 1), det(5, 5), det(19, 19), det(10, 10, { first_segment: 10, last_segment: 10 })] },
      segs.map((s, i) => (i === 10 ? { ...s, end: s.start + 3 } : s)),
      [{ start: 59.2, end: 60.6 }],
      198.5,
    );
    // pre-roll starts at 0; seg 5 end 60 snaps to 59.9; seg 19 runs to the file end; 3s ad dropped
    expect(out.map((a) => [a.start, a.end])).toEqual([[0, 20], [50, 59.9], [190, 198.5]]);
  });
});
