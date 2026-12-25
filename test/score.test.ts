import assert from "node:assert/strict";
import { test } from "node:test";
import { type Rating, type Rubric, score } from "../src/score.ts";

const rubric: Rubric = {
  version: 1, strong: 7, possible: 3.5, excluded_cap: 3,
  parts: [
    { key: "a", name: "A", levels: [{ key: "high", label: "High", points: 0.1 }, { key: "zero", label: "Zero", points: 3, zero_total: true }, { key: "five", label: "Five", points: 5 }] },
    { key: "b", name: "B", levels: [{ key: "high", label: "High", points: 0.2 }, { key: "four", label: "Four", points: 4.5 }] },
  ],
  exclusions: [{ key: "x", label: "Excluded" }],
};
const rate = (a: string, b: string, exclusions: string[] = []): Rating => ({
  rubric_version: 1, parts: { a: { level: a, reason: "r" }, b: { level: b, reason: "" } }, exclusions, basis: "ad_read",
});

test("adds the points without float errors", () => {
  assert.equal(score(rubric, rate("high", "high")).score, 0.3);
  assert.equal(score(rubric, rate("five", "four")).score, 9.5);
});

test("a level with zero_total makes the total 0, with or without an exclusion", () => {
  const rated = score(rubric, rate("zero", "four"));
  assert.equal(rated.score, 0);
  assert.deepEqual(rated.parts, [
    { key: "a", points: 3, label: "Zero", reason: "r", zero_total: true },
    { key: "b", points: 4.5, label: "Four", reason: "", zero_total: false },
  ]);
  assert.equal(score(rubric, rate("zero", "four", ["x"])).score, 0);
});

test("an exclusion caps the total, but never raises it", () => {
  assert.deepEqual([score(rubric, rate("five", "four", ["x"])).score, score(rubric, rate("five", "four", ["x"])).excluded], [3, ["Excluded"]]);
  assert.equal(score(rubric, rate("high", "high", ["x"])).score, 0.3);
});
