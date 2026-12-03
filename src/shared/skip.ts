// Pure playback-side skip logic, shared so it can be unit tested.
import type { AdCategory, AdSegment } from "./types.ts";

export interface SkipPrefs {
  enabled: boolean;
  categories: Record<AdCategory, boolean>;
  minConfidence: number;
}

export const DEFAULT_PREFS: SkipPrefs = {
  enabled: true,
  categories: { sponsor: true, self_promo: true, cross_promo: true },
  minConfidence: 0.5,
};

/** Ads closer together than this are skipped in one jump. */
export const CHAIN_GAP_SEC = 4;

/** Stable identity for an ad, independent of which filtered list it's in. */
export const adKey = (a: AdSegment) => `${a.start}-${a.end}`;

/** Ads that should be skipped under the given prefs, sorted by start. */
export function activeAds(ads: readonly AdSegment[], prefs: SkipPrefs): AdSegment[] {
  if (!prefs.enabled) return [];
  return ads
    .filter((a) => prefs.categories[a.category] && a.confidence >= prefs.minConfidence)
    .sort((a, b) => a.start - b.start);
}

/**
 * If `time` falls inside an active ad that the user hasn't allowed, return the
 * ad (so the caller can seek past it). Nearby ads are chained so one seek
 * clears the whole break.
 */
export function adAt(
  time: number,
  ads: readonly AdSegment[],
  allowed: ReadonlySet<string>,
): { ad: AdSegment; seekTo: number } | null {
  for (let i = 0; i < ads.length; i++) {
    const ad = ads[i]!;
    if (allowed.has(adKey(ad))) continue;
    // Small tolerance at the end so we never re-trigger right after seeking.
    if (time >= ad.start && time < ad.end - 0.25) {
      let seekTo = ad.end;
      for (let j = i + 1; j < ads.length; j++) {
        const next = ads[j]!;
        if (allowed.has(adKey(next)) || next.start > seekTo + CHAIN_GAP_SEC) break;
        seekTo = Math.max(seekTo, next.end);
      }
      return { ad, seekTo };
    }
  }
  return null;
}

/** Seconds until the next skippable ad starts, or null if none ahead. */
export function nextAdStart(time: number, ads: readonly AdSegment[], allowed: ReadonlySet<string>): number | null {
  for (const a of ads) {
    if (allowed.has(adKey(a))) continue;
    if (a.start > time) return a.start - time;
  }
  return null;
}

/**
 * Target for a relative jump that treats skipped ads as if they weren't
 * there, so rewinding 15 s from just after an ad lands 15 s of *program*
 * earlier instead of inside the ad (which would bounce you forward again).
 */
export function relativeTarget(time: number, delta: number, ads: readonly AdSegment[], allowed: ReadonlySet<string>): number {
  let t = time + delta;
  if (delta < 0) {
    for (let i = ads.length - 1; i >= 0; i--) {
      const a = ads[i]!;
      if (allowed.has(adKey(a)) || a.end > time) continue;
      if (t < a.end) t -= a.end - a.start; // crossed this ad: don't count its length
    }
  }
  return Math.max(0, t);
}
