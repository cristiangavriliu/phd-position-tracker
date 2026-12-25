import { type ISql, type Sql, write } from "./db.ts";
import { dayOf } from "./freshness.ts";
import { ApiError, configSchema, importSchema, parse, type Problem, ratingProblems, refuse } from "./schemas.ts";
import { FIELDS, institutionFinder, loadRubrics, saveRating, storeResult } from "./scanner.ts";
import type { Rubric } from "./score.ts";

const rubricKeys = (rubric: Rubric) => [
  ...rubric.parts.flatMap((part) => part.levels.map((level) => `parts.${part.key}.${level.key}`)),
  ...rubric.exclusions.map((item) => `exclusions.${item.key}`),
];

export async function storeConfig(tx: ISql, data: unknown) {
  const { sites, institutions, rubric } = parse(configSchema, data);

  if (rubric) {
    const old = (await loadRubrics(tx)).find((entry) => entry.version === rubric.version);
    const [before, after] = [new Set(old ? rubricKeys(old) : []), new Set(rubricKeys(rubric))];
    if (old) {
      refuse([...before.symmetricDifference(after)].map((key) => ({
        path: `rubric.${key}`, problem: `Adding, removing or renaming a key needs a new version, ${rubric.version} exists already`,
      })));
    }
    await tx`
      insert into rubrics (version, definition) values (${rubric.version}, ${tx.json(rubric)})
      on conflict (version) do update set definition = excluded.definition`;
  }

  // A field that is missing keeps its value, so that a short update cannot switch a site on again or lose a logo.
  for (const { active = null, scanner_notes, ...site } of sites) {
    await tx`
      insert into sites (id, name, urls, active, scanner_notes)
      values (${site.id}, ${site.name}, ${site.urls}, coalesce(${active}::boolean, true), ${scanner_notes ?? null})
      on conflict (id) do update set name = excluded.name, urls = excluded.urls,
        active = coalesce(${active}::boolean, sites.active),
        scanner_notes = case when ${scanner_notes !== undefined}::boolean then excluded.scanner_notes else sites.scanner_notes end`;
  }
  for (const { name, city, logo_url } of institutions) {
    await tx`
      insert into institutions as i (name, city, logo_url, configured) values (${name}, ${city ?? null}, ${logo_url ?? null}, true)
      on conflict (name) do update set configured = true,
        city = case when ${city !== undefined}::boolean then excluded.city else i.city end,
        logo_url = case when ${logo_url !== undefined}::boolean then excluded.logo_url else i.logo_url end,
        logo_tried_at = case when excluded.logo_url <> i.logo_url then null else i.logo_tried_at end`;
    if (logo_url === null) {
      await tx`update institutions set logo_bytes = null, logo_type = null, logo_fetched_at = null, logo_tried_at = null where name = ${name}`;
    }
  }
  const [counts] = await tx`
    select (select count(*)::int from sites) as sites, (select count(*)::int from institutions) as institutions,
      (select max(version) from rubrics) as rubric_version`;
  return counts;
}

class DryRun extends Error {
  answer: unknown;
  constructor(answer: unknown) {
    super("dry run");
    this.answer = answer;
  }
}

// tx.json() sends jsonb, which changes the order of the keys and refuses \u0000.
const JSON_TYPE = 114;
const asJson = (tx: ISql, value: unknown) => (value == null ? null : tx.typed(value as never, JSON_TYPE));

export type ImportOptions = { dryRun: boolean; demo: boolean; timezone: string; now: Date };

export async function importData(sql: Sql, data: unknown, options: ImportOptions) {
  try {
    return await write(sql, async (tx) => {
      const answer = await storeImport(tx, data, options);
      if (options.dryRun) throw new DryRun(answer); // rolls everything back
      return answer;
    });
  } catch (error) {
    if (error instanceof DryRun) return error.answer;
    throw error;
  }
}

