import { describe, it, expect, beforeEach, vi } from "vitest";

const { getCurrentUserMock, writeAuditLogMock, tenantMaybeSingleMock, tableRowsMock, uploadMock, signedUrlMock } = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn(),
  writeAuditLogMock: vi.fn(),
  tenantMaybeSingleMock: vi.fn(),
  tableRowsMock: vi.fn(),
  uploadMock: vi.fn(),
  signedUrlMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/lib/audit-log", () => ({ writeAuditLog: writeAuditLogMock }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === "tenants") {
        return { select: () => ({ eq: () => ({ maybeSingle: tenantMaybeSingleMock }) }) };
      }
      let from = 0;
      const chain: { eq: () => typeof chain; order: () => typeof chain; range: (a: number) => typeof chain; then: (r: (v: unknown) => void) => void } = {
        eq: () => chain,
        order: () => chain,
        range: (a) => {
          from = a;
          return chain;
        },
        // Like the real API, never more than 1,000 rows per request.
        then: (resolve) => {
          const { data, error = null } = tableRowsMock(table);
          resolve({ data: data?.slice(from, from + 1000) ?? null, error });
        },
      };
      return { select: () => chain };
    },
    storage: {
      from: (bucket: string) => ({
        upload: (...args: unknown[]) => uploadMock(bucket, ...args),
        createSignedUrl: (...args: unknown[]) => signedUrlMock(bucket, ...args),
      }),
    },
  }),
}));

const { exportTenantData } = await import("./data-export-actions");

const companyAdmin = { id: "admin-1", email: "admin@b.com", full_name: "Admin", role: "company_admin" as const, tenant_id: "tenant-1" };

beforeEach(() => {
  getCurrentUserMock.mockReset().mockResolvedValue(companyAdmin);
  writeAuditLogMock.mockReset();
  tenantMaybeSingleMock.mockReset().mockResolvedValue({ data: { id: "tenant-1", company_name: "Acme Ltd" } });
  tableRowsMock.mockReset().mockImplementation(() => ({ data: [] }));
  uploadMock.mockReset().mockResolvedValue({ error: null });
  signedUrlMock.mockReset().mockResolvedValue({ data: { signedUrl: "https://signed.example/export.json" }, error: null });
});

describe("exportTenantData", () => {
  it("rejects a non-company_admin caller", async () => {
    getCurrentUserMock.mockResolvedValue({ ...companyAdmin, role: "staff" });
    await expect(exportTenantData()).rejects.toThrow("Not authorized");
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it("rejects when the tenant can't be found", async () => {
    tenantMaybeSingleMock.mockResolvedValue({ data: null });
    await expect(exportTenantData()).rejects.toThrow("Tenant not found");
  });

  it("uploads a JSON export scoped to the caller's tenant folder, audit-logs it, and returns a signed URL", async () => {
    const result = await exportTenantData();

    expect(uploadMock).toHaveBeenCalledWith(
      "tenant-data-exports",
      expect.stringMatching(/^tenant-1\/tenant-export-\d+\.json$/),
      expect.any(Buffer),
      { contentType: "application/json" },
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "export_tenant_data", tenant_id: "tenant-1" }),
    );
    expect(result).toEqual({ url: "https://signed.example/export.json" });
  });

  it("includes every core table's rows in the uploaded payload", async () => {
    tableRowsMock.mockImplementation((table: string) =>
      table === "scorecard_rows" ? { data: [{ id: "row-1", kpi: "Revenue" }] } : { data: [] },
    );

    await exportTenantData();

    const [, , buffer] = uploadMock.mock.calls[0];
    const payload = JSON.parse((buffer as Buffer).toString("utf-8"));
    expect(payload.tenant.company_name).toBe("Acme Ltd");
    expect(payload.scorecard_rows).toEqual([{ id: "row-1", kpi: "Revenue" }]);
    expect(payload).toHaveProperty("exported_at");
    expect(payload).toHaveProperty("audit_log");
  });

  it("exports the whole audit trail and states the row count of every table", async () => {
    const trail = Array.from({ length: 6200 }, (_, id) => ({ id }));
    tableRowsMock.mockImplementation((table: string) => ({ data: table === "audit_log" ? trail : [{ id: "only" }] }));

    await exportTenantData();

    const [, , buffer] = uploadMock.mock.calls[0];
    const payload = JSON.parse((buffer as Buffer).toString("utf-8"));
    expect(payload.audit_log).toEqual(trail);
    expect(payload.row_counts).toEqual({
      strategic_plans: 1,
      org_positions: 1,
      scorecards: 1,
      scorecard_rows: 1,
      users: 1,
      audit_log: 6200,
    });
  });

  it.each(["strategic_plans", "org_positions", "scorecards", "scorecard_rows", "users", "audit_log"])(
    "fails instead of exporting an incomplete file when %s can't be read",
    async (failing) => {
      tableRowsMock.mockImplementation((table: string) =>
        table === failing ? { data: null, error: new Error("read failed") } : { data: [] },
      );
      await expect(exportTenantData()).rejects.toThrow("read failed");
      expect(uploadMock).not.toHaveBeenCalled();
    },
  );

  it("reports a failed tenant read as such, not as a missing tenant", async () => {
    tenantMaybeSingleMock.mockResolvedValue({ data: null, error: new Error("timeout") });
    await expect(exportTenantData()).rejects.toThrow("timeout");
  });
});
