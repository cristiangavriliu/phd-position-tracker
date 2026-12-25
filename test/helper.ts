import { randomUUID } from "node:crypto";
import { after } from "node:test";
import { createApp } from "../src/app.ts";
import { connect, migrate } from "../src/db.ts";
import { addDays } from "../src/freshness.ts";

console.log = () => {}; // the request log

export const KEY = "test-key-test-key-test-key-test-key";
export const BASIC = { Authorization: "Basic dGVzdDp0ZXN0" };
export const TODAY = "2025-06-18"; // a Wednesday, in the past, because times in the future are refused
export const day = (offset: number) => addDays(TODAY, offset);
export const at = (offset: number, clock = "18:00") => `${day(offset)}T${clock}:00+02:00`;

export const CONFIG = {
  sites: [
    { id: 1, name: "Portal one", urls: ["https://one.example.org"] },
    { id: 2, name: "Portal two", urls: ["https://two.example.org"] },
    { id: 3, name: "Old portal", urls: ["https://three.example.org"], active: false },
  ],
  institutions: [{ name: "Example University", city: "Exampletown" }],
  rubric: {
    version: 1, strong: 7, possible: 3.5, excluded_cap: 3,
    parts: [
      { key: "topic", name: "Topic", levels: [{ key: "core", label: "Core", points: 5 }, { key: "none", label: "None", points: 0, zero_total: true }] },
      { key: "methods", name: "Methods", levels: [{ key: "fits", label: "Fits", points: 3 }, { key: "other", label: "Other", points: 0 }] },
    ],
    exclusions: [{ key: "doctorate_required", label: "Needs a finished doctorate" }],
  },
};

export const rating = (topic = "core", methods = "fits", exclusions: string[] = []) => ({
  rubric_version: 1, exclusions, basis: "ad_read",
  parts: { topic: { level: topic, reason: "Because." }, methods: { level: methods, reason: "" } },
});

export const posting = (external_id: string, more: object = {}) => ({
  external_id, site_id: 1, institution: "Example University", title: `Position ${external_id}`,
  link: `https://one.example.org/${external_id}`, ...more,
});

/** A result with good checks of both active sites. `seen` has the ids per site. */
export const result = (offset: number, seen: Record<number, string[]>, postings: object[] = [], more: object = {}) => ({
  started_at: at(offset), finished_at: at(offset, "18:20"), baseline_site_ids: [] as number[],
  checks: [1, 2].map((site_id) => ({
    site_id, outcome: "ok", checked_at: at(offset, "18:10"), content_as_of: at(offset, "18:10"),
    listed_count: seen[site_id]?.length ?? 0, seen: seen[site_id] ?? [], message: null,
  })) as Record<string, unknown>[],
  postings, ...more,
});

/** An app with its own empty database. The database is dropped at the end of the test file. */
export async function testApp({ demo = false, config = true } = {}) {
  const name = `tracker_test_${randomUUID().replaceAll("-", "")}`;
  const server = connect(process.env.DATABASE_URL!);
  await server`create database ${server(name)}`;
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  const sql = connect(url.href);
  after(async () => {
    await sql.end();
    await server`drop database ${server(name)}`;
    await server.end();
  });
  await migrate(sql);

  const clock = { now: new Date(at(0, "20:00")) };
  const app = createApp({ sql, apiKey: KEY, timezone: "Europe/Berlin", demo, now: () => clock.now });

  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await app.request(path, {
      method,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      headers: { ...BASIC, "X-API-Key": KEY, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers },
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text.startsWith("{") ? JSON.parse(text) : text };
  };
  const send = (data: unknown, id: string = randomUUID()) => call("PUT", `/api/scanner/runs/${id}/result`, data);
  const overview = async () => (await call("GET", "/api/overview")).body;
  const find = async (title: string) => (await overview()).postings.find((item: { title: string }) => item.title === title);
  const state = async (id: string) =>
    (await call("GET", "/api/scanner/state")).body.postings.find((item: { external_id: string }) => item.external_id === id);
  /** Everything that a refused request must leave alone. */
  const dump = async () => JSON.stringify([
    await sql`select * from postings order by id`, await sql`select * from posting_ids order by external_id`,
    await sql`select * from ratings order by posting_id`, await sql`select * from posting_changes order by id`,
    await sql`select * from badges order by id`, await sql`select * from scan_runs order by id`,
    await sql`select * from site_checks order by run_id, site_id`, await sql`select id, name from institutions order by id`,
  ]);
  if (config) await call("PUT", "/api/admin/config", CONFIG);
  return { app, sql, clock, call, send, overview, find, state, dump };
}
