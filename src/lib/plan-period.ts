// Extracted out of questionnaire/actions.ts (a "use server" file, whose
// exports must all be async Server Actions — a sync helper can't live
// there and still be unit-testable) so this pure date-math has real
// coverage; see computePeriodEnd.test.ts.
export function computePeriodEnd(financialYearStart: string, years: number): string | null {
  if (!financialYearStart || !years) return null;
  const start = new Date(financialYearStart + "T00:00:00Z");
  if (Number.isNaN(start.getTime())) return null;
  const end = new Date(Date.UTC(start.getUTCFullYear() + years, start.getUTCMonth(), start.getUTCDate() - 1));
  return end.toISOString().slice(0, 10);
}

/** Every calendar year the plan touches: one more than its length, unless it starts on 1 January. */
export function planCalendarYears(financialYearStart: string, years: number): number[] {
  const periodEnd = computePeriodEnd(financialYearStart, years);
  if (!periodEnd) return [];
  const startYear = Number(financialYearStart.slice(0, 4));
  const endYear = Number(periodEnd.slice(0, 4));
  return Array.from({ length: years + 1 }, (_, i) => startYear + i).filter((year) => year <= endYear);
}

/** yearMonth is "YYYY-MM". The months the plan starts and ends in both count. */
export function isMonthInPlanPeriod(yearMonth: string, financialYearStart: string, years: number): boolean {
  const periodEnd = computePeriodEnd(financialYearStart, years);
  return !!periodEnd && yearMonth >= financialYearStart.slice(0, 7) && yearMonth <= periodEnd.slice(0, 7);
}
