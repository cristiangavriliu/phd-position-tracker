import assert from "node:assert/strict";
import { test } from "node:test";
import { at, day, posting, rating, result, testApp } from "./helper.ts";

test("new, opened and moved deadlines", async () => {
  const { send, find, call, clock } = await testApp();
  await send(result(-7, { 1: ["old"] }, [posting("old")]));
  await send(result(-6, { 1: ["old", "a", "b"], 2: ["c"] }, [posting("a", { deadline_on: day(3) }), posting("b"), posting("c", { site_id: 2 })]));
  const isNew = async (name: string) => (await find(`Position ${name}`)).is_new;
  assert.deepEqual([await isNew("old"), await isNew("a"), await isNew("b"), await isNew("c")], [false, true, true, true]);

  const [a, b] = [(await find("Position a")).id, (await find("Position b")).id];
  assert.deepEqual([(await call("PUT", `/api/postings/${a}/seen`)).status, (await call("PUT", "/api/postings/9999/seen")).status], [204, 404]);
  await call("PUT", `/api/postings/${b}/badge`, { badge: "not_interested" });
  assert.deepEqual([await isNew("a"), await isNew("b")], [false, false]);

  // The deadline moves after the posting was opened, until it is opened again.
  clock.now = new Date(at(0, "21:00"));
  await send(result(0, { 1: ["old", "a", "b"], 2: ["c"] }, [{ external_id: "a", deadline_on: day(9) }]));
  assert.deepEqual((await find("Position a")).deadline_moved, { on: day(0), from: day(3) });
  clock.now = new Date(at(0, "21:05"));
  await call("PUT", `/api/postings/${a}/seen`);
  assert.equal((await find("Position a")).deadline_moved, null);
});

test("badges: the newest counts, one line per day in the history", async () => {
  const { send, find, call, clock, sql } = await testApp();
  await send(result(-3, { 1: ["a"] }, [posting("a")]));
  const { id } = await find("Position a");
  const set = async (offset: number, clockTime: string, badge: string | null) => {
    clock.now = new Date(at(offset, clockTime));
    assert.deepEqual((await call("PUT", `/api/postings/${id}/badge`, { badge })).body, { badge });
  };
  await set(-2, "10:00", "interested");
  await set(-2, "10:01", "applying");
  await set(-2, "10:01", "applying"); // twice the same is one entry
  await set(-1, "10:00", "applied");
  await set(-1, "10:01", "applying"); // back again on the same day, nothing to show
  await set(0, "00:30", null); // still the day before in UTC
  assert.equal((await sql`select from badges`).length, 5);
  assert.equal((await find("Position a")).badge, null);
  const { history } = (await call("GET", `/api/postings/${id}`)).body;
  assert.deepEqual(history.map((entry: { on: string; kind: string; from: string; to: string }) => [entry.on, entry.kind, entry.from, entry.to]), [
    [day(0), "badge", "applying", null], [day(-2), "badge", null, "applying"], [day(-3), "found", null, null],
  ]);
  assert.equal((await call("PUT", `/api/postings/${id}/badge`, { badge: "maybe" })).status, 422);
  assert.equal((await call("PUT", `/api/postings/${id}/badge`, {})).status, 422);
  assert.equal((await call("PUT", "/api/postings/9999/badge", { badge: null })).status, 404);
  assert.equal((await call("GET", "/api/postings/9999")).status, 404);
});

test("a scan that joins or splits postings never removes a badge", async () => {
  const { send, find, call, clock } = await testApp();
  const seen = { 1: ["a", "b", "c"] };
  await send(result(-3, seen, [posting("a"), posting("b"), posting("c")]));
  let minute = 10;
  const set = async (name: string, badge: string | null) => {
    clock.now = new Date(at(-2, `10:${minute++}`));
    await call("PUT", `/api/postings/${(await find(`Position ${name}`)).id}/badge`, { badge });
  };
  const badge = async (name: string) => (await find(`Position ${name}`)).badge;

  await set("a", "applied");
  await set("b", "interested");
  await set("b", null); // newer than the badge of a
  await set("c", "not_interested"); // also newer
  clock.now = new Date(at(0, "20:00"));
  await send(result(-1, seen, [{ external_id: "b", duplicate_of: "a" }, { external_id: "c", duplicate_of: "a" }]));
  assert.equal(await badge("a"), "applied");
  const { history } = (await call("GET", `/api/postings/${(await find("Position a")).id}`)).body;
  assert.deepEqual(history.filter((entry: { kind: string }) => entry.kind === "badge").map((entry: { to: string }) => entry.to), ["applied"]);

  // What the user chooses for the group counts for all of it, also after a split.
  await set("a", "applying");
  assert.equal(await badge("a"), "applying");
  await send(result(0, seen, [{ external_id: "b", duplicate_of: null }, { external_id: "c", duplicate_of: null }]));
  assert.deepEqual([await badge("a"), await badge("b"), await badge("c")], ["applying", "applying", "applying"]);
  await set("b", null);
  assert.deepEqual([await badge("a"), await badge("b")], ["applying", null]);
});

