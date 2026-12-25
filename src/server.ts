import { once } from "node:events";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { connect, migrate } from "./db.ts";
import { dayOf } from "./freshness.ts";
import { refreshLogos } from "./logos.ts";

export async function start(env: Record<string, string | undefined>) {
  const { DATABASE_URL: databaseUrl, API_KEY: apiKey, TIMEZONE: timezone = "Europe/Berlin", PORT: port = "3000" } = env;
  const demo = env.DEMO === "1";
  if (!databaseUrl) throw new Error("DATABASE_URL is missing.");
  if (!apiKey || apiKey.length < 32) throw new Error("API_KEY is missing or has fewer than 32 characters.");
  try {
    dayOf(new Date(), timezone);
  } catch {
    throw new Error(`TIMEZONE is not a known time zone: ${timezone}`);
  }

  const sql = connect(databaseUrl);
  await migrate(sql);

  const app = createApp({ sql, apiKey, timezone, demo });
  // The demo has no password check, so it is never reachable from the network, whatever HOST says.
  const host = demo ? "127.0.0.1" : env.HOST || "127.0.0.1";
  const server = serve({ fetch: app.fetch, port: Number(port), hostname: host });
  await once(server, "listening");
  console.log(`listening on ${host}:${port}`);

  let timer: NodeJS.Timeout | undefined;
  if (!demo) {
    void refreshLogos(sql);
    timer = setInterval(() => void refreshLogos(sql), 6 * 60 * 60 * 1000);
  }

  return {
    sql,
    async stop() {
      clearInterval(timer);
      server.close();
      await Promise.race([once(server, "close"), new Promise((done) => setTimeout(done, 5000))]);
      await sql.end({ timeout: 2 });
    },
  };
}

if (import.meta.main) {
  try {
    const { stop } = await start(process.env);
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.once(signal, () => void stop().finally(() => process.exit(0)));
    }
  } catch (error) {
    console.error(`Could not start: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
