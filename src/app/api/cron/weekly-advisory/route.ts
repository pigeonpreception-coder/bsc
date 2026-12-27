import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { errorMessage, generateWeeklyAdvisory, loadInactiveUserIds, runForEachPosition } from "@/lib/tasks";
import { isValidCronRequest } from "@/lib/cron-auth";
import { mapWithConcurrency } from "@/lib/concurrency";

// POST /api/cron/weekly-advisory
// Generates AI weekly performance advisory for managers and executives
// Called by external cron every Monday at 7:00 AM

// See daily-tasks/route.ts for why this is a shared, conservative constant.
// This route was the worst of the three: tenants × positions, fully serial,
// each iteration an AI call — the clearest case of the cron-scaling finding.
const TENANT_CONCURRENCY = 5;

// Positions run one after another, each with an AI call.
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  if (!isValidCronRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createAdminClient();

  const { data: tenants, error: tenantsError } = await supabase
    .from("tenants")
    .select("id, company_name")
    .eq("onboarding_completed", true)
    .eq("license_status", "active");
  if (tenantsError) {
    Sentry.captureException(tenantsError, { extra: { context: "weekly-advisory tenant list" } });
    return NextResponse.json({ ok: false, error: "Could not load tenants" }, { status: 500 });
  }

  const results = await mapWithConcurrency(tenants, TENANT_CONCURRENCY, async (tenant) => {
    let count = 0;
    try {
      // Get executives, dept managers, and section supervisors. Only the person
      // linked to the position can read its advisory.
      const { data: positions, error: positionsError } = await supabase
        .from("org_positions")
        .select("id, user_id")
        .eq("tenant_id", tenant.id)
        .in("position_type", ["executive", "non_executive", "section_supervisor"])
        .not("user_id", "is", null);
      if (positionsError) throw positionsError;

      const inactiveUserIds = await loadInactiveUserIds(supabase, tenant.id);
      const active = positions.filter((pos) => !inactiveUserIds.has(pos.user_id));

      const failures = await runForEachPosition("weekly-advisory", tenant.id, active, async (pos) => {
        const advisory = await generateWeeklyAdvisory(supabase, tenant.id, pos.id, tenant.company_name);
        if (advisory) count++;
      });

      return { tenant_id: tenant.id, advisories_generated: count, ...failures };
    } catch (err) {
      Sentry.captureException(err, { extra: { context: "weekly-advisory", tenantId: tenant.id } });
      return { tenant_id: tenant.id, advisories_generated: count, error: errorMessage(err) };
    }
  });

  // Not a 200 when anything failed, so the run shows as failed in Vercel.
  const ok = results.every((r) => !("error" in r));
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 500 });
}

// Vercel Cron always invokes via GET.
export { POST as GET };
