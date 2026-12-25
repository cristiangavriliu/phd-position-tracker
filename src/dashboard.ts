import type { ISql, Sql } from "./db.ts";
import { addDays, type DayCount, dayOf, freshness, lastDays, type Run, type SiteState } from "./freshness.ts";
import { ApiError, badgeSchema, parse } from "./schemas.ts";
import { loadRubrics } from "./scanner.ts";
import { type Rating, score } from "./score.ts";

const NEW_DAYS = 7;
const WEEKS = 14;

const BADGES = ["applied", "applying", "interested", "not_interested"] as const;
type Badge = (typeof BADGES)[number] | null;
/** A scan can join postings with different badges. The first one in the list above counts, so that a scan never hides a badge. */
const strongest = (badges: Iterable<Badge>): Badge => { const all = new Set(badges); return BADGES.find((badge) => all.has(badge)) ?? null; };

type Row = Partial<Rating> & {
  id: number; primary_id: number; institution_id: number; site_id: number; unit: string | null; city: string | null;
  topic: string | null; title: string; link: string; posted_on: string | null; deadline_on: string | null;
  starts: string | null; contract: string | null; salary: string | null; language: string | null; degree_note: string | null; note: string | null;
  first_seen_on: string; baseline: boolean; opened_at: Date | null; listed: boolean; gone_on: string | null;
};

/** One consistent picture, even if a result is stored while it is read. */
export const overview = (sql: Sql, timezone: string, now: Date) =>
  sql.begin("isolation level repeatable read read only", (tx) => readOverview(tx, timezone, now));

