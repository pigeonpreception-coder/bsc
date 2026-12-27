import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";

type Result = { data: unknown; error: unknown };
type Query = {
  select: () => Query;
  eq: () => Query;
  in: () => Query;
  order: () => Query;
  range: () => Query;
  maybeSingle: () => Query;
  then: (resolve: (result: Result) => void) => void;
};

const { results, createNotificationMock, captureExceptionMock } = vi.hoisted(() => ({
  results: {} as Record<string, Result>,
  createNotificationMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: captureExceptionMock }));
vi.mock("@/lib/cron-auth", () => ({ isValidCronRequest: () => true }));
vi.mock("@/lib/notifications", () => ({ createNotification: createNotificationMock }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const query: Query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        order: () => query,
        range: () => query,
        maybeSingle: () => query,
        then: (resolve: (result: Result) => void) => resolve(results[table]),
      };
      return query;
    },
  }),
}));

const { POST } = await import("./route");

const call = async () => {
  const response = await POST({} as NextRequest);
  return { status: response.status, body: await response.json() };
};

describe("sla-reminders cron route", () => {
  beforeEach(() => {
    createNotificationMock.mockReset();
    captureExceptionMock.mockReset();
    results.tenants = { data: [{ id: "t1" }], error: null };
    results.org_positions = {
      data: [
        { id: "staff", user_id: "u1", reports_to_id: "exec", position_type: "individual_staff" },
        { id: "exec", user_id: "u2", reports_to_id: null, position_type: "executive" },
      ],
      error: null,
    };
    results.scorecards = {
      data: [
        {
          id: "sc1",
          name: "Sales",
          owner_user_id: "u1",
          workflow_status: "pending_manager_review",
          agreed_at: new Date(Date.now() - 4 * 86_400_000).toISOString(),
          first_approved_at: null,
        },
      ],
      error: null,
    };
    results.position_scorecards = { data: [{ scorecard_id: "sc1", position_id: "staff" }], error: null };
    results.users = { data: { email: "u2@acme.test", status: "active" }, error: null };
  });

  it("reminds the approver of a scorecard that has been waiting, and answers 200", async () => {
    expect(await call()).toEqual({
      status: 200,
      body: { ok: true, results: [{ tenant_id: "t1", reminders: 1, escalations: 0 }] },
    });
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "bsc_review_reminder", userId: "u2" }),
    );
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  const scorecard = () => (results.scorecards.data as { agreed_at: string }[])[0];
  const position = (id: string) => (results.org_positions.data as { id: string; user_id: string | null }[]).find((p) => p.id === id)!;

  it("still reminds the approver after the owner has left the scorecard's position", async () => {
    position("staff").user_id = "successor";
    expect(await call()).toMatchObject({ body: { results: [{ reminders: 1 }] } });
    expect(createNotificationMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: "u2" }));
  });

  it("tells the admins about an overdue scorecard that nobody is there to approve", async () => {
    position("exec").user_id = null;
    results.users = { data: [{ id: "admin", email: "admin@acme.test" }], error: null };
    expect(await call()).toMatchObject({ body: { results: [{ reminders: 0, escalations: 0 }] } });

    scorecard().agreed_at = new Date(Date.now() - 30 * 86_400_000).toISOString();
    expect(await call()).toMatchObject({ body: { results: [{ reminders: 0, escalations: 1 }] } });
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "bsc_review_overdue_escalation", userId: "admin" }),
    );
  });

  it.each(["tenants", "scorecards", "org_positions", "position_scorecards"])("answers 500 and reports it when %s can't be read", async (table) => {
    const error = { message: "down" };
    results[table] = { data: null, error };

    expect(await call()).toMatchObject({ status: 500, body: { ok: false } });
    expect(captureExceptionMock).toHaveBeenCalledWith(error, expect.anything());
    expect(createNotificationMock).not.toHaveBeenCalled();
  });
});
