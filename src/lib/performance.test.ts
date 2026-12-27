import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  weightedAverage,
  computeScorecardScore,
  computeCompositeScore,
  computePositionDepth,
  calculatePerformanceScores,
  saveDailySnapshot,
  generatePerformanceAlerts,
  type CascadeWeights,
} from "./performance";

const WEIGHTS: CascadeWeights = {
  section_own_weight: 0.4,
  section_subordinate_weight: 0.6,
  department_own_weight: 0.3,
  department_subordinate_weight: 0.7,
  executive_own_weight: 0.25,
  executive_subordinate_weight: 0.75,
  corporate_own_weight: 0.2,
  corporate_subordinate_weight: 0.8,
};

describe("weightedAverage", () => {
  it("has no result for an empty list (no divide-by-zero)", () => {
    expect(weightedAverage([])).toBeNull();
  });

  it("has no result when the total weight is zero", () => {
    expect(weightedAverage([{ score: 80, weight: 0 }])).toBeNull();
  });

  it("computes a simple weighted average", () => {
    // (100*1 + 0*1) / 2 = 50
    expect(weightedAverage([{ score: 100, weight: 1 }, { score: 0, weight: 1 }])).toBe(50);
    // (100*3 + 0*1) / 4 = 75
    expect(weightedAverage([{ score: 100, weight: 3 }, { score: 0, weight: 1 }])).toBe(75);
  });
});

describe("computeScorecardScore", () => {
  const baseRow = {
    id: "r1",
    scorecard_id: "sc1",
    strategic_objective: "Objective A",
    sort_order: 0,
    unit: null,
    objective_weight: 1,
    perspective_weight: null,
    lower_is_better: false,
    status: "not_yet_measured",
  };

  it("has no score for an empty scorecard", () => {
    const result = computeScorecardScore([]);
    expect(result.ownScore).toBeNull();
    expect(result.total).toBe(0);
    expect(result.onTrack + result.atRisk + result.offTrack).toBe(0);
  });

  it("ignores rows with unparseable actual/target when scoring, but the row still counts toward total", () => {
    const result = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: null, target: "100" },
    ]);
    expect(result.total).toBe(1);
    expect(result.onTrack).toBe(0);
    expect(result.atRisk).toBe(0);
    expect(result.offTrack).toBe(0);
    expect(result.ownScore).toBeNull();
    expect(result.financialScore).toBeNull();
  });

  it("tells a measured 0% from a perspective nobody has measured", () => {
    const result = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: "0", target: "100" },
      { ...baseRow, perspective: "Customer", actual: "", target: "100" },
    ]);
    expect(result).toMatchObject({ ownScore: 0, financialScore: 0, customerScore: null, internalProcessScore: null });
  });

  const kpi = (objective: string, weight: number | null, actual: string | null, sort_order: number) => ({
    ...baseRow,
    perspective: "Financial",
    strategic_objective: objective,
    objective_weight: weight,
    actual,
    target: "100",
    sort_order,
  });

  it("counts an objective's weight once, however many KPIs it has", () => {
    const rows = [
      kpi("Grow revenue", 50, "100", 0),
      kpi("Grow revenue", 50, "80", 1),
      kpi("Grow revenue", 50, "90", 2),
      kpi("Cut costs", 50, "10", 3),
    ];
    // Grow revenue averages 90, and counts as much as Cut costs
    expect(computeScorecardScore(rows).financialScore).toBe(50);
  });

  it("averages only the KPIs of an objective that have a result", () => {
    const rows = [kpi("Grow revenue", 50, "80", 0), kpi("Grow revenue", 50, null, 1), kpi("Cut costs", 50, null, 2)];
    expect(computeScorecardScore(rows).financialScore).toBe(80);
  });

  it("adds an objective's weight up where it was divided over its KPIs", () => {
    const rows = [
      kpi("Grow revenue", 30, "100", 0),
      kpi("Grow revenue", 30, "100", 1),
      kpi("Cut costs", 40, "0", 2),
    ];
    expect(computeScorecardScore(rows).financialScore).toBe(60);
  });

  it("classifies rows into on/at-risk/off-track buckets consistently with computeAutoStatus", () => {
    const result = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: "100", target: "100" }, // on_track
      { ...baseRow, perspective: "Customer", actual: "85", target: "100" }, // at_risk
      { ...baseRow, perspective: "Internal Process", actual: "50", target: "100" }, // off_track
    ]);
    expect(result.onTrack).toBe(1);
    expect(result.atRisk).toBe(1);
    expect(result.offTrack).toBe(1);
    expect(result.total).toBe(3);
  });

  it("caps an individual KPI's contribution at 100% even if it overshoots", () => {
    const result = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: "500", target: "100" },
    ]);
    expect(result.financialScore).toBe(100);
  });

  it("never scores a KPI below 0% or above 100% on a negative actual", () => {
    const lossMaking = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: "-60", target: "5" },
    ]);
    expect(lossMaking.financialScore).toBe(0);
    const underBudget = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: "-0.4", target: "5", lower_is_better: true },
    ]);
    expect(underBudget.financialScore).toBe(100);
  });

  it("falls back to an equal 25%-per-perspective split when no perspective_weight is set", () => {
    const result = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: "0", target: "100" }, // financial 0%
      { ...baseRow, perspective: "Customer", actual: "100", target: "100" }, // customer 100%
    ]);
    // Two perspectives present, equal 25/25 weight between them -> simple average
    expect(result.ownScore).toBe(50);
  });

  it("weights perspectives by their configured perspective_weight", () => {
    const result = computeScorecardScore([
      { ...baseRow, perspective: "Financial", actual: "0", target: "100", perspective_weight: 80 },
      { ...baseRow, perspective: "Customer", actual: "100", target: "100", perspective_weight: 20 },
    ]);
    // 0*80 + 100*20, divided by 100 total weight => 20
    expect(result.ownScore).toBe(20);
  });
});

