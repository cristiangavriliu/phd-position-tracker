const CUTOFF_HOUR = 22;
const RUN_LIMIT = 3 * 60 * 60 * 1000;
const MAX_DAYS = 14;

export type Outcome = "ok" | "partial" | "old_copy" | "failed" | "not_checked";
export type Run = { day: string; started_at: Date; finished_at: Date | null; sites_ok: number };
/** An active site with its newest check and the newest day with an ok check. */
export type SiteState = { id: number; outcome: Outcome; message: string | null; last_ok_on: string | null };

function local(at: Date, timezone: string) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
  });
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
  return { day: `${part.year}-${part.month}-${part.day}`, hour: Number(part.hour) };
}

export const dayOf = (at: Date, timezone: string) => local(at, timezone).day;

/** Counts calendar days, so a day with 23 or 25 hours makes no difference. */
export function addDays(day: string, count: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

const isRunning = (run: Run, now: Date) => !run.finished_at && now.getTime() - run.started_at.getTime() <= RUN_LIMIT;

export function freshness(now: Date, timezone: string, runs: Run[], sites: SiteState[]) {
  const { day: today, hour } = local(now, timezone);
  const tried = runs.filter((run) => run.day === today);
  // A scan that broke off today counts as missed at once, not only after the cutoff.
  const brokeOff = tried.length > 0 && !tried.some((run) => run.finished_at || isRunning(run, now));
  const expected = hour >= CUTOFF_HOUR || brokeOff ? today : addDays(today, -1);
  // The newest day counts. If it has several runs, the one that read most sites says when that was.
  const last = runs.filter((run) => run.finished_at)
    .sort((a, b) => b.day.localeCompare(a.day) || b.sites_ok - a.sites_ok || b.started_at.getTime() - a.started_at.getTime())[0] ?? null;

  const missed: string[] = [];
  if (last) for (let day = addDays(last.day, 1); day <= expected; day = addDays(day, 1)) missed.push(day);

  // With a missed day the state is "stale" anyway. The sites are then compared with the
  // last run, so that one missed day does not list every site as a problem.
  const problems = last ? sites.filter((site) => !site.last_ok_on || site.last_ok_on < last.day) : [];

  const state = !last || sites.length === 0 ? "empty"
    : missed.length > 0 || problems.length > sites.length / 2 ? "stale"
    : problems.length > 0 ? "partial"
    : "fresh";

  return {
    state,
    last_run: last && { started_at: last.started_at, finished_at: last.finished_at, day: last.day },
    running: runs.some((run) => isRunning(run, now)),
    today_pending: tried.length === 0,
    missed_days: missed.slice(-MAX_DAYS),
    sites_ok: last ? sites.length - problems.length : 0,
    sites_total: sites.length,
    problems: problems.map(({ id, outcome, message, last_ok_on }) => ({ site_id: id, outcome, message, last_ok_on })),
  };
}

export type DayCount = { day: string; sites_ok: number; sites_total: number; any_read: boolean };

/** The last 14 days, the oldest first. `counts` has one entry per day with a finished run. */
export function lastDays(now: Date, timezone: string, runs: Run[], counts: DayCount[], activeSites: number) {
  const { day: today, hour } = local(now, timezone);
  const days = Array.from({ length: MAX_DAYS }, (_, i) => addDays(today, i + 1 - MAX_DAYS));
  return days.filter((day) => runs.some((run) => run.day <= day)).map((day) => {
    const count = counts.find((entry) => entry.day === day);
    const started = runs.filter((run) => run.day === day);
    const result = count ? (count.sites_ok === count.sites_total ? "ok" : count.any_read ? "partial" : "failed")
      : started.some((run) => isRunning(run, now)) ? "running"
      : day === today && started.length === 0 && hour < CUTOFF_HOUR ? "pending"
      : "missed";
    return { day, result, sites_ok: count?.sites_ok ?? 0, sites_total: count?.sites_total ?? activeSites };
  });
}
