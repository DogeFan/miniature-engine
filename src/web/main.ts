import type { Episode, Podcast, SearchResult } from "../shared/types.ts";
import { AD_CATEGORIES } from "../shared/types.ts";
import { api, esc, fmtTime } from "./api.ts";
import { currentEpisodeId, playEpisode, refreshPrefs, showToast, watchEpisode } from "./player.ts";
import { loadPrefs, savePrefs, totalSaved } from "./prefs.ts";

const view = document.getElementById("view")!;

async function route() {
  const hash = location.hash.slice(1) || "/";
  const [, page, id] = hash.split("/");
  view.innerHTML = `<p class="muted">Loading…</p>`;
  try {
    if (!page) await library();
    else if (page === "search") await search();
    else if (page === "podcast" && id) await podcastPage(Number(id));
    else if (page === "settings") settings();
    else view.innerHTML = `<p>Not found.</p>`;
  } catch (e) {
    view.innerHTML = `<p class="error">${esc((e as Error).message)}</p>`;
  }
}

async function library() {
  const pods = await api<Podcast[]>("/api/podcasts");
  if (!pods.length) {
    view.innerHTML = `<div class="empty"><h2>No podcasts yet</h2><p><a class="btn" href="#/search">Add a podcast</a></p></div>`;
    return;
  }
  view.innerHTML = `<h2>Library</h2><div class="grid">${pods
    .map(
      (p) => `<a class="tile" href="#/podcast/${p.id}">
        <img src="${esc(p.imageUrl)}" alt="" loading="lazy" /><span>${esc(p.title)}</span></a>`,
    )
    .join("")}</div>`;
}

async function search() {
  view.innerHTML = `<h2>Add a podcast</h2>
    <form id="sf" class="search"><input name="q" placeholder="Search, or paste an RSS feed URL" autofocus />
    <button class="btn">Search</button></form><div id="results"></div>`;
  const form = document.getElementById("sf") as HTMLFormElement;
  const results = document.getElementById("results")!;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const q = new FormData(form).get("q") as string;
    results.innerHTML = `<p class="muted">Searching…</p>`;
    try {
      const list = await api<SearchResult[]>(`/api/search?q=${encodeURIComponent(q)}`);
      results.innerHTML = list.length
        ? list
            .map(
              (r, i) => `<div class="row"><img src="${esc(r.imageUrl)}" alt="" loading="lazy" />
            <div class="grow"><b>${esc(r.title)}</b><div class="muted">${esc(r.author)}</div></div>
            <button class="btn" data-i="${i}">Subscribe</button></div>`,
            )
            .join("")
        : `<p class="muted">No results.</p>`;
      results.querySelectorAll<HTMLButtonElement>("button[data-i]").forEach((b) => {
        b.onclick = async () => {
          b.disabled = true;
          b.textContent = "Adding…";
          try {
            const p = await api<Podcast>("/api/podcasts", {
              method: "POST",
              body: JSON.stringify({ feedUrl: list[Number(b.dataset.i)]!.feedUrl }),
            });
            location.hash = `#/podcast/${p.id}`;
          } catch (err) {
            b.disabled = false;
            b.textContent = "Subscribe";
            showToast((err as Error).message);
          }
        };
      });
    } catch (err) {
      results.innerHTML = `<p class="error">${esc((err as Error).message)}</p>`;
    }
  };
}

const STATUS_BADGE: Record<Episode["status"], string> = {
  none: "",
  queued: "queued",
  downloading: "downloading",
  transcribing: "scanning",
  detecting: "scanning",
  done: "",
  error: "scan failed",
};

