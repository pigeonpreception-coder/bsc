import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { projectScore, trendDirection, computeLinearTrend, type TrendPoint } from "@/lib/benchmarking";
import { fetchAll } from "@/lib/fetch-all";

const TREND_WINDOW_DAYS = 30;
const PROJECTION_DAYS = 30;

const TREND_ICON: Record<string, string> = { up: "↑", down: "↓", flat: "→" };
const TREND_COLOR: Record<string, string> = { up: "text-green-600", down: "text-red-600", flat: "text-gray-400" };

// numeric columns; null means nothing has been measured yet, which is not 0%
const toScore = (value: number | string | null) => (value === null ? null : Number(value));
const showScore = (score: number | null, digits: number) => (score === null ? "—" : `${score.toFixed(digits)}%`);

export default async function BenchmarkingPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "company_admin" || !user.tenant_id) redirect("/dashboard");

  const supabase = await createClient();
  const tenantId = user.tenant_id;

  const windowStart = new Date();
  windowStart.setDate(windowStart.getDate() - TREND_WINDOW_DAYS);

  const [scores, positions, history] = await Promise.all([
    fetchAll((from, to) =>
      supabase
        .from("performance_scores")
        .select("position_id, composite_performance_score, financial_score, customer_score, internal_process_score, learning_growth_score")
        .eq("tenant_id", tenantId)
        .order("id")
        .range(from, to),
    ),
    fetchAll((from, to) =>
      supabase
        .from("org_positions")
        .select("id, office_department_name, section_name, job_title, position_type")
        .eq("tenant_id", tenantId)
        .neq("position_type", "board")
        .order("id")
        .range(from, to),
    ),
    fetchAll((from, to) =>
      supabase
        .from("performance_history")
        .select("position_id, snapshot_date, composite_performance_score")
        .eq("tenant_id", tenantId)
        .gte("snapshot_date", windowStart.toISOString().split("T")[0])
        .order("snapshot_date", { ascending: true })
        .order("id")
        .range(from, to),
    ),
  ]);

  const historyByPosition = new Map<string, TrendPoint[]>();
  for (const h of history) {
    if (h.composite_performance_score === null) continue;
    const list = historyByPosition.get(h.position_id) ?? [];
    list.push({ date: h.snapshot_date, value: Number(h.composite_performance_score) });
    historyByPosition.set(h.position_id, list);
  }

  const positionById = new Map(positions.map((p) => [p.id, p]));

  const rows = scores
    .filter((s) => s.position_id && positionById.has(s.position_id))
    .map((s) => {
      const position = positionById.get(s.position_id!)!;
      const points = historyByPosition.get(s.position_id!) ?? [];
      const trend = computeLinearTrend(points);
      return {
        positionId: s.position_id!,
        label: position.section_name || position.office_department_name,
        jobTitle: position.job_title,
        composite: toScore(s.composite_performance_score),
        financial: toScore(s.financial_score),
        customer: toScore(s.customer_score),
        internalProcess: toScore(s.internal_process_score),
        learningGrowth: toScore(s.learning_growth_score),
        direction: trend ? trendDirection(trend.slope) : "flat",
        projected: points.length >= 2 ? projectScore(points, PROJECTION_DAYS) : null,
      };
    })
    .sort((a, b) => (b.composite ?? -1) - (a.composite ?? -1));

  const measured = rows.map((r) => r.composite).filter((c): c is number => c !== null);
  const tenantAverage = measured.length > 0 ? measured.reduce((sum, c) => sum + c, 0) / measured.length : null;

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-navy">Benchmarking</h1>
        <p className="mt-1 text-sm text-gray-500">
          How every department and position compares on composite performance score, and where the last {TREND_WINDOW_DAYS} days of
          history point next.
        </p>
      </div>

      <div className="rounded-lg border border-gray-200 bg-white p-6">
        <p className="text-sm text-gray-700">
          Organisation average: <span className="font-semibold text-navy">{showScore(tenantAverage, 1)}</span>
        </p>
        {measured.length < rows.length && (
          <p className="mt-1 text-xs text-gray-400">
            {rows.length - measured.length} of {rows.length} positions have no results yet. They show a dash and don&apos;t count in the
            average.
          </p>
        )}
      </div>

      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full min-w-[720px] text-xs">
          <thead className="bg-gray-50 text-left uppercase text-gray-500">
            <tr>
              <th className="px-3 py-2">#</th>
              <th className="px-3 py-2">Position</th>
              <th className="px-3 py-2">Department</th>
              <th className="px-3 py-2">Composite</th>
              <th className="px-3 py-2">vs. average</th>
              <th className="px-3 py-2">Financial</th>
              <th className="px-3 py-2">Customer</th>
              <th className="px-3 py-2">Internal</th>
              <th className="px-3 py-2">Capacity</th>
              <th className="px-3 py-2">Trend</th>
              <th className="px-3 py-2">Projected (+{PROJECTION_DAYS}d)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((r, i) => {
              const delta = r.composite === null || tenantAverage === null ? null : r.composite - tenantAverage;
              return (
                <tr key={r.positionId}>
                  <td className="px-3 py-2 text-gray-400">{r.composite === null ? "—" : i + 1}</td>
                  <td className="px-3 py-2 text-gray-800">{r.jobTitle}</td>
                  <td className="px-3 py-2 text-gray-600">{r.label}</td>
                  <td className="px-3 py-2 font-semibold text-navy">{showScore(r.composite, 1)}</td>
                  <td className={`px-3 py-2 ${delta === null ? "text-gray-400" : delta >= 0 ? "text-green-600" : "text-red-600"}`}>
                    {delta === null ? "—" : `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}`}
                  </td>
                  <td className="px-3 py-2 text-gray-600">{showScore(r.financial, 0)}</td>
                  <td className="px-3 py-2 text-gray-600">{showScore(r.customer, 0)}</td>
                  <td className="px-3 py-2 text-gray-600">{showScore(r.internalProcess, 0)}</td>
                  <td className="px-3 py-2 text-gray-600">{showScore(r.learningGrowth, 0)}</td>
                  <td className={`px-3 py-2 text-sm font-semibold ${TREND_COLOR[r.direction]}`}>{TREND_ICON[r.direction]}</td>
                  <td className="px-3 py-2 text-gray-600">{showScore(r.projected, 1)}</td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={11} className="px-3 py-6 text-center text-gray-400">
                  No scored positions yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-gray-400">
        Projections are a simple linear trend fitted to each position&apos;s last {TREND_WINDOW_DAYS} days of daily
        snapshots — a directional estimate, not a statistical forecast. Positions with fewer than 2 days of history
        show no projection.
      </p>
    </div>
  );
}
