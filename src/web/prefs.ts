import { DEFAULT_PREFS, type SkipPrefs } from "../shared/skip.ts";

const KEY = "skipPrefs";

export function loadPrefs(): SkipPrefs {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return p ? { ...DEFAULT_PREFS, ...p, categories: { ...DEFAULT_PREFS.categories, ...p.categories } } : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(p: SkipPrefs) {
  localStorage.setItem(KEY, JSON.stringify(p));
}

export function recordSaved(sec: number) {
  localStorage.setItem("savedSec", String(totalSaved() + sec));
}

export function totalSaved(): number {
  return Number(localStorage.getItem("savedSec") ?? 0);
}
