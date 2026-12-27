import { describe, it, expect, beforeEach, vi } from "vitest";

const { generateMock, writes } = vi.hoisted(() => ({
  generateMock: vi.fn(),
  writes: [] as { table: string; kind: string; values?: unknown }[],
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("./shared", () => ({
  requireCompanyAdminForPlan: async () => ({ user: { id: "admin-1" }, plan: { tenant_id: "tenant-1" } }),
}));
vi.mock("@/lib/rate-limit", () => ({
  checkAiGenerationRateLimit: async () => ({ allowed: true }),
  recordAiGenerationAttempt: vi.fn(),
}));
vi.mock("@/lib/strategy-map-generation", () => ({ generateStrategyMapConnections: generateMock }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const record = (kind: string) => (values?: unknown) => {
        writes.push({ table, kind, values });
        const query: { eq: () => typeof query; then: (resolve: (r: unknown) => void) => void } = {
          eq: () => query,
          then: (resolve) => resolve({ error: null }),
        };
        return query;
      };
      return { delete: record("delete"), insert: record("insert"), update: record("update") };
    },
  }),
}));

const { generateStrategyMap } = await import("./strategy-map-actions");

beforeEach(() => {
  generateMock.mockReset();
  writes.length = 0;
});

describe("generateStrategyMap", () => {
  it("replaces the old map once, storing only the connections that will be drawn", async () => {
    generateMock.mockResolvedValue({
      objectives: ["A1", "A2", "A3"].map((id) => ({ id, level: 0 })).concat({ id: "B1", level: 1 }),
      connections: [
        { from: "A1", to: "B1", type: "vertical" },
        { from: "A2", to: "B1", type: "vertical" },
        { from: "A3", to: "B1", type: "vertical" },
        { from: "A1", to: "A2", type: "lateral" },
        { from: "A1", to: "A3", type: "lateral" }, // not next to each other
      ],
    });

    await generateStrategyMap("plan-1");

    const mapWrites = writes.filter((w) => w.table === "strategy_map_connections");
    expect(mapWrites.map((w) => w.kind)).toEqual(["delete", "insert"]);
    const inserted = mapWrites[1].values as Record<string, string>[];
    expect(inserted.map((c) => `${c.from_objective_id}>${c.to_objective_id}`)).toEqual(["A1>B1", "A2>B1", "A3>B1", "A1>A2"]);
    expect(inserted.every((c) => c.plan_id === "plan-1" && c.tenant_id === "tenant-1")).toBe(true);
    expect(writes.filter((w) => w.table === "strategic_objectives")).toHaveLength(4);
  });

  it("leaves the existing map alone when the AI's answer is rejected", async () => {
    generateMock.mockRejectedValue(new Error("please try regenerating"));
    await expect(generateStrategyMap("plan-1")).rejects.toThrow("regenerating");
    expect(writes).toEqual([]);
  });
});