describe("computeCompositeScore (the cascade rule)", () => {
  it("a leaf position's composite equals its own score", () => {
    expect(computeCompositeScore("individual_staff", 72, [], WEIGHTS)).toBe(72);
  });

  it("blends own and subordinate scores by position_type-specific weights", () => {
    // section_supervisor: 0.4 own / 0.6 subordinate
    const result = computeCompositeScore("section_supervisor", 80, [60], WEIGHTS);
    expect(result).toBeCloseTo(80 * 0.4 + 60 * 0.6, 10);
  });

  it("averages multiple children before applying the subordinate weight", () => {
    const result = computeCompositeScore("non_executive", 90, [40, 60], WEIGHTS);
    const avgChild = (40 + 60) / 2;
    expect(result).toBeCloseTo(90 * WEIGHTS.department_own_weight + avgChild * WEIGHTS.department_subordinate_weight, 10);
  });

  it("uses the executive weight tier for executive positions", () => {
    const result = computeCompositeScore("executive", 50, [50], WEIGHTS);
    expect(result).toBeCloseTo(50 * WEIGHTS.executive_own_weight + 50 * WEIGHTS.executive_subordinate_weight, 10);
  });

  it("falls back to an even 50/50 split for an unrecognized position_type with children", () => {
    const result = computeCompositeScore("board", 100, [0], WEIGHTS);
    expect(result).toBe(50);
  });
});

