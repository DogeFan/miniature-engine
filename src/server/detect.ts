// Ad detection: Claude reads the timestamped transcript and marks ad spans.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { config } from "./config.ts";
import type { SpeakerTurn, TranscriptSegment } from "./transcribe.ts";
import { AD_CATEGORIES } from "../shared/types.ts";

export const DetectionSchema = z.object({
  ads: z.array(
    z.object({
      first_segment: z.number().int(),
      last_segment: z.number().int(),
      category: z.enum(AD_CATEGORIES),
      confidence: z.number(),
      advertiser: z.string().nullable(),
      evidence: z.string(),
    }),
  ),
});
export type Detection = z.infer<typeof DetectionSchema>;

export interface EpisodeContext {
  podcastTitle: string;
  episodeTitle: string;
  description: string | null;
  turns?: SpeakerTurn[];
}

export type Detector = (segments: TranscriptSegment[], ctx: EpisodeContext) => Promise<Detection>;

const SYSTEM = `You find advertising inside podcast transcripts so a player can skip it automatically.

The transcript is split into numbered segments with start times. Return every ad break as a range of segment numbers (inclusive).

What counts:
- sponsor: any paid promotion. Pre-recorded or dynamically inserted spots (often an abrupt change of voice, topic or production style, sometimes several in a row), and host-read sponsor reads ("this episode is brought to you by…", promo codes, vanity URLs, "go to example.com/show").
- self_promo: the show selling itself — Patreon/premium tiers, merch, live tour dates, newsletters, "rate and review us", other shows from the same host when pitched like an ad.
- cross_promo: a trailer or pitch for a different podcast.

Boundaries matter more than anything else, because the listener hears whatever you leave in and loses whatever you cut by mistake:
- Start the range at the segment where the ad begins, including the host's lead-in ("we'll be right back", "but first, a word from…").
- End the range at the last segment of the ad, including the hand-back ("and now, back to the show") but not the content that follows.
- Merge back-to-back ads into one range when nothing but ads lies between them; give it the category of the majority.
- Never mark editorial content: interviews, the guest discussing their own work as part of the conversation, news about products that isn't paid for, or the episode's intro/outro music and credits.

Use the show notes: they often list the episode's sponsors by name, which helps you spot host-read ads.
When segments carry speaker labels (S1, S2, …), a voice that appears only briefly between stretches of the regular hosts is a strong sign of an inserted ad; labels come from automatic voice clustering and can be imperfect.
confidence is your probability (0–1) that the whole range is advertising. If a range is only partly an ad, narrow it instead of lowering confidence.
If there are no ads, return an empty list.`;

const fmt = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return `${h ? `${h}:` : ""}${String(m).padStart(h ? 2 : 1, "0")}:${String(sec).padStart(2, "0")}`;
};

/** Speaker with the most overlap for each segment (null if none). */
export function speakerOf(segments: TranscriptSegment[], turns: SpeakerTurn[] | undefined): (number | null)[] {
  return segments.map((s) => {
    let best: number | null = null;
    let bestOverlap = 0;
    for (const t of turns ?? []) {
      const o = Math.min(s.end, t.end) - Math.max(s.start, t.start);
      if (o > bestOverlap) (bestOverlap = o), (best = t.speaker);
    }
    return best;
  });
}

export function renderTranscript(segments: TranscriptSegment[], turns?: SpeakerTurn[]): string {
  const spk = speakerOf(segments, turns);
  const label = new Set(spk.filter((x) => x !== null)).size > 1;
  return segments
    .map((s, i) => `[${i}] (${fmt(s.start)})${label && spk[i] !== null ? ` S${spk[i]! + 1}:` : ""} ${s.text}`)
    .join("\n");
}

let client: Anthropic | null = null;

export const claudeDetector: Detector = async (segments, ctx) => {
  if (segments.length === 0) return { ads: [] };
  client ??= new Anthropic();
  const notes = (ctx.description ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 6000);
  const response = await client.beta.messages.parse({
    model: config.adModel,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: betaZodOutputFormat(DetectionSchema) },
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content:
          `<podcast>${ctx.podcastTitle}</podcast>\n<episode>${ctx.episodeTitle}</episode>\n` +
          `<show_notes>${notes || "(none)"}</show_notes>\n\n<transcript segments="${segments.length}">\n` +
          `${renderTranscript(segments, ctx.turns)}\n</transcript>`,
      },
    ],
  });
  if (response.stop_reason === "refusal") throw new Error("Ad detection request was declined");
  if (response.stop_reason === "max_tokens") throw new Error("Ad detection output was truncated");
  if (!response.parsed_output) throw new Error("Ad detection returned no parseable output");
  return response.parsed_output;
};
