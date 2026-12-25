import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { start } from "../src/server.ts";
import { BASIC, KEY, result, testApp } from "./helper.ts";

const { app, call, clock, sql } = await testApp();
const id = randomUUID();

const routes: [method: string, path: string, kind: "open" | "page" | "write" | "key"][] = [
  ["GET", "/healthz", "open"],
  ["GET", "/", "page"], ["GET", "/nothing-here", "page"], ["GET", "/api/nothing-here", "page"],
  ["GET", "/api/overview", "page"], ["GET", "/api/postings/1", "page"], ["GET", "/api/institutions/1/logo", "page"],
  ["PUT", "/api/postings/1/badge", "write"], ["PUT", "/api/postings/1/seen", "write"],
  ["GET", "/api/scanner/state", "key"], ["PUT", `/api/scanner/runs/${id}`, "key"], ["PUT", `/api/scanner/runs/${id}/result`, "key"],
  ["PUT", "/api/scanner/ratings", "key"], ["PUT", "/api/scanner/nothing-here", "key"],
  ["PUT", "/api/admin/config", "key"], ["POST", "/api/admin/import", "key"], ["GET", "/api/admin/export", "key"],
];

test("access: only the expected combination of password and key gets past the door", async () => {
  const key = { "X-API-Key": KEY };
  const cases: [name: string, headers: Record<string, string>, opens: string[]][] = [
    ["nothing", {}, ["open"]],
    ["key only", key, ["open"]],
    ["Bearer instead of Basic", { Authorization: `Bearer ${KEY}`, ...key }, ["open"]],
    ["empty Basic", { Authorization: "Basic ", ...key }, ["open"]],
    ["Basic only", BASIC, ["open", "page", "write"]],
    ["Basic and wrong key", { ...BASIC, "X-API-Key": `${KEY.slice(0, -1)}x` }, ["open", "page", "write"]],
    ["Basic and key", { ...BASIC, ...key }, ["open", "page", "write", "key"]],
  ];
  for (const [name, headers, opens] of cases) {
    for (const [method, path, kind] of routes) {
      const response = await app.request(path, {
        method, body: method === "GET" ? undefined : "{", // broken JSON, so nothing is ever changed here
        headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers },
      });
      const label = `${name}: ${method} ${path} -> ${response.status}`;
      assert.equal(response.status !== 401, opens.includes(kind), label);
      assert.equal(response.headers.get("WWW-Authenticate"), null, label);
      assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", label);
      assert.match(response.headers.get("Content-Security-Policy")!, /default-src 'self'.*frame-ancestors 'none'/, label);
      assert.equal(response.headers.get("X-Robots-Tag"), "noindex", label);
      if (path.startsWith("/api")) assert.equal(response.headers.get("Cache-Control"), "no-store", label);
      if (response.status === 401) assert.match(await response.text(), /"code":"unauthorized"/, label);
    }
  }
});

test("demo mode needs no password, but still the key", async () => {
  const demo = await testApp({ demo: true, config: false });
  assert.equal((await demo.app.request("/api/overview")).status, 200);
  assert.equal((await demo.app.request("/api/admin/export")).status, 401);
});

test("browser writes must come from the dashboard itself", async () => {
  const cases: [headers: Record<string, string>, allowed: boolean][] = [
    [{ "Sec-Fetch-Site": "same-origin" }, true],
    [{ "Sec-Fetch-Site": "same-site", Origin: "https://app.example" }, false],
    [{ "Sec-Fetch-Site": "cross-site" }, false],
    [{ "Sec-Fetch-Site": "none" }, false],
    [{ Origin: "https://app.example" }, true],
    [{ Origin: "https://app.example.evil.example" }, false],
    [{ Origin: "null" }, false],
    [{}, false],
  ];
  for (const [headers, allowed] of cases) {
    for (const path of ["/api/postings/999/seen", "/api/postings/999/badge"]) {
      const response = await app.request(path, { method: "PUT", body: '{"badge":null}', headers: { ...BASIC, Host: "app.example", ...headers } });
      assert.equal(response.status, allowed ? 404 : 403, `${path} ${JSON.stringify(headers)}`);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
    }
  }
});

test("bad requests get the right status", async () => {
  assert.equal((await call("PUT", "/api/scanner/ratings", "{")).status, 400);
  assert.equal((await call("PUT", "/api/scanner/ratings", "{}", { "Content-Type": "text/plain" })).status, 415);
  const large = await call("PUT", "/api/scanner/ratings", JSON.stringify({ ratings: "x".repeat(5 * 1024 * 1024) }));
  assert.deepEqual([large.status, large.body.error.code], [413, "too_large"]);
  assert.equal((await call("PUT", "/api/scanner/runs/no-uuid", {})).status, 422);
  assert.equal((await call("GET", "/api/postings/99999999999")).status, 404);
  assert.equal((await call("GET", "/api/postings/1%20or%201=1")).status, 404);
  const unknown = await call("PUT", "/api/scanner/ratings", { ratings: [], extra: 1 });
  assert.deepEqual(unknown.body.error.details, [{ path: "extra", problem: "Unknown field" }]);
});

test("only files from public/ are served", async () => {
  const page = await call("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Type")!, /^text\/html/);
  for (const path of ["/../package.json", "/..%2fpackage.json", "/%2e%2e/package.json", "/..%5cpackage.json", "/%2e%2e%2fsrc%2fapp.ts", "/etc/passwd"]) {
    assert.equal((await call("GET", path)).status, 404, path);
  }
});

test("the log has neither secrets nor bodies, and an internal error tells nothing", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  t.mock.method(console, "error", (line: string) => lines.push(line));
  const data = result(0, {}, [], { baseline_site_ids: ["body-text"] });
  await call("PUT", `/api/scanner/runs/${id}/result?query-text`, data);
  assert.match(lines[0], new RegExp(`^PUT /api/scanner/runs/${id}/result 422 \\d+ms$`));

  const now = clock.now;
  clock.now = new Date(NaN);
  const broken = await call("GET", "/api/overview");
  clock.now = now;
  assert.equal(broken.status, 500);
  assert.deepEqual(broken.body, { error: { code: "internal", message: "Something went wrong.", details: [] } });
  assert.doesNotMatch(lines.join("\n"), new RegExp(`${KEY}|dGVzdDp0ZXN0|query-text|body-text`));
});

test("start: refuses missing settings, and listens on the local machine unless told otherwise", async (t) => {
  const { DATABASE_URL } = process.env;
  await assert.rejects(start({ API_KEY: KEY }), /DATABASE_URL is missing/);
  await assert.rejects(start({ DATABASE_URL }), /API_KEY is missing/);
  await assert.rejects(start({ DATABASE_URL, API_KEY: "x".repeat(31) }), /fewer than 32/);
  await assert.rejects(start({ DATABASE_URL, API_KEY: KEY, TIMEZONE: "Moon/Crater" }), /TIMEZONE/);

  // Its own database, so that a DATABASE_URL from outside gets no tables.
  const [{ name }] = await sql<{ name: string }[]>`select current_database() as name`;
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${name}`;
  for (const [env, host] of [[{}, "127.0.0.1"], [{ HOST: "0.0.0.0" }, "0.0.0.0"], [{ HOST: "0.0.0.0", DEMO: "1" }, "127.0.0.1"]] as const) {
    const log = t.mock.method(console, "log", () => {});
    const server = await start({ DATABASE_URL: url.href, API_KEY: KEY, PORT: "0", ...env });
    await server.stop();
    assert.deepEqual(log.mock.calls[0].arguments, [`listening on ${host}:0`]);
    log.mock.restore();
  }
});