describe("computeCompositeScore — positions without results", () => {
  it("leaves unmeasured team members out", () => {
    expect(computeCompositeScore("non_executive", 90, [50, null, null], WEIGHTS)).toBeCloseTo(90 * 0.3 + 50 * 0.7);
  });

  it("counts a manager on their own while nobody in the team has reported", () => {
    expect(computeCompositeScore("non_executive", 90, [null, null], WEIGHTS)).toBe(90);
  });

  it("takes the team's average for a manager without own results", () => {
    expect(computeCompositeScore("non_executive", null, [40, 60, null], WEIGHTS)).toBe(50);
  });

  it("has no score where nothing is measured at all", () => {
    expect(computeCompositeScore("non_executive", null, [null], WEIGHTS)).toBeNull();
    expect(computeCompositeScore("individual_staff", null, [], WEIGHTS)).toBeNull();
  });

  it("still counts a measured 0%", () => {
    expect(computeCompositeScore("executive", 100, [0, null], WEIGHTS)).toBeCloseTo(25);
  });
});

describe("computePositionDepth", () => {
  it("a root position (no reports_to_id) has depth 0", () => {
    const map = new Map([["root", { reports_to_id: null }]]);
    expect(computePositionDepth("root", map)).toBe(0);
  });

  it("walks a normal chain up to the root", () => {
    const map = new Map([
      ["root", { reports_to_id: null }],
      ["mid", { reports_to_id: "root" }],
      ["leaf", { reports_to_id: "mid" }],
    ]);
    expect(computePositionDepth("leaf", map)).toBe(2);
    expect(computePositionDepth("mid", map)).toBe(1);
    expect(computePositionDepth("root", map)).toBe(0);
  });

  it("returns 0 for a position that isn't in the map at all", () => {
    expect(computePositionDepth("missing", new Map())).toBe(0);
  });

  it("terminates instead of looping forever on a corrupted cyclic hierarchy", () => {
    // a -> b -> c -> a, a data-integrity bug that should never happen through
    // normal use but shouldn't hang or stack-overflow if it ever does
    const map = new Map([
      ["a", { reports_to_id: "b" }],
      ["b", { reports_to_id: "c" }],
      ["c", { reports_to_id: "a" }],
    ]);
    expect(() => computePositionDepth("a", map)).not.toThrow();
    expect(Number.isFinite(computePositionDepth("a", map))).toBe(true);
  });
});

// ─── Database functions ──────────────────────────────────────

type Row = Record<string, unknown>;
type Write = { table: string; op: string; values?: unknown; options?: unknown; ids?: unknown[] };
type Chain = {
  select: () => Chain;
  order: () => Chain;
  eq: (column: string, value: unknown) => Chain;
  in: (column: string, values: unknown[]) => Chain;
  range: (from: number, to: number) => Chain;
  maybeSingle: () => Chain;
  insert: (values: unknown) => Chain;
  upsert: (values: unknown, options: unknown) => Chain;
  delete: () => Chain;
  then: (resolve: (result: unknown) => void) => void;
};

const SERVER_ROW_CAP = 1000;

/**
 * An in-memory stand-in for the Supabase client: applies eq/in filters and
 * range(), never returns more than 1,000 rows per request, and records
 * writes. `failing` lists "table.operation" pairs that return an error.
 */
function fakeSupabase(tables: Record<string, Row[]>, failing: string[] = []) {
  const writes: Write[] = [];

  const from = (table: string) => {
    let op = "select";
    let single = false;
    let range: [number, number] = [0, SERVER_ROW_CAP - 1];
    const filters: ((row: Row) => boolean)[] = [];
    const write: Write = { table, op };

    const chain: Chain = {
      select: () => chain,
      order: () => chain,
      eq: (column: string, value: unknown) => {
        filters.push((r) => r[column] === value);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((r) => values.includes(r[column]));
        write.ids = values;
        return chain;
      },
      range: (a: number, b: number) => {
        range = [a, b];
        return chain;
      },
      maybeSingle: () => {
        single = true;
        return chain;
      },
      insert: (values: unknown) => start("insert", values),
      upsert: (values: unknown, options: unknown) => start("upsert", values, options),
      delete: () => start("delete"),
      then: (resolve: (result: unknown) => void) => {
        if (failing.includes(`${table}.${op}`)) {
          return resolve({ data: null, count: null, error: new Error(`${table}.${op} failed`) });
        }
        if (op !== "select") {
          writes.push(write);
          return resolve({ data: null, error: null });
        }
        const rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        const page = rows.slice(range[0], range[1] + 1).slice(0, SERVER_ROW_CAP);
        resolve({ data: single ? (page[0] ?? null) : page, count: rows.length, error: null });
      },
    };
    function start(operation: string, values?: unknown, options?: unknown) {
      op = operation;
      Object.assign(write, { op, values, options });
      return chain;
    }
    return chain;
  };

  return { client: { from } as unknown as SupabaseClient, writes };
}

