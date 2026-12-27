import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import type { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

const { createMessageMock, createNotificationMock, captureExceptionMock, adminClient } = vi.hoisted(() => ({
  createMessageMock: vi.fn(),
  createNotificationMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  adminClient: { current: null as unknown },
}));
vi.mock("./anthropic", () => ({
  CLAUDE_MODEL: "test-model",
  createAnthropicClient: () => ({ messages: { create: createMessageMock } }),
}));
vi.mock("./notifications", () => ({ createNotification: createNotificationMock }));
vi.mock("@sentry/nextjs", () => ({ captureException: captureExceptionMock }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminClient.current }));
vi.mock("@/lib/cron-auth", () => ({ isValidCronRequest: () => true }));

const { rolloverUnfinishedTasks, generateDailyTasks, generateWeeklyAdvisory, isAiAccountError, runForEachPosition } =
  await import("./tasks");
const { POST: runDailyTasks } = await import("@/app/api/cron/daily-tasks/route");
const { POST: runWeeklyAdvisory } = await import("@/app/api/cron/weekly-advisory/route");

type Row = Record<string, unknown>;
type Write = { table: string; op: "insert" | "update"; values: Row | Row[]; id?: unknown };
type Chain = {
  select: (columns: string) => Chain;
  eq: (column: string, value: unknown) => Chain;
  neq: (column: string, value: unknown) => Chain;
  not: (column: string, operator: string, value: unknown) => Chain;
  in: (column: string, values: unknown[]) => Chain;
  lt: (column: string, value: string) => Chain;
  lte: (column: string, value: string) => Chain;
  gt: (column: string, value: number) => Chain;
  order: (column: string, options?: { ascending: boolean }) => Chain;
  limit: (count: number) => Chain;
  maybeSingle: () => Chain;
  insert: (values: Row | Row[]) => Chain;
  update: (values: Row) => Chain;
  then: (resolve: (result: unknown) => void) => void;
};

// Selecting any other column fails, as it does in the database.
const SCORECARD_ROW_COLUMNS = [
  "id", "scorecard_id", "perspective", "strategic_objective", "kpi", "actual", "target", "unit", "lower_is_better",
  "status", "key_initiatives", "measurement_frequency", "objective_weight", "perspective_weight",
];

/**
 * An in-memory stand-in for the Supabase client: applies the filters, sorts,
 * and records writes. `errors` maps "table.operation" to the error to return.
 */
function fakeSupabase(tables: Record<string, Row[]>, errors: Record<string, unknown> = {}) {
  const writes: Write[] = [];

  const from = (table: string) => {
    let op: "select" | "insert" | "update" = "select";
    let columns = "*";
    let values: Row | Row[] = {};
    let single = false;
    let limit = Infinity;
    let sort: { column: string; ascending: boolean } | null = null;
    const equals: Row = {};
    const filters: ((row: Row) => boolean)[] = [];
    const where = (test: (row: Row) => boolean) => {
      filters.push(test);
      return chain;
    };

    const chain: Chain = {
      select: (cols: string) => {
        columns = cols;
        return chain;
      },
      eq: (c: string, v: unknown) => {
        equals[c] = v;
        return where((r) => r[c] === v);
      },
      neq: (c: string, v: unknown) => where((r) => r[c] !== v),
      not: (c: string, _operator: string, v: unknown) => where((r) => r[c] !== v),
      in: (c: string, v: unknown[]) => where((r) => v.includes(r[c])),
      lt: (c: string, v: string) => where((r) => (r[c] as string) < v),
      lte: (c: string, v: string) => where((r) => (r[c] as string) <= v),
      gt: (c: string, v: number) => where((r) => (r[c] as number) > v),
      order: (column: string, options?: { ascending: boolean }) => {
        sort = { column, ascending: options?.ascending ?? true };
        return chain;
      },
      limit: (n: number) => {
        limit = n;
        return chain;
      },
      maybeSingle: () => {
        single = true;
        return chain;
      },
      insert: (v: Row | Row[]) => {
        op = "insert";
        values = v;
        return chain;
      },
      update: (v: Row) => {
        op = "update";
        values = v;
        return chain;
      },
      then: (resolve: (result: unknown) => void) => {
        const fail = (error: unknown) => resolve({ data: null, count: null, error });
        if (errors[`${table}.${op}`]) return fail(errors[`${table}.${op}`]);
        if (op !== "select") {
          writes.push({ table, op, values, ...(op === "update" ? { id: equals.id } : {}) });
          if (op === "update") for (const r of tables[table]) if (r.id === equals.id) Object.assign(r, values);
          return resolve({ data: null, error: null });
        }
        if (table === "scorecard_rows") {
          const missing = columns.split(",").find((c) => !SCORECARD_ROW_COLUMNS.includes(c.trim()));
          if (missing) return fail({ code: "42703", message: `column${missing} does not exist` });
        }
        let rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        if (sort) {
          const { column, ascending } = sort;
          rows = [...rows].sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (ascending ? 1 : -1));
        }
        rows = rows.slice(0, limit);
        if (single && rows.length > 1) return fail({ code: "PGRST116", message: "multiple rows returned" });
        resolve({ data: single ? (rows[0] ?? null) : rows, count: rows.length, error: null });
      },
    };
    return chain;
  };

  return { client: { from } as unknown as SupabaseClient, writes };
}

