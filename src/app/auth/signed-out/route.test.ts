import { describe, it, expect, beforeEach, vi } from "vitest";

type QueryResult = { data: Record<string, unknown> | null; error: { message: string } | null };

const { state, getUserMock, signOutMock, getCurrentUserMock } = vi.hoisted(() => ({
  state: { users: null as unknown as QueryResult, tenants: null as unknown as QueryResult },
  getUserMock: vi.fn(),
  signOutMock: vi.fn(),
  getCurrentUserMock: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: getUserMock, signOut: signOutMock },
    from: (table: "users" | "tenants") => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => state[table] }) }),
    }),
  }),
}));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getCurrentUser: getCurrentUserMock,
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/app/auth/mfa-challenge/MfaChallengeForm", () => ({ default: () => null }));

const { GET } = await import("./route");
const { default: HomePage } = await import("@/app/page");
const { default: MfaChallengePage } = await import("@/app/auth/mfa-challenge/page");

const visit = () => GET(new Request("https://app.example.com/auth/signed-out"));
const errorShown = (response: Response) => new URL(response.headers.get("location")!).searchParams.get("error");

describe("GET /auth/signed-out", () => {
  beforeEach(() => {
    getUserMock.mockReset().mockResolvedValue({ data: { user: { id: "user-1" } } });
    signOutMock.mockReset().mockResolvedValue({ error: null });
    state.users = { data: { status: "active", tenant_id: "tenant-1" }, error: null };
    state.tenants = { data: { license_status: "active" }, error: null };
  });

  it("sends a visitor with no session to the login page", async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });
    const response = await visit();
    expect(response.headers.get("location")).toBe("https://app.example.com/login");
    expect(signOutMock).not.toHaveBeenCalled();
  });

  it.each(["suspended", "deactivated"])("signs out a %s user and says why", async (status) => {
    state.users = { data: { status, tenant_id: "tenant-1" }, error: null };
    const response = await visit();
    expect(signOutMock).toHaveBeenCalledWith({ scope: "local" });
    expect(new URL(response.headers.get("location")!).pathname).toBe("/login");
    expect(errorShown(response)).toContain("Your account has been suspended");
  });

  it.each([
    ["hidden by row security", null],
    ["suspended", { license_status: "suspended" }],
    ["expired", { license_status: "expired" }],
  ])("signs out a user whose tenant is %s", async (_label, tenant) => {
    state.tenants = { data: tenant, error: null };
    expect(errorShown(await visit())).toContain("organization's access has been suspended");
    expect(signOutMock).toHaveBeenCalled();
  });

  it("signs out a login that has no profile at all", async () => {
    state.users = { data: null, error: null };
    expect(errorShown(await visit())).toContain("not linked to an organization");
    expect(signOutMock).toHaveBeenCalled();
  });

  it.each(["users", "tenants"] as const)("neither signs out nor redirects when reading %s fails", async (table) => {
    state[table] = { data: null, error: { message: "timeout" } };
    const response = await visit();
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(signOutMock).not.toHaveBeenCalled();
  });

  it("neither signs out nor redirects when the second read shows nothing is blocked", async () => {
    const response = await visit();
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(signOutMock).not.toHaveBeenCalled();
  });

  it("does not treat a super_admin, who has no tenant, as blocked", async () => {
    state.users = { data: { status: "active", tenant_id: null }, error: null };
    state.tenants = { data: null, error: null };
    expect((await visit()).status).toBe(503);
    expect(signOutMock).not.toHaveBeenCalled();
  });
});

describe("pages that would otherwise loop through /login", () => {
  it("the root page sends a blocked user here, and everyone else to their own area", async () => {
    getCurrentUserMock.mockResolvedValue(null);
    await expect(HomePage()).rejects.toThrow("REDIRECT /auth/signed-out");
    getCurrentUserMock.mockResolvedValue({ role: "super_admin" });
    await expect(HomePage()).rejects.toThrow("REDIRECT /admin");
    getCurrentUserMock.mockResolvedValue({ role: "staff" });
    await expect(HomePage()).rejects.toThrow("REDIRECT /dashboard");
  });

  it("the two-factor challenge sends a blocked user here", async () => {
    getCurrentUserMock.mockResolvedValue(null);
    await expect(MfaChallengePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT /auth/signed-out");
  });
});
