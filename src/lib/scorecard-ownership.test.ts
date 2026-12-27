import { beforeEach, describe, expect, it } from "vitest";
import { FakeDatabase } from "@/test/fake-supabase";
import { assignScorecardOwner, canOwnScorecards } from "./scorecard-ownership";

describe("canOwnScorecards", () => {
  it.each([
    ["staff", "active", true],
    ["manager", "active", true],
    ["company_admin", "active", true],
    ["viewer", "active", false],
    ["staff", "suspended", false],
    ["staff", "deactivated", false],
  ])("%s / %s -> %s", (role, status, expected) => {
    expect(canOwnScorecards({ role, status })).toBe(expected);
  });
});

describe("assignScorecardOwner", () => {
  let db: FakeDatabase;
  const assign = (userId: string) =>
    assignScorecardOwner(db.client(), { tenantId: "t1", positionId: "pos-1", userId, actorId: "admin" });
  const owners = () => Object.fromEntries(db.rows("scorecards").map((s) => [s.id, s.owner_user_id]));

  beforeEach(() => {
    db = new FakeDatabase([], {}, () => {});
    db.tables.users = [
      { id: "old", tenant_id: "t1", role: "staff", status: "active" },
      { id: "new", tenant_id: "t1", role: "staff", status: "active" },
      { id: "viewer", tenant_id: "t1", role: "viewer", status: "active" },
      { id: "suspended", tenant_id: "t1", role: "staff", status: "suspended" },
      { id: "outsider", tenant_id: "t2", role: "staff", status: "active" },
    ];
    const scorecard = (id: string, workflow_status: string, owner_user_id: string | null, tenant_id = "t1") => ({
      id,
      tenant_id,
      workflow_status,
      owner_user_id,
    });
    db.tables.scorecards = [
      scorecard("unowned", "owner_editing", null),
      scorecard("open", "owner_editing", "old"),
      scorecard("in-review", "pending_manager_review", "old"),
      scorecard("in-final-review", "pending_final_review", "old"),
      scorecard("approved", "locked", "old"),
      scorecard("of-another-position", "owner_editing", "old"),
      scorecard("of-another-company", "owner_editing", "old", "t2"),
    ];
    db.tables.position_scorecards = db.tables.scorecards.map((s) => ({
      id: `link-${s.id}`,
      tenant_id: "t1",
      scorecard_id: s.id,
      position_id: s.id === "of-another-position" ? "pos-2" : "pos-1",
    }));
  });

  it("fills in missing owners and moves what the previous holder had not submitted", async () => {
    await assign("new");
    expect(owners()).toEqual({
      unowned: "new",
      open: "new",
      "in-review": "old",
      "in-final-review": "old",
      approved: "old",
      "of-another-position": "old",
      "of-another-company": "old",
    });
  });

  it("logs each move, and only the moves", async () => {
    await assign("new");
    expect(db.rows("audit_log")).toEqual([
      expect.objectContaining({
        action: "transfer_scorecard_owner",
        user_id: "admin",
        tenant_id: "t1",
        resource_id: "open",
        old_value: { owner_user_id: "old" },
        new_value: { owner_user_id: "new", position_id: "pos-1" },
      }),
    ]);
  });

  it("changes nothing for the holder who already has them", async () => {
    await assign("old");
    expect(owners()).toMatchObject({ unowned: "old", open: "old" });
    expect(db.rows("audit_log")).toEqual([]);
  });

  it.each(["viewer", "suspended"])("leaves them to the company admin when the new holder is a %s", async (userId) => {
    await assign(userId);
    expect(owners()).toMatchObject({ unowned: null, open: null, "in-review": "old", approved: "old" });
  });

  it("does nothing for someone from another company", async () => {
    await assign("outsider");
    expect(owners()).toMatchObject({ unowned: null, open: "old" });
  });

  it.each(["users", "position_scorecards", "scorecards"])("throws when the %s query fails", async (table) => {
    db.fail = (t) => (t === table ? new Error(`${table} failed`) : null);
    await expect(assign("new")).rejects.toThrow(`${table} failed`);
  });
});
