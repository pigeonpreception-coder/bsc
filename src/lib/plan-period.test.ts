import { describe, it, expect } from "vitest";
import { computePeriodEnd, isMonthInPlanPeriod, planCalendarYears } from "./plan-period";

describe("computePeriodEnd", () => {
  it("computes a period end one day before the anniversary, N years out", () => {
    expect(computePeriodEnd("2026-01-01", 3)).toBe("2028-12-31");
  });

  it("handles a leap-day start correctly across a non-leap target year", () => {
    // 2024-02-29, day-1=28 lands within February in the non-leap target
    // year (2025), so there's no month rollover: 2025-02-28.
    expect(computePeriodEnd("2024-02-29", 1)).toBe("2025-02-28");
  });

  it("returns null when financialYearStart is empty", () => {
    expect(computePeriodEnd("", 3)).toBeNull();
  });

  it("returns null when years is 0 or null-ish", () => {
    expect(computePeriodEnd("2026-01-01", 0)).toBeNull();
  });

  it("returns null for an unparseable date string", () => {
    expect(computePeriodEnd("not-a-date", 3)).toBeNull();
  });

  it("is stable across a year boundary (Dec start)", () => {
    expect(computePeriodEnd("2026-12-15", 1)).toBe("2027-12-14");
  });
});

describe("planCalendarYears", () => {
  it("includes the year a plan starting in July ends in", () => {
    expect(planCalendarYears("2026-07-01", 5)).toEqual([2026, 2027, 2028, 2029, 2030, 2031]);
    expect(planCalendarYears("2026-07-01", 1)).toEqual([2026, 2027]);
  });

  it("offers only the plan's own years when it starts on 1 January", () => {
    expect(planCalendarYears("2026-01-01", 3)).toEqual([2026, 2027, 2028]);
  });

  it("is empty until the start date and the length are known", () => {
    expect(planCalendarYears("", 3)).toEqual([]);
    expect(planCalendarYears("2026-07-01", 0)).toEqual([]);
  });

  it("stays short while a year is still being typed into the date field", () => {
    expect(planCalendarYears("0002-07-01", 5).length).toBeLessThanOrEqual(6);
  });
});

describe("isMonthInPlanPeriod", () => {
  it("accepts the first and last month of the plan and nothing outside them", () => {
    expect(isMonthInPlanPeriod("2026-06", "2026-07-01", 1)).toBe(false);
    expect(isMonthInPlanPeriod("2026-07", "2026-07-01", 1)).toBe(true);
    expect(isMonthInPlanPeriod("2027-06", "2026-07-01", 1)).toBe(true);
    expect(isMonthInPlanPeriod("2027-07", "2026-07-01", 1)).toBe(false);
  });

  it("accepts the month a plan starting mid-month ends in", () => {
    expect(isMonthInPlanPeriod("2027-01", "2026-01-15", 1)).toBe(true);
    expect(isMonthInPlanPeriod("2027-02", "2026-01-15", 1)).toBe(false);
  });

  it("rejects any month until the start date and the length are known", () => {
    expect(isMonthInPlanPeriod("2026-07", "", 1)).toBe(false);
    expect(isMonthInPlanPeriod("2026-07", "2026-07-01", 0)).toBe(false);
  });
});
