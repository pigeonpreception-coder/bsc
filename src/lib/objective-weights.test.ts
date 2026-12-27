import { describe, expect, it } from "vitest";
import { groupByObjective, withObjectiveWeights } from "./objective-weights";

const row = (perspective: string, strategic_objective: string, objective_weight: number | null, sort_order = 0) => ({
  perspective,
  strategic_objective,
  objective_weight,
  sort_order,
});
const weights = (rows: ReturnType<typeof row>[]) =>
  groupByObjective(rows).map((o) => [o.rows[0].strategic_objective, o.weight, o.rows.length]);

describe("groupByObjective", () => {
  it("takes a repeated weight once", () => {
    expect(weights([row("Financial", "A", 60, 0), row("Financial", "A", 60, 1), row("Financial", "B", 40, 2)])).toEqual([
      ["A", 60, 2],
      ["B", 40, 1],
    ]);
  });

  it("goes by the first row in the table's order, the one that shows the weight", () => {
    expect(weights([row("Financial", "A", 20, 5), row("Financial", "A", 70, 1), row("Financial", "A", null, 0)])).toEqual([
      ["A", 70, 3],
    ]);
  });

  it("adds up a weight that was divided over the KPIs, in that perspective only", () => {
    expect(
      weights([
        row("Financial", "A", 30, 0),
        row("Financial", "A", 30, 1),
        row("Financial", "B", 40, 2),
        row("Customer", "C", 50, 3),
        row("Customer", "C", 50, 4),
        row("Customer", "D", 50, 5),
      ]),
    ).toEqual([
      ["A", 60, 2],
      ["B", 40, 1],
      ["C", 50, 2],
      ["D", 50, 1],
    ]);
  });

  it("allows for rounding in a divided weight", () => {
    expect(weights([row("Financial", "A", 33.3, 0), row("Financial", "A", 33.3, 1), row("Financial", "B", 33.3, 2)])).toEqual([
      ["A", 66.6, 2],
      ["B", 33.3, 1],
    ]);
  });

  it("does not mix up objectives with the same text in two perspectives", () => {
    expect(weights([row("Financial", "A", 100, 0), row("Customer", "A", 100, 1)])).toHaveLength(2);
  });
});

describe("withObjectiveWeights", () => {
  it("gives every KPI row its objective's weight and keeps the order", () => {
    const rows = [row("Financial", "B", 40, 2), row("Financial", "A", 30, 0), row("Financial", "A", 30, 1)];
    expect(withObjectiveWeights(rows).map((r) => [r.strategic_objective, r.objective_weight])).toEqual([
      ["B", 40],
      ["A", 60],
      ["A", 60],
    ]);
    expect(rows[1].objective_weight).toBe(30);
  });

  it("is settled after one pass", () => {
    const once = withObjectiveWeights([row("Financial", "A", 30, 0), row("Financial", "A", 30, 1), row("Financial", "B", 40, 2)]);
    expect(withObjectiveWeights(once)).toEqual(once);
  });
});
