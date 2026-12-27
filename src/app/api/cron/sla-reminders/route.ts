import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { errorMessage } from "@/lib/tasks";
import { isValidCronRequest } from "@/lib/cron-auth";
import { mapWithConcurrency } from "@/lib/concurrency";
import { loadApprovalPositions, loadScorecardPositions, resolveApprovalChainFromPositions } from "@/lib/approval-hierarchy";
import { createNotification } from "@/lib/notifications";
import { daysSince, classifyReviewAge } from "@/lib/sla";

// POST /api/cron/sla-reminders
// A scorecard sitting in pending_manager_review/pending_final_review with no
// decision gets a reminder to its resolved approver after REVIEW_REMINDER_DAYS,
// then an escalation to every company_admin after REVIEW_ESCALATION_DAYS.
// Runs daily — an item past the escalation threshold gets re-escalated on
// every subsequent run rather than only once, a deliberate simplification
// (no "already escalated" dedup table) matching this cron's low expected
// volume: most scorecards never get stuck, so this only ever fires for the
// exception case, not routine load.
// Called by external cron daily.

const TENANT_CONCURRENCY = 5;
const NOTIFICATION_CONCURRENCY = 5;

export async function POST(request: NextRequest) {
  if (!isValidCronRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createAdminClient();
  const { data: tenants, error: tenantsError } = await supabase
    .from("tenants")
    .select("id")
    .eq("onboarding_completed", true)
    .eq("license_status", "active");
  if (tenantsError) {
    Sentry.captureException(tenantsError, { extra: { context: "sla-reminders tenant list" } });
    return NextResponse.json({ ok: false, error: "Could not load tenants" }, { status: 500 });
  }

  const results = await mapWithConcurrency(tenants, TENANT_CONCURRENCY, async (tenant) => {
    try {
      const [{ data: scorecards, error: scorecardsError }, positions] = await Promise.all([
        supabase
          .from("scorecards")
          .select("id, name, owner_user_id, workflow_status, agreed_at, first_approved_at")
          .eq("tenant_id", tenant.id)
          .in("workflow_status", ["pending_manager_review", "pending_final_review"]),
        loadApprovalPositions(supabase, tenant.id),
      ]);
      if (scorecardsError) throw scorecardsError;
      const positionOf = await loadScorecardPositions(supabase, tenant.id, scorecards.map((s) => s.id));

      let reminders = 0;
      let escalations = 0;

      for (const scorecard of scorecards) {
        if (!scorecard.owner_user_id) continue;

        const waitingSince =
          scorecard.workflow_status === "pending_manager_review" ? scorecard.agreed_at : scorecard.first_approved_at;
        if (!waitingSince) continue;

        const status = classifyReviewAge(daysSince(waitingSince));
        if (status === "ok") continue;

        if (status === "reminder") {
          const chain = resolveApprovalChainFromPositions(positions, scorecard.owner_user_id, positionOf.get(scorecard.id));
          const approverId = scorecard.workflow_status === "pending_manager_review" ? chain.firstApproverId : chain.finalApproverId;
          // Nobody holds the approver's position (any more): like an inactive
          // approver, left to the escalation below
          if (!approverId) continue;

          const { data: approver } = await supabase.from("users").select("email, status").eq("id", approverId).maybeSingle();
          // Nobody to remind: the escalation below reaches the admins once it is overdue
          if (approver && approver.status !== "active") continue;

          await createNotification(supabase, {
            tenantId: tenant.id,
            userId: approverId,
            type: "bsc_review_reminder",
            message: `"${scorecard.name}" has been waiting on your review for a few days — please take a look.`,
            link: "/dashboard/approvals",
            email: approver?.email ? { to: approver.email, subject: "A BSC is waiting on your review" } : null,
          });
          reminders++;
        } else {
          const { data: admins } = await supabase
            .from("users")
            .select("id, email")
            .eq("tenant_id", tenant.id)
            .eq("role", "company_admin")
            .eq("status", "active");
          if (!admins || admins.length === 0) continue;

          await mapWithConcurrency(admins, NOTIFICATION_CONCURRENCY, (admin) =>
            createNotification(supabase, {
              tenantId: tenant.id,
              userId: admin.id,
              type: "bsc_review_overdue_escalation",
              message: `"${scorecard.name}" has been awaiting review for over a week with no decision.`,
              link: `/dashboard/scorecards/${scorecard.id}`,
              email: admin.email ? { to: admin.email, subject: "A BSC review is overdue" } : null,
            }),
          );
          escalations++;
        }
      }

      return { tenant_id: tenant.id, reminders, escalations };
    } catch (err) {
      Sentry.captureException(err, { extra: { context: "sla-reminders", tenantId: tenant.id } });
      return { tenant_id: tenant.id, reminders: 0, escalations: 0, error: errorMessage(err) };
    }
  });

  // Not a 200 when any tenant failed, so the run shows as failed in Vercel.
  const ok = results.every((r) => !("error" in r));
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 500 });
}

// Vercel Cron always invokes via GET.
export { POST as GET };