test("a new primary of a known position is not a new position and keeps the rating", async () => {
  const { send, find, overview, state } = await testApp();
  await send(result(-20, { 1: ["a"] }, [posting("a", { topic: "Topic a", rating: rating() })]));
  const answer = await send(result(0, { 1: ["a"], 2: ["b"] }, [posting("b", { site_id: 2 }), { external_id: "a", duplicate_of: "b" }, posting("x"), posting("y", { rating: rating("none") })]));
  assert.equal(answer.body.new, 2);
  const b = await find("Position b");
  assert.deepEqual([b.score, b.topic, b.basis, b.found_on, b.is_new], [8, "Topic a", "ad_read", day(-20), false]);
  assert.equal((await state("b")).needs_rating, false);
  const { status } = await overview();
  assert.deepEqual([status.new_count, status.new_fitting, status.new_unrated], [2, 0, 1]);
});

test("the postings of a site that was switched off are not listed", async () => {
  const { send, find, call } = await testApp();
  await send(result(0, { 1: ["a"], 2: ["b"] }, [posting("a"), posting("b", { site_id: 2 })]));
  await call("PUT", "/api/admin/config", { sites: [{ id: 2, name: "Portal two", urls: ["https://two.example.org"], active: false }] });
  const [a, b] = [await find("Position a"), await find("Position b")];
  assert.deepEqual([a.listed, b.listed, b.gone_on], [true, false, null]);
});

test("a second run on the same day does not hide what the first one read", async () => {
  const { send, overview } = await testApp();
  await send(result(0, { 1: ["a"] }, [posting("a")]));
  const second = result(0, {}, [], { started_at: at(0, "18:30"), finished_at: at(0, "18:40") });
  second.checks = second.checks.map(({ site_id }) => ({ site_id, outcome: "failed", checked_at: null, content_as_of: null, listed_count: null, seen: [], message: "Down." }));
  await send(second);
  const { status, sites, days } = await overview();
  assert.deepEqual([status.state, sites.map((site: { outcome: string }) => site.outcome), days.at(-1).result], ["fresh", ["ok", "ok"], "ok"]);
});

test("the overview has the fields of the contract", async () => {
  const { send, overview } = await testApp();
  await send(result(0, { 1: ["a", "x"], 2: ["b"] }, [
    posting("a", { rating: rating("none", "fits", ["doctorate_required"]), city: "Elsewhere" }), posting("b", { site_id: 2, duplicate_of: "a" }), posting("x"),
  ], { baseline_site_ids: [2] }));
  const { now, today, timezone, status, rubric, institutions, sites, postings, weeks, days, ...rest } = await overview();
  assert.deepEqual([rest, today, timezone, new Date(now).toISOString()], [{}, day(0), "Europe/Berlin", now]);
  assert.deepEqual(status, {
    state: "fresh", last_run: { started_at: new Date(at(0)).toISOString(), finished_at: new Date(at(0, "18:20")).toISOString(), day: day(0) },
    running: false, today_pending: false, missed_days: [], imported_as_of: null, sites_ok: 2, sites_total: 2, problems: [], new_count: 2, new_fitting: 0, new_unrated: 1,
  });
  assert.deepEqual(rubric, {
    strong: 7, possible: 3.5, excluded_cap: 3, parts: [{ key: "topic", name: "Topic", max: 5 }, { key: "methods", name: "Methods", max: 3 }],
  });
  assert.deepEqual(institutions, [{ id: 1, name: "Example University", city: "Exampletown", has_logo: false }]);
  assert.deepEqual(sites[1], {
    id: 2, name: "Portal two", url: "https://two.example.org", outcome: "ok", message: null,
    checked_at: new Date(at(0, "18:10")).toISOString(), last_ok_on: day(0), listed: 1, total: 1,
  });
  assert.deepEqual(postings[0], {
    id: 1, institution_id: 1, site_id: 1, unit: null, city: "Elsewhere", topic: null, title: "Position a", link: "https://one.example.org/a",
    found_on: day(0), posted_on: null, deadline_on: null, starts: null, contract: null, salary: null, language: null, degree_note: null, note: null,
    score: 0, basis: "ad_read", excluded: ["Needs a finished doctorate"],
    parts: [
      { key: "topic", points: 0, label: "None", reason: "Because.", zero_total: true },
      { key: "methods", points: 3, label: "Fits", reason: "", zero_total: false },
    ],
    listed: true, gone_on: null, badge: null, is_new: true, deadline_moved: null, also_on: [{ site_id: 2, link: "https://one.example.org/b" }],
  });
  assert.deepEqual([postings[1].score, postings[1].basis, postings[1].parts, postings[1].excluded], [null, null, null, []]);
  assert.deepEqual([weeks.length, weeks[0].from, weeks.at(-1)], [14, "2025-03-17", { from: "2025-06-16", new: 2, imported: 0 }]);
  assert.deepEqual(days, [{ day: day(0), result: "ok", sites_ok: 2, sites_total: 2, new: 2 }]);
});
