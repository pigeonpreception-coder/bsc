import { describe, it, expect, beforeEach, vi } from "vitest";

const { assuranceLevelMock, listFactorsMock } = vi.hoisted(() => ({
  assuranceLevelMock: vi.fn(),
  listFactorsMock: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { mfa: { getAuthenticatorAssuranceLevel: assuranceLevelMock, listFactors: listFactorsMock } },
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("./ResetPasswordForm", () => ({ default: () => null }));

const { default: ResetPasswordPage } = await import("./page");

describe("ResetPasswordPage", () => {
  beforeEach(() => {
    assuranceLevelMock.mockReset().mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal2" } });
    listFactorsMock.mockReset().mockResolvedValue({ data: { totp: [{ id: "factor-1" }] } });
  });

  it("asks for the authenticator code first when the user has one, then comes back", async () => {
    await expect(ResetPasswordPage()).rejects.toThrow("REDIRECT /auth/mfa-challenge?next=/auth/reset-password");
  });

  it("shows the form once the challenge is passed", async () => {
    assuranceLevelMock.mockResolvedValue({ data: { currentLevel: "aal2", nextLevel: "aal2" } });
    await expect(ResetPasswordPage()).resolves.toBeTruthy();
  });

  it("shows the form to an invited user, with or without a session on the server", async () => {
    listFactorsMock.mockResolvedValue({ data: { totp: [] } });
    assuranceLevelMock.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal1" } });
    await expect(ResetPasswordPage()).resolves.toBeTruthy();
    assuranceLevelMock.mockResolvedValue({ data: { currentLevel: null, nextLevel: null } });
    await expect(ResetPasswordPage()).resolves.toBeTruthy();
  });

  it("asks for the code when the cookie doesn't list the factor yet but the server does", async () => {
    assuranceLevelMock.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal1" } });
    await expect(ResetPasswordPage()).rejects.toThrow("REDIRECT /auth/mfa-challenge?next=/auth/reset-password");
  });

  it("shows the form when the cookie still lists a factor an admin has since removed", async () => {
    listFactorsMock.mockResolvedValue({ data: { totp: [] } });
    await expect(ResetPasswordPage()).resolves.toBeTruthy();
  });
});
