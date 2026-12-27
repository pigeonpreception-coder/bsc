import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { calculatePerformanceScores, saveDailySnapshot, generatePerformanceAlerts } from "@/lib/performance";
import { errorMessage } from "@/lib/tasks";
import { isValidCronRequest } from "@/lib/cron-auth";
import { mapWithConcurrency } from "@/lib/concurrency";

// POST /api/cron/performance-recalc
// Recalculates all performance scores and saves daily snapshot
// Called by external cron or Supabase Edge Function at midnight

// See daily-tasks/route.ts for why this is a shared, conservative constant
// rather than a per-route-tuned one.
const TENANT_CONCURRENCY = 5;

export async function POST(request: NextRequest) {
  if (!isValidCronRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createAdminClient();

  // Get all active tenants with onboarding completed
  const { data: tenants, error: tenantsError } = await supabase
    .from("tenants")
    .select("id")
    .eq("onboarding_completed", true)
    .eq("license_status", "active");
  if (tenantsError) {
    Sentry.captureException(tenantsError, { extra: { context: "performance-recalc tenant list" } });
    return NextResponse.json({ ok: false, error: "Could not load tenants" }, { status: 500 });
  }

  const results = await mapWithConcurrency(tenants, TENANT_CONCURRENCY, async (tenant) => {
    try {
      const result = await calculatePerformanceScores(supabase, tenant.id);
      await saveDailySnapshot(supabase, tenant.id);
      await generatePerformanceAlerts(supabase, tenant.id);
      return { tenant_id: tenant.id, positions: result?.positionsProcessed ?? 0 };
    } catch (err) {
      Sentry.captureException(err, { extra: { context: "performance-recalc", tenantId: tenant.id } });
      return { tenant_id: tenant.id, error: errorMessage(err) };
    }
  });

  // Not a 200 when any tenant failed, so the run shows as failed in Vercel.
  const ok = results.every((r) => !("error" in r));
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 500 });
}

// Vercel Cron always invokes via GET.
export { POST as GET };