async function readOverview(sql: ISql, timezone: string, now: Date) {
  const today = dayOf(now, timezone);
  const firstRecentDay = addDays(today, 1 - NEW_DAYS);

  const rubrics = await loadRubrics(sql);
  const institutions = await sql<{ id: number; name: string; city: string | null; has_logo: boolean }[]>`
    select id, name, city, logo_bytes is not null as has_logo from institutions order by name`;
  const sites = await sql<(SiteState & { name: string; url: string; checked_at: Date | null; listed: number; total: number })[]>`
    select s.id, s.name, s.urls[1] as url, coalesce(c.outcome, 'not_checked') as outcome,
      nullif(concat_ws(' ', c.why, c.message), '') as message, c.checked_at,
      (select max(r.day) from site_checks k join scan_runs r on r.id = k.run_id where k.site_id = s.id and k.outcome = 'ok') as last_ok_on,
      (select count(*)::int from postings p join posting_listing l on l.id = p.id where p.site_id = s.id and l.listed) as listed,
      (select count(*)::int from postings p where p.site_id = s.id) as total
    from sites s left join lateral (
      select k.* from site_checks k join scan_runs r on r.id = k.run_id
      where k.site_id = s.id order by r.day desc, k.outcome = 'ok' desc, r.started_at desc limit 1) c on true
    where s.active order by s.id`;
  const rows = await sql<Row[]>`
    select p.id, l.primary_id, p.institution_id, p.site_id, p.unit, coalesce(p.city, i.city) as city, p.topic, p.title,
      coalesce(p.detail_link, p.link) as link, p.posted_on, p.deadline_on, p.starts, p.contract, p.salary, p.language, p.degree_note, p.note,
      p.first_seen_on, p.baseline, p.opened_at, l.listed, l.gone_on, r.rubric_version, r.parts, r.exclusions, r.basis
    from postings p
    join institutions i on i.id = p.institution_id
    join posting_listing l on l.id = p.id
    left join ratings r on r.posting_id = p.id
    order by p.id`;
  const badges = new Map((await sql<{ posting_id: number; badge: Badge }[]>`
    select distinct on (posting_id) posting_id, badge from badges
    order by posting_id, at desc, id desc`).map((row) => [row.posting_id, row.badge]));
  const moves = new Map((await sql<{ posting_id: number; on: string; from: string | null; recorded_at: Date }[]>`
    select distinct on (posting_id) posting_id, changed_on as on, old_value as from, recorded_at from posting_changes
    where field = 'deadline_on' and changed_on >= ${firstRecentDay}
    order by posting_id, changed_on desc, id desc`).map((row) => [row.posting_id, row]));
  const runs = await sql<Run[]>`
    select day, started_at, finished_at,
      (select count(*)::int from site_checks c where c.run_id = r.id and c.outcome = 'ok') as sites_ok from scan_runs r`;
  const counts = await sql<DayCount[]>`
    select r.day, count(distinct c.site_id)::int as sites_total,
      (count(distinct c.site_id) filter (where c.outcome = 'ok'))::int as sites_ok, bool_or(c.outcome in ('ok', 'partial')) as any_read
    from scan_runs r join site_checks c on c.run_id = r.id where r.finished_at is not null group by r.day`;
  const [imported] = await sql<{ as_of: string }[]>`select as_of from imports`;

  const groups = Map.groupBy(rows, (row) => row.primary_id);
  // A scan can make a new posting the primary of a known one. The position is then still the old one, with its first day and its rating.
  const firsts = new Map(rows.filter((row) => row.id === row.primary_id).map((row) =>
    [row.id, groups.get(row.id)!.reduce((a, b) => (b.first_seen_on < a.first_seen_on ? b : a), row)]));
  const postings = rows.filter((row) => row.id === row.primary_id).map((row) => {
    const group = groups.get(row.id)!;
    const listed = group.some((member) => member.listed);
    const opened = Math.max(...group.map((member) => member.opened_at?.getTime() ?? 0));
    const badge = strongest(group.map((member) => badges.get(member.id) ?? null));
    const first = firsts.get(row.id)!;
    const source = group.reduce((a, b) => ((b.rubric_version ?? 0) > (a.rubric_version ?? 0) ? b : a), row);
    const move = moves.get(row.id);
    const rubric = rubrics.find((entry) => entry.version === source.rubric_version);
    const rated = rubric ? score(rubric, source as Rating) : null;
    return {
      id: row.id, institution_id: row.institution_id, site_id: row.site_id, unit: row.unit, city: row.city,
      topic: row.topic ?? source.topic, title: row.title, link: row.link, found_on: first.first_seen_on, posted_on: row.posted_on,
      deadline_on: row.deadline_on, starts: row.starts, contract: row.contract, salary: row.salary, language: row.language,
      degree_note: row.degree_note, note: row.note,
      score: rated?.score ?? null, basis: source.basis ?? null, excluded: rated?.excluded ?? [], parts: rated?.parts ?? null,
      listed, gone_on: listed ? null : lastOf(group.map((member) => member.gone_on)), badge,
      is_new: !first.baseline && first.first_seen_on >= firstRecentDay && opened === 0 && badge === null,
      deadline_moved: move && move.recorded_at.getTime() > opened ? { on: move.on, from: move.from } : null,
      also_on: group.filter((member) => member !== row).map((member) => ({ site_id: member.site_id, link: member.link })),
    };
  });

  const found = (from: string, to: string, baseline = false) =>
    [...firsts.values()].filter((row) => row.baseline === baseline && row.first_seen_on >= from && row.first_seen_on <= to).length;

  const { last_run, ...status } = freshness(now, timezone, runs, sites);
  const fresh = postings.filter(({ id }) => !firsts.get(id)!.baseline && firsts.get(id)!.first_seen_on === last_run?.day);
  const [active] = rubrics;
  const monday = addDays(today, -((new Date(today).getUTCDay() + 6) % 7));

  return {
    now, today, timezone,
    status: {
      state: status.state, last_run, running: status.running, today_pending: status.today_pending,
      missed_days: status.missed_days, imported_as_of: imported?.as_of ?? null,
      sites_ok: status.sites_ok, sites_total: status.sites_total, problems: status.problems,
      new_count: fresh.length,
      new_fitting: fresh.filter((item) => item.score !== null && item.score >= active.possible && item.excluded.length === 0).length,
      new_unrated: fresh.filter((item) => item.score === null).length,
    },
    rubric: active ? {
      strong: active.strong, possible: active.possible, excluded_cap: active.excluded_cap,
      parts: active.parts.map((part) => ({ key: part.key, name: part.name, max: Math.max(...part.levels.map((level) => level.points)) })),
    } : null,
    institutions,
    sites: sites.map(({ id, name, url, outcome, message, checked_at, last_ok_on, listed, total }) =>
      ({ id, name, url, outcome, message, checked_at, last_ok_on, listed, total })),
    postings,
    weeks: Array.from({ length: WEEKS }, (_, i) => {
      const from = addDays(monday, 7 * (i + 1 - WEEKS));
      return { from, new: found(from, addDays(from, 6)), imported: found(from, addDays(from, 6), true) };
    }),
    days: lastDays(now, timezone, runs, counts, sites.length).map((day) => ({ ...day, new: found(day.day, day.day) })),
  };
}

