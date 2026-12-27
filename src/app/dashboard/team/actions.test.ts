import { describe, it, expect, beforeEach, vi } from "vitest";

const {
  getCurrentUserMock,
  writeAuditLogMock,
  createNotificationMock,
  singleMock,
  updateMock,
  positionMock,
  linkMock,
  inviteUserAccountMock,
  assignScorecardOwnerMock,
} = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn(),
  writeAuditLogMock: vi.fn(),
  createNotificationMock: vi.fn(),
  singleMock: vi.fn(),
  updateMock: vi.fn(),
  positionMock: vi.fn(),
  linkMock: vi.fn(),
  inviteUserAccountMock: vi.fn(),
  assignScorecardOwnerMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/lib/audit-log", () => ({ writeAuditLog: writeAuditLogMock }));
vi.mock("@/lib/notifications", () => ({ createNotification: createNotificationMock }));
vi.mock("@/lib/user-invite", () => ({ inviteUserAccount: inviteUserAccountMock }));
vi.mock("@/lib/scorecard-ownership", () => ({ assignScorecardOwner: assignScorecardOwnerMock }));
vi.mock("next/headers", () => ({ headers: async () => ({ get: () => null }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: singleMock, single: positionMock }) }) }),
      update: (values: Record<string, unknown>) => ({
        eq: () => ({
          eq: () => Object.assign(updateMock(values), { is: () => ({ select: () => linkMock(values) }) }),
        }),
      }),
    }),
  }),
}));

const { addTeamMember, assignPosition, setTeamMemberStatus } = await import("./actions");

const companyAdmin = {
  id: "admin-1",
  email: "ca@b.com",
  full_name: "CA",
  role: "company_admin" as const,
  tenant_id: "tenant-1",
};

describe("setTeamMemberStatus", () => {
  beforeEach(() => {
    getCurrentUserMock.mockReset().mockResolvedValue(companyAdmin);
    writeAuditLogMock.mockReset();
    createNotificationMock.mockReset();
    singleMock.mockReset().mockResolvedValue({ data: { email: "staff@b.com", role: "staff", status: "active" } });
    updateMock.mockReset().mockResolvedValue({ error: null });
  });

  it("rejects a non-company_admin caller", async () => {
    getCurrentUserMock.mockResolvedValue({ ...companyAdmin, role: "staff" });
    await expect(setTeamMemberStatus("user-2", "suspended")).rejects.toThrow("Not authorized");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("blocks changing your own status", async () => {
    await expect(setTeamMemberStatus("admin-1", "suspended")).rejects.toThrow("own account status");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("rejects a target outside manager/staff/viewer (e.g. another company_admin)", async () => {
    singleMock.mockResolvedValue({ data: { email: "other@b.com", role: "company_admin", status: "active" } });
    await expect(setTeamMemberStatus("user-2", "suspended")).rejects.toThrow("Not authorized");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("rejects a target not found in the caller's own tenant", async () => {
    singleMock.mockResolvedValue({ data: null });
    await expect(setTeamMemberStatus("user-2", "suspended")).rejects.toThrow("Not authorized");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("updates status, audit-logs it, and sends a bypass-preference notification when suspending", async () => {
    await setTeamMemberStatus("user-2", "suspended");

    expect(updateMock).toHaveBeenCalledWith({ status: "suspended" });
    expect(writeAuditLogMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "set_user_status", resource_id: "user-2", new_value: { status: "suspended" } }),
    );
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "account_status_changed", userId: "user-2" }),
    );
  });

  it("does not notify when reactivating (status: active)", async () => {
    await setTeamMemberStatus("user-2", "active");
    expect(updateMock).toHaveBeenCalledWith({ status: "active" });
    expect(createNotificationMock).not.toHaveBeenCalled();
  });
});

function form(values: Record<string, string>) {
  const formData = new FormData();
  for (const [key, value] of Object.entries(values)) formData.set(key, value);
  return formData;
}

describe("scorecard ownership when a position is linked", () => {
  const owner = { tenantId: "tenant-1", positionId: "pos-1", userId: "user-2", actorId: "admin-1" };

  beforeEach(() => {
    getCurrentUserMock.mockReset().mockResolvedValue(companyAdmin);
    writeAuditLogMock.mockReset();
    createNotificationMock.mockReset();
    singleMock.mockReset().mockResolvedValue({ data: { email: "staff@b.com", office_department_name: "Sales" } });
    positionMock.mockReset().mockResolvedValue({ data: { user_id: null, office_department_name: "Sales" } });
    updateMock.mockReset().mockResolvedValue({ error: null });
    linkMock.mockReset().mockResolvedValue({ data: [{ id: "pos-1" }], error: null });
    inviteUserAccountMock.mockReset().mockResolvedValue({ id: "user-2" });
    assignScorecardOwnerMock.mockReset().mockResolvedValue(undefined);
  });

  const newMember = { email: "staff@b.com", department: "Sales", role: "staff" };

  it("hands the position's scorecards to a new member created with a position", async () => {
    await addTeamMember(form({ ...newMember, position_id: "pos-1" }));
    expect(linkMock).toHaveBeenCalledWith({ user_id: "user-2" });
    expect(assignScorecardOwnerMock).toHaveBeenCalledWith(expect.anything(), owner);
  });

  it("does not touch ownership when the new member has no position, or it was just taken", async () => {
    await addTeamMember(form(newMember));
    linkMock.mockResolvedValue({ data: [], error: null });
    await expect(addTeamMember(form({ ...newMember, position_id: "pos-1" }))).rejects.toThrow("just taken");
    expect(assignScorecardOwnerMock).not.toHaveBeenCalled();
  });

  it("links nothing and audits only a resend when the person was already invited", async () => {
    inviteUserAccountMock.mockResolvedValue({ id: "user-2", existingRole: "staff" });
    await expect(addTeamMember(form({ ...newMember, position_id: "pos-1" }))).rejects.toThrow("already invited");
    await expect(addTeamMember(form({ ...newMember, role: "manager" }))).rejects.toThrow("as staff");
    await addTeamMember(form(newMember));

    expect(linkMock).not.toHaveBeenCalled();
    expect(assignScorecardOwnerMock).not.toHaveBeenCalled();
    expect(writeAuditLogMock).toHaveBeenCalledTimes(3);
    for (const [, entry] of writeAuditLogMock.mock.calls) {
      expect(entry).toMatchObject({ action: "resend_invite", new_value: { email: "staff@b.com", role: "staff" } });
    }
  });

  it("hands the scorecards over when a position is assigned", async () => {
    await assignPosition(form({ user_id: "user-2", position_id: "pos-1" }));
    expect(updateMock).toHaveBeenCalledWith({ user_id: "user-2" });
    expect(assignScorecardOwnerMock).toHaveBeenCalledWith(expect.anything(), owner);
  });

  it("does so again when the same person is re-submitted, without a second notification", async () => {
    positionMock.mockResolvedValue({ data: { user_id: "user-2", office_department_name: "Sales" } });
    await assignPosition(form({ user_id: "user-2", position_id: "pos-1" }));
    expect(assignScorecardOwnerMock).toHaveBeenCalledWith(expect.anything(), owner);
    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  it("leaves ownership alone when a position is unassigned or held by someone else", async () => {
    await assignPosition(form({ user_id: "user-2", position_id: "" }));
    positionMock.mockResolvedValue({ data: { user_id: "user-3" } });
    await expect(assignPosition(form({ user_id: "user-2", position_id: "pos-1" }))).rejects.toThrow("already held");
    expect(assignScorecardOwnerMock).not.toHaveBeenCalled();
  });
});
