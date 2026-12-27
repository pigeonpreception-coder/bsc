import "server-only";
import { SupabaseClient } from "@supabase/supabase-js";
import { fetchAll } from "./fetch-all";
import { groupByObjective } from "./objective-weights";
import { computeAutoStatus, computeProgressPercent, perspectiveBucket } from "./scorecard";

// ─── Types ───────────────────────────────────────────────────

export type CascadeWeights = {
  section_own_weight: number;
  section_subordinate_weight: number;
  department_own_weight: number;
  department_subordinate_weight: number;
  executive_own_weight: number;
  executive_subordinate_weight: number;
  corporate_own_weight: number;
  corporate_subordinate_weight: number;
};

const DEFAULT_WEIGHTS: CascadeWeights = {
  section_own_weight: 0.4,
  section_subordinate_weight: 0.6,
  department_own_weight: 0.3,
  department_subordinate_weight: 0.7,
  executive_own_weight: 0.25,
  executive_subordinate_weight: 0.75,
  corporate_own_weight: 0.2,
  corporate_subordinate_weight: 0.8,
};

type ScorecardRow = {
  id: string;
  scorecard_id: string;
  perspective: string;
  strategic_objective: string;
  sort_order: number;
  actual: string | null;
  target: string | null;
  unit: string | null;
  objective_weight: number | null;
  perspective_weight: number | null;
  lower_is_better: boolean | null;
  status: string;
};

type OrgPosition = {
  id: string;
  position_type: string;
  office_department_name: string;
  reports_to_id: string | null;
};

type PositionScorecard = {
  position_id: string;
  scorecard_id: string;
  scorecard_scope: string;
};

// ─── Performance Score Calculation ───────────────────────────

function computeKpiScore(
  actual: string | null,
  target: string | null,
  lowerIsBetter: boolean,
  unit: string | null,
): number | null {
  const pct = computeProgressPercent(actual, target, lowerIsBetter, unit);
  if (pct === null) return null;
  return Math.max(0, Math.min(pct, 100));
}

/** Null when there is nothing to average: no result is not the same as 0%. */
export function weightedAverage(scores: { score: number; weight: number }[]): number | null {
  const totalWeight = scores.reduce((sum, s) => sum + s.weight, 0);
  if (totalWeight === 0) return null;
  return scores.reduce((sum, s) => sum + s.score * s.weight, 0) / totalWeight;
}

function average(values: number[]): number | null {
  return weightedAverage(values.map((score) => ({ score, weight: 1 })));
}

/** The scores are null where nothing has been measured yet. */
export function computeScorecardScore(rows: ScorecardRow[]) {
  let onTrack = 0, atRisk = 0, offTrack = 0;

  const bucketScores: Record<string, { score: number; weight: number }[]> = {
    financial: [],
    customer: [],
    internal_process: [],
    learning_growth: [],
  };
  const bucketPerspectiveWeights: Record<string, number[]> = {
    financial: [],
    customer: [],
    internal_process: [],
    learning_growth: [],
  };

  for (const objective of groupByObjective(rows)) {
    const bucket = perspectiveBucket(objective.perspective);
    const kpiScores: number[] = [];
    for (const row of objective.rows) {
      if (bucket && row.perspective_weight !== null && row.perspective_weight !== undefined) {
        bucketPerspectiveWeights[bucket].push(row.perspective_weight);
      }
      const lowerIsBetter = row.lower_is_better ?? false;
      const score = computeKpiScore(row.actual, row.target, lowerIsBetter, row.unit);
      if (score === null) continue;
      kpiScores.push(score);

      const status = computeAutoStatus(row.actual, row.target, lowerIsBetter, row.unit);
      if (status === "on_track") onTrack++;
      else if (status === "at_risk") atRisk++;
      else if (status === "off_track") offTrack++;
    }
    const score = average(kpiScores);
    if (bucket && score !== null) bucketScores[bucket].push({ score, weight: objective.weight ?? 1 });
  }

  // The "own" score is an average on three levels: an objective's score is the
  // plain average of its measured KPIs, a perspective's is the average of its
  // objectives by objective_weight, and the total is the average of the
  // perspectives by perspective_weight (25% where nobody set one). Whatever
  // has not been measured is left out at each level.
  const bucketKeys = ["financial", "customer", "internal_process", "learning_growth"] as const;
  const perspectiveWeightedScores = bucketKeys
    .map((bucket) => {
      const score = weightedAverage(bucketScores[bucket]);
      if (score === null) return null;
      return { score, weight: average(bucketPerspectiveWeights[bucket]) ?? 25 };
    })
    .filter((b): b is { score: number; weight: number } => b !== null);

  return {
    ownScore: weightedAverage(perspectiveWeightedScores),
    financialScore: weightedAverage(bucketScores.financial),
    customerScore: weightedAverage(bucketScores.customer),
    internalProcessScore: weightedAverage(bucketScores.internal_process),
    learningGrowthScore: weightedAverage(bucketScores.learning_growth),
    onTrack,
    atRisk,
    offTrack,
    total: rows.length,
  };
}

