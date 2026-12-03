import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { AdSegment, AnalysisStatus, Episode, Podcast } from "../shared/types.ts";

export type Db = ReturnType<typeof openDb>;

export function openDb(file: string) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS podcasts (
      id INTEGER PRIMARY KEY,
      feed_url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      author TEXT,
      image_url TEXT,
      description TEXT,
      subscribed INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS episodes (
      id INTEGER PRIMARY KEY,
      podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
      guid TEXT NOT NULL,
      title TEXT NOT NULL,
      published_at TEXT,
      duration_sec REAL,
      audio_url TEXT NOT NULL,
      description TEXT,
      image_url TEXT,
      status TEXT NOT NULL DEFAULT 'none',
      error TEXT,
      ads_json TEXT,
      transcript_json TEXT,
      audio_file TEXT,
      position_sec REAL NOT NULL DEFAULT 0,
      UNIQUE (podcast_id, guid)
    );
  `);

  const toPodcast = (r: any): Podcast => ({
    id: r.id,
    feedUrl: r.feed_url,
    title: r.title,
    author: r.author,
    imageUrl: r.image_url,
    description: r.description,
  });
  const toEpisode = (r: any): Episode => ({
    id: r.id,
    podcastId: r.podcast_id,
    guid: r.guid,
    title: r.title,
    publishedAt: r.published_at,
    durationSec: r.duration_sec,
    audioUrl: r.audio_url,
    description: r.description,
    imageUrl: r.image_url,
    status: r.status,
    error: r.error,
    ads: r.ads_json ? JSON.parse(r.ads_json) : null,
    positionSec: r.position_sec,
  });

  return {
    raw: db,
    upsertPodcast(p: Omit<Podcast, "id">): Podcast {
      db.prepare(
        `INSERT INTO podcasts (feed_url, title, author, image_url, description) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(feed_url) DO UPDATE SET title=excluded.title, author=excluded.author,
           image_url=excluded.image_url, description=excluded.description, subscribed=1`,
      ).run(p.feedUrl, p.title, p.author, p.imageUrl, p.description);
      return toPodcast(db.prepare(`SELECT * FROM podcasts WHERE feed_url = ?`).get(p.feedUrl));
    },
    listPodcasts(): Podcast[] {
      return db.prepare(`SELECT * FROM podcasts WHERE subscribed = 1 ORDER BY title COLLATE NOCASE`).all().map(toPodcast);
    },
    getPodcast(id: number): Podcast | null {
      const r = db.prepare(`SELECT * FROM podcasts WHERE id = ?`).get(id);
      return r ? toPodcast(r) : null;
    },
    deletePodcast(id: number) {
      db.prepare(`DELETE FROM podcasts WHERE id = ?`).run(id);
    },
    /** Insert new episodes; returns ids of episodes that didn't exist before. */
    upsertEpisodes(podcastId: number, eps: Omit<Episode, "id" | "podcastId" | "status" | "error" | "ads" | "positionSec">[]): number[] {
      const created: number[] = [];
      const insert = db.prepare(
        `INSERT INTO episodes (podcast_id, guid, title, published_at, duration_sec, audio_url, description, image_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(podcast_id, guid) DO UPDATE SET title=excluded.title, published_at=excluded.published_at,
           duration_sec=COALESCE(episodes.duration_sec, excluded.duration_sec), audio_url=excluded.audio_url,
           description=excluded.description, image_url=excluded.image_url
         RETURNING id`,
      );
      const exists = db.prepare(`SELECT 1 FROM episodes WHERE podcast_id = ? AND guid = ?`);
      for (const e of eps) {
        const isNew = !exists.get(podcastId, e.guid);
        const r = insert.get(podcastId, e.guid, e.title, e.publishedAt, e.durationSec, e.audioUrl, e.description, e.imageUrl) as {
          id: number;
        };
        if (isNew) created.push(r.id);
      }
      return created;
    },
    listEpisodes(podcastId: number, limit = 200): Episode[] {
      return db
        .prepare(`SELECT * FROM episodes WHERE podcast_id = ? ORDER BY published_at DESC, id DESC LIMIT ?`)
        .all(podcastId, limit)
        .map(toEpisode);
    },
    getEpisode(id: number): Episode | null {
      const r = db.prepare(`SELECT * FROM episodes WHERE id = ?`).get(id);
      return r ? toEpisode(r) : null;
    },
    getAudioFile(id: number): string | null {
      const r = db.prepare(`SELECT audio_file FROM episodes WHERE id = ?`).get(id) as { audio_file: string | null } | undefined;
      return r?.audio_file ?? null;
    },
    setAudioFile(id: number, file: string, durationSec: number | null) {
      db.prepare(`UPDATE episodes SET audio_file = ?, duration_sec = COALESCE(?, duration_sec) WHERE id = ?`).run(file, durationSec, id);
    },
    setStatus(id: number, status: AnalysisStatus, error: string | null = null) {
      db.prepare(`UPDATE episodes SET status = ?, error = ? WHERE id = ?`).run(status, error, id);
    },
    setTranscript(id: number, transcript: unknown) {
      db.prepare(`UPDATE episodes SET transcript_json = ? WHERE id = ?`).run(JSON.stringify(transcript), id);
    },
    getTranscript<T>(id: number): T | null {
      const r = db.prepare(`SELECT transcript_json FROM episodes WHERE id = ?`).get(id) as { transcript_json: string | null } | undefined;
      return r?.transcript_json ? (JSON.parse(r.transcript_json) as T) : null;
    },
    /** New audio bytes invalidate everything derived from the old ones. */
    resetAnalysis(id: number) {
      db.prepare(`UPDATE episodes SET transcript_json = NULL, ads_json = NULL WHERE id = ?`).run(id);
    },
    setAds(id: number, ads: AdSegment[]) {
      db.prepare(`UPDATE episodes SET ads_json = ?, status = 'done', error = NULL WHERE id = ?`).run(JSON.stringify(ads), id);
    },
    setPosition(id: number, sec: number) {
      db.prepare(`UPDATE episodes SET position_sec = ? WHERE id = ?`).run(sec, id);
    },
    /** Jobs interrupted by a restart go back to the queue. */
    pendingJobs(): number[] {
      return db
        .prepare(`SELECT id FROM episodes WHERE status IN ('queued','downloading','transcribing','detecting') ORDER BY id`)
        .all()
        .map((r: any) => r.id);
    },
  };
}
