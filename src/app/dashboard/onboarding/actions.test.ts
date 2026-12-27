import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserError } from "@/lib/user-error";
import { FakeDatabase, type Row } from "@/test/fake-supabase";

const mocks = vi.hoisted(() => ({
  user: null as { id: string; role: string; tenant_id: string } | null,
  client: (() => null) as () => unknown,
  /** Stands in for the AI: gets the prompt, returns the KPI rows. */
  ai: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: async () => mocks.user }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mocks.client() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mocks.client() }));
vi.mock("@/lib/rate-limit", () => ({
  checkAiGenerationRateLimit: async () => ({ allowed: true }),
  recordAiGenerationAttempt: async () => {},
}));
vi.mock("@/lib/plan-document-generation", () => ({ buildCompanyContextBlock: async () => "company context" }));
vi.mock("@/lib/bsc-generation", () => ({
  generateRows: async (prompt: string) => mocks.ai(prompt),
  rowsToInsert: (rows: Row[], scorecard_id: string, tenant_id: string) =>
    rows.map((row, sort_order) => ({ ...row, scorecard_id, tenant_id, sort_order })),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const { saveOrgHierarchy, generateCascadedBSCs, loadExistingHierarchy, loadResetCounts, loadSetupRun, resetOrgSetup } =
  await import("./actions");

type Node = {
  tempId: string;
  positionType: string;
  officeDepartmentName: string;
  sectionName?: string;
  jobTitle: string;
  firstName: string;
  surname: string;
  customFields: { label: string; value: string }[];
  children: Node[];
};

function node(tempId: string, positionType: string, name: string, children: Node[] = []): Node {
  return {
    tempId,
    positionType,
    officeDepartmentName: name,
    sectionName: positionType === "section_supervisor" ? name : undefined,
    jobTitle: `Job ${name}`,
    firstName: "F",
    surname: name,
    customFields: [],
    children,
  };
}

// Board > CEO > (Admin, COO > Sales > Pricing > Sam)
const orgChart = () =>
  node("temp_1", "board", "Board", [
    node("temp_2", "executive", "CEO", [
      node("temp_3", "non_executive", "Admin"),
      node("temp_4", "executive", "COO", [
        node("temp_5", "non_executive", "Sales", [
          node("temp_6", "section_supervisor", "Pricing", [node("temp_7", "individual_staff", "Sam")]),
        ]),
      ]),
    ]),
  ]);

const withIds = (n: Node, ids: Record<string, string>): Node => ({
  ...n,
  tempId: ids[n.tempId] ?? n.tempId,
  children: n.children.map((child) => withIds(child, ids)),
});

/** KPI rows that name the scorecard they were generated for, so a child's prompt shows which parent it got. */
function rowsFor(prompt: string): Row[] {
  const name =
    prompt.match(/for the "([^"]+)"/)?.[1] ?? prompt.match(/Scorecard for F ([^,]+),/)?.[1] ?? "Corporate";
  return [{ perspective: "Financial", strategic_objective: `objective of ${name}`, kpi: "k", target: "1", unit: "%" }];
}

let db: FakeDatabase;
const save = (tree: Node) => saveOrgHierarchy(JSON.stringify(tree));
const tenant = () => db.rows("tenants").find((t) => t.id === "t1")!;
const position = (name: string) => db.rows("org_positions").find((p) => p.surname === name && p.tenant_id === "t1")!;
const corporate = () => db.rows("scorecards").filter((s) => s.scorecard_type === "corporate");
const scorecard = (name: string, scope: "office_department" | "individual") => {
  const link = db
    .rows("position_scorecards")
    .find((l) => l.position_id === position(name).id && l.scorecard_scope === scope);
  return db.rows("scorecards").find((s) => s.id === link?.scorecard_id);
};
const scorecardIds = () => db.rows("scorecards").map((s) => s.id);
const failFor = (text: string) => (prompt: string) => {
  if (prompt.includes(text)) throw new Error("overloaded");
  return rowsFor(prompt);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-04T08:00:00Z") });
  db = new FakeDatabase(
    [
      { table: "org_positions", column: "reports_to_id", parent: "org_positions", onDelete: "set null" },
      { table: "position_scorecards", column: "position_id", parent: "org_positions", onDelete: "cascade" },
      { table: "position_scorecards", column: "scorecard_id", parent: "scorecards", onDelete: "cascade" },
      { table: "scorecard_rows", column: "scorecard_id", parent: "scorecards", onDelete: "cascade" },
      { table: "scorecards", column: "parent_scorecard_id", parent: "scorecards", onDelete: "restrict" },
    ],
    {
      org_positions: { user_id: null },
      scorecards: { owner_user_id: null, workflow_status: "owner_editing", parent_scorecard_id: null },
    },
    () => vi.setSystemTime(Date.now() + 1),
  );
  mocks.client = () => db.client();
  mocks.user = { id: "admin", role: "company_admin", tenant_id: "t1" };
  mocks.ai.mockReset().mockImplementation(rowsFor);

  const setup = { onboarding_completed: false, setup_run_started_at: null, org_chart_saved_at: null };
  db.tables.tenants = [
    { id: "t1", company_name: "Acme ", ...setup },
    { id: "t2", company_name: "Other", ...setup },
  ];
  db.tables.users = [
    { id: "thandi", tenant_id: "t1", role: "staff", status: "active" },
    { id: "vic", tenant_id: "t1", role: "viewer", status: "active" },
  ];
  db.tables.strategic_plans = [
    { id: "plan", tenant_id: "t1", status: "active", company_name: "Acme", created_at: "2027-01-01T00:00:00Z" },
  ];
  db.tables.strategic_objectives = [{ plan_id: "plan", perspective: "Financial", objective_text: "Grow" }];
});

afterEach(() => {
  // Every path, failed ones included, has to give the setup lock back.
  expect(tenant().setup_run_started_at).toBeNull();
  vi.useRealTimers();
});

describe("first setup", () => {
  it("generates every scorecard, each from the one above it, and closes setup", async () => {
    await save(orgChart());
    expect(await generateCascadedBSCs("start")).toEqual({ done: true, completed: 6, total: 6, failures: [] });

    // Corporate, two for each of the five offices, one for Sam.
    expect(db.rows("scorecards")).toHaveLength(12);
    expect(tenant().onboarding_completed).toBe(true);
    expect(scorecard("Sam", "individual")!.parent_scorecard_id).toBe(scorecard("Pricing", "office_department")!.id);
    const samPrompt = mocks.ai.mock.calls.map(([p]) => p).find((p) => p.includes("Individual Staff"));
    expect(samPrompt).toContain("objective of Pricing");
  });

  it("changes nothing from a tab left open after setup was completed", async () => {
    await save(orgChart());
    await generateCascadedBSCs("start");
    const before = structuredClone(db.tables);

    await expect(save(orgChart())).rejects.toThrow("already complete");
    await expect(generateCascadedBSCs("start")).rejects.toThrow("already complete");
    await expect(generateCascadedBSCs("resume")).rejects.toThrow("already complete");
    expect(db.tables).toEqual(before);
  });

  it("lets only one of two overlapping runs through, and takes over an abandoned one", async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    tenant().setup_run_started_at = ago(1);
    await expect(save(orgChart())).rejects.toThrow("already being saved");
    expect(db.rows("org_positions")).toHaveLength(0);

    tenant().setup_run_started_at = ago(7);
    await save(orgChart());
    const runs = await Promise.allSettled([generateCascadedBSCs("start"), generateCascadedBSCs("start")]);
    expect(runs.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(corporate()).toHaveLength(1);
  });

  it("refuses anyone but a company admin", async () => {
    mocks.user = { id: "u", role: "staff", tenant_id: "t1" };
    for (const call of [
      () => save(orgChart()),
      () => generateCascadedBSCs("start"),
      () => resetOrgSetup("Acme"),
      () => loadSetupRun(),
    ]) {
      await expect(call()).rejects.toThrow("Not authorized");
    }
  });
});

describe("continuing an interrupted run", () => {
  it("leaves everything below a failed office for later, then derives it from that office", async () => {
    await save(orgChart());
    mocks.ai.mockImplementation(failFor('for the "COO"'));
    expect(await generateCascadedBSCs("start")).toEqual({
      done: false,
      completed: 2,
      total: 6,
      failures: [{ positionName: "COO", error: "The scorecard could not be generated." }],
    });
    expect(scorecard("Sales", "office_department")).toBeUndefined();
    const finished = scorecardIds();

    mocks.ai.mockImplementation(rowsFor);
    expect(await generateCascadedBSCs("resume")).toMatchObject({ done: true, completed: 6 });
    expect(scorecardIds()).toEqual(expect.arrayContaining(finished));
    expect(scorecard("Sales", "office_department")!.parent_scorecard_id).toBe(scorecard("COO", "office_department")!.id);
    expect(corporate()).toHaveLength(1);
  });

  it("redoes only the individual scorecard when the office one was already saved", async () => {
    await save(orgChart());
    mocks.ai.mockImplementation(failFor("Individual Balanced Scorecard for F CEO"));
    await generateCascadedBSCs("start");

    mocks.ai.mockReset().mockImplementation(rowsFor);
    expect(await generateCascadedBSCs("resume")).toMatchObject({ done: true });
    expect(mocks.ai).toHaveBeenCalledTimes(1);
    expect(mocks.ai.mock.calls[0][0]).toContain("objective of CEO");
  });

  it("tells a reloaded page where the run stands, so that it can be continued", async () => {
    expect(await loadSetupRun()).toEqual({ scorecards: 0, progress: null });
    await save(orgChart());
    expect(await loadSetupRun()).toEqual({ scorecards: 0, progress: null });

    mocks.ai.mockImplementation(failFor('for the "COO"'));
    await generateCascadedBSCs("start");
    expect(await loadSetupRun()).toEqual({
      scorecards: 5,
      progress: { done: false, completed: 2, total: 6, failures: [] },
    });
  });

  it("does not continue a run once the org chart has been saved again", async () => {
    const ids = await save(orgChart());
    mocks.ai.mockImplementation(failFor('for the "COO"'));
    await generateCascadedBSCs("start");

    await save(withIds(orgChart(), ids));
    expect(await loadSetupRun()).toEqual({ scorecards: 5, progress: null });
    await expect(generateCascadedBSCs("resume")).rejects.toThrow("no unfinished generation");
  });

  it("stops in time in a large organisation and finishes over several requests", async () => {
    await save(orgChart());
    mocks.ai.mockImplementation((prompt: string) => {
      vi.setSystemTime(Date.now() + 45_000);
      return rowsFor(prompt);
    });
    let result = await generateCascadedBSCs("start");
    expect(result).toMatchObject({ done: false, failures: [] });
    for (let i = 0; i < 6 && !result.done; i++) result = await generateCascadedBSCs("resume");

    expect(result.done).toBe(true);
    expect(db.rows("scorecards")).toHaveLength(12);
    expect(scorecard("Sales", "office_department")!.parent_scorecard_id).toBe(scorecard("COO", "office_department")!.id);
  });

  it("removes a scorecard that was saved without its link, and keeps database wording to itself", async () => {
    await save(orgChart());
    let failed = false;
    db.fail = (table, operation, payload) => {
      if (failed || table !== "position_scorecards" || operation !== "insert") return null;
      if ((payload as Row).scorecard_scope !== "individual") return null;
      failed = true;
      return { message: "secret database detail" };
    };
    const { failures } = await generateCascadedBSCs("start");
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(failures)).not.toContain("secret");

    expect((await generateCascadedBSCs("resume")).done).toBe(true);
    expect(db.rows("scorecards")).toHaveLength(12);
  });
});

