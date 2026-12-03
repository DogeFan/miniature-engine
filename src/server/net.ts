// Outbound fetch for user-supplied URLs (feeds, enclosures): http(s) only,
// no private/loopback addresses (SSRF), redirects re-checked hop by hop,
// and a hard timeout so one stuck host can't stall the analysis queue.
import { lookup } from "node:dns/promises";
import net from "node:net";
import { config } from "./config.ts";

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

async function assertPublic(url: URL) {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`Unsupported URL scheme: ${url.protocol}`);
  if (config.allowPrivateHosts) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addrs.some((a) => isPrivateAddress(a.address))) throw new Error(`Refusing to fetch private address: ${url.hostname}`);
}

export async function safeFetch(input: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = new URL(input);
  for (let hop = 0; hop < 8; hop++) {
    await assertPublic(url);
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      signal,
      headers: { "user-agent": config.userAgent, ...init.headers },
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel();
      url = new URL(loc, url);
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects");
}
