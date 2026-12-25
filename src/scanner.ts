import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import type { ISql } from "./db.ts";
import { dayOf, type Outcome } from "./freshness.ts";
import { ApiError, parse, type Problem, ratingProblems, ratingsSchema, refuse, resultSchema, startSchema } from "./schemas.ts";
import type { Rating, Rubric } from "./score.ts";

/** Plain columns of a posting that a scan or an import can set. */
export const FIELDS = ["site_id", "institution_id", "unit", "city", "title", "topic", "link", "detail_link", "posted_on",
  "deadline_on", "starts", "contract", "salary", "language", "degree_note", "duplicate_note", "note"] as const;
const WITH_HISTORY = ["title", "deadline_on", "link"] as const;

type Value = string | number | null;
export type Fields = Partial<Record<(typeof FIELDS)[number], Value>>;
type Posting = Record<(typeof FIELDS)[number], Value> & {
  id: number; external_id: string; duplicate_of: number | null; data_as_of: Date;
};

export const loadRubrics = async (sql: ISql): Promise<Rubric[]> =>
  (await sql<{ definition: Rubric }[]>`select definition from rubrics order by version desc`).map((row) => row.definition);

/** Finds an institution by name and creates it if needed, always without a logo. */
export function institutionFinder(tx: ISql) {
  const known = new Map<string, number>();
  return async (name: string): Promise<number> => {
    if (known.size === 0) {
      for (const row of await tx<{ id: number; name: string }[]>`select id, name from institutions`) known.set(row.name, row.id);
    }
    if (!known.has(name)) {
      const [row] = await tx<{ id: number }[]>`insert into institutions (name) values (${name}) returning id`;
      known.set(name, row.id);
    }
    return known.get(name)!;
  };
}

export async function saveRating(tx: ISql, postingId: number, rating: Rating, ratedAt: Date): Promise<void> {
  await tx`
    insert into ratings (posting_id, rubric_version, parts, exclusions, basis, rated_at)
    values (${postingId}, ${rating.rubric_version}, ${tx.json(rating.parts)}, ${rating.exclusions}, ${rating.basis}, ${ratedAt})
    on conflict (posting_id) do update set rubric_version = excluded.rubric_version, parts = excluded.parts,
      exclusions = excluded.exclusions, basis = excluded.basis, rated_at = excluded.rated_at`;
}

export async function scannerState(sql: ISql, today: string) {
  const [rubric] = await loadRubrics(sql);
  const sites = await sql`
    select s.id, s.name, s.urls, s.scanner_notes, ok.day as last_ok_on, ok.listed_count as last_count
    from sites s left join lateral (
      select r.day, c.listed_count from site_checks c join scan_runs r on r.id = c.run_id
      where c.site_id = s.id and c.outcome = 'ok' order by r.started_at desc limit 1) ok on true
    where s.active order by s.id`;
  // Only primaries are shown and scored, so a duplicate never needs a rating.
  const postings = await sql`
    select p.external_id,
      array(select i.external_id from posting_ids i
        where i.posting_id = p.id and i.external_id <> p.external_id order by i.external_id) as former_ids,
      p.site_id, i.name as institution, p.unit, p.title, p.deadline_on, l.listed, d.external_id as duplicate_of,
      p.duplicate_of is null and ${rubric !== undefined}::boolean and not exists (
        select from posting_listing m join ratings r on r.posting_id = m.id
        where m.primary_id = p.id and r.rubric_version = ${rubric?.version ?? null}::int) as needs_rating
    from postings p
    join institutions i on i.id = p.institution_id
    join posting_listing l on l.id = p.id
    left join postings d on d.id = p.duplicate_of
    order by p.id`;
  return { today, rubric: rubric ?? null, sites, postings };
}

export async function startRun(tx: ISql, timezone: string, runId: string, data: unknown): Promise<boolean> {
  const { started_at } = parse(startSchema, data);
  const created = await tx`
    insert into scan_runs (id, day, started_at) values (${runId}, ${dayOf(started_at, timezone)}, ${started_at})
    on conflict (id) do nothing returning id`;
  return created.length > 0;
}

