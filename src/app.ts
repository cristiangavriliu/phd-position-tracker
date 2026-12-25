import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { etag } from "hono/etag";
import { exportData, importData, storeConfig } from "./admin.ts";
import { history, markSeen, overview, setBadge } from "./dashboard.ts";
import { type Sql, write } from "./db.ts";
import { dayOf } from "./freshness.ts";
import { refreshLogos } from "./logos.ts";
import { ApiError } from "./schemas.ts";
import { scannerState, startRun, storeRatings, storeResult } from "./scanner.ts";

export type Settings = { sql: Sql; apiKey: string; timezone: string; demo: boolean; now?: () => Date };

const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; style-src-attr 'unsafe-inline'; "
    + "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};

const sha256 = (text: string) => createHash("sha256").update(text).digest();

const answer = (c: Context, error: ApiError) =>
  c.json({ error: { code: error.code, message: error.message, details: error.details } }, error.status);

const readJson = async (c: Context): Promise<unknown> => {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "bad_json", "The body is not valid JSON.");
  }
};

function idOf(c: Context): number {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) throw new ApiError(404, "not_found", "There is nothing with this id.");
  return id;
}

function runIdOf(c: Context): string {
  const id = c.req.param("id") ?? "";
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new ApiError(422, "invalid", "The run id must be a UUID.", [{ path: "uuid", problem: "Is not a UUID" }]);
  }
  return id.toLowerCase();
}

/** Browsers send Sec-Fetch-Site or Origin with every write. Another website cannot change them. */
const sameOrigin: MiddlewareHandler = async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const site = c.req.header("Sec-Fetch-Site");
    const origin = c.req.header("Origin");
    const same = site !== undefined ? site === "same-origin"
      : origin !== undefined && URL.canParse(origin) && new URL(origin).host === c.req.header("Host");
    if (!same) throw new ApiError(403, "forbidden", "Only the dashboard itself can change something here.");
  }
  await next();
};

export function createApp({ sql, apiKey, timezone, demo, now = () => new Date() }: Settings): Hono {
  const app = new Hono();
  const expectedKey = sha256(apiKey);

  app.use(async (c, next) => {
    const start = performance.now();
    await next();
    for (const [name, value] of Object.entries(HEADERS)) if (!c.res.headers.has(name)) c.res.headers.set(name, value);
    if (!c.res.headers.has("Cache-Control")) {
      c.res.headers.set("Cache-Control", /^\/(api|healthz)(\/|$)/.test(c.req.path) ? "no-store" : "no-cache");
    }
    if (c.req.path !== "/healthz" || c.res.status !== 200) {
      const { pathname } = new URL(c.req.url); // still encoded, so it cannot add lines to the log
      console.log(`${c.req.method} ${pathname} ${c.res.status} ${Math.round(performance.now() - start)}ms`);
    }
  });

  app.onError((error, c) => {
    if (error instanceof ApiError) return answer(c, error);
    console.error(error.stack ?? String(error));
    return c.json({ error: { code: "internal", message: "Something went wrong.", details: [] } }, 500);
  });
  app.notFound((c) => answer(c, new ApiError(404, "not_found", "There is nothing at this address.")));

  app.get("/healthz", async (c) => {
    await sql`select 1`;
    return c.json({ ok: true });
  });

  // Everything below needs a password that the proxy has checked. The app only sees whether there is one.
  app.use(async (c, next) => {
    if (!demo && !/^Basic +[A-Za-z0-9+/]+=*$/i.test(c.req.header("Authorization") ?? "")) {
      throw new ApiError(401, "unauthorized", "The proxy in front of this app must ask for a password.");
    }
    await next();
  });

  const withKey: MiddlewareHandler = async (c, next) => {
    if (!timingSafeEqual(sha256(c.req.header("X-API-Key") ?? ""), expectedKey)) {
      throw new ApiError(401, "unauthorized", "The X-API-Key header is missing or wrong.");
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && !/^application\/json *(;|$)/i.test(c.req.header("Content-Type") ?? "")) {
      throw new ApiError(415, "unsupported_type", "Send application/json.");
    }
    await next();
  };
  app.use("/api/scanner/*", withKey);
  app.use("/api/admin/*", withKey);
  app.use("/api/postings/*", sameOrigin);
  app.use("/api/*", bodyLimit({
    maxSize: 5 * 1024 * 1024,
    onError: () => { throw new ApiError(413, "too_large", "The body is larger than 5 MB."); },
  }));

  app.get("/api/scanner/state", async (c) => c.json(await scannerState(sql, dayOf(now(), timezone))));
  app.put("/api/scanner/runs/:id", async (c) => {
    const [id, data] = [runIdOf(c), await readJson(c)];
    const created = await write(sql, (tx) => startRun(tx, timezone, id, data));
    return c.json({ id }, created ? 201 : 200);
  });
  app.put("/api/scanner/runs/:id/result", async (c) => {
    const [id, data] = [runIdOf(c), await readJson(c)];
    return c.json(await write(sql, (tx) => storeResult(tx, timezone, id, data, now())));
  });
  app.put("/api/scanner/ratings", async (c) => {
    const data = await readJson(c);
    return c.json(await write(sql, (tx) => storeRatings(tx, data, now())));
  });

  app.put("/api/admin/config", async (c) => {
    const data = await readJson(c);
    const counts = await write(sql, (tx) => storeConfig(tx, data));
    if (!demo) void refreshLogos(sql);
    return c.json(counts);
  });
  app.post("/api/admin/import", async (c) => {
    const flag = c.req.query("dry_run");
    // Any other value than 0 counts as a dry run, the harmless side.
    const dryRun = flag !== undefined && flag !== "0";
    return c.json(await importData(sql, await readJson(c), { dryRun, demo, timezone, now: now() }) as object);
  });
  app.get("/api/admin/export", async (c) => c.json(await exportData(sql, dayOf(now(), timezone))));

  app.get("/api/overview", async (c) => c.json(await overview(sql, timezone, now())));
  app.get("/api/postings/:id", async (c) => c.json(await history(sql, timezone, idOf(c))));
  app.put("/api/postings/:id/badge", async (c) => {
    const [id, data] = [idOf(c), await readJson(c)];
    return c.json(await write(sql, (tx) => setBadge(tx, id, data, now())));
  });
  app.put("/api/postings/:id/seen", async (c) => {
    await markSeen(sql, idOf(c), now());
    return c.body(null, 204);
  });
  app.get("/api/institutions/:id/logo", async (c) => {
    const [logo] = await sql<{ logo_bytes: Buffer<ArrayBuffer> | null; logo_type: string }[]>`
      select logo_bytes, logo_type from institutions where id = ${idOf(c)}`;
    if (!logo?.logo_bytes) throw new ApiError(404, "not_found", "There is no logo.");
    return c.body(logo.logo_bytes, 200, {
      "Content-Type": logo.logo_type,
      "Cache-Control": "private, max-age=86400",
      // An SVG can carry scripts.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  });
  app.all("/api/*", (c) => c.notFound());

  app.use(etag());
  app.use(serveStatic({ root: join(import.meta.dirname, "../public") }));
  return app;
}
