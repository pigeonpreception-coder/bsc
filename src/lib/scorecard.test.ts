import { describe, it, expect } from "vitest";
import {
  computeAutoStatus,
  computeProgressPercent,
  parseNumeric,
  perspectiveSortIndex,
  perspectiveBucket,
} from "./scorecard";

describe("parseNumeric", () => {
  it.each<[entry: string, expected: number | null]>([
    // Digit groups
    ["1,500,000", 1_500_000],
    ["850 000", 850_000],
    ["1 000 000", 1_000_000],
    ["1 200 000", 1_200_000],
    ["1\u00a0200\u202f000", 1_200_000],
    ["2026 100", 2026],
    ["100 2026", 100],
    ["1 000,50", 1000.5],
    ["4,5", 4.5],
    ["1,20,000", 120_000],
    ["12,50,000.75", 1_250_000.75],
    ["1,2000", 12_000],
    ["1,000,50", 1000.5],
    // Scales
    ["950k", 950_000],
    ["950 k", 950_000],
    ["5m", 5_000_000],
    ["5 mn", 5_000_000],
    ["800 million", 800_000_000],
    ["1.2 billion", 1_200_000_000],
    ["3bn", 3_000_000_000],
    ["2b", 2_000_000_000],
    ["50 thousand", 50_000],
    // Not scales
    ["5 m", 5],
    ["5 metres", 5],
    ["5 kg", 5],
    ["5km", 5],
    ["30 min", 30],
    ["5ms", 5],
    ["50m2", 50],
    ["3 by Dec", 3],
    // Currency
    ["RWF 5,000,000", 5_000_000],
    ["RWF 5m", 5_000_000],
    ["RWF 5 m", 5_000_000],
    ["RWF 1.2 billion", 1_200_000_000],
    ["RWF 800 million", 800_000_000],
    ["$3.5m", 3_500_000],
    ["US$ 3.5 m", 3_500_000],
    ["5 M RWF", 5_000_000],
    // Negatives
    ["-0.4", -0.4],
    ["\u22120.4%", -0.4],
    ["-$1,200", -1200],
    ["RWF -5m", -5_000_000],
    ["(1,200)", -1200],
    ["(2,000,000)", -2_000_000],
    ["RWF (1.2m)", -1_200_000],
    ["(5%)", -5],
    ["(95% by 2026)", 95],
    ["Target - 5 reports", 5],
    // First number, whatever follows
    ["95%", 95],
    ["95% by Dec 2026", 95],
    ["3 reports within 5 days", 3],
    ["1,250 units", 1250],
    ["1,000 units per 12 months", 1000],
    ["10-15 days", 10],
    ["At least 95%", 95],
    ["n/a", null],
    ["", null],
  ])("reads %j as %j", (entry, expected) => {
    const parsed = parseNumeric(entry);
    if (expected === null) expect(parsed).toBeNull();
    else expect(parsed).toBeCloseTo(expected, 6);
  });

  it.each<[entry: string, unit: string, expected: number]>([
    // A scale in the unit applies to numbers that do not carry their own
    ["1.2", "RWF billion", 1_200_000_000],
    ["800 million", "RWF billion", 800_000_000],
    ["6", "$m", 6_000_000],
    // "m" as minutes, months or metres
    ["30m", "Minutes", 30],
    ["6m", "Months", 6],
    ["6", "m", 6],
    ["5m", "Units", 5_000_000],
    ["5 m", "RWF", 5_000_000],
  ])("reads %j in %j as %j", (entry, unit, expected) => {
    expect(parseNumeric(entry, unit)).toBeCloseTo(expected, 6);
  });
});

describe("computeProgressPercent", () => {
  it("returns null when actual is unparseable", () => {
    expect(computeProgressPercent(null, "100")).toBeNull();
    expect(computeProgressPercent("", "100")).toBeNull();
    expect(computeProgressPercent("n/a", "100")).toBeNull();
  });

  it("returns null when target is unparseable", () => {
    expect(computeProgressPercent("50", null)).toBeNull();
  });

  it("computes a standard higher-is-better ratio", () => {
    expect(computeProgressPercent("50", "100")).toBe(50);
    expect(computeProgressPercent("120", "100")).toBe(120);
  });

  it("returns null for a zero target on a higher-is-better KPI (undefined ratio)", () => {
    expect(computeProgressPercent("10", "0")).toBeNull();
  });

  it("inverts the ratio for lower-is-better KPIs", () => {
    // Actual 5 against a target of 10 (fewer is better) => 200% (2x better than target)
    expect(computeProgressPercent("5", "10", true)).toBe(200);
    // Actual 20 against a target of 10 => 50% (worse than target)
    expect(computeProgressPercent("20", "10", true)).toBe(50);
  });

  it("treats a zero actual as a fully-met lower-is-better KPI, not a divide-by-zero", () => {
    expect(computeProgressPercent("0", "5", true)).toBe(100);
  });

  it("treats a negative actual as fully met on a lower-is-better KPI", () => {
    expect(computeProgressPercent("-0.4", "5", true)).toBe(100);
    expect(computeProgressPercent("-2", "0", true)).toBe(100);
  });

  it("parses numbers embedded in units/commas", () => {
    expect(computeProgressPercent("1,250 units", "1,000 units")).toBe(125);
  });

  it.each<[actual: string, target: string, unit: string | undefined, pct: number, status: string]>([
    ["950k", "5m", undefined, 19, "off_track"],
    ["800 million", "1.2 billion", undefined, 66.6667, "off_track"],
    ["850 000", "1 000 000", undefined, 85, "at_risk"],
    ["1 200 000", "1,500,000", undefined, 80, "at_risk"],
    ["RWF 5m", "RWF 5,000,000", undefined, 100, "on_track"],
    ["(2,000,000)", "2,000,000", undefined, -100, "off_track"],
    ["800 million", "1.2", "RWF billion", 66.6667, "off_track"],
  ])("compares %j with a target of %j (unit %j)", (actual, target, unit, pct, status) => {
    expect(computeProgressPercent(actual, target, false, unit)).toBeCloseTo(pct, 3);
    expect(computeAutoStatus(actual, target, false, unit)).toBe(status);
  });
});

