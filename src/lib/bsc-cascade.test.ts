import { describe, it, expect } from "vitest";
import { assignPositionIds, planCascade, waitsForParent } from "./bsc-cascade";

const position = (id: string, position_type: string, reports_to_id: string | null) => ({
  id,
  position_type,
  reports_to_id,
});
const link = (position_id: string, scorecard_scope: string) => ({ position_id, scorecard_scope });

const ORG = [
  position("board", "board", null),
  position("ceo", "executive", "board"),
  position("coo", "executive", "ceo"),
  position("sales", "non_executive", "coo"),
  position("admin", "non_executive", "ceo"),
  position("pricing", "section_supervisor", "sales"),
  position("sam", "individual_staff", "pricing"),
];

const missingByPosition = (plan: ReturnType<typeof planCascade>) =>
  Object.fromEntries(plan.levels.flat().map((step) => [step.position.id, step.missing]));

describe("planCascade", () => {
  it("asks for one scorecard per staff member and two for every other position below the board", () => {
    const plan = planCascade(ORG, []);
    expect(missingByPosition(plan)).toEqual({
      ceo: ["office_department", "individual"],
      coo: ["office_department", "individual"],
      admin: ["office_department", "individual"],
      sales: ["office_department", "individual"],
      pricing: ["office_department", "individual"],
      sam: ["individual"],
    });
    expect(plan).toMatchObject({ total: 6, completed: 0 });
  });

  it("orders positions so that every parent's level comes before its children's", () => {
    expect(planCascade(ORG, []).levels.map((level) => level.map((step) => step.position.id))).toEqual([
      ["ceo"],
      ["coo", "admin"],
      ["sales"],
      ["pricing"],
      ["sam"],
    ]);
  });

  it("keeps a position unfinished when only its office scorecard was saved", () => {
    const plan = planCascade(ORG, [
      link("ceo", "office_department"),
      link("ceo", "individual"),
      link("coo", "office_department"),
    ]);
    expect(missingByPosition(plan).ceo).toEqual([]);
    expect(missingByPosition(plan).coo).toEqual(["individual"]);
    expect(plan.completed).toBe(1);
  });

  it("reports everything complete once every required scope exists", () => {
    const links = ["ceo", "coo", "admin", "sales", "pricing"].flatMap((id) => [
      link(id, "office_department"),
      link(id, "individual"),
    ]);
    const plan = planCascade(ORG, [...links, link("sam", "individual")]);
    expect(plan.completed).toBe(plan.total);
    expect(plan.levels.flat().every((step) => step.missing.length === 0)).toBe(true);
  });

  it("has nothing to do for a board on its own", () => {
    expect(planCascade([position("board", "board", null)], [])).toEqual({ levels: [], total: 0, completed: 0 });
  });
});

describe("waitsForParent", () => {
  const find = (id: string) => ORG.find((p) => p.id === id)!;

  it("holds a position back until the office above it has its scorecard", () => {
    expect(waitsForParent(find("sales"), ORG, new Set())).toBe(true);
    expect(waitsForParent(find("sales"), ORG, new Set([find("sales").reports_to_id!]))).toBe(false);
  });

  it("never holds back a position right below the board, which has no office scorecard", () => {
    expect(waitsForParent(find("ceo"), ORG, new Set())).toBe(false);
  });
});

describe("assignPositionIds", () => {
  type Tree = { tempId: string; children: Tree[] };
  const node = (tempId: string, ...children: Tree[]): Tree => ({ tempId, children });
  const counter = () => {
    let next = 1;
    return () => `new-${next++}`;
  };

  it("keeps the id of positions that already exist and creates ids for the rest", () => {
    const ids = assignPositionIds(node("pos-1", node("temp_4"), node("pos-2")), new Set(["pos-1", "pos-2"]), counter());
    expect(Object.fromEntries(ids)).toEqual({ "pos-1": "pos-1", temp_4: "new-1", "pos-2": "pos-2" });
  });

  it("never keeps an id that isn't one of the tenant's own positions", () => {
    const ids = assignPositionIds(node("pos-1", node("other-tenant-position")), new Set(["pos-1"]), counter());
    expect(ids.get("other-tenant-position")).toBe("new-1");
  });

  it("matches on a second save once the client has adopted the returned ids", () => {
    const first = assignPositionIds(node("temp_1", node("temp_2")), new Set(), counter());
    const saved = new Set(first.values());
    const second = assignPositionIds(node(first.get("temp_1")!, node(first.get("temp_2")!)), saved, counter());
    expect(new Set(second.values())).toEqual(saved);
  });

  it("rejects a tree that lists the same position twice", () => {
    expect(() => assignPositionIds(node("pos-1", node("pos-1")), new Set(["pos-1"]), counter())).toThrow("twice");
  });
});