const T = { tenant_id: "t1" };

function kpiRow(id: string, scorecardId: string, actual: string | null, extra: Row = {}): Row {
  return {
    ...T,
    id,
    scorecard_id: scorecardId,
    kpi: `KPI ${id}`,
    perspective: "Financial",
    strategic_objective: "Objective",
    sort_order: 0,
    actual,
    target: "100",
    unit: "%",
    objective_weight: 1,
    perspective_weight: null,
    lower_is_better: false,
    status: "not_yet_measured",
    ...extra,
  };
}

function smallTenant(): Record<string, Row[]> {
  return {
    org_positions: [
      { ...T, id: "head", position_type: "non_executive", reports_to_id: null },
      { ...T, id: "staff", position_type: "individual_staff", reports_to_id: "head" },
    ],
    position_scorecards: [
      { ...T, position_id: "head", scorecard_id: "sc-head", scorecard_scope: "individual" },
      { ...T, position_id: "staff", scorecard_id: "sc-staff", scorecard_scope: "individual" },
    ],
    scorecard_rows: [kpiRow("r1", "sc-head", "80"), kpiRow("r2", "sc-staff", "60")],
    performance_scores: [
      { ...T, id: "old-head", position_id: "head" },
      { ...T, id: "old-gone", position_id: "gone" },
    ],
  };
}

describe("calculatePerformanceScores", () => {
  it("upserts one row per position, then removes only the rows of positions no longer present", async () => {
    const { client, writes } = fakeSupabase(smallTenant());
    await expect(calculatePerformanceScores(client, "t1")).resolves.toEqual({ positionsProcessed: 2 });

    expect(writes.map((w) => `${w.table}.${w.op}`)).toEqual(["performance_scores.upsert", "performance_scores.delete"]);
    expect(writes[0].options).toEqual({ onConflict: "position_id" });
    const saved = writes[0].values as Row[];
    expect(saved.find((s) => s.position_id === "staff")).toMatchObject({ own_performance_score: 60, composite_performance_score: 60 });
    expect(saved.find((s) => s.position_id === "head")).toMatchObject({ own_performance_score: 80, composite_performance_score: 66 });
    expect(writes[1].ids).toEqual(["old-gone"]);
  });

  it.each([
    "cascade_weights.select",
    "performance_scores.select",
    "org_positions.select",
    "position_scorecards.select",
    "scorecard_rows.select",
  ])("throws and writes nothing when %s fails", async (failure) => {
    const { client, writes } = fakeSupabase(smallTenant(), [failure]);
    await expect(calculatePerformanceScores(client, "t1")).rejects.toThrow(`${failure} failed`);
    expect(writes).toEqual([]);
  });

  it("saves no score, rather than 0%, for a position without results", async () => {
    const tenant = smallTenant();
    tenant.org_positions.push({ ...T, id: "new", position_type: "individual_staff", reports_to_id: "head" });
    tenant.scorecard_rows = [kpiRow("r1", "sc-head", "80"), kpiRow("r2", "sc-staff", null)];
    const { client, writes } = fakeSupabase(tenant);
    await calculatePerformanceScores(client, "t1");
    const saved = writes[0].values as Row[];
    const nothing = { own_performance_score: null, composite_performance_score: null, financial_score: null };
    expect(saved.find((s) => s.position_id === "staff")).toMatchObject({ ...nothing, total_kpis: 1 });
    expect(saved.find((s) => s.position_id === "new")).toMatchObject({ ...nothing, total_kpis: 0 });
    expect(saved.find((s) => s.position_id === "head")).toMatchObject({ own_performance_score: 80, composite_performance_score: 80 });
  });

  it("leaves the previous scores in place when saving the new ones fails", async () => {
    const { client, writes } = fakeSupabase(smallTenant(), ["performance_scores.upsert"]);
    await expect(calculatePerformanceScores(client, "t1")).rejects.toThrow("performance_scores.upsert failed");
    expect(writes).toEqual([]);
  });

  it("scores KPI rows beyond the first 1,000", async () => {
    const tenant = smallTenant();
    const filler = Array.from({ length: 1200 }, (_, i) => kpiRow(`x${i}`, "sc-other", "10"));
    tenant.scorecard_rows = [...filler, ...tenant.scorecard_rows];
    const { client, writes } = fakeSupabase(tenant);
    await calculatePerformanceScores(client, "t1");
    const saved = writes[0].values as Row[];
    expect(saved.find((s) => s.position_id === "staff")).toMatchObject({ own_performance_score: 60 });
  });
});

