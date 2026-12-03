// Audio player with automatic ad skipping.
import type { AdSegment, Episode, Podcast } from "../shared/types.ts";
import { activeAds, adAt, adKey, nextAdStart, relativeTarget } from "../shared/skip.ts";
import { loadPrefs, recordSaved } from "./prefs.ts";
import { api, fmtTime } from "./api.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const audio = $<HTMLAudioElement>("audio");
const SPEEDS = [1, 1.2, 1.5, 1.75, 2, 0.8];

let episode: Episode | null = null;
let podcast: Podcast | null = null;
let ads: AdSegment[] = []; // active (skippable) ads under current prefs
let allowed = new Set<string>(); // adKey()s of ads the user chose to hear
let ourSeek = false; // true while a seek we initiated is in flight
let precise: number | undefined;
let poll: number | undefined;
let lastSave = 0;
let toastTimer: number | undefined;

export function currentEpisodeId() {
  return episode?.id ?? null;
}

export async function playEpisode(ep: Episode, pod: Podcast | null) {
  episode = ep;
  podcast = pod;
  allowed = new Set();
  ourSeek = false;
  clearTimeout(precise);
  $("toast").hidden = true; // an Undo from the previous episode must not act on this one
  // Swap the source first so skip checks never compare old audio with new ads.
  audio.src = `/api/episodes/${ep.id}/audio`;
  applyAds(ep.ads);
  $("player").hidden = false;
  $("p-title").textContent = ep.title;
  $<HTMLImageElement>("p-art").src = ep.imageUrl ?? pod?.imageUrl ?? "";
  renderStatus();

  if (ep.status === "none" || ep.status === "error") {
    void api<Episode>(`/api/episodes/${ep.id}/analyze`, { method: "POST", body: "{}" }).then(onEpisodeUpdate);
  }
  startPolling();

  audio.playbackRate = Number(localStorage.getItem("speed") ?? 1);
  $("p-speed").textContent = `${audio.playbackRate}×`;
  const resumeAt = ep.positionSec > 5 && (!ep.durationSec || ep.positionSec < ep.durationSec - 30) ? ep.positionSec : 0;
  audio.addEventListener(
    "loadedmetadata",
    () => {
      seek(resumeAt);
      checkSkip();
    },
    { once: true },
  );
  setupMediaSession();
  await audio.play().catch(() => {}); // autoplay may be blocked until a gesture
}

/** Called whenever prefs change so the skip list is recomputed. */
export function refreshPrefs() {
  if (episode) applyAds(episode.ads);
}

function applyAds(list: AdSegment[] | null) {
  ads = activeAds(list ?? [], loadPrefs());
  renderMarkers();
  checkSkip();
}

function onEpisodeUpdate(ep: Episode) {
  if (!episode || ep.id !== episode.id) return;
  const changed = JSON.stringify(ep.ads) !== JSON.stringify(episode.ads);
  episode = ep;
  if (changed) applyAds(ep.ads);
  renderStatus();
}

/** The library started a re-scan; follow it if it's the episode playing. */
export function watchEpisode(id: number) {
  if (episode?.id !== id) return;
  episode = { ...episode, status: "queued" };
  renderStatus();
  startPolling();
}

function startPolling() {
  clearInterval(poll);
  poll = window.setInterval(async () => {
    if (!episode) return;
    if (episode.status === "done" || episode.status === "error") return clearInterval(poll);
    onEpisodeUpdate(await api<Episode>(`/api/episodes/${episode.id}`));
  }, 3000);
}

function seek(t: number) {
  if (audio.readyState < 1) return; // no metadata yet: a seek would never fire "seeked"
  ourSeek = true;
  audio.currentTime = t;
}

function checkSkip() {
  if (!episode || !ads.length || audio.readyState < 1) return schedulePrecise();
  const hit = adAt(audio.currentTime, ads, allowed);
  if (hit) {
    const skipped = hit.seekTo - audio.currentTime;
    const key = adKey(hit.ad);
    const from = hit.ad.start;
    const epId = episode.id;
    seek(hit.seekTo);
    recordSaved(skipped);
    const what = hit.ad.advertiser ? `${label(hit.ad.category)} (${hit.ad.advertiser})` : label(hit.ad.category);
    showToast(`Skipped ${fmtTime(skipped)} ${what}`, "Undo", () => {
      if (episode?.id !== epId) return;
      allowed.add(key);
      seek(from);
    });
  }
  schedulePrecise();
}

/** `timeupdate` fires only ~4×/s; a timer lands the skip on the exact frame. */
function schedulePrecise() {
  clearTimeout(precise);
  if (audio.paused || !ads.length) return;
  const wait = nextAdStart(audio.currentTime, ads, allowed);
  if (wait !== null && wait < 5) {
    precise = window.setTimeout(checkSkip, (wait / audio.playbackRate) * 1000 + 10);
  }
}

const label = (c: AdSegment["category"]) =>
  c === "sponsor" ? "ad" : c === "self_promo" ? "self-promo" : "podcast promo";

// --- audio events -----------------------------------------------------------

