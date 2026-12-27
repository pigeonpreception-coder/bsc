/**
 * A scorecard row is one KPI. An objective with several KPIs repeats its own
 * columns, the weight among them, on each of its rows, and that weight counts
 * once however many KPIs it has.
 */
export type ObjectiveRow = {
  perspective: string;
  strategic_objective: string;
  objective_weight: number | null;
  sort_order?: number | null;
};

export type Objective<T> = { perspective: string; weight: number | null; rows: T[] };

const ROUNDING = 1;
const isWholePerspective = (sum: number) => Math.abs(sum - 100) <= ROUNDING;
const sum = (weights: (number | null)[]) => weights.reduce<number>((total, w) => total + (w ?? 0), 0);

/**
 * The scorecard's objectives, each with the one weight it counts with: that of
 * its first row that has one. The AI has sometimes divided an objective's
 * weight over its KPI rows instead of repeating it. That shows when the rows
 * of a perspective add up to 100 and its objectives do not, and then an
 * objective's weight is the sum of its rows.
 */
export function groupByObjective<T extends ObjectiveRow>(rows: T[]): Objective<T>[] {
  const ordered = [...rows].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  const objectives = new Map<string, Objective<T>>();
  for (const row of ordered) {
    const key = JSON.stringify([row.perspective, row.strategic_objective]);
    const objective = objectives.get(key) ?? { perspective: row.perspective, weight: null, rows: [] };
    objective.weight ??= row.objective_weight;
    objective.rows.push(row);
    objectives.set(key, objective);
  }

  const all = [...objectives.values()];
  for (const perspective of new Set(all.map((o) => o.perspective))) {
    const inPerspective = all.filter((o) => o.perspective === perspective);
    const sumOfRows = sum(inPerspective.flatMap((o) => o.rows.map((r) => r.objective_weight)));
    const sumOfObjectives = sum(inPerspective.map((o) => o.weight));
    if (isWholePerspective(sumOfRows) && !isWholePerspective(sumOfObjectives)) {
      for (const o of inPerspective) o.weight = sum(o.rows.map((r) => r.objective_weight));
    }
  }
  return all;
}

/** The same rows in the same order, each carrying the weight its objective counts with. */
export function withObjectiveWeights<T extends ObjectiveRow>(rows: T[]): T[] {
  const weightOf = new Map<T, number | null>();
  for (const objective of groupByObjective(rows)) {
    for (const row of objective.rows) weightOf.set(row, objective.weight);
  }
  return rows.map((row) => ({ ...row, objective_weight: weightOf.get(row) ?? null }));
}
