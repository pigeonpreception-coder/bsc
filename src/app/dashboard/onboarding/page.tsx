import { redirect } from "next/navigation";
import Link from "next/link";
import { getCurrentUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import OrgWizard from "./OrgWizard";
import ResetSetupForm from "./ResetSetupForm";
import {
  saveOrgHierarchy,
  generateCascadedBSCs,
  loadExistingHierarchy,
  loadResetCounts,
  loadSetupRun,
} from "./actions";

// The cascade generation below makes one or two AI calls per position, so a
// large org takes several requests. The time limits in actions.ts (when a
// request stops starting new work, when a claim counts as abandoned) are
// chosen to fit this value.
export const maxDuration = 300;

export default async function OnboardingPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "company_admin") redirect("/dashboard");

  const supabase = await createClient();

  // Check if there's an active plan. There can be more than one.
  const { data: plan, error: planError } = await supabase
    .from("strategic_plans")
    .select("id")
    .eq("tenant_id", user.tenant_id!)
    .eq("status", "active")
    .limit(1)
    .maybeSingle();
  if (planError) throw planError;

  if (!plan) {
    return (
      <div className="mx-auto max-w-2xl space-y-4 text-center">
        <h1 className="text-xl font-semibold text-navy">Organisational Setup</h1>
        <p className="text-sm text-gray-500">
          You need an approved Strategic Plan before setting up the organisational hierarchy.
          Please complete the questionnaire and approve the plan first.
        </p>
      </div>
    );
  }

  const { data: tenant, error: tenantError } = await supabase
    .from("tenants")
    .select("company_name, onboarding_completed")
    .eq("id", user.tenant_id!)
    .single();
  if (tenantError) throw tenantError;

  const { count: positionScorecardCount } = await supabase
    .from("position_scorecards")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", user.tenant_id!);

  // onboarding_completed only ever gets set once cascade generation fully
  // succeeded for every position — a reliable "is this actually done"
  // signal, rather than just "does at least one scorecard exist somewhere."
  if (tenant.onboarding_completed) {
    const resetCounts = await loadResetCounts();
    return (
      <div className="mx-auto max-w-2xl space-y-12">
        <div className="space-y-4 text-center">
          <h1 className="text-xl font-semibold text-navy">Organisational Setup — Complete ✓</h1>
          <p className="text-sm text-gray-500">
            Your organisational hierarchy has been set up and {positionScorecardCount ?? 0} cascaded Balanced
            Scorecards have been generated. View them from the Scorecards page.
          </p>
          <div className="flex justify-center gap-3">
            <Link
              href="/dashboard/scorecards"
              className="rounded-md bg-navy px-4 py-2 text-sm font-semibold text-white hover:bg-navy-light"
            >
              View Scorecards
            </Link>
          </div>
        </div>
        <ResetSetupForm companyName={tenant.company_name} counts={resetCounts} />
      </div>
    );
  }

  // Not complete — show the wizard, hydrated with whatever hierarchy was
  // already saved (e.g. from a previous run that failed partway through
  // generation), so reopening this page never silently reverts to the
  // tiny default template and overwrites a real org chart.
  const [existingHierarchy, { progress: unfinishedRun }] = await Promise.all([loadExistingHierarchy(), loadSetupRun()]);

  return (
    <OrgWizard
      saveAction={saveOrgHierarchy}
      generateAction={generateCascadedBSCs}
      loadRunAction={loadSetupRun}
      existingPositions={existingHierarchy}
      unfinishedRun={existingHierarchy ? unfinishedRun : null}
    />
  );
}