const TENANT = { tenant_id: "t1" };
const today = new Date().toISOString().split("T")[0];
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().split("T")[0];

function apiError(status: number, message: string) {
  const body = { type: "error", error: { message }, request_id: crypto.randomUUID() };
  return Anthropic.APIError.generate(status, body, undefined, new Headers());
}

function tenantTables(): Record<string, Row[]> {
  return {
    tenants: [{ id: "t1", company_name: "Acme", onboarding_completed: true, license_status: "active" }],
    users: [
      { ...TENANT, id: "u1", email: "u1@acme.test", status: "active" },
      { ...TENANT, id: "u2", email: "u2@acme.test", status: "active" },
      { ...TENANT, id: "u3", email: "u3@acme.test", status: "active" },
    ],
    org_positions: ["1", "2", "3"].map((n) => ({
      ...TENANT,
      id: `p${n}`,
      user_id: `u${n}`,
      job_title: `Manager ${n}`,
      position_type: "non_executive",
      office_department_name: "Sales",
    })),
    position_scorecards: ["1", "2", "3"].map((n) => ({
      ...TENANT,
      position_id: `p${n}`,
      scorecard_id: `sc${n}`,
      scorecard_scope: "individual",
      created_at: "2026-01-01",
    })),
    scorecard_rows: ["1", "2", "3"].map((n) => ({
      ...TENANT,
      id: `r${n}`,
      scorecard_id: `sc${n}`,
      kpi: `Days to invoice ${n}`,
      actual: "12",
      target: "5",
      unit: "days",
      lower_is_better: true,
      status: "off_track",
      key_initiatives: "Automate billing",
      measurement_frequency: "Monthly",
    })),
  };
}

const taskListReply = {
  content: [
    {
      type: "tool_use",
      input: {
        tasks: [
          { task_title: "Send invoices", task_description: "", task_priority: "high", linked_objective: "", linked_kpi: "" },
        ],
      },
    },
  ],
};
const advisoryReply = { content: [{ type: "text", text: "Focus on billing." }] };
const promptOf = (call: number) => createMessageMock.mock.calls[call][0].messages[0].content as string;

beforeEach(() => {
  createMessageMock.mockReset().mockResolvedValue(taskListReply);
  createNotificationMock.mockReset();
  captureExceptionMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("rolloverUnfinishedTasks", () => {
  function taskTables(): Record<string, Row[]> {
    const task = { ...TENANT, user_id: "u1", position_id: "p1", status: "untouched", rollover_count: 0 };
    return {
      daily_tasks: [
        { ...task, id: "started", task_title: "Board report", status: "in_progress", task_date: daysAgo(1), original_date: daysAgo(3), rollover_count: 2 },
        { ...task, id: "fresh", task_title: "Call bank", task_date: daysAgo(1), original_date: daysAgo(1) },
        { ...task, id: "done", task_title: "Old", status: "completed", task_date: daysAgo(1), original_date: daysAgo(1) },
      ],
    };
  }

  it("moves unfinished tasks to today without touching their status or original due date", async () => {
    const tables = taskTables();
    const { client } = fakeSupabase(tables);

    expect(await rolloverUnfinishedTasks(client, "u1", "t1")).toBe(2);

    const [started, fresh, done] = tables.daily_tasks;
    expect(started).toMatchObject({ status: "in_progress", task_date: today, original_date: daysAgo(3), rollover_count: 3 });
    expect(fresh).toMatchObject({ status: "untouched", task_date: today, original_date: daysAgo(1), rollover_count: 1 });
    expect(done).toMatchObject({ status: "completed", task_date: daysAgo(1), rollover_count: 0 });
  });

  it("still raises the 'incomplete for N days' alert from the third day", async () => {
    const { client, writes } = fakeSupabase(taskTables());
    await rolloverUnfinishedTasks(client, "u1", "t1");

    const alerts = writes.filter((w) => w.table === "performance_alerts");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].values).toEqual([
      expect.objectContaining({ alert_type: "rollover_exceeded", alert_message: 'Task "Board report" has been incomplete for 3 days' }),
    ]);
  });
});

