// Types shared by the server and the web client.

export const AD_CATEGORIES = [
  "sponsor", // paid ad read by the host or a pre-recorded/dynamically inserted spot
  "self_promo", // the show plugging its own merch, Patreon, tour, newsletter
  "cross_promo", // promo for a different podcast
] as const;
export type AdCategory = (typeof AD_CATEGORIES)[number];

export interface AdSegment {
  start: number; // seconds
  end: number; // seconds
  category: AdCategory;
  confidence: number; // 0..1
  advertiser: string | null;
}

export type AnalysisStatus = "none" | "queued" | "downloading" | "transcribing" | "detecting" | "done" | "error";

export interface Podcast {
  id: number;
  feedUrl: string;
  title: string;
  author: string | null;
  imageUrl: string | null;
  description: string | null;
}

export interface Episode {
  id: number;
  podcastId: number;
  guid: string;
  title: string;
  publishedAt: string | null;
  durationSec: number | null;
  audioUrl: string;
  description: string | null;
  imageUrl: string | null;
  status: AnalysisStatus;
  error: string | null;
  ads: AdSegment[] | null;
  positionSec: number;
}

export interface SearchResult {
  title: string;
  author: string;
  feedUrl: string;
  imageUrl: string | null;
}