/**
 * The cascade rule itself: a position's composite score is its own score
 * for a leaf, or an own/subordinate-weighted blend (weight chosen by
 * position_type) once it has children. Extracted as a pure function so the
 * weighting rule can be unit-tested without a live org hierarchy in the DB.
 *
 * Null stands for "nothing measured yet". Such positions are left out: they
 * don't pull their manager's score down, a manager whose team has no results
 * counts on their own, and one without own results takes the team's average.
 */
export function computeCompositeScore(
  positionType: string,
  ownScore: number | null,
  childComposites: (number | null)[],
  weights: CascadeWeights,
): number | null {
  const avgChild = average(childComposites.filter((c): c is number => c !== null));
  if (avgChild === null) return ownScore;
  if (ownScore === null) return avgChild;

  let ownWeight: number, subWeight: number;

  switch (positionType) {
    case "section_supervisor":
      ownWeight = weights.section_own_weight;
      subWeight = weights.section_subordinate_weight;
      break;
    case "non_executive":
      ownWeight = weights.department_own_weight;
      subWeight = weights.department_subordinate_weight;
      break;
    case "executive":
      ownWeight = weights.executive_own_weight;
      subWeight = weights.executive_subordinate_weight;
      break;
    default:
      ownWeight = 0.5;
      subWeight = 0.5;
  }
  return ownScore * ownWeight + avgChild * subWeight;
}

/**
 * Depth of a position in the reports_to_id chain, root = 0. Walked
 * iteratively with a visited set rather than recursed, so a corrupted
 * hierarchy (a reports_to_id cycle) can't stack-overflow or infinite-loop —
 * it just stops at the point the cycle is detected instead. The org chart
 * is meant to be a tree and nothing in the app can currently create a
 * cycle through normal use, but this is cheap insurance against bad data
 * (a bad migration, a manual DB edit) rather than a crash.
 */
export function computePositionDepth(posId: string, positionMap: Map<string, { reports_to_id: string | null }>): number {
  const visited = new Set<string>();
  let depth = 0;
  let currentId: string | null = posId;

  while (currentId) {
    if (visited.has(currentId)) break;
    visited.add(currentId);

    const pos = positionMap.get(currentId);
    if (!pos || !pos.reports_to_id) break;

    depth++;
    currentId = pos.reports_to_id;
  }

  return depth;
}

// ─── Main Calculation Function ───────────────────────────────

// The ids travel in the request URL, which has a length limit.
const DELETE_BATCH_SIZE = 100;