audio.addEventListener("timeupdate", () => {
  checkSkip();
  renderProgress();
  if (episode && Date.now() - lastSave > 10_000) {
    lastSave = Date.now();
    void api(`/api/episodes/${episode.id}/position`, { method: "PUT", body: JSON.stringify({ sec: audio.currentTime }) });
  }
});
audio.addEventListener("seeking", () => {
  if (ourSeek) return;
  // The listener scrubbed into an ad on purpose: let them hear it.
  const hit = ads.find((a) => audio.currentTime >= a.start && audio.currentTime < a.end);
  if (hit) allowed.add(adKey(hit));
});
audio.addEventListener("emptied", () => (ourSeek = false));
audio.addEventListener("seeked", () => {
  ourSeek = false;
  schedulePrecise();
});
audio.addEventListener("play", () => {
  $("p-play").textContent = "❚❚";
  $("p-play").setAttribute("aria-label", "Pause");
  checkSkip();
});
audio.addEventListener("pause", () => {
  $("p-play").textContent = "▶";
  $("p-play").setAttribute("aria-label", "Play");
  clearTimeout(precise);
});
audio.addEventListener("ratechange", schedulePrecise);
audio.addEventListener("waiting", () => renderStatus("Buffering…"));
audio.addEventListener("playing", () => renderStatus());
audio.addEventListener("error", () => renderStatus("Couldn't load audio"));

// --- controls ---------------------------------------------------------------

const skipBy = (d: number) => {
  // Relative jumps aren't "I want to hear this ad"; rewinds skip over ads in program time.
  seek(Math.min(audio.duration || Infinity, relativeTarget(audio.currentTime, d, ads, allowed)));
  checkSkip();
};
$("p-play").onclick = () => (audio.paused ? audio.play() : audio.pause());
$("p-back").onclick = () => skipBy(-15);
$("p-fwd").onclick = () => skipBy(30);
$("p-speed").onclick = () => {
  const next = SPEEDS[(SPEEDS.indexOf(audio.playbackRate) + 1) % SPEEDS.length]!;
  audio.playbackRate = next;
  localStorage.setItem("speed", String(next));
  $("p-speed").textContent = `${next}×`;
};
$("p-bar").onclick = (e) => {
  const r = $("p-bar").getBoundingClientRect();
  if (audio.duration) audio.currentTime = ((e.clientX - r.left) / r.width) * audio.duration; // user seek
};
document.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement).closest("input, textarea") || !episode) return;
  if (e.code === "Space") (e.preventDefault(), audio.paused ? audio.play() : audio.pause());
  if (e.code === "ArrowLeft") skipBy(-15);
  if (e.code === "ArrowRight") skipBy(30);
});

/** Lock screen, headphones, and car controls. */
function setupMediaSession() {
  if (!("mediaSession" in navigator) || !episode) return;
  const art = episode.imageUrl ?? podcast?.imageUrl;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: episode.title,
    artist: podcast?.title ?? "",
    artwork: art ? [{ src: art, sizes: "512x512" }] : [],
  });
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", () => void audio.play());
  ms.setActionHandler("pause", () => audio.pause());
  ms.setActionHandler("seekbackward", (d) => skipBy(-(d.seekOffset ?? 15)));
  ms.setActionHandler("seekforward", (d) => skipBy(d.seekOffset ?? 30));
  // Many cars and headsets only expose prev/next track buttons.
  ms.setActionHandler("previoustrack", () => skipBy(-15));
  ms.setActionHandler("nexttrack", () => skipBy(30));
  ms.setActionHandler("seekto", (d) => {
    if (d.seekTime != null) audio.currentTime = d.seekTime;
  });
}

// --- rendering --------------------------------------------------------------

function renderProgress() {
  const d = audio.duration || episode?.durationSec || 0;
  $("p-fill").style.width = d ? `${(audio.currentTime / d) * 100}%` : "0";
  $("p-cur").textContent = fmtTime(audio.currentTime);
  $("p-dur").textContent = d ? `-${fmtTime(d - audio.currentTime)}` : "";
  if ("mediaSession" in navigator && d && Number.isFinite(d)) {
    try {
      navigator.mediaSession.setPositionState({ duration: d, position: Math.min(audio.currentTime, d), playbackRate: audio.playbackRate });
    } catch {}
  }
}

function renderMarkers() {
  const d = audio.duration || episode?.durationSec || 0;
  const el = $("p-ads");
  el.innerHTML = "";
  if (!d) return;
  for (const a of ads) {
    const m = document.createElement("div");
    m.className = `p-ad ${a.category}`;
    m.style.left = `${(a.start / d) * 100}%`;
    m.style.width = `${((a.end - a.start) / d) * 100}%`;
    m.title = `${label(a.category)}${a.advertiser ? ` · ${a.advertiser}` : ""} (${fmtTime(a.start)}–${fmtTime(a.end)})`;
    el.append(m);
  }
}
audio.addEventListener("durationchange", renderMarkers);

const STATUS_TEXT: Record<Episode["status"], string> = {
  none: "Not analyzed",
  queued: "Queued for ad scan…",
  downloading: "Downloading…",
  transcribing: "Scanning for ads (transcribing)…",
  detecting: "Scanning for ads (finding ad breaks)…",
  done: "",
  error: "Ad scan failed",
};

function renderStatus(override?: string) {
  if (!episode) return;
  let text = override ?? STATUS_TEXT[episode.status];
  if (!override && episode.status === "done") {
    const total = ads.reduce((s, a) => s + a.end - a.start, 0);
    text = loadPrefs().enabled
      ? ads.length ? `${ads.length} ad break${ads.length > 1 ? "s" : ""} · skipping ${fmtTime(total)}` : "No ads found"
      : "Ad skipping off";
  }
  if (!override && episode.status === "error" && episode.error) text += `: ${episode.error}`;
  $("p-status").textContent = text;
}

export function showToast(msg: string, action?: string, onAction?: () => void) {
  const t = $("toast");
  t.innerHTML = "";
  t.append(msg);
  if (action && onAction) {
    const b = document.createElement("button");
    b.textContent = action;
    b.onclick = () => {
      onAction();
      t.hidden = true;
    };
    t.append(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 6000);
}
