import { XMLParser } from "fast-xml-parser";
import { config } from "./config.ts";
import { safeFetch } from "./net.ts";
import type { Episode, Podcast, SearchResult } from "../shared/types.ts";

export type ParsedEpisode = Omit<Episode, "id" | "podcastId" | "status" | "error" | "ads" | "positionSec">;
export interface ParsedFeed {
  podcast: Omit<Podcast, "id">;
  episodes: ParsedEpisode[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  textNodeName: "#text",
  processEntities: true,
  htmlEntities: true,
});

const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === "string" || typeof v === "number") return String(v).trim() || null;
  if (typeof v === "object" && "#text" in (v as object)) return text((v as any)["#text"]);
  return null;
};

/** Parses "3600", "61:05", "1:01:05" into seconds. */
export function parseDuration(v: unknown): number | null {
  const s = text(v);
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function parseFeed(xml: string, feedUrl: string): ParsedFeed {
  const doc = parser.parse(xml);
  const ch = doc?.rss?.channel;
  if (!ch) throw new Error("Not an RSS podcast feed");
  const channelImage = ch["itunes:image"]?.["@href"] ?? text(ch.image?.url);

  const episodes: ParsedEpisode[] = [];
  for (const item of arr<any>(ch.item)) {
    const enclosure = arr<any>(item.enclosure).find((e) => e?.["@url"]);
    if (!enclosure) continue;
    const audioUrl: string = enclosure["@url"];
    const guid = text(item.guid) ?? audioUrl;
    const pub = text(item.pubDate);
    const date = pub ? new Date(pub) : null;
    episodes.push({
      guid,
      title: text(item.title) ?? "Untitled episode",
      publishedAt: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
      durationSec: parseDuration(item["itunes:duration"]),
      audioUrl,
      description: text(item["itunes:summary"]) ?? text(item.description),
      imageUrl: item["itunes:image"]?.["@href"] ?? null,
    });
  }

  return {
    podcast: {
      feedUrl,
      title: text(ch.title) ?? feedUrl,
      author: text(ch["itunes:author"]),
      imageUrl: channelImage ?? null,
      description: text(ch.description) ?? text(ch["itunes:summary"]),
    },
    episodes,
  };
}

export async function fetchFeed(feedUrl: string): Promise<ParsedFeed> {
  const res = await safeFetch(feedUrl, 30_000);
  if (!res.ok) throw new Error(`Feed request failed: HTTP ${res.status}`);
  return parseFeed(await res.text(), feedUrl);
}

/** Podcast directory search via the public iTunes Search API. */
export async function searchPodcasts(term: string): Promise<SearchResult[]> {
  const url = new URL("https://itunes.apple.com/search");
  url.searchParams.set("media", "podcast");
  url.searchParams.set("entity", "podcast");
  url.searchParams.set("limit", "25");
  url.searchParams.set("term", term);
  const res = await fetch(url, { headers: { "user-agent": config.userAgent }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Search failed: HTTP ${res.status}`);
  const body = (await res.json()) as { results: any[] };
  return body.results
    .filter((r) => r.feedUrl)
    .map((r) => ({
      title: r.collectionName ?? r.trackName,
      author: r.artistName ?? "",
      feedUrl: r.feedUrl,
      imageUrl: r.artworkUrl600 ?? r.artworkUrl100 ?? null,
    }));
}