export async function calculatePerformanceScores(
  supabase: SupabaseClient,
  tenantId: string
) {
  // Every read below throws on failure: a failed read taken for "no rows"
  // would wipe real scores.

  // Load cascade weights
  const { data: weightsRow, error: weightsError } = await supabase
    .from("cascade_weights")
    .select("*")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (weightsError) throw weightsError;
  const weights: CascadeWeights = weightsRow ?? DEFAULT_WEIGHTS;

  // Load the current scores. Read before the positions, so a position added
  // meanwhile and scored by a simultaneous run is not taken for a removed one.
  const existingScores = await fetchAll<{ id: string; position_id: string | null }>((from, to) =>
    supabase
      .from("performance_scores")
      .select("id, position_id")
      .eq("tenant_id", tenantId)
      .order("id")
      .range(from, to),
  );

  // Load org positions
  const positions = await fetchAll<OrgPosition>((from, to) =>
    supabase
      .from("org_positions")
      .select("id, position_type, office_department_name, reports_to_id")
      .eq("tenant_id", tenantId)
      .order("id")
      .range(from, to),
  );

  if (positions.length === 0) return;

  // Load position → scorecard links, oldest first so the newest one wins below
  const positionScorecards = await fetchAll<PositionScorecard>((from, to) =>
    supabase
      .from("position_scorecards")
      .select("position_id, scorecard_id, scorecard_scope")
      .eq("tenant_id", tenantId)
      .order("created_at")
      .order("id")
      .range(from, to),
  );

  // Build lookup maps
  const childrenOf = new Map<string, OrgPosition[]>();
  const positionMap = new Map<string, OrgPosition>();
  for (const p of positions) {
    positionMap.set(p.id, p);
    if (p.reports_to_id) {
      const list = childrenOf.get(p.reports_to_id) ?? [];
      list.push(p);
      childrenOf.set(p.reports_to_id, list);
    }
  }

  // Map position → office/dept scorecard and individual scorecard
  const officeScorecardOf = new Map<string, string>();
  const individualScorecardOf = new Map<string, string>();
  for (const ps of positionScorecards) {
    if (ps.scorecard_scope === "office_department") officeScorecardOf.set(ps.position_id, ps.scorecard_id);
    else individualScorecardOf.set(ps.position_id, ps.scorecard_id);
  }

  // Load all scorecard rows for this tenant
  const allRows = await fetchAll<ScorecardRow>((from, to) =>
    supabase
      .from("scorecard_rows")
      .select("id, scorecard_id, perspective, strategic_objective, sort_order, actual, target, unit, objective_weight, perspective_weight, lower_is_better, status")
      .eq("tenant_id", tenantId)
      .order("id")
      .range(from, to),
  );

  const rowsByScorecardId = new Map<string, ScorecardRow[]>();
  for (const r of allRows) {
    const list = rowsByScorecardId.get(r.scorecard_id) ?? [];
    list.push(r);
    rowsByScorecardId.set(r.scorecard_id, list);
  }

  // Compute own scores for every position
  const ownScores = new Map<string, ReturnType<typeof computeScorecardScore>>();

  for (const pos of positions) {
    if (pos.position_type === "board") continue;
    // Use the individual scorecard for own score if available, else office/dept
    const scId = individualScorecardOf.get(pos.id) ?? officeScorecardOf.get(pos.id);
    if (!scId) continue;
    const rows = rowsByScorecardId.get(scId) ?? [];
    ownScores.set(pos.id, computeScorecardScore(rows));
  }

  // Compute composite scores bottom-up — sort positions by depth (deepest first)
  const sortedPositions = positions
    .filter((p) => p.position_type !== "board")
    .sort((a, b) => computePositionDepth(b.id, positionMap) - computePositionDepth(a.id, positionMap));

  const compositeScores = new Map<string, number | null>();

  for (const pos of sortedPositions) {
    const ownScore = ownScores.get(pos.id)?.ownScore ?? null;
    const childComposites = (childrenOf.get(pos.id) ?? []).map((c) => compositeScores.get(c.id) ?? null);

    compositeScores.set(pos.id, computeCompositeScore(pos.position_type, ownScore, childComposites, weights));
  }

  // One row per position (unique index, migration 0045), replaced in place:
  // a failed write leaves the previous scores standing, and two simultaneous
  // runs cannot leave a position with two rows.
  const scoresToSave = sortedPositions.map((pos) => {
    const own = ownScores.get(pos.id);
    const scId = officeScorecardOf.get(pos.id) ?? individualScorecardOf.get(pos.id);
    return {
      tenant_id: tenantId,
      scorecard_id: scId ?? null,
      position_id: pos.id,
      position_type: pos.position_type,
      // Null, shown as a dash, where nothing has been measured
      own_performance_score: own?.ownScore ?? null,
      composite_performance_score: compositeScores.get(pos.id) ?? null,
      financial_score: own?.financialScore ?? null,
      customer_score: own?.customerScore ?? null,
      internal_process_score: own?.internalProcessScore ?? null,
      learning_growth_score: own?.learningGrowthScore ?? null,
      kpis_on_track: own?.onTrack ?? 0,
      kpis_at_risk: own?.atRisk ?? 0,
      kpis_off_track: own?.offTrack ?? 0,
      total_kpis: own?.total ?? 0,
      last_calculated: new Date().toISOString(),
      snapshot_date: new Date().toISOString().split("T")[0],
    };
  });

  if (scoresToSave.length > 0) {
    const { error } = await supabase.from("performance_scores").upsert(scoresToSave, { onConflict: "position_id" });
    if (error) throw error;
  }

  // Remove scores of positions that are gone or no longer scored
  const scoredPositionIds = new Set(sortedPositions.map((p) => p.id));
  const staleIds = existingScores
    .filter((s) => !s.position_id || !scoredPositionIds.has(s.position_id))
    .map((s) => s.id);
  for (let i = 0; i < staleIds.length; i += DELETE_BATCH_SIZE) {
    const { error } = await supabase
      .from("performance_scores")
      .delete()
      .eq("tenant_id", tenantId)
      .in("id", staleIds.slice(i, i + DELETE_BATCH_SIZE));
    if (error) throw error;
  }

  return { positionsProcessed: scoresToSave.length };
}

