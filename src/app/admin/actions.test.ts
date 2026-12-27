import { describe, it, expect, beforeEach, vi } from "vitest";

const {
  getCurrentUserMock,
  hasAal2SessionMock,
  inviteUserAccountMock,
  writeAuditLogMock,
  createNotificationMock,
  singleMock,
  updateMock,
  tenantMaybeSingleMock,
  tenantDeleteMock,
  usersListMock,
  storageListMock,
  storageRemoveMock,
  storageFromMock,
  authDeleteUserMock,
} = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn(),
  hasAal2SessionMock: vi.fn().mockResolvedValue(true),
  inviteUserAccountMock: vi.fn(),
  writeAuditLogMock: vi.fn(),
  createNotificationMock: vi.fn(),
  singleMock: vi.fn(),
  updateMock: vi.fn(),
  tenantMaybeSingleMock: vi.fn(),
  tenantDeleteMock: vi.fn(),
  usersListMock: vi.fn(),
  storageListMock: vi.fn(),
  storageRemoveMock: vi.fn(),
  storageFromMock: vi.fn(),
  authDeleteUserMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock, hasAal2Session: hasAal2SessionMock }));
vi.mock("@/lib/audit-log", () => ({ writeAuditLog: writeAuditLogMock }));
vi.mock("@/lib/notifications", () => ({ createNotification: createNotificationMock }));
vi.mock("@/lib/user-invite", () => ({ inviteUserAccount: inviteUserAccountMock }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => ({ get: () => null }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/licensing", () => ({
  LICENSE_TIER_DEFAULT_SEATS: { basic: { maxUsers: 10, isUnlimitedUsers: false } },
  canReduceSeatsTo: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === "tenants") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: tenantMaybeSingleMock }) }),
          delete: () => ({ eq: () => tenantDeleteMock() }),
        };
      }
      if (table === "users") {
        return {
          select: (cols: string) => {
            if (cols === "id") return { eq: () => ({ range: () => usersListMock() }) };
            return { eq: () => ({ single: singleMock }) };
          },
          update: (values: Record<string, unknown>) => ({ eq: () => updateMock(values) }),
        };
      }
      throw new Error(`Unexpected table "${table}" in this test's fake client`);
    },
    storage: {
      from: (bucket: string) => {
        storageFromMock(bucket);
        return { list: storageListMock, remove: storageRemoveMock };
      },
    },
    auth: { admin: { deleteUser: authDeleteUserMock } },
  }),
}));

const { createCompanyAdmin, setUserStatus, deleteTenant } = await import("./actions");

const superAdmin = { id: "super-1", email: "sa@b.com", full_name: "SA", role: "super_admin" as const, tenant_id: null };

describe("setUserStatus", () => {
  beforeEach(() => {
    getCurrentUserMock.mockReset().mockResolvedValue(superAdmin);
    writeAuditLogMock.mockReset();
    createNotificationMock.mockReset();
    singleMock.mockReset().mockResolvedValue({ data: { email: "ca@b.com", tenant_id: "tenant-1", status: "active" } });
    updateMock.mockReset().mockResolvedValue({ error: null });
  });

  it("rejects a non-super_admin caller", async () => {
    getCurrentUserMock.mockResolvedValue({ ...superAdmin, role: "company_admin", tenant_id: "tenant-1" });
    await expect(setUserStatus("user-2", "suspended")).rejects.toThrow("Not authorized");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("rejects a super_admin who has not passed the two-factor challenge", async () => {
    hasAal2SessionMock.mockResolvedValueOnce(false);
    await expect(setUserStatus("user-2", "suspended")).rejects.toThrow("Not authorized");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("blocks changing your own status", async () => {
    await expect(setUserStatus("super-1", "suspended")).rejects.toThrow("own account status");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("blocks targeting another platform administrator (null tenant_id)", async () => {
    singleMock.mockResolvedValue({ data: { email: "other-sa@b.com", tenant_id: null, status: "active" } });
    await expect(setUserStatus("user-2", "suspended")).rejects.toThrow("Not authorized");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("can act on a company_admin (unlike setTeamMemberStatus), audit-logs, and notifies", async () => {
    await setUserStatus("user-2", "suspended");

    expect(updateMock).toHaveBeenCalledWith({ status: "suspended" });
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "set_user_status", tenant_id: "tenant-1" }),
    );
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "account_status_changed", tenantId: "tenant-1" }),
    );
  });

  it("does not notify when reactivating", async () => {
    await setUserStatus("user-2", "active");
    expect(createNotificationMock).not.toHaveBeenCalled();
  });
});

function formDataFor(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

describe("createCompanyAdmin", () => {
  const fields = { tenant_id: "tenant-1", email: "ca@b.com", full_name: "C A" };

  beforeEach(() => {
    getCurrentUserMock.mockReset().mockResolvedValue(superAdmin);
    writeAuditLogMock.mockReset();
    inviteUserAccountMock.mockReset().mockResolvedValue({ id: "user-9" });
  });

  it("audit-logs a new company admin", async () => {
    await createCompanyAdmin(formDataFor(fields));
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "create_company_admin",
        resource_id: "user-9",
        new_value: { email: "ca@b.com", full_name: "C A", role: "company_admin" },
      }),
    );
  });

  it("records a repeated invite as resent rather than as a new admin", async () => {
    inviteUserAccountMock.mockResolvedValue({ id: "user-9", existingRole: "company_admin" });
    await createCompanyAdmin(formDataFor(fields));
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "resend_invite", new_value: { email: "ca@b.com", role: "company_admin" } }),
    );
  });

  it("says so when the person was already invited with another role", async () => {
    inviteUserAccountMock.mockResolvedValue({ id: "user-9", existingRole: "staff" });
    await expect(createCompanyAdmin(formDataFor(fields))).rejects.toThrow("already invited to this company as staff");
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "resend_invite", new_value: { email: "ca@b.com", role: "staff" } }),
    );
  });
});