async function storeImport(tx: ISql, data: unknown, { dryRun, demo, timezone, now }: ImportOptions) {
  const { as_of, postings, meta, runs = [] } = parse(importSchema, data);
  const [{ used }] = await tx<{ used: boolean }[]>`
    select exists (select from scan_runs) or exists (select from badges where not imported) as used`;
  if (used) throw new ApiError(409, "conflict", "There is a scanner run or a badge set in the dashboard. An import would destroy it.");

  const problems: Problem[] = [];
  const problem = (path: string, text: string) => problems.push({ path, problem: text });
  if (as_of > dayOf(now, timezone)) problem("as_of", "Is in the future");
  if (runs.length > 0 && !demo) problem("runs", "Only accepted with DEMO=1");

  const sites = new Set((await tx<{ id: number }[]>`select id from sites`).map((row) => row.id));
  const rubrics = await loadRubrics(tx);
  const owner = new Map<string, number>(); // external id -> index in the file
  postings.forEach((item, i) => {
    for (const id of [item.external_id, ...item.former_ids]) {
      if (owner.has(id)) problem(`postings.${i}`, `The id ${id} is used twice`);
      owner.set(id, i);
    }
    if (!sites.has(item.site_id)) problem(`postings.${i}.site_id`, "Unknown site");
    if (item.rating) problems.push(...ratingProblems(item.rating, rubrics, `postings.${i}.rating`));
  });
  postings.forEach((item, i) => {
    if (item.duplicate_of == null) return;
    const target = owner.get(item.duplicate_of);
    if (target === undefined) problem(`postings.${i}.duplicate_of`, "Unknown id");
    else if (target === i) problem(`postings.${i}.duplicate_of`, "Points to itself");
    else if (postings[target].duplicate_of != null) problem(`postings.${i}.duplicate_of`, "Points to another duplicate");
  });
  refuse(problems);

  await tx`delete from badges`;
  await tx`delete from ratings`;
  await tx`delete from posting_changes`;
  await tx`delete from posting_ids`;
  await tx`delete from postings`;
  await tx`delete from imports`;
  await tx`delete from institutions where not configured`;

  await tx`insert into imports (as_of, meta, imported_at) values (${as_of}, ${asJson(tx, meta)}, ${now})`;
  const findInstitution = institutionFinder(tx);
  const ids: number[] = [];
  for (const item of postings) {
    const fields = Object.fromEntries(FIELDS.map((field) => [field, field === "institution_id" ? null : item[field] ?? null]));
    const [{ id }] = await tx<{ id: number }[]>`insert into postings ${tx({
      ...fields, institution_id: await findInstitution(item.institution), external_id: item.external_id,
      first_seen_on: item.first_seen_on, last_seen_on: item.last_seen_on, baseline: item.baseline,
      raw: asJson(tx, item.raw), data_as_of: new Date(as_of),
    })} returning id`;
    ids.push(id);
    for (const external_id of [item.external_id, ...item.former_ids]) await tx`insert into posting_ids ${tx({ external_id, posting_id: id })}`;
    for (const { badge, at } of item.badges) await tx`insert into badges ${tx({ posting_id: id, badge, at, imported: true })}`;
    for (const change of item.changes) {
      await tx`insert into posting_changes ${tx({
        posting_id: id, changed_on: change.on, recorded_at: now, field: change.field,
        old_value: change.from ?? null, new_value: change.to ?? null, note: change.note ?? null,
      })}`;
    }
    if (item.rating) await saveRating(tx, id, item.rating, now);
  }
  for (const [i, item] of postings.entries()) {
    if (item.duplicate_of != null) await tx`update postings set duplicate_of = ${ids[owner.get(item.duplicate_of)!]} where id = ${ids[i]}`;
  }
  // Checks the postponed foreign keys now, so that a dry run finds the same problems as a real one.
  await tx`set constraints all immediate`;
  await tx`set constraints all deferred`;

  for (const { id, ...result } of runs) await storeResult(tx, timezone, id, result, now);

  const count = (test: (item: (typeof postings)[number]) => unknown) => postings.filter(test).length;
  return {
    dry_run: dryRun,
    counts: {
      postings: postings.length,
      external_ids: owner.size,
      duplicates: count((item) => item.duplicate_of != null),
      baseline: count((item) => item.baseline),
      badges: postings.reduce((sum, item) => sum + item.badges.length, 0),
      changes: postings.reduce((sum, item) => sum + item.changes.length, 0),
      ratings: count((item) => item.rating),
      institutions: new Set(postings.map((item) => item.institution)).size,
    },
  };
}

export async function exportData(sql: Sql, today: string) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const [imported] = await tx<{ as_of: string; meta: unknown }[]>`select as_of, meta from imports`;
    // The oldest "last good check" of all sites: with a later day, an import would show postings
    // of a site that has not been read for a while as gone.
    const [{ day }] = await tx<{ day: string | null }[]>`
      select min(day) as day from (select max(content_day) as day from site_checks where outcome = 'ok' group by site_id) last`;
    const postings = await tx<({ id: number } & Record<string, unknown>)[]>`
      select p.id, p.external_id,
        array(select i.external_id from posting_ids i
          where i.posting_id = p.id and i.external_id <> p.external_id order by i.external_id) as former_ids,
        p.site_id, i.name as institution, p.unit, p.city, p.title, p.topic, p.link, p.detail_link, p.posted_on, p.deadline_on,
        p.starts, p.contract, p.salary, p.language, p.degree_note, p.note, p.first_seen_on, p.last_seen_on, p.baseline,
        d.external_id as duplicate_of, p.duplicate_note, p.raw,
        case when r.posting_id is not null then jsonb_build_object('rubric_version', r.rubric_version, 'parts', r.parts,
          'exclusions', r.exclusions, 'basis', r.basis) end as rating
      from postings p
      join institutions i on i.id = p.institution_id
      left join postings d on d.id = p.duplicate_of
      left join ratings r on r.posting_id = p.id
      order by p.id`;
    const badges = Map.groupBy(await tx<{ posting_id: number; badge: string | null; at: Date }[]>`
      select posting_id, badge, at from badges order by at, id`, (row) => row.posting_id);
    const changes = Map.groupBy(await tx<Record<"on" | "field" | "from" | "to" | "note", string | null>[] & { posting_id: number }[]>`
      select posting_id, changed_on as on, field, old_value as from, new_value as to, note from posting_changes order by id`,
      (row) => row.posting_id);
    return {
      as_of: day ?? imported?.as_of ?? today,
      postings: postings.map(({ id, ...item }) => ({
        ...item,
        badges: (badges.get(id) ?? []).map(({ badge, at }) => ({ badge, at })),
        changes: (changes.get(id) ?? []).map(({ posting_id, ...change }) => change),
      })),
      meta: imported?.meta ?? null,
    };
  });
}
