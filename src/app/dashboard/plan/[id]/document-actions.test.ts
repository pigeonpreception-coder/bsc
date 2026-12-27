import { describe, it, expect, beforeEach, vi } from "vitest";
import { UserError, isUserError } from "@/lib/user-error";

const { generateStrategicThemesMock, recordAttemptMock, captureExceptionMock } = vi.hoisted(() => ({
  generateStrategicThemesMock: vi.fn(),
  recordAttemptMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: captureExceptionMock }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("./shared", () => ({
  requireCompanyAdminForPlan: async () => ({ user: { id: "admin-1" }, plan: { tenant_id: "tenant-1" } }),
}));
vi.mock("@/lib/plan-document-generation", () => ({ generatePlanDocumentSections: vi.fn() }));
vi.mock("@/lib/strategic-theme-generation", () => ({
  generateCorporateObjectives: async () => [],
  generateStrategicThemes: generateStrategicThemesMock,
  alignObjectivesToThemes: vi.fn(),
  formatThemesSummary: () => "",
  formatObjectivesSummary: () => "",
}));
vi.mock("@/lib/rate-limit", () => ({
  checkAiGenerationRateLimit: async () => ({ allowed: true }),
  recordAiGenerationAttempt: recordAttemptMock,
}));

const { generatePlanSection5 } = await import("./document-actions");

describe("generatePlanSection5, when the themes step fails", () => {
  beforeEach(() => {
    generateStrategicThemesMock.mockReset();
    recordAttemptMock.mockReset();
    captureExceptionMock.mockReset();
  });

  it("passes on a reason written for the user", async () => {
    generateStrategicThemesMock.mockRejectedValue(new UserError("AI returned 5 strategic themes. Please try regenerating."));

    const err = await generatePlanSection5("plan-1").catch((e) => e);
    expect(isUserError(err)).toBe(true);
    expect(err.message).toContain("failed: AI returned 5 strategic themes. Please try regenerating. Click");
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(recordAttemptMock).toHaveBeenCalledWith("admin-1");
  });

  it("reports an internal fault instead of showing it", async () => {
    const fault = new Error("The Anthropic API key is invalid or expired.");
    generateStrategicThemesMock.mockRejectedValue(fault);

    const err = await generatePlanSection5("plan-1").catch((e) => e);
    expect(isUserError(err)).toBe(true);
    expect(err.message).toContain("Strategic Themes/alignment failed. Click");
    expect(err.message).not.toContain("API key");
    expect(captureExceptionMock).toHaveBeenCalledWith(fault, expect.anything());
  });
});
