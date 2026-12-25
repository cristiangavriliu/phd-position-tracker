import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { regroup } from "../src/scanner.ts";
import { at, CONFIG, day, posting, rating, result, testApp } from "./helper.ts";

test("new, changed, renamed and unchanged postings", async () => {
  const { send, find, state, call, sql, overview } = await testApp();
  const first = await send(result(-3, { 1: ["a", "b"], 2: ["c"] }, [
    posting("a", { deadline_on: day(20), salary: "E13", note: "Uncertain deadline.", rating: rating() }), posting("b"),
    posting("c", { site_id: 2, duplicate_of: "a" }), posting("base", { site_id: 3 }),
  ], { baseline_site_ids: [3] }));
  assert.deepEqual(first.body, {
    replayed: false, new: 2, changed: 0, sites: [{ id: 1, outcome: "ok", why: null }, { id: 2, outcome: "ok", why: null }],
  }, "a duplicate and a baseline posting do not count as new");

  const a = await find("Position a");
  assert.deepEqual([a.found_on, a.city, a.score, a.note, a.is_new], [day(-3), "Exampletown", 8, "Uncertain deadline.", true]);
  assert.equal((await find("Position base")).is_new, false);
  assert.equal((await find("Position b")).score, null);

  // A missing field stays, null means that the ad no longer states it, and a null rating changes nothing.
  const second = await send(result(-2, { 1: ["a2", "b"], 2: ["c"] }, [
    { external_id: "a2", former_id: "a", deadline_on: day(30), salary: null, title: "New title", rating: null },
    { external_id: "b", title: "Position b" },
  ]));
  assert.deepEqual([second.body.new, second.body.changed], [0, 1], "b was sent, but nothing about it is different");
  const renamed = await find("New title");
  assert.deepEqual([renamed.id, renamed.salary, renamed.note, renamed.deadline_on, renamed.score, renamed.deadline_moved],
    [a.id, null, "Uncertain deadline.", day(30), 8, { on: day(-2), from: day(20) }]);
  assert.deepEqual((await call("GET", `/api/postings/${a.id}`)).body.history, [
    { on: day(-2), kind: "deadline", from: day(20), to: day(30), note: null },
    { on: day(-2), kind: "title", from: "Position a", to: "New title", note: null },
    { on: day(-3), kind: "found", from: null, to: null, note: null },
  ]);
  assert.deepEqual((await state("a2")).former_ids, ["a"]);
  assert.equal((await state("c")).duplicate_of, "a2");

  // The former id still finds the same posting.
  assert.equal((await send(result(-1, { 1: ["a", "b"] }, [{ external_id: "a", language: "English" }]))).status, 200);
  assert.deepEqual([(await state("a2")).listed, (await find("New title")).language], [true, "English"]);
  assert.equal((await sql`select from postings`).length, 4);

  const today = await send(result(0, { 1: ["a2", "b", "d"], 2: ["c"] }, [posting("d", { rating: rating() })]));
  const { status } = await overview();
  assert.deepEqual([today.body.new, status.new_count, status.new_fitting], [1, 1, 1], "the same count as on the dashboard");
});

test("a run: start, replay, conflict", async () => {
  const { call, send, overview, dump } = await testApp();
  const id = randomUUID();
  const start = () => call("PUT", `/api/scanner/runs/${id}`, { started_at: at(0) });
  assert.deepEqual([(await start()).status, (await start()).status], [201, 200]);
  assert.equal((await overview()).status.running, true);

  const data = result(0, { 1: ["a"] }, [posting("a")]);
  assert.equal((await send(data, id)).body.replayed, false);
  assert.equal((await start()).status, 200);
  const before = await dump();
  const { finished_at, ...rest } = data;
  const again = await send({ finished_at, ...rest }, id); // another order of the keys is still the same content
  assert.deepEqual([again.status, again.body.replayed, again.body.new], [200, true, 1]);
  const other = await send({ ...data, postings: [] , finished_at: at(0, "18:30") }, id);
  assert.deepEqual([other.status, other.body.error.code], [409, "conflict"]);
  assert.equal(await dump(), before);
});

