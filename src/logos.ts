import { lookup } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Sql } from "./db.ts";

const MAX_BYTES = 512 * 1024;
const TIMEOUT = 5000;
const MAX_REDIRECTS = 5;

// Addresses that are not on the public internet (IANA special-purpose registries).
const special = new BlockList();
for (const [net, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) special.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special.addSubnet(net, prefix, "ipv6");
// Only 2000::/3 is public at all. This also refuses ::1, fc00::, fe80:: and IPv4 addresses written as ::ffff:127.0.0.1.
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !special.check(address, "ipv4");
  return version === 6 && publicV6.check(address, "ipv6") && !special.check(address, "ipv6");
}

type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;
const resolveHost: Resolve = (host) => lookup(host, { all: true });

/** Looks the host up once. The connection then uses exactly the addresses that were checked. */
export async function checkedAddresses(host: string, resolve: Resolve = resolveHost) {
  const name = host.replace(/^\[|\]$/g, "");
  const addresses = isIP(name) ? [{ address: name, family: isIP(name) }] : await resolve(name);
  if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) throw new Error("not a public address");
  return addresses;
}

export function redirectTarget(original: URL, current: URL, location: string): URL {
  const target = new URL(location, current);
  if (target.hostname !== original.hostname && !target.hostname.endsWith(`.${original.hostname}`)) throw new Error("redirect to another host");
  return target;
}

/** The type comes from the content, never from the name or the header. */
export function imageType(bytes: Buffer): string | null {
  const starts = (hex: string) => bytes.subarray(0, hex.length / 2).toString("hex") === hex;
  if (starts("89504e470d0a1a0a")) return "image/png";
  if (starts("ffd8ff")) return "image/jpeg";
  if (starts("52494646") && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (starts("00000100")) return "image/x-icon";
  // Every part can match in one way only. Otherwise a few comments in a row would block the server for minutes.
  if (/^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?(?:(?:<!--(?:(?!-->)[\s\S])*-->|<!DOCTYPE[^>[]*(?:\[[^\]]*\][^>]*)?>)\s*)*<svg[\s>]/i.test(bytes.toString("utf8"))) return "image/svg+xml";
  return null;
}

async function get(url: URL, signal: AbortSignal, resolve?: Resolve): Promise<IncomingMessage> {
  if (url.protocol !== "https:") throw new Error("not https");
  const addresses = await checkedAddresses(url.hostname, resolve);
  const options: RequestOptions = {
    signal,
    agent: false,
    headers: { "user-agent": "phd-position-tracker", accept: "image/*" },
    lookup: (_host, { all }, callback) => (all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family)),
  };
  return new Promise((done, fail) => request(url, options, done).on("error", fail).end());
}

export async function downloadLogo(address: string, resolve?: Resolve): Promise<{ bytes: Buffer; type: string }> {
  const original = new URL(address);
  const signal = AbortSignal.timeout(TIMEOUT); // for all redirects together
  let url = original;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const response = await get(url, signal, resolve);
    try {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        url = redirectTarget(original, url, response.headers.location);
        continue;
      }
      if (status !== 200) throw new Error(`status ${status}`);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error("too large");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const type = imageType(bytes);
      if (!type) throw new Error("not an image");
      return { bytes, type };
    } finally {
      response.destroy();
    }
  }
  throw new Error("too many redirects");
}

let busy: Promise<void> | null = null;

/** Runs in the background and never throws. A second call while it is busy waits for the first and looks again. */
export function refreshLogos(sql: Sql, download = downloadLogo): Promise<void> {
  const next = (busy ?? Promise.resolve()).then(() => refreshAll(sql, download)).catch((error) => {
    console.error(`logos: ${error instanceof Error ? error.message : "failed"}`);
  });
  busy = next;
  return next;
}

async function refreshAll(sql: Sql, download: typeof downloadLogo): Promise<void> {
  // After a failure the next try is a day later.
  const due = await sql<{ id: number; logo_url: string }[]>`
    select id, logo_url from institutions
    where logo_url is not null and (logo_tried_at is null or
      (logo_tried_at < now() - interval '1 day' and (logo_fetched_at is null or logo_fetched_at < now() - interval '30 days')))
    order by id`;
  for (const { id, logo_url } of due) {
    // Noted before the download, so that a file that stops the server is not loaded again after every restart.
    await sql`update institutions set logo_tried_at = now() where id = ${id} and logo_url = ${logo_url}`;
    try {
      const { bytes, type } = await download(logo_url);
      // The address may have changed in the meantime, then this logo is no longer wanted.
      await sql`
        update institutions set logo_bytes = ${bytes}, logo_type = ${type}, logo_fetched_at = now()
        where id = ${id} and logo_url = ${logo_url}`;
    } catch (error) {
      console.error(`logo of institution ${id}: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
}
