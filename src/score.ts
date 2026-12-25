export type Level = { key: string; label: string; points: number; zero_total?: boolean };
export type Rubric = {
  version: number;
  strong: number;
  possible: number;
  excluded_cap: number;
  parts: { key: string; name: string; levels: Level[] }[];
  exclusions: { key: string; label: string }[];
};
export type Rating = {
  rubric_version: number;
  parts: Record<string, { level: string; reason: string }>;
  exclusions: string[];
  basis: "ad_read" | "title_only";
};

/** The rating must have been checked against this rubric version when it was stored. */
export function score(rubric: Rubric, rating: Rating) {
  const levels = rubric.parts.map((part) => part.levels.find((level) => level.key === rating.parts[part.key].level)!);
  const excluded = rubric.exclusions.filter((item) => rating.exclusions.includes(item.key)).map((item) => item.label);

  let total = levels.some((level) => level.zero_total) ? 0 : levels.reduce((sum, level) => sum + level.points, 0);
  if (excluded.length > 0) total = Math.min(total, rubric.excluded_cap);

  return {
    score: Math.round(total * 10) / 10, // 0.1 + 0.2 must be 0.3
    excluded,
    parts: rubric.parts.map((part, i) => ({
      key: part.key,
      points: levels[i].points,
      label: levels[i].label,
      reason: rating.parts[part.key].reason,
      zero_total: levels[i].zero_total ?? false,
    })),
  };
}