test("a refused result stores nothing", async () => {
  const { send, dump } = await testApp();
  await send(result(-1, { 1: ["a", "b"], 2: ["c"] }, [posting("a"), posting("b", { former_id: null }), posting("c", { site_id: 2 })]));
  const before = await dump();
  const good = posting("new");
  const cases: [name: string, data: object, path: string][] = [
    ["a badge", result(0, {}, [good, { external_id: "a", badge: "applied" }]), "postings.1.badge"],
    ["an unknown field", { ...result(0, {}), source: "x" }, "source"],
    ["an unknown id in seen", result(0, { 1: ["a", "ghost"] }, [good]), "checks.0.seen.1"],
    ["an id of another site in seen", result(0, { 1: ["c"] }, [good]), "checks.0.seen.0"],
    ["an unknown former id", result(0, {}, [good, posting("x", { former_id: "ghost" })]), "postings.1.former_id"],
    ["a new id that is taken", result(0, {}, [good, { external_id: "b", former_id: "a" }]), "postings.1.former_id"],
    ["an unknown duplicate", result(0, {}, [good, { external_id: "a", duplicate_of: "ghost" }]), "postings.1.duplicate_of"],
    ["a duplicate of itself", result(0, {}, [good, { external_id: "a", duplicate_of: "a" }]), "postings.1.duplicate_of"],
    ["a circle of duplicates", result(0, {}, [good, { external_id: "a", duplicate_of: "b" }, { external_id: "b", duplicate_of: "a" }]), "postings"],
    ["the same posting twice", result(0, {}, [good, good]), "postings.1.external_id"],
    ["a missing title", result(0, {}, [good, { external_id: "x", site_id: 1, institution: "I", link: "https://one.example.org" }]), "postings.1.title"],
    ["a title set to null", result(0, {}, [good, { external_id: "a", title: null }]), "postings.1.title"],
    ["an unknown site", result(0, {}, [good, posting("x", { site_id: 77 })]), "postings.1.site_id"],
    ["a day that does not exist", result(0, {}, [good, posting("x", { deadline_on: "2025-02-30" })]), "postings.1.deadline_on"],
    ["a long note", result(0, {}, [good, posting("x", { note: "x".repeat(1001) })]), "postings.1.note"],
    ["an unknown level", result(0, {}, [good, posting("x", { rating: rating("best") })]), "postings.1.rating.parts.topic.level"],
    ["an unknown exclusion", result(0, {}, [good, posting("x", { rating: rating("core", "fits", ["nope"]) })]), "postings.1.rating.exclusions"],
    ["an incomplete rating", result(0, {}, [good, posting("x", { rating: { ...rating(), parts: { topic: { level: "core", reason: "" } } } })]), "postings.1.rating.parts.methods"],
    ["an unknown rubric version", result(0, {}, [good, posting("x", { rating: { ...rating(), rubric_version: 9 } })]), "postings.1.rating.rubric_version"],
    ["a time without offset", { ...result(0, {}, [good]), finished_at: "2025-06-18T18:20:00" }, "finished_at"],
    ["a run in the future", { ...result(0, {}, [good]), finished_at: "2199-01-01T00:00:00Z" }, "finished_at"],
    ["an end before the start", { ...result(0, {}, [good]), finished_at: at(0, "17:00") }, "finished_at"],
    ...["javascript:alert(1)", " javascript:alert(1)", "data:text/html,x", "ftp://one.example.org", "//one.example.org", "https://"].flatMap((link) => [
      [`link ${link}`, result(0, {}, [good, posting("x", { link })]), "postings.1.link"],
      [`detail_link ${link}`, result(0, {}, [good, posting("x", { detail_link: link })]), "postings.1.detail_link"],
    ] as [string, object, string][]),
  ];
  for (const [name, data, path] of cases) {
    const response = await send(data);
    assert.equal(response.status, 422, name);
    assert.ok(response.body.error.details.some((detail: { path: string }) => detail.path === path), `${name}: ${JSON.stringify(response.body)}`);
    assert.equal(await dump(), before, name);
  }
});

