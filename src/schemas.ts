import { z } from "zod";
import type { Rating, Rubric } from "./score.ts";

export type Problem = { path: string; problem: string };

export class ApiError extends Error {
  status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422;
  code: string;
  details: Problem[];
  constructor(status: ApiError["status"], code: string, message: string, details: Problem[] = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function refuse(details: Problem[]): void {
  if (details.length > 0) throw new ApiError(422, "invalid", "The data is not valid, nothing was stored.", details);
}

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  refuse(result.error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys"
      ? issue.keys.map((key) => ({ path: [...issue.path, key].join("."), problem: "Unknown field" }))
      : [{ path: issue.path.join("."), problem: issue.message }]));
  throw new Error("unreachable");
}

const CLOCK_SKEW = 10 * 60 * 1000;

// Postgres text cannot hold a NUL character.
const anyText = z.string().max(5000).refine((value) => !value.includes("\0"), "Must not contain a NUL character");
const text = anyText.refine((value) => value.trim() !== "", "Must not be empty");
const orNull = (value: string) => (value.trim() === "" ? null : value);
const optionalText = anyText.transform(orNull).nullable();
const externalId = text.max(500);
const key = z.string().max(100).regex(/^[a-z][a-z0-9_]*$/, "Use small letters, digits and _");
const siteId = z.int().min(1).max(32767);
const day = z.iso.date();
// A time in the future would make old data look fresh.
const time = z.iso.datetime({ offset: true })
  .transform((value) => new Date(value))
  .refine((value) => value.getTime() <= Date.now() + CLOCK_SKEW, "Is in the future");
