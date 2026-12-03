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

/** Ads that should be skipped under the given prefs, sorted by start. */
export function activeAds(ads: readonly AdSegment[], prefs: SkipPrefs): AdSegment[] {
  if (!prefs.enabled) return [];
  return ads
    .filter((a) => prefs.categories[a.category] && a.confidence >= prefs.minConfidence)
    .sort((a, b) => a.start - b.start);
}

/**
 * If `time` falls inside an active ad that the user hasn't allowed, return the
 * ad (so the caller can seek to its end). Back-to-back ads are chained so one
 * seek clears the whole break.
 */
export function adAt(
  time: number,
  ads: readonly AdSegment[],
  allowed: ReadonlySet<number>,
): { ad: AdSegment; index: number; seekTo: number } | null {
  for (let i = 0; i < ads.length; i++) {
    const ad = ads[i]!;
    if (allowed.has(i)) continue;
    // Small tolerance at the end so we never re-trigger right after seeking.
    if (time >= ad.start && time < ad.end - 0.25) {
      let seekTo = ad.end;
      for (let j = i + 1; j < ads.length; j++) {
        const next = ads[j]!;
        if (allowed.has(j) || next.start > seekTo + 1) break;
        seekTo = Math.max(seekTo, next.end);
      }
      return { ad, index: i, seekTo };
    }
  }
  return null;
}

/** Seconds until the next skippable ad starts, or null if none ahead. */
export function nextAdStart(time: number, ads: readonly AdSegment[], allowed: ReadonlySet<number>): number | null {
  for (let i = 0; i < ads.length; i++) {
    if (allowed.has(i)) continue;
    if (ads[i]!.start > time) return ads[i]!.start - time;
  }
  return null;
}