test("the database refuses other links as well", async () => {
  const { send, sql } = await testApp();
  await send(result(0, { 1: ["a"] }, [posting("a")]));
  await assert.rejects(sql`update postings set link = 'javascript:alert(1)'`, /check constraint/);
  await assert.rejects(sql`update postings set detail_link = 'javascript:alert(1)'`, /check constraint/);
});

test("the server does not trust every ok", async () => {
  const { send, overview, state } = await testApp();
  const first = result(-3, { 1: ["a", "z"], 2: ["b"] }, [posting("a"), posting("z"), posting("b", { site_id: 2 })]);
  first.checks[0].listed_count = 10;
  await send(first);
  const outcome = async (offset: number, change: object) => {
    const data = result(offset, {});
    Object.assign(data.checks[0], change);
    const [site] = (await send(data)).body.sites;
    return [site.outcome, site.why !== null, (await state("a")).listed];
  };
  assert.deepEqual(await outcome(-2, { content_as_of: null }), ["old_copy", true, true]);
  assert.deepEqual(await outcome(-2, { content_as_of: at(-4, "18:09") }), ["old_copy", true, true]);
  assert.deepEqual(await outcome(-2, { listed_count: 0 }), ["partial", true, true]);
  assert.deepEqual(await outcome(-2, { listed_count: null }), ["partial", true, true]);
  assert.deepEqual(await outcome(-2, { outcome: "failed", checked_at: null, content_as_of: null }), ["failed", false, true]);

  const missing = result(-1, {});
  missing.checks.shift();
  const answer = await send(missing);
  assert.equal(answer.body.sites[0].outcome, "not_checked");
  assert.deepEqual((await overview()).status.problems.map((problem: { site_id: number; outcome: string; last_ok_on: string; message: string }) =>
    [problem.site_id, problem.outcome, problem.last_ok_on, problem.message]), [[1, "not_checked", day(-3), answer.body.sites[0].why]]);

  // Exactly 48 hours is still good, and only now is "a" gone. The other site was read the whole time.
  assert.deepEqual(await outcome(0, { content_as_of: at(-2, "18:10"), listed_count: 10, seen: ["z"] }), ["ok", false, false]);
  const { postings } = await overview();
  assert.deepEqual(postings.map((item: { listed: boolean; gone_on: string }) => [item.listed, item.gone_on]), [[false, day(-2)], [true, null], [false, day(-2)]]);
});

test("a result that arrives late never overwrites newer data", async () => {
  const { send, find, state } = await testApp();
  await send(result(-5, { 1: ["a"] }, [posting("a", { deadline_on: day(5) })]));
  await send(result(-1, { 1: ["a", "b"] }, [{ external_id: "a", deadline_on: day(9), rating: rating() }, posting("b")]));
  const late = await send(result(-3, { 1: ["a", "b"] }, [
    { external_id: "a", deadline_on: day(7), title: "Old title", rating: rating("none") }, posting("b", { title: "Old title of b" }),
  ]));
  assert.deepEqual([late.status, late.body.new, late.body.changed], [200, 0, 0]);
  const a = await find("Position a");
  assert.deepEqual([a.deadline_on, a.score, a.listed, a.deadline_moved.from], [day(9), 8, true, day(5)]);
  assert.equal((await find("Position b")).found_on, day(-3), "but it did see b earlier");

  await send(result(-4, {}, [])); // did not see them, but newer runs did
  assert.deepEqual([(await state("a")).listed, (await state("b")).listed], [true, true]);
});