const lastOf = (days: (string | null)[]) => days.reduce((a, b) => (a && b ? (a > b ? a : b) : a ?? b), null);

type Entry = { on: string | null; kind: string; from: string | null; to: string | null; note: string | null };

export async function history(sql: ISql, timezone: string, id: number) {
  const [posting] = await sql<{ first_seen_on: string; primary_id: number; listed: boolean; gone_on: string | null }[]>`
    select g.first_seen_on, l.primary_id, g.listed, g.gone_on from postings p join posting_listing l on l.id = p.id
    join lateral (
      select bool_or(m.listed) as listed, max(m.gone_on) as gone_on, min(q.first_seen_on) as first_seen_on
      from posting_listing m join postings q on q.id = m.id where m.primary_id = l.primary_id) g on true
    where p.id = ${id}`;
  if (!posting) throw new ApiError(404, "not_found", "There is no posting with this id.");

  const entries: Entry[] = await sql<Entry[]>`
    select changed_on as on, case field when 'deadline_on' then 'deadline' else field end as kind, old_value as from, new_value as to, note
    from posting_changes where posting_id = ${id} and field <> 'duplicate_of' order by id`;

  const log = await sql<{ posting_id: number; badge: Badge; at: Date }[]>`
    select b.posting_id, b.badge, b.at from badges b join posting_listing l on l.id = b.posting_id
    where l.primary_id = ${posting.primary_id} order by b.at, b.id`;
  const own = new Map<number, Badge>();
  let before: Badge = null;
  for (const [day, changes] of Map.groupBy(log, (entry) => dayOf(entry.at, timezone))) {
    for (const { posting_id, badge } of changes) own.set(posting_id, badge);
    const badge = strongest(own.values());
    if (badge !== before) entries.push({ on: day, kind: "badge", from: before, to: badge, note: null });
    before = badge;
  }
  if (!posting.listed && posting.gone_on) entries.push({ on: posting.gone_on, kind: "gone", from: null, to: null, note: null });

  // Newest first. Changes without a known day come last, they happened at some time after the posting was found.
  entries.reverse().sort((a, b) => (b.on ?? "").localeCompare(a.on ?? ""));
  return { id, history: [...entries, { on: posting.first_seen_on, kind: "found", from: null, to: null, note: null }] };
}

export async function setBadge(tx: ISql, id: number, data: unknown, now: Date) {
  const { badge } = parse(badgeSchema, data);
  const group = await tx<{ id: number; badge: Badge }[]>`
    select m.id, own.badge from posting_listing l join posting_listing m on m.primary_id = l.primary_id
    left join lateral (select b.badge from badges b where b.posting_id = m.id order by b.at desc, b.id desc limit 1) own on true
    where l.id = ${id}`;
  if (group.length === 0) throw new ApiError(404, "not_found", "There is no posting with this id.");
  if (strongest(group.map((member) => member.badge)) !== badge) {
    // Written for the primary and all duplicates, so that it stays the same if a scan splits them later.
    const others = group.filter((member) => member.badge !== badge);
    await tx`insert into badges ${tx(others.map((member) => ({ posting_id: member.id, badge, at: now })))}`;
  }
  return { badge };
}

export async function markSeen(sql: ISql, id: number, now: Date): Promise<void> {
  const rows = await sql`update postings set opened_at = ${now} where id = ${id} returning id`;
  if (rows.length === 0) throw new ApiError(404, "not_found", "There is no posting with this id.");
}