describe("saveDailySnapshot", () => {
  const scores = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ ...T, id: `s${i}`, position_id: `p${i}`, composite_performance_score: 50 }));

  it("copies every score, past the first 1,000 as well", async () => {
    const { client, writes } = fakeSupabase({ performance_scores: scores(1100) });
    await saveDailySnapshot(client, "t1");
    expect(writes).toHaveLength(1);
    expect(writes[0].table).toBe("performance_history");
    expect(writes[0].values).toHaveLength(1100);
  });

  it.each(["performance_history.select", "performance_scores.select"])("throws and writes nothing when %s fails", async (failure) => {
    const { client, writes } = fakeSupabase({ performance_scores: scores(2) }, [failure]);
    await expect(saveDailySnapshot(client, "t1")).rejects.toThrow(`${failure} failed`);
    expect(writes).toEqual([]);
  });
});

describe("generatePerformanceAlerts", () => {
  it("goes by the figures, not by the stored status", async () => {
    const { client, writes } = fakeSupabase({
      scorecard_rows: [
        kpiRow("stale-green", "sc1", "50", { status: "on_track" }),
        kpiRow("stale-red", "sc1", "100", { status: "off_track" }),
        kpiRow("unmeasured", "sc1", null, { status: "at_risk" }),
      ],
      position_scorecards: [{ ...T, position_id: "p1", scorecard_id: "sc1" }],
    });
    await generatePerformanceAlerts(client, "t1");
    expect(writes).toHaveLength(1);
    expect(writes[0].values).toEqual([
      expect.objectContaining({
        scorecard_row_id: "stale-green",
        position_id: "p1",
        alert_type: "kpi_off_track",
        alert_message: 'KPI "KPI stale-green" is off track — Actual: 50 / Target: 100',
      }),
    ]);
  });

  it("does not repeat an alert that is still unread", async () => {
    const { client, writes } = fakeSupabase({
      scorecard_rows: [kpiRow("r1", "sc1", "50"), kpiRow("r2", "sc1", "85")],
      performance_alerts: [{ ...T, id: "a1", scorecard_row_id: "r1", alert_type: "kpi_off_track", is_read: false }],
    });
    await generatePerformanceAlerts(client, "t1");
    expect((writes[0].values as Row[]).map((a) => a.scorecard_row_id)).toEqual(["r2"]);
  });

  it.each(["scorecard_rows.select", "position_scorecards.select", "performance_alerts.select"])(
    "throws and writes nothing when %s fails",
    async (failure) => {
      const { client, writes } = fakeSupabase({ scorecard_rows: [kpiRow("r1", "sc1", "50")] }, [failure]);
      await expect(generatePerformanceAlerts(client, "t1")).rejects.toThrow(`${failure} failed`);
      expect(writes).toEqual([]);
    },
  );
});
