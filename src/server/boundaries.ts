// Turn the model's segment ranges into precise, skippable time ranges.
import type { AdSegment } from "../shared/types.ts";
import type { Detection } from "./detect.ts";
import type { SpeakerTurn, TranscriptSegment } from "./transcribe.ts";
import type { Silence } from "./audio.ts";

export const MIN_AD_SEC = 5; // anything shorter is likely a false positive
export const MERGE_GAP_SEC = 4; // ads this close together become one skip
export const SNAP_WINDOW_SEC = 2.5; // how far we'll move an edge to land on silence

/** Map segment indices to times, discard invalid ranges. */
export function toTimeRanges(det: Detection, segs: TranscriptSegment[]): AdSegment[] {
  const out: AdSegment[] = [];
  for (const a of det.ads) {
    const lo = Math.max(0, Math.min(a.first_segment, a.last_segment));
    const hi = Math.min(segs.length - 1, Math.max(a.first_segment, a.last_segment));
    if (lo > hi || !segs[lo] || !segs[hi]) continue;
    out.push({
      start: segs[lo].start,
      end: segs[hi].end,
      category: a.category,
      confidence: Math.min(1, Math.max(0, a.confidence)),
      advertiser: a.advertiser?.trim() || null,
    });
  }
  return out;
}

/**
 * Move an edge to the midpoint of the nearest silence. Transcript timestamps
 * are often a second or two off, and ad breaks are bracketed by short pauses,
 * so cutting mid-silence avoids clipping the first or last word of the show.
 */
export function snap(t: number, silences: readonly Silence[], window = SNAP_WINDOW_SEC): number {
  let best = t;
  let bestDist = Infinity;
  for (const s of silences) {
    const mid = (s.start + s.end) / 2;
    const d = Math.abs(mid - t);
    if (d <= window && d < bestDist) {
      best = mid;
      bestDist = d;
    }
  }
  return best;
}

/** Times where the active speaker changes (midpoint of the handover). */
export function speakerChanges(turns: readonly SpeakerTurn[]): number[] {
  const sorted = [...turns].sort((a, b) => a.start - b.start);
  const out: number[] = [];
  let cur = sorted[0];
  for (const b of sorted.slice(1)) {
    if (!cur || b.end <= cur.end) continue; // brief interjection inside a longer turn: not a handover
    if (b.speaker !== cur.speaker) out.push((Math.min(cur.end, b.start) + Math.max(cur.end, b.start)) / 2);
    cur = b;
  }
  return out;
}

/** Prefer a silence; fall back to a speaker change; else keep the transcript time. */
export function snapEdge(t: number, silences: readonly Silence[], changes: readonly number[]): number {
  const s = snap(t, silences);
  if (s !== t) return s;
  let best = t;
  let bestDist = Infinity;
  for (const c of changes) {
    const d = Math.abs(c - t);
    if (d <= SNAP_WINDOW_SEC && d < bestDist) (best = c), (bestDist = d);
  }
  return best;
}

export function mergeAds(ads: AdSegment[], gap = MERGE_GAP_SEC): AdSegment[] {
  const sorted = [...ads].sort((a, b) => a.start - b.start);
  const out: AdSegment[] = [];
  for (const a of sorted) {
    const prev = out[out.length - 1];
    // Only same-category ads merge, so per-category prefs still apply; the
    // player chains adjacent ads of any enabled category into one skip.
    if (prev && prev.category === a.category && a.start - prev.end <= gap) {
      prev.end = Math.max(prev.end, a.end);
      prev.confidence = Math.max(prev.confidence, a.confidence);
      prev.advertiser = prev.advertiser && a.advertiser && prev.advertiser !== a.advertiser
        ? `${prev.advertiser}, ${a.advertiser}`
        : (prev.advertiser ?? a.advertiser);
    } else {
      out.push({ ...a });
    }
  }
  return out;
}

export function refine(
  det: Detection,
  segs: TranscriptSegment[],
  silences: readonly Silence[],
  durationSec: number | null,
  turns: readonly SpeakerTurn[] = [],
): AdSegment[] {
  const changes = speakerChanges(turns);
  const snapped = toTimeRanges(det, segs).map((a) => {
    let start = snapEdge(a.start, silences, changes);
    let end = snapEdge(a.end, silences, changes);
    if (durationSec) end = Math.min(end, durationSec);
    // An ad that runs to (almost) the end of the file: skip to the very end.
    if (durationSec && durationSec - end < 3) end = durationSec;
    if (start < 1.5) start = 0; // pre-roll
    return { ...a, start: round(start), end: round(end) };
  });
  return mergeAds(snapped).filter((a) => a.end - a.start >= MIN_AD_SEC);
}

const round = (n: number) => Math.round(n * 100) / 100;
