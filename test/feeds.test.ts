import { describe, expect, it } from "vitest";
import { parseDuration, parseFeed } from "../src/server/feeds.ts";
import { parseSilences } from "../src/server/audio.ts";

const xml = `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
<channel>
  <title>Test &amp; Show</title><itunes:author>Host</itunes:author>
  <itunes:image href="https://x/art.jpg"/>
  <description><![CDATA[About <b>it</b>]]></description>
  <item><title>Ep 2</title><guid isPermaLink="false">g2</guid><pubDate>Tue, 02 Dec 2025 10:00:00 GMT</pubDate>
    <enclosure url="https://x/2.mp3" type="audio/mpeg" length="1"/><itunes:duration>1:02:03</itunes:duration>
    <description>Sponsored by Acme</description></item>
  <item><title>No audio</title></item>
  <item><title>Ep 1</title><enclosure url="https://x/1.mp3" type="audio/mpeg"/><itunes:duration>95</itunes:duration></item>
</channel></rss>`;

describe("parseFeed", () => {
  it("extracts podcast and episodes with audio", () => {
    const f = parseFeed(xml, "https://x/feed");
    expect(f.podcast).toMatchObject({ title: "Test & Show", author: "Host", imageUrl: "https://x/art.jpg" });
    expect(f.episodes).toHaveLength(2);
    expect(f.episodes[0]).toMatchObject({ guid: "g2", durationSec: 3723, audioUrl: "https://x/2.mp3", description: "Sponsored by Acme" });
    expect(f.episodes[0]!.publishedAt).toBe("2025-12-02T10:00:00.000Z");
    expect(f.episodes[1]).toMatchObject({ guid: "https://x/1.mp3", durationSec: 95, publishedAt: null });
  });
  it("rejects non-RSS", () => {
    expect(() => parseFeed("<html/>", "u")).toThrow();
  });
});

describe("parseDuration", () => {
  it.each([["3600", 3600], ["61:05", 3665], ["1:01:05", 3665], ["", null], ["abc", null]])("%s", (i, o) => {
    expect(parseDuration(i)).toBe(o);
  });
});

describe("parseSilences", () => {
  it("pairs start/end lines", () => {
    const s = parseSilences("[silencedetect] silence_start: 19.8\n[silencedetect] silence_end: 20.6 | silence_duration: 0.8\nsilence_start: -0.01\nsilence_end: 0.5");
    expect(s).toEqual([{ start: 19.8, end: 20.6 }, { start: 0, end: 0.5 }]);
  });
});