describe("computeProgressPercent — an actual and a target in different notations", () => {
  it.each<[actual: string, target: string, unit: string, expected: number]>([
    // One written out in full, the other in the unit's millions
    ["650,000,000", "800", "RWF million", 81.25],
    ["650", "800,000,000", "RWF million", 81.25],
    ["650,000,000", "800 million", "RWF million", 81.25],
    ["650,000,000", "0.8", "RWF billion", 81.25],
    ["-650,000,000", "800", "RWF million", -81.25],
    // Large figures that are in the unit's millions
    ["1,200,000", "1,500,000", "RWF million", 80],
    ["900,000", "1,200,000", "RWF million", 75],
    ["1,200,000", "1.5 trillion", "RWF million", 80],
    // Shorthand next to a "million" that only the other entry spells out
    ["650", "RWF 800 million", "RWF", 81.25],
    ["RWF 650 million", "800", "RWF", 81.25],
    ["650", "RWF 800 million", "", 81.25],
    // Real small figures stay small
    ["950", "1 million", "Customers", 0.095],
    ["950", "RWF 1 million", "RWF", 0.095],
    ["650,000", "RWF 800 million", "RWF", 0.08125],
    ["0", "RWF 800 million", "RWF", 0],
  ])("%j against %j in %j is %d%%", (actual, target, unit, expected) => {
    expect(computeProgressPercent(actual, target, false, unit)).toBeCloseTo(expected, 6);
  });
});

describe("computeAutoStatus", () => {
  it("is not_yet_measured when unparseable", () => {
    expect(computeAutoStatus(null, "100")).toBe("not_yet_measured");
  });

  it("is on_track at or above 95%", () => {
    expect(computeAutoStatus("95", "100")).toBe("on_track");
    expect(computeAutoStatus("100", "100")).toBe("on_track");
  });

  it("is at_risk between 80% and 94%", () => {
    expect(computeAutoStatus("80", "100")).toBe("at_risk");
    expect(computeAutoStatus("94", "100")).toBe("at_risk");
  });

  it("is off_track below 80%", () => {
    expect(computeAutoStatus("79", "100")).toBe("off_track");
    expect(computeAutoStatus("0", "100")).toBe("off_track");
  });

  it("respects lowerIsBetter when classifying status", () => {
    // Actual 2 against target 10, lower is better => 500% => on_track
    expect(computeAutoStatus("2", "10", true)).toBe("on_track");
    // Actual 15 against target 10, lower is better => 66.7% => off_track
    expect(computeAutoStatus("15", "10", true)).toBe("off_track");
  });
});

describe("perspectiveSortIndex / perspectiveBucket", () => {
  it("orders canonical GES perspectives Financial -> Customer -> Process -> Capacity", () => {
    expect(perspectiveSortIndex("Financial")).toBe(0);
    expect(perspectiveSortIndex("Customer & Stakeholder")).toBe(1);
    expect(perspectiveSortIndex("Internal Processes")).toBe(2);
    expect(perspectiveSortIndex("Organisational Capacity")).toBe(3);
  });

  it("accepts the classic aliases in the same bucket order", () => {
    expect(perspectiveSortIndex("Customer")).toBe(1);
    expect(perspectiveSortIndex("Internal Process")).toBe(2);
    expect(perspectiveSortIndex("Learning & Growth")).toBe(3);
  });

  it("is case/whitespace insensitive", () => {
    expect(perspectiveSortIndex("  financial  ")).toBe(0);
  });

  it("sorts unknown perspectives to the end", () => {
    expect(perspectiveSortIndex("Something Else")).toBe(99);
  });

  it("buckets classic and GES perspective labels to the same fixed DB column", () => {
    expect(perspectiveBucket("Financial")).toBe("financial");
    expect(perspectiveBucket("Customer & Stakeholder")).toBe("customer");
    expect(perspectiveBucket("Customer")).toBe("customer");
    expect(perspectiveBucket("Internal Processes")).toBe("internal_process");
    expect(perspectiveBucket("Learning & Growth")).toBe("learning_growth");
  });

  it("returns null for an unrecognized perspective", () => {
    expect(perspectiveBucket("Something Else")).toBeNull();
  });
});