// ─── Save Daily Snapshot ─────────────────────────────────────

export async function saveDailySnapshot(supabase: SupabaseClient, tenantId: string) {
  const today = new Date().toISOString().split("T")[0];

  // Check if already snapshotted today
  const { count, error: countError } = await supabase
    .from("performance_history")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("snapshot_date", today);
  if (countError) throw countError;

  if (count && count > 0) return; // Already done

  const scores = await fetchAll((from, to) =>
    supabase
      .from("performance_scores")
      .select("scorecard_id, position_id, composite_performance_score, own_performance_score")
      .eq("tenant_id", tenantId)
      .order("id")
      .range(from, to),
  );

  if (scores.length === 0) return;

  const historyRows = scores.map((s) => ({
    tenant_id: tenantId,
    scorecard_id: s.scorecard_id,
    position_id: s.position_id,
    composite_performance_score: s.composite_performance_score,
    own_performance_score: s.own_performance_score,
    snapshot_date: today,
  }));

  const { error } = await supabase.from("performance_history").insert(historyRows);
  if (error) throw error;
}

// ─── Generate Alerts ─────────────────────────────────────────

export async function generatePerformanceAlerts(supabase: SupabaseClient, tenantId: string) {
  const allRows = await fetchAll((from, to) =>
    supabase
      .from("scorecard_rows")
      .select("id, kpi, actual, target, unit, lower_is_better, scorecard_id")
      .eq("tenant_id", tenantId)
      .order("id")
      .range(from, to),
  );

  // The stored status is only refreshed when a row is edited, so work it out
  // from the figures, as the scores do.
  const rows = allRows
    .map((r) => ({ ...r, status: computeAutoStatus(r.actual, r.target, r.lower_is_better ?? false, r.unit) }))
    .filter((r) => r.status === "at_risk" || r.status === "off_track");

  if (rows.length === 0) return;

  // Find position for each scorecard
  const posLinks = await fetchAll((from, to) =>
    supabase
      .from("position_scorecards")
      .select("position_id, scorecard_id")
      .eq("tenant_id", tenantId)
      .order("id")
      .range(from, to),
  );

  const scorecardToPosition = new Map<string, string>();
  for (const pl of posLinks) scorecardToPosition.set(pl.scorecard_id, pl.position_id);

  const alerts = rows.map((r) => ({
    tenant_id: tenantId,
    position_id: scorecardToPosition.get(r.scorecard_id) ?? null,
    scorecard_row_id: r.id,
    alert_type: r.status === "off_track" ? "kpi_off_track" : "kpi_at_risk",
    alert_message: `KPI "${r.kpi}" is ${r.status.replace("_", " ")} — Actual: ${r.actual ?? "N/A"} / Target: ${r.target ?? "N/A"}`,
    is_read: false,
  }));

  // The tenant's unread KPI alerts are read as a whole instead of with a
  // SELECT COUNT per row, or a filter naming every row id, which would
  // outgrow the request URL. Then one bulk insert instead of one per row.
  const existingAlerts = await fetchAll((from, to) =>
    supabase
      .from("performance_alerts")
      .select("scorecard_row_id, alert_type")
      .eq("tenant_id", tenantId)
      .eq("is_read", false)
      .in("alert_type", ["kpi_off_track", "kpi_at_risk"])
      .order("id")
      .range(from, to),
  );

  const existingKeys = new Set(existingAlerts.map((a) => `${a.scorecard_row_id}:${a.alert_type}`));
  const newAlerts = alerts.filter((a) => !existingKeys.has(`${a.scorecard_row_id}:${a.alert_type}`));

  if (newAlerts.length > 0) {
    const { error } = await supabase.from("performance_alerts").insert(newAlerts);
    if (error) throw error;
  }
}
