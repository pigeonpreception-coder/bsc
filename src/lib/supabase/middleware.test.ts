import { afterEach, describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "../../../middleware";
import {
  assuranceFromServerFactors,
  isPublicPath,
  needsMfaChallenge,
  needsMandatoryMfaEnrollment,
  supabaseSettingsProblem,
  updateSession,
} from "./middleware";

describe("Supabase settings", () => {
  const URL_OK = "https://abc.supabase.co";

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    [undefined, undefined, "Missing: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY."],
    [" ", "key", "Missing: NEXT_PUBLIC_SUPABASE_URL."],
    [URL_OK, "", "Missing: NEXT_PUBLIC_SUPABASE_ANON_KEY."],
  ])("names what is missing (%s, %s)", (url, key, expected) => {
    expect(supabaseSettingsProblem(url, key)).toBe(expected);
  });

  it.each(["abc.supabase.co", '"https://abc.supabase.co"', "postgresql://abc.supabase.co", "https://"])(
    "refuses the address %s without repeating it",
    (url) => {
      const problem = supabaseSettingsProblem(url, "key");
      expect(problem).toContain("NEXT_PUBLIC_SUPABASE_URL is not");
      expect(problem).not.toContain("supabase.co");
    },
  );

  it("refuses the dots of a masked key", () => {
    expect(supabaseSettingsProblem(URL_OK, "••••••••")).toContain("NEXT_PUBLIC_SUPABASE_ANON_KEY contains");
  });

  it.each(["eyJhbGciOi.J9_a-b.c", "sb_publishable_abc-123", " key\n"])("accepts the key %j", (key) => {
    expect(supabaseSettingsProblem(URL_OK, key)).toBeNull();
  });

  it("answers every page with the reason instead of crashing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "secret-value");
    const response = await updateSession(new NextRequest("http://localhost/login"));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toContain("Missing: NEXT_PUBLIC_SUPABASE_URL.");
    expect(text).not.toContain("secret-value");
  });
});

describe("middleware matcher", () => {
  const runsOn = (url: string) => unstable_doesMiddlewareMatch({ config, url });

  it.each([
    "/",
    "/login",
    "/admin",
    "/dashboard/team",
    "/admin/tenants/x.png",
    "/dashboard/scorecards/x.png",
    "/dashboard/plan/x.webp",
    "/dashboard/plan/x.svg?y=1",
  ])("runs on %s", (path) => {
    expect(runsOn(path)).toBe(true);
  });

  it.each(["/vercel.svg", "/favicon.ico", "/_next/static/media/logo.png", "/_next/static/chunks/main.js", "/_next/image"])(
    "skips the static file %s",
    (path) => {
      expect(runsOn(path)).toBe(false);
    },
  );
});

describe("isPublicPath", () => {
  it("treats /login, /signup, and /auth as public", () => {
    expect(isPublicPath("/login")).toBe(true);
    expect(isPublicPath("/signup")).toBe(true);
    expect(isPublicPath("/auth/callback")).toBe(true);
  });

  it("treats every /api route as public — each authenticates itself independently and carries no session cookie", () => {
    expect(isPublicPath("/api/cron/daily-tasks")).toBe(true);
    expect(isPublicPath("/api/cron/performance-recalc")).toBe(true);
    expect(isPublicPath("/api/cron/weekly-advisory")).toBe(true);
    expect(isPublicPath("/api/sentry-check")).toBe(true);
  });

  it("treats dashboard and other app routes as protected", () => {
    expect(isPublicPath("/dashboard")).toBe(false);
    expect(isPublicPath("/dashboard/plan/123")).toBe(false);
    expect(isPublicPath("/")).toBe(false);
  });
});

describe("assuranceFromServerFactors", () => {
  const totp = { factor_type: "totp", status: "verified" };

  it("asks for the challenge when the server has a factor the cookie leaves out", () => {
    const aal = assuranceFromServerFactors({ currentLevel: "aal1", nextLevel: "aal1" }, [totp]);
    expect(needsMfaChallenge(aal)).toBe(true);
  });

  it("does not ask when the cookie still lists a factor the server no longer has", () => {
    for (const factors of [[], undefined]) {
      const aal = assuranceFromServerFactors({ currentLevel: "aal1", nextLevel: "aal2" }, factors);
      expect(needsMfaChallenge(aal)).toBe(false);
      expect(needsMandatoryMfaEnrollment("company_admin", aal, "/dashboard")).toBe(true);
    }
  });

  it("ignores a factor whose enrolment was never finished", () => {
    const aal = assuranceFromServerFactors({ currentLevel: "aal1", nextLevel: "aal1" }, [{ ...totp, status: "unverified" }]);
    expect(needsMfaChallenge(aal)).toBe(false);
  });

  it("leaves a session that already passed the challenge alone, and a failed lookup empty", () => {
    expect(assuranceFromServerFactors({ currentLevel: "aal2", nextLevel: "aal2" }, [totp])).toEqual({
      currentLevel: "aal2",
      nextLevel: "aal2",
    });
    expect(assuranceFromServerFactors(null, [totp])).toBeNull();
  });
});

describe("needsMfaChallenge", () => {
  it("is true once a verified factor exists but this session hasn't cleared the challenge", () => {
    expect(needsMfaChallenge({ currentLevel: "aal1", nextLevel: "aal2" })).toBe(true);
  });

  it("is false once the session has already cleared the challenge", () => {
    expect(needsMfaChallenge({ currentLevel: "aal2", nextLevel: "aal2" })).toBe(false);
  });

  it("is false for a user with no enrolled factor at all", () => {
    expect(needsMfaChallenge({ currentLevel: "aal1", nextLevel: "aal1" })).toBe(false);
  });

  it("is false when the AAL lookup itself failed", () => {
    expect(needsMfaChallenge(null)).toBe(false);
  });
});

describe("needsMandatoryMfaEnrollment", () => {
  const unenrolled = { currentLevel: "aal1", nextLevel: "aal1" };

  it("requires enrollment for an unenrolled company_admin", () => {
    expect(needsMandatoryMfaEnrollment("company_admin", unenrolled, "/dashboard")).toBe(true);
  });

  it("requires enrollment for an unenrolled super_admin", () => {
    expect(needsMandatoryMfaEnrollment("super_admin", unenrolled, "/admin")).toBe(true);
  });

  it("does not require enrollment for other roles", () => {
    expect(needsMandatoryMfaEnrollment("staff", unenrolled, "/dashboard")).toBe(false);
    expect(needsMandatoryMfaEnrollment("manager", unenrolled, "/dashboard")).toBe(false);
    expect(needsMandatoryMfaEnrollment("viewer", unenrolled, "/dashboard")).toBe(false);
  });

  it("does not loop into the enrollment page itself", () => {
    expect(needsMandatoryMfaEnrollment("company_admin", unenrolled, "/account")).toBe(false);
  });

  it("lets the root redirect run, so an unenrolled admin whose access is blocked can be signed out", () => {
    expect(needsMandatoryMfaEnrollment("company_admin", unenrolled, "/")).toBe(false);
  });

  it("does not require enrollment once a factor exists, even before the challenge is cleared", () => {
    expect(needsMandatoryMfaEnrollment("company_admin", { currentLevel: "aal1", nextLevel: "aal2" }, "/dashboard")).toBe(
      false,
    );
  });

  it("does not require enrollment once already at aal2", () => {
    expect(needsMandatoryMfaEnrollment("company_admin", { currentLevel: "aal2", nextLevel: "aal2" }, "/dashboard")).toBe(
      false,
    );
  });
});
