import { describe, it, expect, beforeEach, vi } from "vitest";
import type { BusinessProfileDraft } from "./actions";

type Row = Record<string, unknown>;
type Result = { data: unknown; error: Error | null };
type Query = {
  select: () => Query;
  update: (values: Row) => Query;
  insert: (values: Row) => Query;
  eq: (column: string, value: unknown) => Query;
  is: (column: string, value: unknown) => Query;
  in: (column: string, values: unknown[]) => Query;
  limit: () => Query;
  single: () => Promise<Result>;
  maybeSingle: () => Promise<Result>;
  then: (resolve: (result: Result) => void) => void;
};

const { getCurrentUserMock, db } = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn(),
  db: { plans: [] as Record<string, unknown>[], readError: null as Error | null, insertError: null as unknown },
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  // Keeps strategic_plans rows in memory and applies the filters of each
  // query to them, so a missing condition shows up as a changed row.
  createAdminClient: () => ({
    from: (table: string) => {
      const filters: [string, unknown[]][] = [];
      let write: { kind: "update" | "insert"; values: Row } | null = null;
      const run = (): { data: Row[] | null; error: Error | null } => {
        if (table === "tenants") return { data: [{ company_name: "Acme" }], error: null };
        if (!write && db.readError) return { data: null, error: db.readError };
        if (write?.kind === "insert") {
          if (db.insertError) return { data: null, error: db.insertError as Error };
          const row = { id: "new-plan", ...write.values };
          db.plans.push(row);
          return { data: [row], error: null };
        }
        const matches = db.plans.filter((p) => filters.every(([column, values]) => values.includes(p[column])));
        if (write) matches.forEach((p) => Object.assign(p, write!.values));
        return { data: matches, error: null };
      };
      const first = async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error };
      };
      const setWrite = (kind: "update" | "insert") => (values: Row) => {
        write = { kind, values };
        return query;
      };
      const addFilter = (column: string, value: unknown) => {
        filters.push([column, [value]]);
        return query;
      };
      const query: Query = {
        select: () => query,
        update: setWrite("update"),
        insert: setWrite("insert"),
        eq: addFilter,
        is: addFilter,
        in: (column, values) => {
          filters.push([column, values]);
          return query;
        },
        limit: () => query,
        single: first,
        maybeSingle: first,
        then: (resolve) => resolve(run()),
      };
      return query;
    },
  }),
}));

const { saveBusinessProfileDraft } = await import("./actions");

const draft = (vision: string) =>
  ({ vision, supportingDocuments: [], financialYearStart: "", planDurationYears: null }) as unknown as BusinessProfileDraft;

beforeEach(() => {
  getCurrentUserMock.mockReset().mockResolvedValue({ id: "admin-1", role: "company_admin", tenant_id: "tenant-1" });
  db.plans = [];
  db.readError = null;
  db.insertError = null;
});

const T1 = "2026-01-01T00:00:01.000Z";
const T2 = "2026-01-01T00:00:02.000Z";
const T3 = "2026-01-01T00:00:03.000Z";

