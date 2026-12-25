import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, dayOf, freshness, lastDays, type Run, type SiteState } from "../src/freshness.ts";

const TZ = "Europe/Berlin";
const run = (started: string, finished: string | null = started, sites_ok = 0): Run =>
  ({ sites_ok, day: dayOf(new Date(started), TZ), started_at: new Date(started), finished_at: finished ? new Date(finished) : null });
/** Four sites, the days are their last ok checks. */
const sites = (...days: (string | null)[]): SiteState[] =>
  days.map((last_ok_on, i) => ({ id: i + 1, outcome: "failed", message: null, last_ok_on }));
const check = (now: string, runs: Run[], ...days: (string | null)[]) => freshness(new Date(now), TZ, runs, sites(...days));

const D10 = "2025-06-10", D11 = "2025-06-11";

test("empty: no finished run", () => {
  const status = check("2025-06-11T12:00:00+02:00", [run("2025-06-11T11:00:00+02:00", null)], null, null);
  assert.deepEqual([status.state, status.last_run, status.running, status.today_pending, status.missed_days], ["empty", null, true, false, []]);
});

test("the cutoff: yesterday's run is enough until 21:59 and not from 22:00 on", () => {
  const runs = [run("2025-06-10T18:00:00+02:00")];
  const before = check("2025-06-11T21:59:59+02:00", runs, D10, D10);
  assert.deepEqual([before.state, before.today_pending, before.missed_days], ["fresh", true, []]);
  const after = check("2025-06-11T22:00:00+02:00", runs, D10, D10);
  assert.deepEqual([after.state, after.today_pending, after.missed_days], ["stale", true, [D11]]);
  assert.deepEqual([after.problems, after.sites_ok], [[], 2], "a missed day does not blame the sites");
});

test("the cutoff is local time on both sides of a clock change", () => {
  // The clocks change in the night to 30 March (23 hours) and to 26 October (25 hours).
  for (const [ran, today, before, cutoff] of [
    ["2025-03-29T22:30:00+01:00", "2025-03-30", "2025-03-30T21:59:59+02:00", "2025-03-30T22:00:00+02:00"],
    ["2025-10-25T22:30:00+02:00", "2025-10-26", "2025-10-26T21:59:59+01:00", "2025-10-26T22:00:00+01:00"],
  ]) {
    const last = dayOf(new Date(ran), TZ);
    assert.equal(addDays(last, 1), today);
    assert.equal(check(before, [run(ran)], last).state, "fresh");
    assert.deepEqual(check(cutoff, [run(ran)], last).missed_days, [today]);
  }
  assert.equal(dayOf(new Date("2025-06-10T22:30:00Z"), TZ), D11);
  assert.equal(dayOf(new Date("2025-12-10T22:30:00Z"), TZ), "2025-12-10");
});

test("a run with failed sites today: partial, or stale if more than half failed", () => {
  const runs = [run("2025-06-10T18:00:00+02:00"), run("2025-06-11T10:00:00+02:00")];
  const now = "2025-06-11T12:00:00+02:00"; // before the cutoff, but today's run already counts
  const partial = check(now, runs, D11, D11, D10, null);
  assert.deepEqual([partial.state, partial.sites_ok, partial.sites_total], ["partial", 2, 4]);
  assert.deepEqual(partial.problems.map((problem) => [problem.site_id, problem.last_ok_on]), [[3, D10], [4, null]]);
  assert.equal(check(now, runs, D11, D10, D10, null).state, "stale");
  assert.equal(check(now, runs, D11, D11, D11, D11).state, "fresh");
});

test("a run that never finished is running for 3 hours and then counts as failed", () => {
  const runs = [run("2025-06-10T18:00:00+02:00"), run("2025-06-11T18:00:00+02:00", null)];
  const early = check("2025-06-11T21:00:00+02:00", runs, D10);
  assert.deepEqual([early.running, early.state, early.today_pending], [true, "fresh", false]);
  const late = check("2025-06-11T22:00:00+02:00", runs, D10);
  assert.deepEqual([late.running, late.state, late.missed_days], [false, "stale", [D11]]);
});

