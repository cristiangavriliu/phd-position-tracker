import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { at, CONFIG, day, posting, rating, result, testApp } from "./helper.ts";

const item = (external_id: string, more: object = {}) =>
  posting(external_id, { first_seen_on: day(-30), last_seen_on: day(0), ...more });

const raw = { b: 1, a: { odd: "\u0000 <script>", list: [1.5, null] } };
const data = {
  as_of: day(0),
  postings: [
    item("a", {
      former_ids: ["a-old"], detail_link: "https://one.example.org/a/details", deadline_on: day(20), note: "A remark.", rating: rating(),
      badges: [{ badge: "interested", at: at(-9) }, { badge: "applied", at: at(-8) }],
      changes: [{ on: day(-5), field: "deadline_on", from: day(10), to: day(20), note: null }, { on: null, field: "note", from: null, to: null, note: "Moved." }],
      raw,
    }),
    item("b", { site_id: 2, duplicate_of: "a", duplicate_note: "Same text", institution: "Other University" }),
    item("c", { baseline: true, last_seen_on: day(-3), rating: null, raw: "only text" }),
  ],
  meta: { z: 1, a: "word for word" },
};
const counts = { postings: 3, external_ids: 4, duplicates: 1, baseline: 1, badges: 2, changes: 2, ratings: 1, institutions: 2 };

test("dry run, import, repeat, and nothing after a badge or a run", async () => {
  const { call, overview, dump, find } = await testApp();
  const load = (body: unknown = data, query = "") => call("POST", `/api/admin/import${query}`, body);
  const empty = await dump();
  assert.deepEqual((await load(data, "?dry_run=1")).body, { dry_run: true, counts });
  assert.equal(await dump(), empty);

  assert.deepEqual((await load({ ...data, postings: [item("typo", { institution: "Typo University" })] })).status, 200);
  assert.deepEqual((await load()).body, { dry_run: false, counts });
  assert.deepEqual((await load()).body, { dry_run: false, counts });
  const { status, postings, institutions, days } = await overview();
  assert.deepEqual([status.state, status.imported_as_of, status.new_count, postings.length, days], ["empty", day(0), 0, 2, []]);
  assert.deepEqual(institutions.map((entry: { name: string }) => entry.name), ["Example University", "Other University"], "a replaced import leaves nothing behind");
  const a = await find("Position a");
  assert.deepEqual([a.badge, a.score, a.link, a.note, a.also_on], ["applied", 8, "https://one.example.org/a/details", "A remark.", [{ site_id: 2, link: "https://one.example.org/b" }]]);
  const c = await find("Position c");
  assert.deepEqual([c.listed, c.gone_on], [false, day(-2)]);

  await call("PUT", `/api/postings/${a.id}/badge`, { badge: "applied" }); // no change, so nothing to lose
  assert.equal((await load()).status, 200);
  await call("PUT", `/api/postings/${(await find("Position a")).id}/badge`, { badge: null });
  const before = await dump();
  assert.equal((await load()).status, 409);
  assert.equal((await load(data, "?dry_run=1")).status, 409);
  assert.equal(await dump(), before);

  const other = await testApp();
  await other.call("PUT", `/api/scanner/runs/${randomUUID()}`, { started_at: at(0) });
  assert.equal((await other.call("POST", "/api/admin/import", data)).status, 409);
});

test("a wrong import is refused as a whole", async () => {
  const { call, dump } = await testApp();
  const before = await dump();
  for (const [name, body, path] of [
    ["an id used twice", { ...data, postings: [item("a"), item("b", { former_ids: ["a"] })] }, "postings.1"],
    ["a chain of duplicates", { ...data, postings: [item("a"), item("b", { duplicate_of: "a" }), item("c", { duplicate_of: "b" })] }, "postings.2.duplicate_of"],
    ["a wrong badge", { ...data, postings: [item("a", { badges: [{ badge: "maybe", at: at(0) }] })] }, "postings.0.badges.0.badge"],
    ["a script link", { ...data, postings: [item("a", { link: "JavaScript:alert(1)" })] }, "postings.0.link"],
    ["a wrong deadline in the history", { ...data, postings: [item("a", { changes: [{ on: null, field: "deadline_on", from: "soon", to: null }] })] }, "postings.0.changes.0"],
    ["runs outside the demo", { ...data, runs: [{ id: randomUUID(), ...result(0, {}) }] }, "runs"],
    ["a day in the future", { ...data, as_of: day(1) }, "as_of"],
  ] as const) {
    const response = await call("POST", "/api/admin/import", body);
    assert.deepEqual([response.status, response.body.error?.details[0]?.path], [422, path], name);
    assert.equal(await dump(), before, name);
  }
});