describe("deleteTenant", () => {
  const suspendedTenant = { id: "tenant-1", company_name: "Acme Ltd", license_status: "suspended" };

  beforeEach(() => {
    getCurrentUserMock.mockReset().mockResolvedValue(superAdmin);
    writeAuditLogMock.mockReset();
    tenantMaybeSingleMock.mockReset().mockResolvedValue({ data: suspendedTenant });
    tenantDeleteMock.mockReset().mockResolvedValue({ error: null });
    usersListMock.mockReset().mockResolvedValue({ data: [{ id: "user-a" }, { id: "user-b" }] });
    storageListMock.mockReset().mockResolvedValue({ data: [{ name: "file1.pdf", id: "obj-1" }] });
    storageRemoveMock.mockReset().mockResolvedValue({ error: null });
    storageFromMock.mockReset();
    authDeleteUserMock.mockReset().mockResolvedValue({ error: null });
  });

  it("rejects a non-super_admin caller", async () => {
    getCurrentUserMock.mockResolvedValue({ ...superAdmin, role: "company_admin", tenant_id: "tenant-1" });
    await expect(
      deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Acme Ltd", reason: "test" })),
    ).rejects.toThrow("Not authorized");
    expect(tenantDeleteMock).not.toHaveBeenCalled();
  });

  it("requires a reason", async () => {
    await expect(deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Acme Ltd" }))).rejects.toThrow(
      "reason is required",
    );
    expect(tenantDeleteMock).not.toHaveBeenCalled();
  });

  it("rejects when the tenant isn't suspended", async () => {
    tenantMaybeSingleMock.mockResolvedValue({ data: { ...suspendedTenant, license_status: "active" } });
    await expect(
      deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Acme Ltd", reason: "test" })),
    ).rejects.toThrow("Suspend this tenant's license");
    expect(tenantDeleteMock).not.toHaveBeenCalled();
  });

  it("rejects when the typed company name doesn't match", async () => {
    await expect(
      deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Wrong Name", reason: "test" })),
    ).rejects.toThrow("doesn't match");
    expect(tenantDeleteMock).not.toHaveBeenCalled();
  });

  it("deletes the tenant, cleans up auth users and storage, and audit-logs with no tenant_id", async () => {
    await deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Acme Ltd", reason: "GDPR request" }));

    expect(tenantDeleteMock).toHaveBeenCalled();
    expect(authDeleteUserMock).toHaveBeenCalledWith("user-a");
    expect(authDeleteUserMock).toHaveBeenCalledWith("user-b");
    expect(storageRemoveMock).toHaveBeenCalledWith(["tenant-1/file1.pdf"]);
    expect(storageFromMock).toHaveBeenCalledWith("company-documents");
    expect(storageFromMock).toHaveBeenCalledWith("tenant-data-exports");
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "delete_tenant",
        tenant_id: null,
        resource_id: "tenant-1",
        new_value: expect.objectContaining({ reason: "GDPR request" }),
      }),
    );
  });

  it("pages through more than one page of users rather than silently dropping the rest", async () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({ id: `user-${i}` }));
    const secondPage = [{ id: "user-1000" }];
    usersListMock.mockReset().mockResolvedValueOnce({ data: firstPage }).mockResolvedValueOnce({ data: secondPage });

    await deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Acme Ltd", reason: "test" }));

    expect(usersListMock).toHaveBeenCalledTimes(2);
    expect(authDeleteUserMock).toHaveBeenCalledWith("user-0");
    expect(authDeleteUserMock).toHaveBeenCalledWith("user-1000");
    expect(authDeleteUserMock).toHaveBeenCalledTimes(1001);
  });

  it("pages through more than one page of storage objects rather than silently dropping the rest", async () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({ name: `file-${i}.pdf`, id: `obj-${i}` }));
    const secondPage = [{ name: "file-1000.pdf", id: "obj-1000" }];
    // Third+ call is the tenant-data-exports bucket's own pagination loop —
    // give it an empty page so this test stays focused on company-documents.
    storageListMock
      .mockReset()
      .mockResolvedValueOnce({ data: firstPage })
      .mockResolvedValueOnce({ data: secondPage })
      .mockResolvedValue({ data: [] });

    await deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Acme Ltd", reason: "test" }));

    // 2 calls to page through company-documents, 1 more for the
    // tenant-data-exports bucket's own (single, empty-page) sweep.
    expect(storageListMock).toHaveBeenCalledTimes(3);
    const removedPaths = storageRemoveMock.mock.calls[0][0] as string[];
    expect(removedPaths).toContain("tenant-1/file-0.pdf");
    expect(removedPaths).toContain("tenant-1/file-1000.pdf");
    expect(removedPaths).toHaveLength(1001);
  });

  it("records auth cleanup failures but still completes", async () => {
    authDeleteUserMock.mockResolvedValueOnce({ error: { message: "not found" } }).mockResolvedValueOnce({ error: null });

    await deleteTenant(formDataFor({ tenant_id: "tenant-1", confirm_name: "Acme Ltd", reason: "test" }));

    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ new_value: expect.objectContaining({ auth_cleanup_failures: ["user-a"] }) }),
    );
  });
});
