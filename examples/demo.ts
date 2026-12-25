import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { addDays, dayOf } from "../src/freshness.ts";
import { start } from "../src/server.ts";
import { startPostgres } from "./embedded-postgres.ts";

const port = process.env.PORT ?? "8080";
const timezone = process.env.TIMEZONE ?? "Europe/Berlin";
const apiKey = process.env.API_KEY ?? randomBytes(24).toString("hex");

/** In demo.json "D-3" means three days ago and "D-3T06:40" that day at 06:40, so the demo always looks current. */
function withDates(json: string, now: Date): string {
  const today = dayOf(now, timezone);
  return json.replace(/"D([+-]\d+)(?:T(\d\d:\d\d))?"/g, (_, days, clock) => {
    const day = addDays(today, Number(days));
    if (!clock) return `"${day}"`;
    const name = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" })
      .formatToParts(new Date(`${day}T12:00:00Z`)).find((part) => part.type === "timeZoneName")!.value;
    const time = new Date(`${day}T${clock}:00${name.slice(3) || "Z"}`);
    return `"${(time < now ? time : now).toISOString()}"`; // early in the morning today's run would be in the future
  });
}

async function send(method: string, path: string, body: string) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, body, headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
  });
  if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
}

// Find out before the folder is deleted, another demo may be using it.
const probe = createServer().listen(Number(port), "127.0.0.1");
try {
  await once(probe, "listening");
} catch {
  console.error(`Port ${port} is already in use. Try another one, for example: PORT=${Number(port) + 1} npm run demo`);
  process.exit(1);
}
probe.close();
await once(probe, "close");

const folder = join(import.meta.dirname, "../.demo-db", port);
await rm(folder, { recursive: true, force: true });
const postgres = await startPostgres(folder);
const app = await start({ DATABASE_URL: postgres.url, API_KEY: apiKey, TIMEZONE: timezone, PORT: port, DEMO: "1" });

const read = (name: string) => readFile(join(import.meta.dirname, name), "utf8");
await send("PUT", "/api/admin/config", await read("config.example.json"));
await send("POST", "/api/admin/import", withDates(await read("demo.json"), new Date()));

// The addresses in the example config do not exist, so the demo brings its own logos. One institution has none.
const logos = {
  "Universität Lindenfurt": `<path fill="#2f7d4f" d="M32 6c14 10 20 20 20 30a20 20 0 0 1-40 0C12 26 18 16 32 6z"/><path stroke="#fff" stroke-width="3" d="M32 20v38"/>`,
  "Technische Universität Auental": `<rect width="64" height="64" rx="12" fill="#1f5f8b"/><path fill="none" stroke="#fff" stroke-width="5" d="M8 40c8-8 16-8 24 0s16 8 24 0M8 26c8-8 16-8 24 0s16 8 24 0"/>`,
  "Hochschule Mühlenau": `<circle cx="32" cy="32" r="30" fill="#c2622d"/><path stroke="#fff" stroke-width="6" d="M14 14l36 36M50 14L14 50"/>`,
  "Universität Kranichstedt": `<path fill="#6b4fa0" d="M4 6h56v30c0 14-14 20-28 24C18 56 4 50 4 36z"/><circle cx="32" cy="28" r="10" fill="#fff"/>`,
};
for (const [name, shapes] of Object.entries(logos)) {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${shapes}</svg>`);
  await app.sql`update institutions set logo_bytes = ${svg}, logo_type = 'image/svg+xml', logo_fetched_at = now() where name = ${name}`;
}

console.log(`\nThe demo is ready: http://127.0.0.1:${port}\nStop it with Ctrl+C.\n`);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => void app.stop().then(postgres.stop).finally(() => process.exit(0)));
}