describe("starting over", () => {
  it("keeps the existing scorecards when the first AI call fails", async () => {
    const ids = await save(orgChart());
    mocks.ai.mockImplementation(failFor('for the "Sales"'));
    await generateCascadedBSCs("start");
    const before = scorecardIds();

    await save(withIds(orgChart(), ids));
    mocks.ai.mockImplementation(() => {
      throw new UserError("The AI service is busy.");
    });
    await expect(generateCascadedBSCs("start")).rejects.toThrow("busy");
    expect(scorecardIds()).toEqual(before);
  });

  it("replaces every scorecard, leaves one corporate, and records how many were deleted", async () => {
    const ids = await save(orgChart());
    mocks.ai.mockImplementation(failFor('for the "Sales"'));
    await generateCascadedBSCs("start");
    const replaced = scorecardIds();

    mocks.ai.mockImplementation(rowsFor);
    await save(withIds(orgChart(), ids));
    expect((await generateCascadedBSCs("start")).done).toBe(true);
    expect(scorecardIds().filter((id) => replaced.includes(id))).toEqual([]);
    expect(corporate()).toHaveLength(1);
    expect(db.rows("audit_log")).toContainEqual(
      expect.objectContaining({
        action: "regenerate_scorecards",
        user_id: "admin",
        old_value: { scorecards: replaced.length, locked: 0, in_review: 0 },
      }),
    );
  });
});

