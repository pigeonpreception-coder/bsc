import { describe, it, expect, vi } from "vitest";

const { assuranceLevelMock } = vi.hoisted(() => ({ assuranceLevelMock: vi.fn() }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { mfa: { getAuthenticatorAssuranceLevel: assuranceLevelMock } } }),
}));

const { hasAal2Session, isBlockedUserStatus, isTenantAccessBlocked } = await import("./auth");

describe("hasAal2Session", () => {
  it("is true only once the session itself is at aal2", async () => {
    assuranceLevelMock.mockResolvedValue({ data: { currentLevel: "aal2", nextLevel: "aal2" }, error: null });
    expect(await hasAal2Session()).toBe(true);
  });

  it("is false at aal1, whatever the cookie's factor list makes of nextLevel", async () => {
    assuranceLevelMock.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal2" }, error: null });
    expect(await hasAal2Session()).toBe(false);
    assuranceLevelMock.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal1" }, error: null });
    expect(await hasAal2Session()).toBe(false);
  });

  it("is false when the level can't be read", async () => {
    assuranceLevelMock.mockResolvedValue({ data: null, error: new Error("no session") });
    expect(await hasAal2Session()).toBe(false);
  });
});

describe("isBlockedUserStatus", () => {
  it("blocks a suspended user", () => {
    expect(isBlockedUserStatus("suspended")).toBe(true);
  });

  it("blocks a deactivated user", () => {
    expect(isBlockedUserStatus("deactivated")).toBe(true);
  });

  it("allows an active user", () => {
    expect(isBlockedUserStatus("active")).toBe(false);
  });
});

describe("isTenantAccessBlocked", () => {
  it("blocks a suspended tenant", () => {
    expect(isTenantAccessBlocked({ license_status: "suspended" })).toBe(true);
  });

  it("blocks an expired tenant", () => {
    expect(isTenantAccessBlocked({ license_status: "expired" })).toBe(true);
  });

  it("blocks when the tenant row can't be read at all (RLS hides it)", () => {
    expect(isTenantAccessBlocked(null)).toBe(true);
  });

  it("allows an active tenant", () => {
    expect(isTenantAccessBlocked({ license_status: "active" })).toBe(false);
  });
});
