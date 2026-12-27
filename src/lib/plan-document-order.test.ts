import { describe, it, expect } from "vitest";
import { compareSections } from "./plan-document-order";

const row = (section_number: string, sort_order = 0) => ({ section_number, sort_order });
const numbers = (rows: { section_number: string }[]) => rows.map((r) => r.section_number);

describe("compareSections", () => {
  it("puts sections generated in separate steps, each numbered from 0, in reading order", () => {
    const rows = [
      row("1", 0), row("5", 0), row("6", 0),
      row("1.1", 1), row("5.1", 1), row("6.1", 1),
      row("2", 2), row("5.2", 2), row("7", 2),
    ];
    expect(numbers(rows.sort(compareSections))).toEqual(["1", "1.1", "2", "5", "5.1", "5.2", "6", "6.1", "7"]);
  });

  it("compares each part as a number, and a section before its own subsections", () => {
    const rows = [row("3.10"), row("10"), row("3.2.1"), row("3.2"), row("3")];
    expect(numbers(rows.sort(compareSections))).toEqual(["3", "3.2", "3.2.1", "3.10", "10"]);
  });

  it("breaks a tie between two sections with the same number by sort_order", () => {
    const rows = [row("3.1.4", 9), row("3.1.4", 8)];
    expect(rows.sort(compareSections).map((r) => r.sort_order)).toEqual([8, 9]);
  });

  it("puts rows without a numeric section number last, in sort_order", () => {
    const rows = [row("Annex B", 7), row("2", 5), row("3.1.a", 2), row("", 4), row("1", 6)];
    expect(numbers(rows.sort(compareSections))).toEqual(["1", "2", "3.1.a", "", "Annex B"]);
  });
});
