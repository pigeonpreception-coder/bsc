"use server";

import { revalidatePath } from "next/cache";
import { getCurrentUser } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { computePeriodEnd } from "@/lib/plan-period";
import { isPathOwnedByTenant } from "@/lib/document-extract";
import { UserError } from "@/lib/user-error";
import type { CascadingEntry } from "./CascadingList";
import type { StatusRowEntry } from "./StatusRowList";
import type { SupportingDocument } from "./SupportingDocumentsList";

export type BusinessProfileDraft = {
  vision: string;
  mission: string;
  values: CascadingEntry[];
  overallStrategicGoal: string;
  strategicPriorities: CascadingEntry[];
  industry: string;
  industryOther: string;
  sector: string;
  sectorOther: string;
  businessDescription: string;
  businessBackground: string;
  businessDirection: string;
  companyProfileUrl: string | null;
  companyProfileFileName: string | null;
  strategicPlanDocumentUrl: string | null;
  strategicPlanDocumentFileName: string | null;
  supportingDocuments: SupportingDocument[];
  websiteUrl: string;
  // Section 2
  financialYearStart: string;
  planDurationYears: number | null;
  visionAchievementDate: string;
  keyCustomers: StatusRowEntry[];
  keyStakeholders: StatusRowEntry[];
  keyProductsServices: StatusRowEntry[];
  additionalInfo: string;
};


// Every one of these fields is interpolated verbatim into every AI
// generation prompt for this plan (buildCompanyContextBlock) — with no
// cap, an oversized submission doesn't just cost more to store, it makes
// every subsequent generation call more expensive too. The ai_generation
// rate limiter (§18) throttles call frequency, not cost per call; this is
// the size-side complement to that. 100KB is generous for legitimate
// business-profile text and well under Next's own 1MB Server Action body
// limit.
const MAX_BUSINESS_PROFILE_PAYLOAD_BYTES = 100_000;

const PLAN_STARTED_ELSEWHERE_MESSAGE =
  "Not saved: your company's strategic plan was already started in another tab or on another device. Copy any text you want to keep, then reload the page to continue with that plan.";

function toIsoTime(value: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new Error("Invalid saved-at time.");
  return new Date(time).toISOString();
}

/**
 * basedOn holds the saved-at times the form's answers may be based on: the one
 * it was loaded with or its last save returned, and those of its own saves
 * that were never answered (see draft-saver.ts). A save based on anything
 * older than the stored plan is refused, never merged. savedAt is the time
 * this save is stored under.
 */