test("duplicates: a badge survives, groups stay flat, a swap works", async () => {
  const { send, find, state, call, sql, overview } = await testApp();
  await send(result(-3, { 1: ["a", "b"], 2: ["c", "d"] }, [
    posting("a"), posting("b", { duplicate_of: "a" }), posting("c", { site_id: 2 }), posting("d", { site_id: 2 }),
  ]));
  const badge = (id: number, value: string) => call("PUT", `/api/postings/${id}/badge`, { badge: value });
  await badge((await find("Position a")).id, "applying");
  const badges = () => sql`select * from badges order by id`;
  const before = await badges();
  const targets = async () => [(await state("a")).duplicate_of, (await state("b")).duplicate_of, (await state("c")).duplicate_of, (await state("d")).duplicate_of];

  // a has a duplicate itself and now becomes one: b moves along.
  assert.equal((await send(result(-2, { 1: ["a", "b"], 2: ["c", "d"] }, [{ external_id: "a", duplicate_of: "c" }]))).body.changed, 2);
  assert.deepEqual(await targets(), ["c", "c", null, null]);
  const c = await find("Position c");
  assert.deepEqual([c.badge, c.also_on.length, (await overview()).postings.length], ["applying", 2, 2]);

  // The direction is swapped: b is the primary of the whole group.
  await send(result(-1, { 1: ["a", "b"], 2: ["c", "d"] }, [{ external_id: "c", duplicate_of: "b" }]));
  assert.deepEqual(await targets(), ["b", null, "b", null]);
  assert.equal((await find("Position b")).badge, "applying");

  // A duplicate of a duplicate ends at the primary.
  await send(result(0, { 1: ["a", "b"], 2: ["c", "d"] }, [{ external_id: "d", duplicate_of: "a" }]));
  assert.deepEqual(await targets(), ["b", null, "b", "b"]);
  assert.deepEqual(await badges(), before, "the scanner never touches the badges");

  await badge((await find("Position b")).id, "applied"); // set on b, stays with the group
  await send(result(0, { 1: ["a", "b"], 2: ["c", "d"] }, [{ external_id: "b", duplicate_of: "a" }], { started_at: at(0, "18:05") }));
  assert.equal((await find("Position a")).badge, "applied");

  // The posting is listed as long as one of its portals lists it.
  await send(result(0, { 2: ["d"] }, [], { started_at: at(0, "18:15") }));
  assert.equal((await find("Position a")).listed, true);
  await assert.rejects(sql`update postings set duplicate_of = (select id from postings where external_id = 'b') where external_id = 'c'`, /foreign key/);
});

test("regroup finds the old link in a longer circle", () => {
  const current = new Map([[1, null], [2, 1], [3, null], [4, null]]);
  // 4 -> 3 -> 1 -> 2, and the old link 2 -> 1 has to go.
  assert.deepEqual(regroup(current, new Map([[4, 3], [3, 1], [1, 2]])), new Map([[1, 2], [2, null], [3, 2], [4, 2]]));
  assert.equal(regroup(current, new Map([[3, 4], [4, 3]])), null);
});

test("ratings can be sent again without a scan, all or nothing", async () => {
  const { send, call, find, state, dump } = await testApp();
  await send(result(0, { 1: ["a", "b"] }, [posting("a", { topic: "Old topic", city: "Town" }), posting("b")]));
  assert.equal((await state("a")).needs_rating, true);
  const before = await dump();
  const send2 = (...ratings: object[]) => call("PUT", "/api/scanner/ratings", { ratings });
  assert.equal((await send2({ external_id: "a", rating: rating() }, { external_id: "ghost", rating: rating() })).status, 422);
  assert.equal(await dump(), before);

  const answer = await send2({ external_id: "a", topic: "New topic", rating: rating("core", "fits", ["doctorate_required"]) });
  assert.deepEqual(answer.body, { updated: 1 });
  const a = await find("Position a");
  assert.deepEqual([a.topic, a.city, a.score, a.excluded], ["New topic", "Town", 3, ["Needs a finished doctorate"]]);

  // New points count at once, a new key needs a new version and new ratings.
  const rubric = structuredClone(CONFIG.rubric);
  rubric.excluded_cap = 1;
  assert.equal((await call("PUT", "/api/admin/config", { rubric })).status, 200);
  assert.deepEqual([(await find("Position a")).score, (await state("a")).needs_rating], [1, false]);
  rubric.parts[0].levels.push({ key: "near", label: "Near", points: 3 });
  const refused = await call("PUT", "/api/admin/config", { rubric });
  assert.deepEqual([refused.status, refused.body.error.details[0].path], [422, "rubric.parts.topic.near"]);
  assert.equal((await call("PUT", "/api/admin/config", { rubric: { ...rubric, version: 2 } })).status, 200);
  assert.deepEqual([(await find("Position a")).score, (await state("a")).needs_rating], [1, true]);
});