/** Same content, same hash: the order of the keys and white space do not matter. */
const contentHash = (data: unknown) => createHash("sha256").update(JSON.stringify(data, (_, value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value)).digest("hex");

type Check = z.output<typeof resultSchema>["checks"][number];

/** `good`: listed on the last good check, `open`: tracked and still listed, `doubts`: earlier days since then with a doubtful result. */
type Before = { good: number; open: number; doubts: { day: string; listed_count: number }[] };

/** An "ok" would mark every posting that is missing on the page as gone, so it has to prove itself. */
function judge(check: Check, startedAt: Date, before: Before): { outcome: Outcome; why: string | null } {
  if (check.outcome !== "ok") return { outcome: check.outcome, why: null };
  if (!check.content_as_of) return { outcome: "old_copy", why: "The age of the content is unknown." };
  if (Math.max(check.checked_at!.getTime(), startedAt.getTime()) - check.content_as_of.getTime() > 48 * 60 * 60 * 1000) {
    return { outcome: "old_copy", why: "The content is more than 48 hours old." };
  }
  const listed = check.listed_count;
  if (listed == null) return { outcome: "partial", why: "The number of listed positions is missing." };
  const doubt = listed > 0 && check.seen.length === 0 && before.open > 0 ? `None of the ${listed} listed positions is known, but ${before.open} were open so far.`
    : before.good >= 4 && listed * 2 < before.good ? `${listed ? `Only ${listed}` : "No"} positions found, but the last good check had ${before.good}.`
    : null;
  // A half-loaded page looks like many positions that are gone. So it takes three days with about the same result to believe it.
  const days = new Set(before.doubts.filter((earlier) => earlier.listed_count <= listed * 2).map((earlier) => earlier.day));
  if (doubt && days.size < 2) return { outcome: "partial", why: `${doubt} It counts after three days with the same result.` };
  return { outcome: "ok", why: null };
}

/**
 * Applies wanted duplicate links to the current ones and keeps every group flat.
 * Returns only the links that change, or null if the wanted links form a circle.
 */
export function regroup(current: Map<number, number | null>, wanted: Map<number, number | null>) {
  const links = new Map([...current, ...wanted]);
  for (const start of wanted.keys()) {
    const path = [start];
    for (let next = links.get(start); next != null; next = links.get(next)) {
      if (path.includes(next)) {
        // The direction was swapped: the old link in the circle has to go.
        const old = path.slice(path.indexOf(next)).find((id) => !wanted.has(id));
        if (old === undefined) return null;
        links.set(old, null);
        break;
      }
      path.push(next);
    }
  }
  const changes = new Map<number, number | null>();
  for (const id of links.keys()) {
    let root = id;
    while (links.get(root) != null) root = links.get(root)!;
    const target = root === id ? null : root;
    if (target !== (current.get(id) ?? null)) changes.set(id, target);
  }
  return changes;
}

/** `new` counts what the dashboard shows as new: primaries that are not baseline and not a known position under a new primary. */
type Answer = { replayed: boolean; new: number; changed: number; sites: { id: number; outcome: Outcome; why: string | null }[] };

/** Must run inside `write`, so that all of it or nothing is stored. Never touches badges. */
export async function storeResult(tx: ISql, timezone: string, runId: string, data: unknown, now: Date): Promise<Answer> {
  const run = parse(resultSchema, data);
  const hash = contentHash(data);
  const [stored] = await tx<{ payload_sha256: string | null; answer: Answer }[]>`
    select payload_sha256, answer from scan_runs where id = ${runId}`;
  if (stored?.payload_sha256) {
    if (stored.payload_sha256 === hash) return { ...stored.answer, replayed: true };
    throw new ApiError(409, "conflict", "This run already has a different result.");
  }

  const sites = new Map((await tx<{ id: number; active: boolean }[]>`select id, active from sites`).map((s) => [s.id, s.active]));
  const rubrics = await loadRubrics(tx);
  const postings = new Map((await tx<Posting[]>`
    select id, external_id, duplicate_of, data_as_of, ${tx(FIELDS as unknown as string[])} from postings`).map((row) => [row.id, row]));
  const ids = new Map((await tx<{ external_id: string; posting_id: number }[]>`
    select external_id, posting_id from posting_ids`).map((row) => [row.external_id, row.posting_id]));
  const ratings = new Map((await tx<(Rating & { posting_id: number; rated_at: Date })[]>`
    select posting_id, rubric_version, parts, exclusions, basis, rated_at from ratings`)
    .map(({ posting_id, rated_at, ...rating }) => [posting_id, { rated_at, rating: { ...rating } }]));

  // First look at everything, so that the scanner gets all problems at once.
  const problems: Problem[] = [];
  const problem = (path: string, text: string) => problems.push({ path, problem: text });
  const inRun = new Map(run.postings.map((item) => [item.external_id, item]));
  const targets = new Set<number | string>();
  run.postings.forEach((item, i) => {
    const path = `postings.${i}`;
    const own = ids.get(item.external_id);
    const former = item.former_id == null ? undefined : ids.get(item.former_id);
    if (item.former_id != null && former === undefined) problem(`${path}.former_id`, "Unknown id");
    if (own !== undefined && former !== undefined && own !== former) problem(`${path}.former_id`, "external_id already belongs to another posting");
    const target = own ?? former ?? item.external_id;
    if (targets.has(target)) problem(`${path}.external_id`, "This posting is in the list twice");
    targets.add(target);
    if (typeof target === "string" && item.former_id == null) {
      for (const field of ["site_id", "institution", "title", "link"] as const) {
        if (item[field] === undefined) problem(`${path}.${field}`, "Required for a new posting");
      }
    }
    if (item.site_id !== undefined && !sites.has(item.site_id)) problem(`${path}.site_id`, "Unknown site");
    if (item.duplicate_of != null) {
      if (!ids.has(item.duplicate_of) && !inRun.has(item.duplicate_of)) problem(`${path}.duplicate_of`, "Unknown id");
      else if (item.duplicate_of === item.external_id || (typeof target === "number" && ids.get(item.duplicate_of) === target)) {
        problem(`${path}.duplicate_of`, "Points to itself");
      }
    }
    if (item.rating) problems.push(...ratingProblems(item.rating, rubrics, `${path}.rating`));
  });
  const checked = new Set<number>();
  run.checks.forEach((check, i) => {
    if (!sites.has(check.site_id)) problem(`checks.${i}.site_id`, "Unknown site");
    if (checked.has(check.site_id)) problem(`checks.${i}.site_id`, "This site is in the list twice");
    checked.add(check.site_id);
    check.seen.forEach((id, j) => {
      const item = inRun.get(id);
      const known = postings.get(ids.get(id) ?? ids.get(item?.former_id ?? "") ?? -1);
      if (!item && !known) problem(`checks.${i}.seen.${j}`, "Unknown id");
      else if ((item?.site_id ?? known?.site_id) !== check.site_id) problem(`checks.${i}.seen.${j}`, "Belongs to another site");
    });
  });
  run.baseline_site_ids.forEach((id, i) => { if (!sites.has(id)) problem(`baseline_site_ids.${i}`, "Unknown site"); });
  refuse(problems);

  const runDay = dayOf(run.started_at, timezone);
  // Before the first good check, for example after an import, the postings that are open so far are the measure.
  const before = new Map((await tx<{ id: number; good: number | null; open: number; doubts: Before["doubts"] }[]>`
    select s.id,
      (select c.listed_count from site_checks c where c.site_id = s.id and c.outcome = 'ok' order by c.content_as_of desc limit 1) as good,
      (select count(*)::int from postings p join posting_listing l on l.id = p.id where p.site_id = s.id and l.listed) as open,
      (select coalesce(json_agg(json_build_object('day', r.day, 'listed_count', c.listed_count)), '[]') from site_checks c join scan_runs r on r.id = c.run_id
        where c.site_id = s.id and c.outcome = 'partial' and c.why is not null and c.listed_count is not null and r.day < ${runDay}
          and not exists (select from site_checks k join scan_runs q on q.id = k.run_id
            where k.site_id = s.id and k.outcome = 'ok' and q.started_at >= r.started_at)) as doubts
    from sites s`).map((row) => [row.id, { ...row, good: row.good ?? row.open }]));
  await tx`
    insert into scan_runs (id, day, started_at) values (${runId}, ${runDay}, ${run.started_at})
    on conflict (id) do update set day = excluded.day, started_at = excluded.started_at`;

  const contentDays = new Map<number, string>();
  const answer: Answer = { replayed: false, new: 0, changed: 0, sites: [] };
  for (const check of run.checks) {
    const { outcome, why } = judge(check, run.started_at, before.get(check.site_id)!);
    // Never later than the check itself, otherwise postings would count as gone too early.
    const day = check.content_as_of && check.checked_at
      ? dayOf(check.content_as_of < check.checked_at ? check.content_as_of : check.checked_at, timezone) : null;
    if (day && ["ok", "partial", "old_copy"].includes(outcome)) contentDays.set(check.site_id, day);
    await tx`insert into site_checks ${tx({
      run_id: runId, site_id: check.site_id, outcome, why, message: check.message ?? null, checked_at: check.checked_at ?? null,
      content_as_of: check.content_as_of ?? null, content_day: day, listed_count: check.listed_count ?? null,
    })}`;
    answer.sites.push({ id: check.site_id, outcome, why });
  }
  for (const [id, active] of sites) {
    if (!active || checked.has(id)) continue;
    const why = "The scan did not report on this portal.";
    await tx`insert into site_checks (run_id, site_id, outcome, why) values (${runId}, ${id}, 'not_checked', ${why})`;
    answer.sites.push({ id, outcome: "not_checked", why });
  }
  answer.sites.sort((a, b) => a.id - b.id);

  const change = (id: number, field: string, from: Value, to: Value) => tx`
    insert into posting_changes (posting_id, run_id, changed_on, recorded_at, field, old_value, new_value)
    values (${id}, ${runId}, ${runDay}, ${now}, ${field}, ${from}, ${to})`;

  const findInstitution = institutionFinder(tx);
  const created = new Set<number>();
  const changed = new Set<number>();
  const newerData = new Set<number>(); // set by a newer run, this result arrived late
  const externalIds = new Map([...postings.values()].map((row) => [row.id, row.external_id]));
  for (const item of run.postings) {
    const fields: Fields = {};
    for (const field of FIELDS) {
      if (field === "institution_id") {
        if (item.institution !== undefined) fields.institution_id = await findInstitution(item.institution);
      } else if (item[field] !== undefined) fields[field] = item[field];
    }

    let id = ids.get(item.external_id) ?? ids.get(item.former_id ?? "");
    if (id === undefined) {
      const seenOn = contentDays.get(item.site_id!) ?? runDay;
      const [row] = await tx<{ id: number }[]>`insert into postings ${tx({
        ...fields, external_id: item.external_id, first_seen_on: runDay, last_seen_on: seenOn,
        baseline: run.baseline_site_ids.includes(item.site_id!), data_as_of: run.started_at,
      })} returning id`;
      id = row.id;
      await tx`insert into posting_ids (external_id, posting_id) values (${item.external_id}, ${id})`;
      externalIds.set(id, item.external_id);
      created.add(id);
    } else {
      const old = postings.get(id)!;
      if (!ids.has(item.external_id)) await tx`insert into posting_ids (external_id, posting_id) values (${item.external_id}, ${id})`;
      if (old.data_as_of > run.started_at) newerData.add(id);
      else {
        const updates: Record<string, Value | Date> = { data_as_of: run.started_at };
        for (const field of FIELDS) if (fields[field] !== undefined && fields[field] !== old[field]) updates[field] = fields[field];
        if (item.former_id != null && item.external_id !== old.external_id) {
          updates.external_id = item.external_id;
          externalIds.set(id, item.external_id);
        }
        for (const field of WITH_HISTORY) if (field in updates) await change(id, field, old[field], updates[field] as Value);
        await tx`update postings set ${tx(updates)} where id = ${id}`;
        if (Object.keys(updates).length > 1) changed.add(id);
      }
    }
    ids.set(item.external_id, id);

    const rated = ratings.get(id);
    if (item.rating && !(rated && rated.rated_at > run.started_at) && !isDeepStrictEqual(rated?.rating, item.rating)) {
      await saveRating(tx, id, item.rating, run.started_at);
      if (!created.has(id)) changed.add(id);
    }
  }

  const current = new Map<number, number | null>([...postings.values()].map((row) => [row.id, row.duplicate_of]));
  for (const id of created) current.set(id, null);
  const wanted = new Map<number, number | null>();
  for (const item of run.postings) {
    const id = ids.get(item.external_id)!;
    if (item.duplicate_of === undefined || newerData.has(id)) continue;
    const target = item.duplicate_of === null ? null : ids.get(item.duplicate_of)!;
    // A result that arrives late must not turn a link around that a newer run has set.
    if (target !== null && current.get(target) === id && postings.get(target)!.data_as_of > run.started_at) continue;
    wanted.set(id, target);
  }
  const links = regroup(current, wanted);
  if (!links) throw new ApiError(422, "invalid", "The data is not valid, nothing was stored.", [{ path: "postings", problem: "duplicate_of forms a circle" }]);
  const externalId = (id: number | null | undefined) => (id == null ? null : externalIds.get(id)!);
  for (const [id, target] of links) {
    await tx`update postings set duplicate_of = ${target} where id = ${id}`;
    if (created.has(id)) continue;
    await change(id, "duplicate_of", externalId(current.get(id)), externalId(target));
    changed.add(id);
    // A new primary takes over what it does not say itself. Otherwise a known deadline would be lost.
    if (target !== null && current.get(id) == null && (created.has(target) || current.get(target) != null)) {
      for (const field of ["unit", "city", "topic", "deadline_on", "starts", "contract", "salary", "language", "degree_note", "note"]) {
        await tx`update postings p set ${tx(field)} = o.${tx(field)} from postings o where p.id = ${target} and p.${tx(field)} is null and o.id = ${id}`;
      }
    }
  }

  for (const check of run.checks) {
    const day = contentDays.get(check.site_id);
    if (!day) continue;
    // The first day can only move back if a run arrives late that saw the posting earlier.
    await tx`
      update postings set last_seen_on = greatest(last_seen_on, ${day}::date), first_seen_on = least(first_seen_on, ${runDay}::date)
      where id = any(${check.seen.map((id) => ids.get(id)!)}::int[])`;
  }

  const joined = new Set([...current].filter(([id]) => !created.has(id)).map(([id, old]) => (links.has(id) ? links.get(id) : old)));
  answer.new = run.postings.filter((item) => {
    const id = ids.get(item.external_id)!;
    return created.has(id) && !links.get(id) && !joined.has(id) && !run.baseline_site_ids.includes(item.site_id!);
  }).length;
  answer.changed = changed.size;
  await tx`
    update scan_runs set finished_at = ${run.finished_at}, payload_sha256 = ${hash}, answer = ${tx.json(answer)} where id = ${runId}`;
  return answer;
}

export async function storeRatings(tx: ISql, data: unknown, now: Date) {
  const { ratings } = parse(ratingsSchema, data);
  const rubrics = await loadRubrics(tx);
  const ids = new Map((await tx<{ external_id: string; posting_id: number }[]>`
    select external_id, posting_id from posting_ids`).map((row) => [row.external_id, row.posting_id]));
  const seen = new Set<number>();
  refuse(ratings.flatMap((item, i) => {
    const id = ids.get(item.external_id);
    const twice = id !== undefined && seen.has(id);
    if (id !== undefined) seen.add(id);
    return [
      ...(id === undefined ? [{ path: `ratings.${i}.external_id`, problem: "Unknown id" }] : []),
      ...(twice ? [{ path: `ratings.${i}.external_id`, problem: "This posting is in the list twice" }] : []),
      ...ratingProblems(item.rating, rubrics, `ratings.${i}.rating`),
    ];
  }));
  for (const { external_id, rating, ...given } of ratings) {
    const id = ids.get(external_id)!;
    const fields = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
    if (Object.keys(fields).length > 0) await tx`update postings set ${tx(fields)} where id = ${id}`;
    await saveRating(tx, id, rating, now);
  }
  return { updated: ratings.length };
}