describe("generateDailyTasks", () => {
  it("gives the model the real scorecard, with the unit and direction of each figure", async () => {
    const { client, writes } = fakeSupabase(tenantTables());

    expect(await generateDailyTasks(client, "u1", "t1", "p1")).toBe(1);

    const prompt = promptOf(0);
    expect(prompt).toContain("Automate billing");
    expect(prompt).toContain('"measurement_frequency": "Monthly"');
    expect(prompt).toContain(
      'Off Track KPIs: [{"kpi":"Days to invoice 1","actual":"12","target":"5","unit":"days","lower_is_better":true}]',
    );
    expect(writes.map((w) => w.table)).toEqual(["daily_tasks", "task_generation_log"]);
  });

  it("goes by the figures when the saved status is out of date", async () => {
    const tables = tenantTables();
    tables.scorecard_rows[0].status = "on_track";
    await generateDailyTasks(fakeSupabase(tables).client, "u1", "t1", "p1");
    expect(promptOf(0)).toContain('Off Track KPIs: [{"kpi":"Days to invoice 1"');
    expect(promptOf(0)).not.toContain("on_track");
  });

  it("makes no AI call for a scorecard without any KPI", async () => {
    const tables = tenantTables();
    tables.scorecard_rows = [];
    const { client, writes } = fakeSupabase(tables);
    expect(await generateDailyTasks(client, "u1", "t1", "p1")).toBe(0);
    expect(createMessageMock).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("lists rolled-over tasks in the prompt", async () => {
    const tables = tenantTables();
    tables.daily_tasks = [
      { ...TENANT, id: "d1", user_id: "u1", task_title: "Board report", status: "in_progress", task_date: daysAgo(1), rollover_count: 0 },
    ];
    await generateDailyTasks(fakeSupabase(tables).client, "u1", "t1", "p1");
    expect(promptOf(0)).toMatch(/ROLLED-OVER TASKS FROM PREVIOUS DAYS:\n\[\{.*"task_title":"Board report"/);
  });

  it("prefers the individual scorecard over the office one", async () => {
    const tables = tenantTables();
    tables.position_scorecards.push({
      ...TENANT, position_id: "p1", scorecard_id: "sc2", scorecard_scope: "office_department", created_at: "2026-02-01",
    });
    await generateDailyTasks(fakeSupabase(tables).client, "u1", "t1", "p1");
    expect(promptOf(0)).toContain("Days to invoice 1");
  });

  it("falls back to the office scorecard, and does nothing without any", async () => {
    const tables = tenantTables();
    tables.position_scorecards = [
      { ...TENANT, position_id: "p1", scorecard_id: "sc2", scorecard_scope: "office_department", created_at: "2026-02-01" },
    ];
    const { client } = fakeSupabase(tables);
    expect(await generateDailyTasks(client, "u1", "t1", "p1")).toBe(1);
    expect(promptOf(0)).toContain("Days to invoice 2");
    expect(await generateDailyTasks(client, "u3", "t1", "p3")).toBe(0);
    expect(createMessageMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    "task_generation_log",
    "daily_tasks",
    "org_positions",
    "position_scorecards",
    "scorecard_rows",
    "performance_scores",
    "strategic_plans",
  ])("stops before the AI call when %s can't be read", async (table) => {
    const dbError = { code: "42703", message: "column does not exist" };
    const { client, writes } = fakeSupabase(tenantTables(), { [`${table}.select`]: dbError });

    await expect(generateDailyTasks(client, "u1", "t1", "p1")).rejects.toBe(dbError);
    expect(createMessageMock).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("fails rather than reporting 0 tasks when the AI returns no task list", async () => {
    createMessageMock.mockResolvedValue({ content: [] });
    const { client, writes } = fakeSupabase(tenantTables());
    await expect(generateDailyTasks(client, "u1", "t1", "p1")).rejects.toThrow("no task list");
    expect(writes).toEqual([]);
  });
});

describe("generateWeeklyAdvisory", () => {
  beforeEach(() => {
    createMessageMock.mockResolvedValue(advisoryReply);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 0, 7, 12)); // a Wednesday
  });

  it("saves this week's advisory and notifies the position's user", async () => {
    const { client, writes } = fakeSupabase(tenantTables());
    expect(await generateWeeklyAdvisory(client, "t1", "p1", "Acme")).toBe("Focus on billing.");
    expect(writes).toEqual([
      { table: "weekly_advisories", op: "insert", values: expect.objectContaining({ position_id: "p1", week_start: "2026-01-05" }) },
    ]);
    expect(createNotificationMock).toHaveBeenCalledTimes(1);
  });

  it("names the best and worst KPI from the figures, not from the saved status", async () => {
    const tables = tenantTables();
    tables.scorecard_rows = [
      { ...tables.scorecard_rows[0], kpi: "Invoices", actual: "100", target: "100", lower_is_better: false, status: "off_track", sort_order: 0 },
      { ...tables.scorecard_rows[0], kpi: "Calls", actual: "85", target: "100", lower_is_better: false, status: "on_track", sort_order: 1 },
      { ...tables.scorecard_rows[0], kpi: "Visits", actual: "10", target: "100", lower_is_better: false, status: "on_track", sort_order: 2 },
    ];
    await generateWeeklyAdvisory(fakeSupabase(tables).client, "t1", "p1", "Acme");
    expect(promptOf(0)).toContain("Top performing KPI: Invoices");
    expect(promptOf(0)).toContain("Most at-risk KPI: Visits");
  });

  it("files a Sunday run under the week that is ending, where the dashboard looks for it", async () => {
    vi.setSystemTime(new Date(2026, 0, 11, 12));
    const { client, writes } = fakeSupabase(tenantTables());
    await generateWeeklyAdvisory(client, "t1", "p1", "Acme");
    expect(writes[0].values).toMatchObject({ week_start: "2026-01-05" });
  });

  it("skips a position that already has this week's advisory, before calling the AI", async () => {
    const tables = { ...tenantTables(), weekly_advisories: [{ ...TENANT, id: "a1", position_id: "p1", week_start: "2026-01-05" }] };
    const { client, writes } = fakeSupabase(tables);

    expect(await generateWeeklyAdvisory(client, "t1", "p1", "Acme")).toBe("");
    expect(createMessageMock).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  it("treats a unique violation as already done, without a second notification", async () => {
    const { client } = fakeSupabase(tenantTables(), { "weekly_advisories.insert": { code: "23505", message: "duplicate key" } });
    expect(await generateWeeklyAdvisory(client, "t1", "p1", "Acme")).toBe("");
    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  it("throws any other insert error", async () => {
    const dbError = { code: "23503", message: "foreign key violation" };
    const { client } = fakeSupabase(tenantTables(), { "weekly_advisories.insert": dbError });
    await expect(generateWeeklyAdvisory(client, "t1", "p1", "Acme")).rejects.toBe(dbError);
    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  it("does not save a blank advisory", async () => {
    createMessageMock.mockResolvedValue({ content: [] });
    const { client, writes } = fakeSupabase(tenantTables());
    await expect(generateWeeklyAdvisory(client, "t1", "p1", "Acme")).rejects.toThrow("empty advisory");
    expect(writes).toEqual([]);
  });
});

describe("isAiAccountError", () => {
  it.each([
    [401, "invalid x-api-key"],
    [402, "payment required"],
    [403, "permission denied"],
    [400, "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing."],
  ])("is true for a %i '%s'", (status, message) => {
    expect(isAiAccountError(apiError(status, message))).toBe(true);
  });

  it("is false for errors that can clear up or belong to one request", () => {
    expect(isAiAccountError(apiError(529, "Overloaded"))).toBe(false);
    expect(isAiAccountError(apiError(429, "rate limited"))).toBe(false);
    expect(isAiAccountError(apiError(400, "prompt is too long"))).toBe(false);
    expect(isAiAccountError({ message: "billing table missing" })).toBe(false);
    expect(isAiAccountError(null)).toBe(false);
  });
});

describe("runForEachPosition", () => {
  const positions = [{ id: "p1" }, { id: "p2" }, { id: "p3" }, { id: "p4" }];

  it("carries on after a failure and reports all of them in one Sentry event", async () => {
    const dbError = { code: "57014", message: "statement timeout" };
    const work = vi.fn(async ({ id }: { id: string }) => {
      if (id === "p1") throw dbError;
      if (id !== "p2") throw apiError(529, "Overloaded");
    });

    expect(await runForEachPosition("daily-tasks", "t1", positions, work)).toEqual({
      failed: 3,
      not_attempted: 0,
      error: "statement timeout; Overloaded",
    });
    expect(work).toHaveBeenCalledTimes(4);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledWith(dbError, {
      extra: expect.objectContaining({ context: "daily-tasks", tenantId: "t1", failedPositionIds: ["p1", "p3", "p4"] }),
    });
  });

  it("stops at the first refused-account error instead of failing for everyone", async () => {
    const work = vi.fn(async ({ id }: { id: string }) => {
      if (id === "p2") throw apiError(401, "invalid x-api-key");
    });
    expect(await runForEachPosition("daily-tasks", "t1", positions, work)).toMatchObject({ failed: 1, not_attempted: 2 });
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("returns null and reports nothing when everyone succeeded", async () => {
    expect(await runForEachPosition("daily-tasks", "t1", positions, async () => {})).toBeNull();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});

describe.each([
  { name: "daily-tasks", run: runDailyTasks, reply: taskListReply, counts: (n: number) => ({ users_processed: n, total_tasks: n }) },
  { name: "weekly-advisory", run: runWeeklyAdvisory, reply: advisoryReply, counts: (n: number) => ({ advisories_generated: n }) },
])("$name cron route", ({ run, reply, counts }) => {
  const call = async (tables: Record<string, Row[]>, errors: Record<string, unknown> = {}) => {
    adminClient.current = fakeSupabase(tables, errors).client;
    const response = await run({} as NextRequest);
    return { status: response.status, body: await response.json() };
  };

  beforeEach(() => {
    createMessageMock.mockResolvedValue(reply);
  });

  it("answers 200 when everyone was handled", async () => {
    expect(await call(tenantTables())).toEqual({
      status: 200,
      body: { ok: true, results: [{ tenant_id: "t1", ...counts(3) }] },
    });
  });

  it("handles the people after a failed one, counts only successes and answers 500", async () => {
    createMessageMock.mockRejectedValueOnce(apiError(529, "Overloaded"));
    expect(await call(tenantTables())).toEqual({
      status: 500,
      body: {
        ok: false,
        results: [{ tenant_id: "t1", ...counts(2), failed: 1, not_attempted: 0, error: "Overloaded" }],
      },
    });
  });

  it("answers 500 and reports it when the tenants or positions can't be read", async () => {
    expect(await call(tenantTables(), { "tenants.select": { message: "down" } })).toMatchObject({ status: 500, body: { ok: false } });
    expect(await call(tenantTables(), { "org_positions.select": { message: "down" } })).toMatchObject({
      status: 500,
      body: { ok: false, results: [{ ...counts(0), error: "down" }] },
    });
    expect(captureExceptionMock).toHaveBeenCalledTimes(2);
  });

  it("makes no AI call for a suspended tenant or a deactivated user", async () => {
    const tables = tenantTables();
    tables.users[1].status = "deactivated";
    expect((await call(tables)).body.results).toEqual([{ tenant_id: "t1", ...counts(2) }]);
    expect(createMessageMock).toHaveBeenCalledTimes(2);

    tables.tenants[0].license_status = "suspended";
    expect((await call(tables)).body).toEqual({ ok: true, results: [] });
    expect(createMessageMock).toHaveBeenCalledTimes(2);
  });

  it("makes no AI call for a position nobody is linked to", async () => {
    const tables = tenantTables();
    tables.org_positions[2].user_id = null;
    expect((await call(tables)).body.results).toEqual([{ tenant_id: "t1", ...counts(2) }]);
    expect(createMessageMock).toHaveBeenCalledTimes(2);
  });
});

it("a second weekly run in the same week counts nothing as generated and still succeeds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 0, 7, 12));
  const tables = tenantTables();
  tables.weekly_advisories = ["1", "2", "3"].map((n) => ({ ...TENANT, id: `a${n}`, position_id: `p${n}`, week_start: "2026-01-05" }));
  adminClient.current = fakeSupabase(tables).client;

  const response = await runWeeklyAdvisory({} as NextRequest);
  expect(response.status).toBe(200);
  expect((await response.json()).results).toEqual([{ tenant_id: "t1", advisories_generated: 0 }]);
  expect(createMessageMock).not.toHaveBeenCalled();
});
