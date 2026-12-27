import { describe, it, expect, vi } from "vitest";

const { sectionRows } = vi.hoisted(() => ({ sectionRows: [] as Record<string, unknown>[] }));

vi.mock("@/lib/corporate-bsc-view", () => ({ getCorporateBscView: async () => null }));
vi.mock("@/lib/org-structure-view", () => ({ getOrgStructureView: async () => null }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => {
      const query: { select: () => typeof query; eq: () => typeof query; order: () => unknown; single: () => unknown } = {
        select: () => query,
        eq: () => query,
        order: async () => ({ data: sectionRows, error: null }),
        single: async () => ({ data: { company_name: "Acme", tenant_id: "tenant-1" }, error: null }),
      };
      return query;
    },
  }),
}));

const { buildPlanDocumentModel } = await import("./plan-document-model");

describe("buildPlanDocumentModel", () => {
  it("returns the sections of a stored plan in reading order, although each step numbered them from 0", async () => {
    const stored = [["1", 0], ["5", 0], ["6", 0], ["1.1", 1], ["5.1", 1], ["6.1", 1], ["2", 2]] as const;
    sectionRows.push(...stored.map(([section_number, sort_order]) => ({ section_number, sort_order })));

    const model = await buildPlanDocumentModel("plan-1", "tenant-1");
    expect(model.sections.map((s) => s.number)).toEqual(["1", "1.1", "2", "5", "5.1", "6", "6.1"]);
  });
});
