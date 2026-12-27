import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { errorMessage, generateDailyTasks, loadInactiveUserIds, runForEachPosition } from "@/lib/tasks";
import { isValidCronRequest } from "@/lib/cron-auth";
import { mapWithConcurrency } from "@/lib/concurrency";

// POST /api/cron/daily-tasks
// Generates AI daily tasks for all users across all tenants
// Called by external cron at 6:00 AM

// Conservative and shared across the cron routes rather than tuned per
// route — there's no production load to measure yet to justify a more
// precise number. Positions within a tenant still process sequentially
// (each is an AI call), so this bounds total concurrent AI calls to
// roughly this number, not (this number × positions per tenant).
const TENANT_CONCURRENCY = 5;

// Positions run one after another, each with an AI call.
export const maxDuration = 300;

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
    Sentry.captureException(tenantsError, { extra: { context: "daily-tasks tenant list" } });
    return NextResponse.json({ ok: false, error: "Could not load tenants" }, { status: 500 });
  }

  const results = await mapWithConcurrency(tenants, TENANT_CONCURRENCY, async (tenant) => {
    let usersProcessed = 0;
    let totalTasks = 0;
    try {
      // Get all non-board positions that are explicitly linked to a user
      const { data: positions, error: positionsError } = await supabase
        .from("org_positions")
        .select("id, user_id")
        .eq("tenant_id", tenant.id)
        .neq("position_type", "board")
        .not("user_id", "is", null);
      if (positionsError) throw positionsError;

      // A deactivated user keeps their position, but can't sign in to see a task
      const inactiveUserIds = await loadInactiveUserIds(supabase, tenant.id);
      const active = positions.filter((pos) => !inactiveUserIds.has(pos.user_id));

      const failures = await runForEachPosition("daily-tasks", tenant.id, active, async (pos) => {
        const tasksGenerated = await generateDailyTasks(supabase, pos.user_id as string, tenant.id, pos.id);
        totalTasks += tasksGenerated;
        usersProcessed++;
      });

      return { tenant_id: tenant.id, users_processed: usersProcessed, total_tasks: totalTasks, ...failures };
    } catch (err) {
      Sentry.captureException(err, { extra: { context: "daily-tasks", tenantId: tenant.id } });
      return { tenant_id: tenant.id, users_processed: usersProcessed, total_tasks: totalTasks, error: errorMessage(err) };
    }
  });

  // Not a 200 when anything failed, so the run shows as failed in Vercel.
  const ok = results.every((r) => !("error" in r));
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 500 });
}

// Vercel Cron always invokes via GET.
export { POST as GET };