test("export, import into an empty app and export again gives the same postings", async () => {
  const first = await testApp();
  await first.call("POST", "/api/admin/import", data);
  const imported = (await first.call("GET", "/api/admin/export")).body;
  assert.deepEqual([imported.meta, imported.as_of], [data.meta, day(0)]);
  assert.equal(JSON.stringify(imported.postings[0].raw), JSON.stringify(raw), "word for word, with the order of the keys");
  assert.equal(imported.postings[2].raw, "only text");

  first.clock.now = new Date(at(2, "20:00"));
  await first.send(result(1, { 1: ["a2", "d"], 2: ["b"] }, [
    { external_id: "a2", former_id: "a", title: "Renamed", deadline_on: null }, posting("d", { rating: rating("none") }),
  ]));
  const failed = result(2, { 1: ["a2", "d"] });
  Object.assign(failed.checks[1], { outcome: "failed", content_as_of: null });
  await first.send(failed);
  await first.call("PUT", `/api/postings/${(await first.find("Renamed")).id}/badge`, { badge: null });
  const exported = (await first.call("GET", "/api/admin/export")).body;
  assert.equal(exported.as_of, day(1), "the site that was read last on this day must not lose its postings");
  assert.deepEqual([exported.postings[0].external_id, exported.postings[0].former_ids, exported.postings[0].badges.length, exported.postings[0].changes.length], ["a2", ["a", "a-old"], 3, 4]);

  const second = await testApp();
  second.clock.now = first.clock.now;
  assert.equal((await second.call("POST", "/api/admin/import", exported)).status, 200);
  assert.deepEqual((await second.call("GET", "/api/admin/export")).body, exported);
  const visible = async (app: typeof first) => (await app.overview()).postings
    .map(({ id, institution_id, is_new, deadline_moved, gone_on, ...rest }: Record<string, unknown>) => rest);
  assert.deepEqual(await visible(second), await visible(first));
});

test("the config updates what is named and deletes nothing", async () => {
  const { call, sql } = await testApp({ config: false });
  assert.deepEqual((await call("GET", "/api/overview")).body.rubric, null);
  assert.deepEqual((await call("PUT", "/api/admin/config", CONFIG)).body, { sites: 3, institutions: 1, rubric_version: 1 });
  await sql`update institutions set logo_url = 'https://logo.example.org/x', logo_tried_at = now()`;
  await call("PUT", "/api/admin/config", {
    sites: [{ id: 3, name: "Renamed", urls: ["https://new.example.org", "https://three.example.org"] }], institutions: [{ name: "Example University" }],
  });
  const sites = await sql`select id, name, urls, active from sites order by id`;
  assert.deepEqual([sites.length, { ...sites[2] }], [3, { id: 3, name: "Renamed", urls: ["https://new.example.org", "https://three.example.org"], active: false }]);
  assert.deepEqual({ ...(await sql`select city, logo_url from institutions`)[0] }, { city: "Exampletown", logo_url: "https://logo.example.org/x" });
  for (const institution of [{ name: "X", logo_url: "http://logo.example.org/x" }, { name: "X", logo_url: "javascript:alert(1)" }]) {
    assert.equal((await call("PUT", "/api/admin/config", { institutions: [institution] })).status, 422);
  }
});

test("the first scan after an import cannot make most positions disappear", async () => {
  const { call, send, overview } = await testApp();
  const ids = ["p1", "p2", "p3", "p4", "p5"];
  await call("POST", "/api/admin/import", { ...data, postings: ids.map((id) => item(id)) });
  const answer = await send(result(0, { 1: ["p1"] }));
  assert.equal(answer.body.sites[0].outcome, "partial");
  assert.equal((await overview()).postings.filter((posting: { listed: boolean }) => posting.listed).length, 5);
});