async function podcastPage(id: number) {
  const { podcast, episodes } = await api<{ podcast: Podcast; episodes: Episode[] }>(`/api/podcasts/${id}/episodes`);
  view.innerHTML = `<div class="pod-head"><img src="${esc(podcast.imageUrl)}" alt="" />
      <div><h2>${esc(podcast.title)}</h2><div class="muted">${esc(podcast.author)}</div>
      <p><button class="btn" id="refresh">Refresh</button> <button class="btn ghost" id="unsub">Unsubscribe</button></p></div></div>
    <ul class="episodes">${episodes.map((e) => episodeRow(e)).join("")}</ul>`;

  document.getElementById("refresh")!.onclick = async () => {
    await api(`/api/podcasts/${id}/refresh`, { method: "POST" });
    void route();
  };
  document.getElementById("unsub")!.onclick = async () => {
    if (!confirm(`Unsubscribe from ${podcast.title}?`)) return;
    await api(`/api/podcasts/${id}`, { method: "DELETE" });
    location.hash = "#/";
  };
  view.querySelectorAll<HTMLElement>("[data-play]").forEach((el) => {
    el.onclick = () => void playEpisode(episodes.find((e) => e.id === Number(el.dataset.play))!, podcast);
  });
  view.querySelectorAll<HTMLElement>("[data-scan]").forEach((el) => {
    el.onclick = async () => {
      await api(`/api/episodes/${el.dataset.scan}/analyze`, { method: "POST", body: JSON.stringify({ force: true }) });
      watchEpisode(Number(el.dataset.scan));
      void route();
    };
  });
}

function episodeRow(e: Episode) {
  const date = e.publishedAt ? new Date(e.publishedAt).toLocaleDateString() : "";
  const adSec = e.ads?.reduce((s, a) => s + a.end - a.start, 0) ?? 0;
  const adInfo =
    e.status === "done"
      ? e.ads?.length ? `<span class="badge ok">${e.ads.length} ad${e.ads.length > 1 ? "s" : ""} · ${fmtTime(adSec)}</span>` : `<span class="badge ok">ad-free</span>`
      : STATUS_BADGE[e.status] ? `<span class="badge">${STATUS_BADGE[e.status]}</span>` : "";
  const playing = currentEpisodeId() === e.id ? " playing" : "";
  return `<li class="ep${playing}">
    <button class="play-sm" data-play="${e.id}" aria-label="Play ${esc(e.title)}">▶</button>
    <div class="grow"><b>${esc(e.title)}</b>
      <div class="muted">${date}${e.durationSec ? ` · ${fmtTime(e.durationSec)}` : ""} ${adInfo}</div></div>
    ${e.status === "done" || e.status === "error" ? `<button class="link" data-scan="${e.id}" title="Scan again">↻</button>` : ""}
  </li>`;
}

function settings() {
  const p = loadPrefs();
  const names = { sponsor: "Sponsor ads", self_promo: "Show self-promotion", cross_promo: "Other podcasts' promos" };
  view.innerHTML = `<h2>Ad skipping</h2>
    <label class="check"><input type="checkbox" id="enabled" ${p.enabled ? "checked" : ""}/> Skip ads automatically</label>
    <fieldset><legend>Skip these</legend>${AD_CATEGORIES.map(
      (c) => `<label class="check"><input type="checkbox" data-cat="${c}" ${p.categories[c] ? "checked" : ""}/> ${names[c]}</label>`,
    ).join("")}</fieldset>
    <label>Only skip when at least <output id="cv">${Math.round(p.minConfidence * 100)}</output>% sure
      <input type="range" id="conf" min="0.3" max="0.95" step="0.05" value="${p.minConfidence}" /></label>
    <p class="muted">Time saved so far: <b>${fmtTime(totalSaved())}</b></p>`;
  const save = () => {
    const next = {
      enabled: (document.getElementById("enabled") as HTMLInputElement).checked,
      minConfidence: Number((document.getElementById("conf") as HTMLInputElement).value),
      categories: Object.fromEntries(
        [...view.querySelectorAll<HTMLInputElement>("[data-cat]")].map((i) => [i.dataset.cat, i.checked]),
      ) as typeof p.categories,
    };
    document.getElementById("cv")!.textContent = String(Math.round(next.minConfidence * 100));
    savePrefs(next);
    refreshPrefs();
  };
  view.querySelectorAll("input").forEach((i) => i.addEventListener("input", save));
}

window.addEventListener("hashchange", route);
void route();