describe("saving the org chart again", () => {
  it("keeps the people linked to positions, and makes them owners, viewers excepted", async () => {
    const ids = await save(orgChart());
    position("Sales").user_id = "thandi";
    position("Admin").user_id = "vic";

    const edited = withIds(orgChart(), ids);
    const [ceo] = edited.children;
    const sales = ceo.children[1].children[0];
    sales.jobTitle = "Changed";
    sales.children = [];
    ceo.children.push(node("temp_99", "non_executive", "New"));
    await save(edited);

    expect(position("Sales")).toMatchObject({ id: ids.temp_5, user_id: "thandi", job_title: "Changed" });
    expect(position("Pricing")).toBeUndefined();
    expect(position("New").reports_to_id).toBe(ids.temp_2);

    await generateCascadedBSCs("start");
    expect(scorecard("Sales", "individual")!.owner_user_id).toBe("thandi");
    expect(scorecard("Admin", "individual")!.owner_user_id).toBeNull();
  });

  it("never touches another tenant's position, even when its id is submitted", async () => {
    const foreign = { id: "foreign", tenant_id: "t2", surname: "Victim", user_id: null, reports_to_id: null };
    db.rows("org_positions").push({ ...foreign });
    const tree = orgChart();
    tree.children[0].tempId = "foreign";

    const ids = await save(tree);
    expect(ids.foreign).not.toBe("foreign");
    expect(db.rows("org_positions").find((p) => p.id === "foreign")).toEqual(foreign);
  });

  it("reports a failed read instead of offering the starter template", async () => {
    expect(await loadExistingHierarchy()).toBeNull();
    db.fail = (table) => (table === "org_positions" ? new Error("read failed") : null);
    await expect(loadExistingHierarchy()).rejects.toThrow("read failed");
  });
});

describe("resetOrgSetup", () => {
  it("needs the company name, deletes the scorecards, and keeps the org chart and its people", async () => {
    const ids = await save(orgChart());
    await generateCascadedBSCs("start");
    position("Sales").user_id = "thandi";
    db.rows("scorecards")[1].workflow_status = "locked";
    db.rows("scorecards")[2].workflow_status = "pending_final_review";

    await expect(resetOrgSetup("acme")).rejects.toThrow("doesn't match");
    expect(await loadResetCounts()).toEqual({ total: 12, locked: 1, inReview: 1 });

    await resetOrgSetup("Acme");
    expect(db.rows("scorecards")).toHaveLength(0);
    expect(tenant().onboarding_completed).toBe(false);
    expect(position("Sales")).toMatchObject({ id: ids.temp_5, user_id: "thandi" });
    expect((await loadExistingHierarchy())!.tempId).toBe(ids.temp_1);
    expect(db.rows("audit_log")).toContainEqual(
      expect.objectContaining({ action: "reset_org_setup", old_value: { scorecards: 12, locked: 1, in_review: 1 } }),
    );
  });
});