test("a half-loaded page never makes positions disappear, but a portal can really become empty", async () => {
  const { send, find } = await testApp();
  const all = ["a", "b", "c", "d", "e"];
  const outcome = async (offset: number, seen: string[], check: object = {}) => {
    const data = result(offset, { 1: seen });
    Object.assign(data.checks[0], check);
    const answer = await send(data);
    assert.equal(answer.status, 200);
    return [answer.body.sites[0].outcome, (await find("Position e")).listed];
  };
  const doubtful = ["partial", true];
  await send(result(-20, { 1: all }, all.map((id) => posting(id))));
  assert.deepEqual(await outcome(-19, ["a", "b"]), doubtful);
  assert.deepEqual(await outcome(-19, ["a", "b"]), doubtful, "a second try on the same day proves nothing");
  assert.deepEqual(await outcome(-18, ["a", "b"]), doubtful);
  assert.deepEqual(await outcome(-17, all), ["ok", true], "a good check starts again");
  assert.deepEqual(await outcome(-16, ["a", "b"]), doubtful);
  assert.deepEqual(await outcome(-15, ["a", "b"]), doubtful);
  assert.deepEqual(await outcome(-14, []), doubtful, "another result does not confirm the earlier ones");
  assert.deepEqual(await outcome(-13, ["a", "b"], { content_as_of: at(-16) }), ["old_copy", true]);
  assert.deepEqual(await outcome(-12, ["a", "b"]), ["ok", false], "the third day with the same result");

  // Other positions are still listed, but none of the known ones.
  assert.deepEqual((await outcome(-11, [], { listed_count: 3 }))[0], "partial");
  assert.deepEqual((await outcome(-10, [], { listed_count: 3 }))[0], "partial");
  assert.equal((await find("Position a")).listed, true);
  assert.deepEqual((await outcome(-9, [], { listed_count: 3 }))[0], "ok");
  assert.equal((await find("Position a")).listed, false);

  // A portal that is empty for good.
  await send(result(-8, { 1: all }));
  assert.deepEqual([await outcome(-7, []), await outcome(-6, []), await outcome(-5, []), await outcome(-4, [])], [doubtful, doubtful, ["ok", false], ["ok", false]]);

  // A check that is weeks old does not become fresh because the run is from today.
  assert.equal((await outcome(0, [], { checked_at: at(-20), content_as_of: at(-20) }))[0], "old_copy");
});

test("a new primary keeps the known details, and a late run does not turn the pair around", async () => {
  const { send, find, state } = await testApp();
  const seen = { 1: ["a"], 2: ["b"] };
  await send(result(-5, { 1: ["a"] }, [posting("a", { deadline_on: day(3), salary: "E13", contract: "4 years" })]));
  await send(result(-1, seen, [posting("b", { site_id: 2, contract: "3 years" }), { external_id: "a", duplicate_of: "b" }]));
  const b = await find("Position b");
  assert.deepEqual([b.deadline_on, b.salary, b.contract], [day(3), "E13", "3 years"]);
  await send(result(-3, seen, [{ external_id: "b", duplicate_of: "a" }]));
  assert.deepEqual([(await state("a")).duplicate_of, (await state("b")).duplicate_of], ["b", null]);
});