const link = text.refine((value) => /^https?:\/\//i.test(value) && URL.canParse(value), "Must be an http or https address");
const badge = z.enum(["interested", "applying", "applied", "not_interested"]).nullable();

const rating = z.strictObject({
  rubric_version: z.int(),
  parts: z.record(key, z.strictObject({ level: key, reason: anyText })),
  exclusions: z.array(key),
  basis: z.enum(["ad_read", "title_only"]),
});

const points = z.number().min(0).max(1000).multipleOf(0.1);
const uniqueBy = <K extends string>(name: K) => (items: Record<K, unknown>[]) =>
  new Set(items.map((item) => item[name])).size === items.length;

export const configSchema = z.strictObject({
  sites: z.array(z.strictObject({
    id: siteId,
    name: text,
    urls: z.array(link).min(1),
    active: z.boolean().optional(),
    scanner_notes: optionalText.optional(),
  })).refine(uniqueBy("id"), "Two sites have the same id").default([]),
  institutions: z.array(z.strictObject({
    name: text,
    city: optionalText.optional(),
    logo_url: link.refine((value) => /^https:/i.test(value), "Must be an https address").nullable().optional(),
  })).refine(uniqueBy("name"), "Two institutions have the same name").default([]),
  rubric: z.strictObject({
    version: z.int().min(1),
    strong: points,
    possible: points,
    excluded_cap: points,
    parts: z.array(z.strictObject({
      key,
      name: text,
      levels: z.array(z.strictObject({ key, label: text, points, zero_total: z.boolean().optional() }))
        .min(1).refine(uniqueBy("key"), "Two levels have the same key"),
    })).min(1).refine(uniqueBy("key"), "Two parts have the same key"),
    exclusions: z.array(z.strictObject({ key, label: text }))
      .refine(uniqueBy("key"), "Two exclusions have the same key"),
  }).refine((rubric) => rubric.strong >= rubric.possible, "strong must not be below possible").optional(),
});

/** What an ad can state. Missing means unchanged, null means not stated. */
const adFields = {
  unit: optionalText.optional(),
  city: optionalText.optional(),
  topic: optionalText.optional(),
  detail_link: link.nullable().optional(),
  posted_on: day.nullable().optional(),
  deadline_on: day.nullable().optional(),
  starts: optionalText.optional(),
  contract: optionalText.optional(),
  salary: optionalText.optional(),
  language: optionalText.optional(),
  degree_note: optionalText.optional(),
  duplicate_note: optionalText.optional(),
  note: anyText.max(1000).transform(orNull).nullable().optional(),
};

export const startSchema = z.strictObject({ started_at: time });

export const resultSchema = z.strictObject({
  started_at: time,
  finished_at: time,
  baseline_site_ids: z.array(siteId).default([]),
  checks: z.array(z.strictObject({
    site_id: siteId,
    outcome: z.enum(["ok", "partial", "old_copy", "failed", "not_checked"]),
    checked_at: time.nullable().optional(),
    content_as_of: time.nullable().optional(),
    listed_count: z.int().min(0).max(1_000_000).nullable().optional(),
    seen: z.array(externalId).default([]),
    message: optionalText.optional(),
  }).refine((check) => check.checked_at || ["failed", "not_checked"].includes(check.outcome),
    { path: ["checked_at"], error: "Required for a site that was read" })),
  postings: z.array(z.strictObject({
    ...adFields,
    external_id: externalId,
    former_id: externalId.nullable().optional(),
    site_id: siteId.optional(),
    institution: text.optional(),
    title: text.optional(),
    link: link.optional(),
    duplicate_of: externalId.nullable().optional(),
    rating: rating.nullable().optional(),
  })).default([]),
}).refine((run) => run.finished_at >= run.started_at, { path: ["finished_at"], error: "Is before started_at" });

export const ratingsSchema = z.strictObject({
  ratings: z.array(z.strictObject({
    external_id: externalId,
    topic: adFields.topic,
    city: adFields.city,
    degree_note: adFields.degree_note,
    rating,
  })),
});

export const badgeSchema = z.strictObject({ badge });

export const importSchema = z.strictObject({
  as_of: day,
  postings: z.array(z.strictObject({
    ...adFields,
    external_id: externalId,
    former_ids: z.array(externalId).default([]),
    site_id: siteId,
    institution: text,
    title: text,
    link,
    first_seen_on: day,
    last_seen_on: day,
    baseline: z.boolean().default(false),
    duplicate_of: externalId.nullable().optional(),
    rating: rating.nullable().optional(),
    badges: z.array(z.strictObject({ badge, at: time })).default([]),
    changes: z.array(z.strictObject({
      on: day.nullable(),
      field: z.enum(["title", "deadline_on", "link", "duplicate_of", "note"]),
      from: optionalText.optional(),
      to: optionalText.optional(),
      note: optionalText.optional(),
    }).refine((change) => change.field !== "deadline_on"
      || [change.from, change.to].every((value) => value == null || day.safeParse(value).success),
      "from and to of a deadline must be days")).default([]),
    raw: z.unknown().optional(),
  })),
  meta: z.unknown().optional(),
  runs: z.array(z.looseObject({ id: z.guid() })).optional(),
});

/** Checks a rating against the rubric version it names. */
export function ratingProblems(rating: Rating, rubrics: Rubric[], path: string): Problem[] {
  const rubric = rubrics.find((entry) => entry.version === rating.rubric_version);
  if (!rubric) return [{ path: `${path}.rubric_version`, problem: "There is no rubric with this version" }];
  const problems: Problem[] = [];
  for (const part of rubric.parts) {
    const chosen = Object.hasOwn(rating.parts, part.key) ? rating.parts[part.key] : undefined;
    if (!chosen) problems.push({ path: `${path}.parts.${part.key}`, problem: "This part of the rubric is missing" });
    else if (!part.levels.some((level) => level.key === chosen.level)) {
      problems.push({ path: `${path}.parts.${part.key}.level`, problem: `Unknown level ${chosen.level}` });
    }
  }
  for (const name of Object.keys(rating.parts)) {
    if (!rubric.parts.some((part) => part.key === name)) problems.push({ path: `${path}.parts.${name}`, problem: "Unknown part" });
  }
  for (const name of rating.exclusions) {
    if (!rubric.exclusions.some((item) => item.key === name)) problems.push({ path: `${path}.exclusions`, problem: `Unknown exclusion ${name}` });
  }
  return problems;
}
