import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Db } from "./db.ts";
import type { Pipeline } from "./pipeline.ts";
import { fetchFeed as defaultFetchFeed, searchPodcasts, type ParsedFeed } from "./feeds.ts";

export interface AppDeps {
  db: Db;
  pipeline: Pipeline;
  autoAnalyzeLatest: number;
  fetchFeed?: (url: string) => Promise<ParsedFeed>;
  staticDir?: string;
}

const MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
};

export function createApp(deps: AppDeps) {
  const { db, pipeline } = deps;
  const fetchFeed = deps.fetchFeed ?? defaultFetchFeed;
  const app = new Hono();

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: err.message }, 500);
  });

  // CSRF guard: other websites open in your browser must not be able to drive
  // this API (it spends API credits). Requiring a JSON content type forces a
  // CORS preflight we never approve; the Origin check covers the rest.
  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin && new URL(origin).host !== c.req.header("host")) return c.json({ error: "cross-origin request" }, 403);
      if (c.req.method !== "DELETE" && !c.req.header("content-type")?.startsWith("application/json")) {
        return c.json({ error: "content-type must be application/json" }, 415);
      }
    }
    await next();
  });

  /** Pull the feed, store new episodes, queue analysis for the newest ones. */
  async function refresh(feedUrl: string, analyzeLatest: number) {
    const feed = await fetchFeed(feedUrl);
    const podcast = db.upsertPodcast(feed.podcast);
    db.upsertEpisodes(podcast.id, feed.episodes);
    for (const ep of db.listEpisodes(podcast.id, analyzeLatest)) {
      if (ep.status === "none") pipeline.enqueue(ep.id);
    }
    return podcast;
  }

  app.get("/api/search", async (c) => {
    const q = c.req.query("q")?.trim();
    if (!q) return c.json([]);
    if (/^https?:\/\//i.test(q)) {
      const feed = await fetchFeed(q);
      return c.json([{ title: feed.podcast.title, author: feed.podcast.author ?? "", feedUrl: q, imageUrl: feed.podcast.imageUrl }]);
    }
    return c.json(await searchPodcasts(q));
  });

  app.get("/api/podcasts", (c) => c.json(db.listPodcasts()));

  app.post("/api/podcasts", async (c) => {
    const { feedUrl } = await c.req.json<{ feedUrl?: string }>();
    if (!feedUrl || !/^https?:\/\//i.test(feedUrl)) return c.json({ error: "feedUrl must be an http(s) URL" }, 400);
    return c.json(await refresh(feedUrl, deps.autoAnalyzeLatest), 201);
  });

  app.post("/api/podcasts/:id/refresh", async (c) => {
    const p = db.getPodcast(Number(c.req.param("id")));
    if (!p) return c.json({ error: "not found" }, 404);
    return c.json(await refresh(p.feedUrl, deps.autoAnalyzeLatest));
  });

  app.delete("/api/podcasts/:id", (c) => {
    db.deletePodcast(Number(c.req.param("id")));
    return c.body(null, 204);
  });

  app.get("/api/podcasts/:id/episodes", (c) => {
    const p = db.getPodcast(Number(c.req.param("id")));
    if (!p) return c.json({ error: "not found" }, 404);
    return c.json({ podcast: p, episodes: db.listEpisodes(p.id) });
  });

  app.get("/api/episodes/:id", (c) => {
    const ep = db.getEpisode(Number(c.req.param("id")));
    return ep ? c.json(ep) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/episodes/:id/analyze", async (c) => {
    const id = Number(c.req.param("id"));
    const ep = db.getEpisode(id);
    if (!ep) return c.json({ error: "not found" }, 404);
    const body = await c.req.json<{ force?: boolean }>().catch(() => ({ force: false }));
    if (body.force) pipeline.reanalyze(id);
    else pipeline.enqueue(id);
    return c.json(db.getEpisode(id), 202);
  });

  app.put("/api/episodes/:id/position", async (c) => {
    const { sec } = await c.req.json<{ sec: number }>();
    if (!Number.isFinite(sec) || sec < 0) return c.json({ error: "bad position" }, 400);
    db.setPosition(Number(c.req.param("id")), sec);
    return c.body(null, 204);
  });

  // Serve the exact file that was analyzed, with Range support for seeking.
  app.get("/api/episodes/:id/audio", async (c) => {
    const id = Number(c.req.param("id"));
    if (!db.getEpisode(id)) return c.json({ error: "not found" }, 404);
    const file = await pipeline.ensureAudio(id);
    const stat = fs.statSync(file);
    const size = stat.size;
    const type = MIME[path.extname(file).toLowerCase()] ?? "audio/mpeg";
    const headers: Record<string, string> = {
      "content-type": type,
      "accept-ranges": "bytes",
      "cache-control": "private, no-cache",
      // Changes if the file is ever re-downloaded, so the browser can't mix ranges of two versions.
      etag: `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`,
    };
    const range = c.req.header("range")?.match(/^bytes=(\d*)-(\d*)$/);
    if (!range || (!range[1] && !range[2])) {
      return new Response(fs.createReadStream(file) as any, { headers: { ...headers, "content-length": String(size) } });
    }
    let start = range[1] ? Number(range[1]) : NaN;
    let end = range[2] ? Number(range[2]) : size - 1;
    if (Number.isNaN(start)) {
      start = Math.max(0, size - end); // suffix range: last N bytes
      end = size - 1;
    }
    end = Math.min(end, size - 1);
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    return new Response(fs.createReadStream(file, { start, end }) as any, {
      status: 206,
      headers: { ...headers, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}` },
    });
  });

  if (deps.staticDir && fs.existsSync(deps.staticDir)) {
    app.use("/*", serveStatic({ root: path.relative(process.cwd(), deps.staticDir) }));
    app.get("*", (c) => c.html(fs.readFileSync(path.join(deps.staticDir!, "index.html"), "utf8")));
  }

  return { app, refreshAll: async () => {
    for (const p of db.listPodcasts()) {
      await refresh(p.feedUrl, deps.autoAnalyzeLatest).catch((e) => console.error(`refresh ${p.feedUrl}: ${e.message}`));
    }
  } };
}