test("a scan that broke off today is a warning at once, until another one runs or finishes", () => {
  const yesterday = run("2025-06-10T06:40:00+02:00"), broken = run("2025-06-11T06:40:00+02:00", null);
  const at = (now: string, ...more: Run[]) => { const status = check(now, [yesterday, broken, ...more], D10); return [status.state, status.missed_days, status.running]; };
  assert.deepEqual(at("2025-06-11T09:40:00+02:00"), ["fresh", [], true]);
  assert.deepEqual(at("2025-06-11T09:40:01+02:00"), ["stale", [D11], false]);
  assert.deepEqual(at("2025-06-11T12:00:00+02:00", run("2025-06-11T11:00:00+02:00", null)), ["fresh", [], true]);
  assert.equal(check("2025-06-11T12:00:00+02:00", [yesterday, broken, run("2025-06-11T11:00:00+02:00")], D11).state, "fresh");
});

test("two runs on one day: the one that read most sites says when that was", () => {
  const good = run("2025-06-11T06:40:00+02:00", undefined, 2), bad = run("2025-06-11T10:00:00+02:00", undefined, 0);
  const status = check("2025-06-11T12:00:00+02:00", [run("2025-06-10T06:40:00+02:00", undefined, 4), good, bad], D11, D11);
  assert.deepEqual([status.state, status.last_run?.started_at], ["fresh", good.started_at]);
  // If everything failed today, yesterday's good run does not hide it.
  const failed = check("2025-06-11T12:00:00+02:00", [run("2025-06-10T06:40:00+02:00", undefined, 2), bad], D10, D10);
  assert.deepEqual([failed.state, failed.last_run?.started_at], ["stale", bad.started_at]);
});

test("without an active site nothing is up to date", () => {
  assert.equal(check("2025-06-11T12:00:00+02:00", [run("2025-06-11T06:40:00+02:00")]).state, "empty");
});

test("at most 14 missed days, and the newest run wins whatever the order is", () => {
  const status = check("2025-06-30T23:00:00+02:00", [run("2025-06-05T18:00:00+02:00"), run("2025-06-01T18:00:00+02:00")], "2025-06-05");
  assert.equal(status.last_run?.day, "2025-06-05");
  assert.deepEqual([status.missed_days.length, status.missed_days[0], status.missed_days.at(-1)], [14, "2025-06-17", "2025-06-30"]);
});

test("the last 14 days", () => {
  const runs = [
    run("2025-06-08T18:00:00+02:00"), run("2025-06-09T18:00:00+02:00"), run("2025-06-11T18:00:00+02:00", null),
  ];
  const counts = [{ day: "2025-06-08", sites_ok: 2, sites_total: 2, any_read: true }, { day: "2025-06-09", sites_ok: 0, sites_total: 2, any_read: true }];
  const results = (now: string, all = runs) => lastDays(new Date(now), TZ, all, counts, 2).map((day) => [day.day.slice(-2), day.result]);
  assert.deepEqual(results("2025-06-11T19:00:00+02:00"), [["08", "ok"], ["09", "partial"], ["10", "missed"], ["11", "running"]]);
  assert.deepEqual(results("2025-06-11T21:30:00+02:00").at(-1), ["11", "missed"]);
  assert.deepEqual(results("2025-06-11T21:30:00+02:00", runs.slice(0, 2)).at(-1), ["11", "pending"]);
  assert.deepEqual(results("2025-06-11T22:00:00+02:00", runs.slice(0, 2)).at(-1), ["11", "missed"]);
  assert.deepEqual(results("2025-06-11T22:00:00+02:00", []), []);
  assert.equal(lastDays(new Date("2025-06-08T19:00:00+02:00"), TZ, runs, [{ day: "2025-06-08", sites_ok: 0, sites_total: 2, any_read: false }], 2).at(-1)?.result, "failed");
});