describe("saveBusinessProfileDraft", () => {
  it("creates the plan once, then updates it when given what the last save returned", async () => {
    const first = await saveBusinessProfileDraft(null, draft("A"), [null], T1);
    expect(first).toEqual({ planId: "new-plan", lastSavedAt: T1 });
    const second = await saveBusinessProfileDraft(first.planId, draft("B"), [first.lastSavedAt], T2);
    expect(second).toEqual({ planId: "new-plan", lastSavedAt: T2 });
    expect(db.plans).toHaveLength(1);
    expect(db.plans[0]).toMatchObject({ vision: "B", status: "draft", company_name: "Acme", tenant_id: "tenant-1" });
  });

  it("updates a draft that has never been saved from this form", async () => {
    db.plans = [{ id: "plan-1", tenant_id: "tenant-1", status: "draft", last_saved_at: null, vision: "Old" }];
    await saveBusinessProfileDraft("plan-1", draft("New"), [null], T1);
    expect(db.plans[0].vision).toBe("New");
  });

  it("neither duplicates nor overwrites a plan that was started elsewhere", async () => {
    db.plans = [{ id: "plan-1", tenant_id: "tenant-1", status: "draft", last_saved_at: "t1", vision: "Real" }];
    await expect(saveBusinessProfileDraft(null, draft(""), [null], T1)).rejects.toThrow(/already started.*reload/);
    expect(db.plans).toHaveLength(1);
    expect(db.plans[0].vision).toBe("Real");
  });

  it("carries on with the plan its own unanswered first save created", async () => {
    await saveBusinessProfileDraft(null, draft("A"), [null], T1);
    const next = await saveBusinessProfileDraft(null, draft("B"), [null, T1], T2);
    expect(next).toEqual({ planId: "new-plan", lastSavedAt: T2 });
    expect(db.plans).toHaveLength(1);
    expect(db.plans[0].vision).toBe("B");
  });

  it("carries on after unanswered saves, whether or not they were stored", async () => {
    db.plans = [{ id: "plan-1", tenant_id: "tenant-1", status: "draft", last_saved_at: T1, vision: "Loaded" }];
    await saveBusinessProfileDraft("plan-1", draft("Not stored"), [T1, T2], T3);
    expect(db.plans[0].vision).toBe("Not stored");

    db.plans = [{ id: "plan-1", tenant_id: "tenant-1", status: "draft", last_saved_at: T1, vision: "First save" }];
    await saveBusinessProfileDraft("plan-1", draft("Next"), [null, T1], T2);
    expect(db.plans[0].vision).toBe("Next");
  });

  it("does not take a plan of another company with the same saved time for its own", async () => {
    db.plans = [{ id: "plan-2", tenant_id: "tenant-2", status: "draft", last_saved_at: T1, vision: "Theirs" }];
    await saveBusinessProfileDraft(null, draft("Mine"), [null, T1], T2);
    expect(db.plans.map((p) => p.vision)).toEqual(["Theirs", "Mine"]);
  });

  it("explains it when another tab creates the plan at the same moment", async () => {
    db.insertError = { code: "23505", message: "duplicate key value" };
    await expect(saveBusinessProfileDraft(null, draft("A"), [null], T1)).rejects.toThrow(/already started.*reload/);
  });

  it("refuses a saved-at time that isn't one", async () => {
    await expect(saveBusinessProfileDraft(null, draft("A"), [null], "soon")).rejects.toThrow("Invalid saved-at time");
    expect(db.plans).toHaveLength(0);
  });

  it("does not create a plan when it can't tell whether there is one", async () => {
    db.readError = new Error("read failed");
    await expect(saveBusinessProfileDraft(null, draft("A"), [null], T1)).rejects.toThrow("read failed");
    expect(db.plans).toHaveLength(0);
  });

  it("refuses answers based on an older version of the plan", async () => {
    db.plans = [{ id: "plan-1", tenant_id: "tenant-1", status: "draft", last_saved_at: "t2", vision: "Newer" }];
    await expect(saveBusinessProfileDraft("plan-1", draft("Stale"), ["t1"], T1)).rejects.toThrow(/another tab.*reload/);
    expect(db.plans[0].vision).toBe("Newer");
  });

  it("never changes a plan that is no longer a draft", async () => {
    db.plans = [{ id: "plan-1", tenant_id: "tenant-1", status: "active", last_saved_at: "t1", vision: "Approved" }];
    await expect(saveBusinessProfileDraft("plan-1", draft("Changed"), ["t1"], T1)).rejects.toThrow(/no longer a draft.*reload/);
    expect(db.plans[0].vision).toBe("Approved");
  });

  it("never changes another company's plan", async () => {
    db.plans = [{ id: "plan-2", tenant_id: "tenant-2", status: "draft", last_saved_at: "t1", vision: "Theirs" }];
    await expect(saveBusinessProfileDraft("plan-2", draft("Mine"), ["t1"], T1)).rejects.toThrow("Not saved");
    expect(db.plans[0].vision).toBe("Theirs");
  });

  it("rejects anyone but a company admin", async () => {
    getCurrentUserMock.mockResolvedValue({ id: "staff-1", role: "staff", tenant_id: "tenant-1" });
    await expect(saveBusinessProfileDraft(null, draft("A"), [null], T1)).rejects.toThrow("Not authorized");
  });
});