export async function saveBusinessProfileDraft(
  planId: string | null,
  data: BusinessProfileDraft,
  basedOn: (string | null)[],
  savedAt: string,
): Promise<{ planId: string; lastSavedAt: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id) {
    throw new UserError("Not authorized");
  }

  if (JSON.stringify(data).length > MAX_BUSINESS_PROFILE_PAYLOAD_BYTES) {
    throw new UserError("This submission is too large. Shorten the text fields and try again.");
  }

  // These are client-supplied storage paths, not something re-derived from
  // an upload record — a real upload can only land under the caller's own
  // tenant folder (Storage RLS), but nothing stops the client from sending
  // a different path in this payload. Reject anything that isn't actually
  // theirs before it's saved: buildUploadedDocumentContext() later reads
  // these paths with the RLS-bypassing admin client, so an unvalidated
  // foreign path here would leak another tenant's document content into
  // this tenant's AI-generated plan.
  const documentPaths = [
    data.companyProfileUrl,
    data.strategicPlanDocumentUrl,
    ...data.supportingDocuments.map((d) => d.url),
  ].filter((url): url is string => Boolean(url));
  if (documentPaths.some((path) => !isPathOwnedByTenant(path, user.tenant_id!))) {
    throw new Error("Invalid document reference.");
  }

  // strategic_plans is service-role-write-only (see
  // 0036_lock_down_strategic_plans_and_scorecard_design.sql) — the
  // company_admin check above is what makes this safe.
  const supabase = createAdminClient();

  const payload = {
    vision: data.vision,
    mission: data.mission,
    values: data.values,
    overall_strategic_goal: data.overallStrategicGoal,
    strategic_priorities: data.strategicPriorities,
    industry: data.industry,
    industry_other: data.industryOther || null,
    sector: data.sector,
    sector_other: data.sectorOther || null,
    business_description: data.businessDescription,
    business_background: data.businessBackground,
    business_direction: data.businessDirection,
    company_profile_url: data.companyProfileUrl,
    strategic_plan_document_url: data.strategicPlanDocumentUrl,
    supporting_documents: data.supportingDocuments,
    website_url: data.websiteUrl || null,
    financial_year_start: data.financialYearStart || null,
    strategic_period_years: data.planDurationYears,
    period_start: data.financialYearStart || null,
    period_end: data.planDurationYears
      ? computePeriodEnd(data.financialYearStart, data.planDurationYears)
      : null,
    vision_achievement_date: data.visionAchievementDate || null,
    key_customers: data.keyCustomers,
    key_stakeholders: data.keyStakeholders,
    key_products_services: data.keyProductsServices,
    additional_info: data.additionalInfo || null,
    last_saved_at: toIsoTime(savedAt),
  };
  const knownTimes = basedOn.filter((time): time is string => time !== null);

  if (!planId && knownTimes.length > 0) {
    // This form's first save may have created the plan without the form
    // hearing back. Then it is that plan, not someone else's.
    const { data: own, error } = await supabase
      .from("strategic_plans")
      .select("id")
      .eq("tenant_id", user.tenant_id)
      .in("last_saved_at", knownTimes)
      .limit(1);
    if (error) throw error;
    planId = own[0]?.id ?? null;
  }

  if (planId) {
    // Both conditions are part of the update itself, so nothing can approve
    // or change the plan between a check and the write.
    const updateDraft = () =>
      supabase
        .from("strategic_plans")
        .update(payload)
        .eq("id", planId)
        .eq("tenant_id", user.tenant_id)
        .eq("status", "draft");
    let updated: { id: string }[] = [];
    if (knownTimes.length > 0) {
      const { data, error } = await updateDraft().in("last_saved_at", knownTimes).select("id");
      if (error) throw error;
      updated = data;
    }
    if (updated.length === 0 && basedOn.includes(null)) {
      const { data, error } = await updateDraft().is("last_saved_at", null).select("id");
      if (error) throw error;
      updated = data;
    }

    if (updated.length === 0) {
      const { data: current, error: currentError } = await supabase
        .from("strategic_plans")
        .select("status")
        .eq("id", planId)
        .eq("tenant_id", user.tenant_id)
        .maybeSingle();
      if (currentError) throw currentError;
      throw new UserError(
        current?.status === "draft"
          ? "Not saved: these answers were changed in another tab or on another device after you opened this page. Copy any text you want to keep, then reload the page."
          : "Not saved: this strategic plan is no longer a draft, so these answers can't be changed. Please reload the page.",
      );
    }

    revalidatePath("/dashboard/questionnaire");
    return { planId, lastSavedAt: payload.last_saved_at };
  }

  // This form loaded before the company had a plan. If there is one now, its
  // answers must not be replaced by this form's, which never saw them.
  const { data: existingPlans, error: existingError } = await supabase
    .from("strategic_plans")
    .select("id")
    .eq("tenant_id", user.tenant_id)
    .limit(1);
  if (existingError) throw existingError;
  if (existingPlans.length > 0) throw new UserError(PLAN_STARTED_ELSEWHERE_MESSAGE);

  const { data: tenant, error: tenantError } = await supabase
    .from("tenants")
    .select("company_name")
    .eq("id", user.tenant_id)
    .single();
  if (tenantError) throw tenantError;

  const { data: plan, error } = await supabase
    .from("strategic_plans")
    .insert({
      tenant_id: user.tenant_id,
      company_name: tenant.company_name,
      status: "draft",
      ...payload,
    })
    .select("id")
    .single();
  // Unique violation (migration 0048): another tab started it just now
  if (error?.code === "23505") throw new UserError(PLAN_STARTED_ELSEWHERE_MESSAGE);
  if (error) throw error;

  revalidatePath("/dashboard/questionnaire");
  return { planId: plan.id as string, lastSavedAt: payload.last_saved_at };
}
