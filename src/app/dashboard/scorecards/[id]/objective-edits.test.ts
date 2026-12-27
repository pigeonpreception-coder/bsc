import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase, type Row } from "@/test/fake-supabase";

const { getCurrentUserMock, calculatePerformanceScoresMock, writeAuditLogMock, database } = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn(),
  calculatePerformanceScoresMock: vi.fn(),
  writeAuditLogMock: vi.fn(),
  database: { current: null as unknown as { client: () => unknown } },
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/lib/audit-log", () => ({ writeAuditLog: writeAuditLogMock }));
vi.mock("@/lib/performance", () => ({ calculatePerformanceScores: calculatePerformanceScoresMock }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => database.current.client() }));

const { updateScorecardRow, deleteScorecardRow } = await import("./row-actions");

let db: FakeDatabase;

function kpi(id: string, perspective: string, objective: string, weight: number | null, extra: Row = {}): Row {
  return {
    id,
    tenant_id: "t1",
    scorecard_id: "sc1",
    perspective,
    strategic_objective: objective,
    objective_weight: weight,
    perspective_weight: 40,
    kpi: `KPI ${id}`,
    actual: null,
    target: "100",
    unit: "%",
    lower_is_better: false,
    ...extra,
  };
}

function setRows(rows: Row[]) {
  db.tables.scorecard_rows = [
    ...rows.map((r, i) => ({ sort_order: i, ...r })),
    // Same texts on another scorecard: never to be touched
    kpi("elsewhere", "Financial", "Grow revenue", 50, { scorecard_id: "sc2", sort_order: 0 }),
  ];
}
const column = (name: string) =>
  Object.fromEntries(db.rows("scorecard_rows").filter((r) => r.scorecard_id === "sc1").map((r) => [r.id, r[name]]));
const elsewhere = () => db.rows("scorecard_rows").find((r) => r.id === "elsewhere")!;

beforeEach(() => {
  vi.clearAllMocks();
  db = new FakeDatabase([], {}, () => {});
  database.current = db;
  db.tables.scorecards = [{ id: "sc1", tenant_id: "t1", workflow_status: "owner_editing", owner_user_id: null }];
  getCurrentUserMock.mockResolvedValue({ id: "admin", tenant_id: "t1", role: "company_admin" });
  setRows([
    kpi("a1", "Financial", "Grow revenue", 60),
    kpi("a2", "Financial", "Grow revenue", 60),
    kpi("b1", "Financial", "Cut costs", 40),
    kpi("c1", "Customer", "Grow revenue", 100, { perspective_weight: 20 }),
  ]);
});

describe("editing an objective that has several KPIs", () => {
  it("changes the weight on all of its KPIs, and on nothing else", async () => {
    await updateScorecardRow("a1", "objective_weight", "70");
    expect(column("objective_weight")).toEqual({ a1: 70, a2: 70, b1: 40, c1: 100 });
    expect(elsewhere().objective_weight).toBe(50);
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ old_value: { objective_weight: 60 }, new_value: { objective_weight: 70, updated_rows: ["a1", "a2"] } }),
    );
  });

  it("renames it as one objective", async () => {
    await updateScorecardRow("a1", "strategic_objective", "Grow sales");
    expect(column("strategic_objective")).toEqual({ a1: "Grow sales", a2: "Grow sales", b1: "Cut costs", c1: "Grow revenue" });
    expect(elsewhere().strategic_objective).toBe("Grow revenue");
  });

  it("changes a perspective's weight on the whole perspective", async () => {
    await updateScorecardRow("b1", "perspective_weight", "35");
    expect(column("perspective_weight")).toEqual({ a1: 35, a2: 35, b1: 35, c1: 20 });
  });

  it("moves it to another perspective with all its KPIs, taking that perspective's weight", async () => {
    await updateScorecardRow("a1", "perspective", "Customer");
    expect(column("perspective")).toEqual({ a1: "Customer", a2: "Customer", b1: "Financial", c1: "Customer" });
    expect(column("perspective_weight")).toEqual({ a1: 20, a2: 20, b1: 40, c1: 20 });
  });

  it("changes a KPI's own columns on that KPI alone", async () => {
    await updateScorecardRow("a1", "target", "90");
    expect(column("target")).toEqual({ a1: "90", a2: "100", b1: "100", c1: "100" });
  });
});

describe("a weight that was divided over an objective's KPIs", () => {
  beforeEach(() =>
    setRows([
      kpi("a1", "Financial", "Grow revenue", 30),
      kpi("a2", "Financial", "Grow revenue", 30),
      kpi("b1", "Financial", "Cut costs", 20),
      kpi("b2", "Financial", "Cut costs", 20),
    ]),
  );

  it("is put right for the other objectives when one is edited", async () => {
    await updateScorecardRow("a1", "objective_weight", "55");
    expect(column("objective_weight")).toEqual({ a1: 55, a2: 55, b1: 40, b2: 40 });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ old_value: { objective_weight: 60 } }));
  });

  it("keeps its full value when one of the KPIs is deleted", async () => {
    await deleteScorecardRow("a2");
    expect(column("objective_weight")).toEqual({ a1: 60, b1: 40, b2: 40 });
  });
});

describe("recalculating the scores", () => {
  it.each([
    ["objective_weight", "50"],
    ["perspective_weight", "50"],
    ["target", "80"],
    ["lower_is_better", "true"],
    ["perspective", "Customer"],
  ] as const)("happens after a change of %s", async (field, value) => {
    await updateScorecardRow("a1", field, value);
    expect(calculatePerformanceScoresMock).toHaveBeenCalledWith(expect.anything(), "t1");
  });

  it("happens after a KPI is deleted, not after a change of words", async () => {
    await updateScorecardRow("a1", "intended_result", "More income");
    expect(calculatePerformanceScoresMock).not.toHaveBeenCalled();
    await deleteScorecardRow("a1");
    expect(calculatePerformanceScoresMock).toHaveBeenCalledTimes(1);
  });
});
