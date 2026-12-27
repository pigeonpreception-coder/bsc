"use server";

import { randomUUID } from "crypto";
import * as Sentry from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { getCurrentUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  assignPositionIds,
  planCascade,
  waitsForParent,
  type CascadePosition,
  type CascadeResult,
  type ScorecardScope,
  type SetupRun,
} from "@/lib/bsc-cascade";
import { generateRows, rowsToInsert, type ScorecardRowInput } from "@/lib/bsc-generation";
import { mapWithConcurrency } from "@/lib/concurrency";
import { fetchAll } from "@/lib/fetch-all";
import { buildCompanyContextBlock } from "@/lib/plan-document-generation";
import { writeAuditLog } from "@/lib/audit-log";
import { checkAiGenerationRateLimit, recordAiGenerationAttempt } from "@/lib/rate-limit";
import { assignScorecardOwner } from "@/lib/scorecard-ownership";
import { isUserError, UserError } from "@/lib/user-error";

// ─── Types matching the client hierarchy ─────────────────────

type CustomField = { label: string; value: string };

type PositionType = "board" | "executive" | "non_executive" | "section_supervisor" | "individual_staff";

type PositionNode = {
  tempId: string;
  positionType: PositionType;
  officeDepartmentName: string;
  sectionName?: string;
  jobTitle: string;
  firstName: string;
  surname: string;
  customFields: CustomField[];
  children: PositionNode[];
  titleOptions?: string[];
};

// ─── Shared helpers ──────────────────────────────────────────

// Keeps the ids of an `in` filter well inside the URL length limit.
const DELETE_CHUNK_SIZE = 100;

async function deleteByIds(
  supabase: SupabaseClient,
  table: "org_positions" | "scorecards",
  tenantId: string,
  ids: string[],
) {
  for (let i = 0; i < ids.length; i += DELETE_CHUNK_SIZE) {
    const { error } = await supabase
      .from(table)
      .delete()
      .eq("tenant_id", tenantId)
      .in("id", ids.slice(i, i + DELETE_CHUNK_SIZE));
    if (error) throw error;
  }
}

// Longer than maxDuration (page.tsx), so a claim this old can only belong to
// a request the platform has already stopped.
const SETUP_RUN_STALE_MS = 6 * 60 * 1000;

/**
 * Reserves this tenant's setup for one request. The checks are part of the
 * update itself, so of two overlapping requests only one gets through, and a
 * wizard tab left open since before setup was completed gets nothing.
 */
async function claimSetupRun(supabase: SupabaseClient, tenantId: string, setupCompleted: boolean): Promise<string> {
  const claimedAt = new Date().toISOString();
  const staleBefore = new Date(Date.now() - SETUP_RUN_STALE_MS).toISOString();
  const claim = () =>
    supabase
      .from("tenants")
      .update({ setup_run_started_at: claimedAt })
      .eq("id", tenantId)
      .eq("onboarding_completed", setupCompleted);

  // Unclaimed first, then abandoned; each is a single atomic update.
  const { data: free, error: freeError } = await claim().is("setup_run_started_at", null).select("id");
  if (freeError) throw freeError;
  if (free && free.length > 0) return claimedAt;
  const { data: stale, error: staleError } = await claim().lt("setup_run_started_at", staleBefore).select("id");
  if (staleError) throw staleError;
  if (stale && stale.length > 0) return claimedAt;

  const { data: tenant } = await supabase.from("tenants").select("onboarding_completed").eq("id", tenantId).single();
  if (tenant && tenant.onboarding_completed !== setupCompleted) {
    throw new UserError(
      setupCompleted
        ? "Setup has already been reopened. Reload this page to continue."
        : "Setup is already complete, so nothing was changed. Reload this page to see your scorecards.",
    );
  }
  throw new UserError("Setup is already being saved or generated for your company. Wait a few minutes, then try again.");
}

async function releaseSetupRun(supabase: SupabaseClient, tenantId: string, claimedAt: string) {
  const { error } = await supabase
    .from("tenants")
    .update({ setup_run_started_at: null })
    .eq("id", tenantId)
    .eq("setup_run_started_at", claimedAt);
  // The run's own result matters more; an unreleased claim expires by itself.
  if (error) Sentry.captureException(error, { extra: { context: "releaseSetupRun", tenantId } });
}

/** Children reference their parent scorecard, so the corporate one has to go last. */
async function deleteAllScorecards(supabase: SupabaseClient, tenantId: string) {
  const { error: linksError } = await supabase.from("position_scorecards").delete().eq("tenant_id", tenantId);
  if (linksError) throw linksError;
  const { error: cascadedError } = await supabase
    .from("scorecards")
    .delete()
    .eq("tenant_id", tenantId)
    .neq("scorecard_type", "corporate");
  if (cascadedError) throw cascadedError;
  const { error: corporateError } = await supabase
    .from("scorecards")
    .delete()
    .eq("tenant_id", tenantId)
    .eq("scorecard_type", "corporate");
  if (corporateError) throw corporateError;
}

// ─── Save Hierarchy ──────────────────────────────────────────

// Bounds both the JSON.parse cost and the size of the bulk-insert this
// triggers (one org_positions row per node, then one to two AI calls per
// node in generateCascadedBSCs) — tighter than Next's own 1MB Server
// Action body default, since even within that, a company_admin could
// otherwise submit thousands of tiny position nodes in one save. 300KB is
// generous for any realistic org chart.
const MAX_HIERARCHY_JSON_BYTES = 300_000;

/** Returns the database id of every submitted node by its tempId, so the wizard can send those ids on its next save. */
export async function saveOrgHierarchy(hierarchyJson: string): Promise<Record<string, string>> {
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id)
    throw new UserError("Not authorized");

  if (hierarchyJson.length > MAX_HIERARCHY_JSON_BYTES) {
    throw new UserError("This organization structure is too large to save. Reduce the number of positions and try again.");
  }

  // org_positions drives the approval chain, so RLS makes it service-role-write-only.
  const supabase = createAdminClient();
  const hierarchy: PositionNode = JSON.parse(hierarchyJson);
  const tenantId = user.tenant_id;

  const claimedAt = await claimSetupRun(supabase, tenantId, false);
  let idByTempId: Map<string, string>;
  try {
    // Before the first change: a save that fails part-way has altered the
    // chart too, and existing scorecards no longer match it.
    const { error: savedAtError } = await supabase
      .from("tenants")
      .update({ org_chart_saved_at: new Date().toISOString() })
      .eq("id", tenantId);
    if (savedAtError) throw savedAtError;
    idByTempId = await saveHierarchyTree(supabase, tenantId, hierarchy);
  } finally {
    await releaseSetupRun(supabase, tenantId, claimedAt);
  }

  // onboarding_completed is set only once cascade generation actually
  // succeeds for every position (see generateCascadedBSCs below) — saving
  // the hierarchy tree is a necessary first step, not completion itself.

  await writeAuditLog(supabase, {
    tenant_id: tenantId,
    user_id: user.id,
    action: "save_org_hierarchy",
    resource_type: "tenant",
    resource_id: tenantId,
    old_value: null,
    // The tree itself isn't logged (would be a large, mostly-noise blob on
    // every re-save) — position count is enough to spot an unexpected wipe.
    new_value: { position_count: idByTempId.size },
  });

  revalidatePath("/dashboard/onboarding");
  revalidatePath("/dashboard");

  return Object.fromEntries(idByTempId);
}

// Positions are updated in place, never deleted and recreated: the person
// linked to a position, and its tasks and history, hang off the row's id.
async function saveHierarchyTree(
  supabase: SupabaseClient,
  tenantId: string,
  hierarchy: PositionNode,
): Promise<Map<string, string>> {
  const existingPositions = await fetchAll<{ id: string }>((from, to) =>
    supabase.from("org_positions").select("id").eq("tenant_id", tenantId).order("id").range(from, to),
  );
  const idByTempId = assignPositionIds(hierarchy, new Set(existingPositions.map((p) => p.id)), randomUUID);

  // sort_order follows the same pre-order traversal (parent, then each
  // child's whole subtree in listed order) this always used — assigned in
  // its own pass so it stays independent of how insertion is batched below.
  const sortOrderByTempId = new Map<string, number>();
  let sortCounter = 0;
  function assignSortOrder(node: PositionNode) {
    sortOrderByTempId.set(node.tempId, sortCounter++);
    for (const child of node.children) assignSortOrder(child);
  }
  assignSortOrder(hierarchy);

  function buildEntry(node: PositionNode, dbId: string, parentDbId: string | null): Record<string, unknown> {
    let bscLevel: string;
    if (node.positionType === "board") bscLevel = "corporate";
    else if (node.positionType === "executive") bscLevel = "executive";
    else if (node.positionType === "non_executive") bscLevel = "departmental";
    else if (node.positionType === "section_supervisor") bscLevel = "section";
    else bscLevel = "individual";

    // The labels are typed by the user: fromEntries keeps one like "__proto__"
    // as ordinary data, where an assignment would not.
    const customFieldsObj: Record<string, string> = Object.fromEntries(
      node.customFields.filter((cf) => cf.label.trim()).map((cf) => [cf.label, cf.value]),
    );

    const entry: Record<string, unknown> = {
      id: dbId,
      tenant_id: tenantId,
      position_type: node.positionType,
      office_department_name: node.positionType === "section_supervisor"
        ? (node.sectionName || node.officeDepartmentName)
        : node.officeDepartmentName,
      job_title: node.jobTitle,
      first_name: node.firstName || null,
      surname: node.surname || null,
      reports_to_id: parentDbId,
      custom_fields: customFieldsObj,
      bsc_level: bscLevel,
      sort_order: sortOrderByTempId.get(node.tempId)!,
      section_name: node.positionType === "section_supervisor" ? node.sectionName || null : null,
    };

    return entry;
  }

  // Level-by-level bulk upsert (BFS) instead of one row at a time: every
  // node in a level only needs its parent's id, which is already known
  // before that parent is even saved, so a whole level can go in a single
  // round trip. An N-position hierarchy used to be N sequential inserts,
  // felt as onboarding-wizard latency while the company_admin waits; it's
  // now depth(tree) round trips. user_id is left out on purpose: an upsert
  // only writes the columns it is given, so an existing link stays.
  let currentLevel: { node: PositionNode; parentDbId: string | null }[] = [{ node: hierarchy, parentDbId: null }];
  while (currentLevel.length > 0) {
    const entries = currentLevel.map(({ node, parentDbId }) =>
      buildEntry(node, idByTempId.get(node.tempId)!, parentDbId),
    );
    const { error } = await supabase.from("org_positions").upsert(entries, { onConflict: "id" });
    if (error) throw error;

    currentLevel = currentLevel.flatMap(({ node }) =>
      node.children.map((child) => ({ node: child, parentDbId: idByTempId.get(node.tempId)! })),
    );
  }

  // Last, so that a save that fails part-way never loses a position.
  const keptIds = new Set(idByTempId.values());
  await deleteByIds(
    supabase,
    "org_positions",
    tenantId,
    existingPositions.map((p) => p.id).filter((id) => !keptIds.has(id)),
  );

  return idByTempId;
}

// ─── Load Existing Hierarchy ─────────────────────────────────
// Reconstructs the tree shape OrgWizard expects from saved org_positions
// rows, so reopening the wizard (e.g. after a partially-failed generation)
// shows the real hierarchy instead of silently falling back to the tiny
// default template and overwriting it on the next save.

type LoadedPositionNode = {
  tempId: string;
  positionType: PositionType;
  officeDepartmentName: string;
  sectionName?: string;
  jobTitle: string;
  firstName: string;
  surname: string;
  customFields: CustomField[];
  children: LoadedPositionNode[];
};

type SavedPositionRow = Omit<OrgPositionRow, "bsc_level" | "user_id"> & {
  custom_fields: Record<string, string> | null;
};

/** Null only when the tenant really has no positions — the wizard then offers the starter template. */
export async function loadExistingHierarchy(): Promise<LoadedPositionNode | null> {
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id) throw new UserError("Not authorized");
  const tenantId = user.tenant_id;

  const supabase = await createClient();
  const positions = await fetchAll<SavedPositionRow>((from, to) =>
    supabase
      .from("org_positions")
      .select(
        "id, position_type, office_department_name, section_name, job_title, first_name, surname, reports_to_id, custom_fields, sort_order",
      )
      .eq("tenant_id", tenantId)
      .order("sort_order", { ascending: true })
      .order("id")
      .range(from, to),
  );

  if (positions.length === 0) return null;

  const nodeById = new Map<string, LoadedPositionNode>();
  for (const p of positions) {
    const customFields: CustomField[] = Object.entries(p.custom_fields ?? {}).map(([label, value]) => ({
      label,
      value: String(value),
    }));

    nodeById.set(p.id, {
      tempId: p.id,
      positionType: p.position_type as PositionType,
      officeDepartmentName: p.office_department_name ?? "",
      sectionName: p.section_name ?? undefined,
      jobTitle: p.job_title ?? "",
      firstName: p.first_name ?? "",
      surname: p.surname ?? "",
      customFields,
      children: [],
    });
  }

  let root: LoadedPositionNode | null = null;
  for (const p of positions) {
    const node = nodeById.get(p.id)!;
    if (p.reports_to_id) {
      nodeById.get(p.reports_to_id)?.children.push(node);
    } else {
      root = node;
    }
  }
  if (!root) throw new Error("Your saved organization structure has no top level. Contact support before changing it.");

  return root;
}

// ─── Reset ───────────────────────────────────────────────────

type ScorecardCounts = { total: number; locked: number; inReview: number };

async function countScorecards(supabase: SupabaseClient, tenantId: string): Promise<ScorecardCounts> {
  const count = async (workflowStatuses?: string[]) => {
    let query = supabase
      .from("scorecards")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", tenantId);
    if (workflowStatuses) query = query.in("workflow_status", workflowStatuses);
    const { count: matching, error } = await query;
    if (error) throw error;
    return matching ?? 0;
  };
  const [total, locked, inReview] = await Promise.all([
    count(),
    count(["locked"]),
    count(["pending_manager_review", "pending_final_review"]),
  ]);
  return { total, locked, inReview };
}

/** What a reset would delete, for the confirmation form. */
export async function loadResetCounts(): Promise<ScorecardCounts> {
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id) throw new UserError("Not authorized");
  return countScorecards(await createClient(), user.tenant_id);
}

/**
 * Deletes every scorecard and reopens the wizard. org_positions is kept, so
 * the wizard shows the real org chart and people stay linked to their
 * positions.
 */
export async function resetOrgSetup(confirmName: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id) throw new UserError("Not authorized");
  const tenantId = user.tenant_id;

  const supabase = createAdminClient();
  const { data: tenant, error: tenantError } = await supabase
    .from("tenants")
    .select("company_name")
    .eq("id", tenantId)
    .single();
  if (tenantError) throw tenantError;
  if (String(confirmName).trim() !== tenant.company_name.trim()) {
    throw new UserError("Typed company name doesn't match — reset cancelled.");
  }

  const claimedAt = await claimSetupRun(supabase, tenantId, true);
  try {
    const counts = await countScorecards(supabase, tenantId);
    // Before the deletes, so a reset that fails part-way is on record too.
    await writeAuditLog(supabase, {
      tenant_id: tenantId,
      user_id: user.id,
      action: "reset_org_setup",
      resource_type: "tenant",
      resource_id: tenantId,
      old_value: { scorecards: counts.total, locked: counts.locked, in_review: counts.inReview },
      new_value: null,
    });
    await deleteAllScorecards(supabase, tenantId);
    // Last: until this is false the page keeps offering the reset, so one
    // that failed part-way can simply be run again.
    const { error: reopenError } = await supabase
      .from("tenants")
      .update({ onboarding_completed: false })
      .eq("id", tenantId);
    if (reopenError) throw reopenError;
  } finally {
    await releaseSetupRun(supabase, tenantId, claimedAt);
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/scorecards");
  revalidatePath("/dashboard/onboarding");
}

// ─── AI BSC Generation ───────────────────────────────────────
// generateRows / rowsToInsert / the 14-column tool schema all live in
// @/lib/bsc-generation — the single source of truth (see that file's
// header comment for why this must never be duplicated again).

type OrgPositionRow = {
  id: string;
  position_type: string;
  office_department_name: string;
  section_name: string | null;
  job_title: string;
  first_name: string | null;
  surname: string | null;
  reports_to_id: string | null;
  bsc_level: string;
  sort_order: number;
  user_id: string | null;
};

type PositionScorecardLink = { position_id: string; scorecard_id: string; scorecard_scope: string };

/** A scorecard's rows as the AI prompts for the level below it see them. */
function describeRows(
  rows: { perspective: string; strategic_objective: string; kpi: string; target: string | null; unit: string | null }[],
): string {
  return rows
    .map(
      (r) =>
        `[${r.perspective}] ${r.strategic_objective} — KPI: ${r.kpi} (target: ${r.target ?? "n/a"}, unit: ${r.unit || "n/a"})`,
    )
    .join("\n");
}

/** The corporate scorecard of a run that can still be continued: it has its KPIs, and the org chart hasn't been saved since. */
async function findContinuableCorporateScorecard(
  supabase: SupabaseClient,
  tenantId: string,
  planId: string,
): Promise<{ id: string } | null> {
  const [{ data: tenant, error: tenantError }, { data: corporate, error: corporateError }] = await Promise.all([
    supabase.from("tenants").select("org_chart_saved_at").eq("id", tenantId).single(),
    supabase
      .from("scorecards")
      .select("id, created_at")
      .eq("tenant_id", tenantId)
      .eq("plan_id", planId)
      .eq("scorecard_type", "corporate")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (tenantError) throw tenantError;
  if (corporateError) throw corporateError;
  if (!corporate) return null;
  if (tenant.org_chart_saved_at && new Date(corporate.created_at) < new Date(tenant.org_chart_saved_at)) return null;

  const { count, error: rowsError } = await supabase
    .from("scorecard_rows")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("scorecard_id", corporate.id);
  if (rowsError) throw rowsError;
  return count ? { id: corporate.id } : null;
}

async function loadActivePlan(supabase: SupabaseClient, tenantId: string) {
  // A tenant can have more than one active plan: the newest wins, as on the
  // dashboard.
  const { data: plan, error } = await supabase
    .from("strategic_plans")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return plan;
}

export async function loadSetupRun(): Promise<SetupRun> {
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id) throw new UserError("Not authorized");
  const tenantId = user.tenant_id;
  const supabase = await createClient();

  const [plan, { total: scorecards }] = await Promise.all([
    loadActivePlan(supabase, tenantId),
    countScorecards(supabase, tenantId),
  ]);
  if (!plan || !(await findContinuableCorporateScorecard(supabase, tenantId, plan.id))) {
    return { scorecards, progress: null };
  }

  const [positions, links] = await Promise.all([
    fetchAll<CascadePosition>((from, to) =>
      supabase
        .from("org_positions")
        .select("id, position_type, reports_to_id")
        .eq("tenant_id", tenantId)
        .order("id")
        .range(from, to),
    ),
    fetchAll<PositionScorecardLink>((from, to) =>
      supabase
        .from("position_scorecards")
        .select("position_id, scorecard_id, scorecard_scope")
        .eq("tenant_id", tenantId)
        .order("id")
        .range(from, to),
    ),
  ]);
  const { completed, total } = planCascade(positions, links);
  return { scorecards, progress: total > 0 ? { done: false, completed, total, failures: [] } : null };
}

// Nothing new is started after this long, which leaves the AI calls already
// under way time to finish inside maxDuration (page.tsx).
const STOP_STARTING_AFTER_MS = 200_000;

const MAX_CONCURRENT_POSITIONS = 4;

/**
 * Generates as many of the missing scorecards as fit in one request. "start"
 * replaces everything, beginning with a new corporate scorecard; "resume"
 * carries on from what is already saved. The wizard repeats "resume" until
 * the result says `done`.
 */
export async function generateCascadedBSCs(mode: "start" | "resume"): Promise<CascadeResult> {
  const startedAt = Date.now();
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id)
    throw new UserError("Not authorized");
  if (mode !== "start" && mode !== "resume") throw new Error("Invalid generation mode");

  // This fans out to N AI calls internally (one or two per position) —
  // one rate-limit slot per invocation, not per internal call, same as
  // generatePlanSection5 in document-actions.ts.
  const rateLimit = await checkAiGenerationRateLimit(user.id);
  if (!rateLimit.allowed) throw new UserError(rateLimit.reason);
  await recordAiGenerationAttempt(user.id);

  // Writing scorecards/scorecard_rows requires the service-role key (see
  // 0033_lock_down_scorecard_writes.sql) — every query below is already
  // explicitly scoped to `tenantId` (asserted from the already-verified
  // company_admin caller above), which is what makes this safe.
  const supabase = createAdminClient();
  const tenantId = user.tenant_id;

  const claimedAt = await claimSetupRun(supabase, tenantId, false);
  try {
    return await runCascade(supabase, { tenantId, userId: user.id, mode, startedAt });
  } finally {
    await releaseSetupRun(supabase, tenantId, claimedAt);
  }
}

async function runCascade(
  supabase: SupabaseClient,
  {
    tenantId,
    userId,
    mode,
    startedAt,
  }: { tenantId: string; userId: string; mode: "start" | "resume"; startedAt: number },
): Promise<CascadeResult> {
  const outOfTime = () => Date.now() - startedAt > STOP_STARTING_AFTER_MS;

  // Load the strategic plan + corporate BSC context
  const plan = await loadActivePlan(supabase, tenantId);
  if (!plan) throw new UserError("You need an approved Strategic Plan before generating cascaded BSCs.");

  const { data: themesData } = await supabase
    .from("strategic_themes")
    .select("title, intended_result")
    .eq("plan_id", plan.id)
    .order("sort_order", { ascending: true });
  const themesContext =
    themesData && themesData.length > 0
      ? `Strategic themes: ${themesData.map((t) => t.title).join("; ")}`
      : "";

  const { data: corporateObjectives } = await supabase
    .from("strategic_objectives")
    .select("perspective, objective_text")
    .eq("plan_id", plan.id);
  if (!corporateObjectives || corporateObjectives.length === 0) {
    throw new UserError("Corporate Strategic Objectives haven't been generated yet — complete that step first.");
  }
  const objectivesContext = corporateObjectives.map((o) => `[${o.perspective}] ${o.objective_text}`).join("\n");

  const companyName = plan.company_name;

  // Load org positions
  const positions = await fetchAll<OrgPositionRow>((from, to) =>
    supabase
      .from("org_positions")
      .select("*")
      .eq("tenant_id", tenantId)
      .order("sort_order", { ascending: true })
      .order("id")
      .range(from, to),
  );
  if (positions.length === 0)
    throw new UserError("No organisational hierarchy found. Complete the onboarding wizard first.");
  if (!positions.some((p) => p.position_type === "board"))
    throw new UserError("Board of Directors not found in hierarchy.");

  const corporate = mode === "start" ? await replaceCorporateScorecard() : await loadCorporateScorecard();

  const links: PositionScorecardLink[] =
    mode === "start"
      ? []
      : await fetchAll<PositionScorecardLink>((from, to) =>
          supabase
            .from("position_scorecards")
            .select("position_id, scorecard_id, scorecard_scope")
            .eq("tenant_id", tenantId)
            .order("id")
            .range(from, to),
        );
  if (mode === "resume") await deleteUnlinkedScorecards();

  const officeScorecardIds = new Map(
    links.filter((l) => l.scorecard_scope === "office_department").map((l) => [l.position_id, l.scorecard_id]),
  );

  // A single position's AI/DB failure doesn't abort the whole cascade —
  // every position gets a chance, and we report exactly which ones failed
  // (and why) instead of silently marking the run "complete" regardless.
  const failures: CascadeResult["failures"] = [];

  // One level at a time, so that a parent's scorecard exists before its
  // children are derived from it. Running out of time ends the loop. Children
  // of a position that failed or wasn't reached are left for the next call.
  for (const level of planCascade(positions, links).levels) {
    if (outOfTime()) break;
    const unfinished = level.filter((step) => step.missing.length > 0);
    await mapWithConcurrency(unfinished, MAX_CONCURRENT_POSITIONS, async ({ position, missing }) => {
      if (outOfTime() || waitsForParent(position, positions, officeScorecardIds)) return;
      try {
        await generateForPosition(position, missing);
      } catch (err) {
        Sentry.captureException(err, {
          extra: { context: "generateCascadedBSCs", tenantId, positionId: position.id },
        });
        failures.push({
          positionName:
            position.position_type === "individual_staff"
              ? holderName(position)
              : position.section_name || position.office_department_name || position.job_title,
          // The wording of a database or AI service error is no use here.
          error: isUserError(err) ? err.message : "The scorecard could not be generated.",
        });
      }
    });
  }

  // Read again instead of using `positions`: a run takes minutes, and people
  // can be linked on the Team page while it is under way.
  const holders = await fetchAll<{ id: string; user_id: string }>((from, to) =>
    supabase
      .from("org_positions")
      .select("id, user_id")
      .eq("tenant_id", tenantId)
      .not("user_id", "is", null)
      .order("id")
      .range(from, to),
  );
  await mapWithConcurrency(holders, MAX_CONCURRENT_POSITIONS, (holder) =>
    assignScorecardOwner(supabase, { tenantId, positionId: holder.id, userId: holder.user_id, actorId: userId }),
  );

  const { completed, total } = planCascade(positions, links);
  if (completed < total) return { done: false, completed, total, failures };

  // Log AI session
  const posCount = positions.filter((p) => p.position_type !== "board").length;
  const staffCount = positions.filter((p) => p.position_type === "individual_staff").length;
  const nonStaffCount = posCount - staffCount;
  const totalBSCs = nonStaffCount * 2 + staffCount; // 2 BSCs per non-staff, 1 per staff
  const { error: aiSessionError } = await supabase.from("ai_sessions").insert({
    tenant_id: tenantId,
    user_id: userId,
    session_type: "bsc_generation",
    prompt_summary: `Generate cascaded BSCs from org hierarchy for ${companyName}`,
    response_summary: `${posCount} positions → ${totalBSCs} scorecards (${nonStaffCount} × 2 office+individual + ${staffCount} × 1 staff)`,
  });
  if (aiSessionError) throw aiSessionError;

  // onboarding_completed only ever means "every position has its
  // scorecards" — the background jobs (cron) rely on this flag being
  // trustworthy, not just "some scorecard exists somewhere." Left unchecked,
  // a failed update here would leave the tenant silently excluded from every
  // nightly cron job — no daily tasks, no performance recalc, no weekly
  // advisory — with the UI still reporting success, until someone notices
  // and re-runs onboarding.
  const { error: onboardingCompletedError } = await supabase
    .from("tenants")
    .update({ onboarding_completed: true })
    .eq("id", tenantId);
  if (onboardingCompletedError) throw onboardingCompletedError;

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/scorecards");
  revalidatePath("/dashboard/onboarding");

  return { done: true, completed, total, failures };

  // The entire cascade — corporate included — must be AI-generated from the
  // plan's own already-established strategic objectives, not hand-built or
  // left for a human to assemble from scratch. A new run replaces all of it:
  // a stale corporate scorecard left over from a previous org-chart shape
  // would silently mismatch a freshly regenerated tree. The AI call comes
  // before the deletes, so a failed one leaves the previous set in place.
  async function replaceCorporateScorecard(): Promise<{ id: string; context: string }> {
    const companyContext = await buildCompanyContextBlock(plan);
    const corporatePrompt = `You are an expert corporate strategist and Balanced Scorecard architect.
You are generating the Corporate (company-wide) Balanced Scorecard for ${companyName}.

This is the top of the cascade — every departmental, section, and individual scorecard in the organization will be derived from this one. It must reflect the company's overall strategic direction, not any single department's work.

COMPANY INTAKE DATA:
${companyContext}

CORPORATE STRATEGIC OBJECTIVES (build this scorecard's objectives directly from these — do not invent new ones):
${objectivesContext}

${themesContext}

Produce a complete corporate Balanced Scorecard covering all four perspectives (Financial, Customer & Stakeholder, Internal Processes, Organisational Capacity), one or more KPIs per objective above.`;

    const corporateRows = await generateRows(corporatePrompt);

    const replaced = await countScorecards(supabase, tenantId);
    if (replaced.total > 0) {
      await writeAuditLog(supabase, {
        tenant_id: tenantId,
        user_id: userId,
        action: "regenerate_scorecards",
        resource_type: "tenant",
        resource_id: tenantId,
        old_value: { scorecards: replaced.total, locked: replaced.locked, in_review: replaced.inReview },
        new_value: null,
      });
    }
    await deleteAllScorecards(supabase, tenantId);

    const { data: newCorpScorecard, error: corpScorecardError } = await supabase
      .from("scorecards")
      .insert({
        tenant_id: tenantId,
        plan_id: plan.id,
        scorecard_type: "corporate",
        name: `${companyName} — Corporate Scorecard`,
        owner_user_id: null,
        status: "active",
      })
      .select()
      .single();
    if (corpScorecardError) throw corpScorecardError;

    const { error: corpRowsError } = await supabase
      .from("scorecard_rows")
      .insert(rowsToInsert(corporateRows, newCorpScorecard.id, tenantId));
    if (corpRowsError) throw corpRowsError;

    return { id: newCorpScorecard.id, context: describeRows(corporateRows) };
  }

  async function loadCorporateScorecard(): Promise<{ id: string; context: string }> {
    const saved = await findContinuableCorporateScorecard(supabase, tenantId, plan.id);
    if (!saved) {
      throw new UserError("There is no unfinished generation to continue. Reload this page and confirm the hierarchy again.");
    }
    return { id: saved.id, context: await loadScorecardContext(saved.id) };
  }

  async function loadScorecardContext(scorecardId: string): Promise<string> {
    const { data: rows, error } = await supabase
      .from("scorecard_rows")
      .select("perspective, strategic_objective, kpi, target, unit")
      .eq("scorecard_id", scorecardId)
      .eq("tenant_id", tenantId)
      .order("sort_order", { ascending: true });
    if (error) throw error;
    return describeRows(rows ?? []);
  }

  // saveScorecard writes the link last, so a scorecard without one was left
  // behind by a position that failed or was cut off half-way. Newest first,
  // because a child is always created after the parent it references.
  async function deleteUnlinkedScorecards() {
    const linkedIds = new Set(links.map((l) => l.scorecard_id));
    const cascaded = await fetchAll<{ id: string }>((from, to) =>
      supabase
        .from("scorecards")
        .select("id")
        .eq("tenant_id", tenantId)
        .neq("scorecard_type", "corporate")
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, to),
    );
    await deleteByIds(
      supabase,
      "scorecards",
      tenantId,
      cascaded.map((s) => s.id).filter((id) => !linkedIds.has(id)),
    );
  }

  // The owner is filled in at the end of the run (see `holders` above).
  async function saveScorecard(
    pos: OrgPositionRow,
    scope: ScorecardScope,
    scorecard: { scorecard_type: string; name: string; parent_scorecard_id: string },
    rows: ScorecardRowInput[],
  ): Promise<string> {
    const { data: saved, error } = await supabase
      .from("scorecards")
      .insert({
        ...scorecard,
        tenant_id: tenantId,
        plan_id: plan.id,
        department_name: pos.section_name || pos.office_department_name,
        status: "active",
      })
      .select("id")
      .single();
    if (error) throw error;

    const { error: rowsError } = await supabase
      .from("scorecard_rows")
      .insert(rowsToInsert(rows, saved.id, tenantId));
    if (rowsError) throw rowsError;

    const link = { position_id: pos.id, scorecard_id: saved.id, scorecard_scope: scope };
    const { error: linkError } = await supabase.from("position_scorecards").insert({ tenant_id: tenantId, ...link });
    if (linkError) throw linkError;

    links.push(link);
    return saved.id;
  }

  function holderName(pos: OrgPositionRow): string {
    return [pos.first_name, pos.surname].filter(Boolean).join(" ") || pos.job_title;
  }

  async function generateForPosition(pos: OrgPositionRow, missing: ScorecardScope[]) {
    const fullName = holderName(pos);
    // Only positions right below the board have no office scorecard above
    // them (see waitsForParent); those derive from the corporate one.
    const parentOfficeId = pos.reports_to_id ? officeScorecardIds.get(pos.reports_to_id) : undefined;
    const parentContext = parentOfficeId ? await loadScorecardContext(parentOfficeId) : corporate.context;
    const parentScorecardId = parentOfficeId ?? corporate.id;

    const posName = pos.section_name || pos.office_department_name;

    // ─── Determine level-specific prompts ─────────────────

    const isExecutive = pos.position_type === "executive";
    const isDepartment = pos.position_type === "non_executive";
    const isSection = pos.position_type === "section_supervisor";
    const isStaff = pos.position_type === "individual_staff";

    // Individual staff get only one BSC (no office/dept BSC)
    if (isStaff) {
      const staffPrompt = `You are an expert corporate strategist and Balanced Scorecard architect.
You are generating an Individual Staff Balanced Scorecard for ${fullName}, ${pos.job_title} at ${companyName}.

This is the most granular, task-specific BSC in the cascade.
It must focus on daily/weekly/monthly deliverables, accuracy, productivity, and personal development.
Derive all objectives directly from the Section BSC above.
Include only KPIs measurable at the individual level.
Avoid strategic or organisational-level language entirely.
Emphasise Internal Processes and Organisational Capacity BSC perspectives.

Parent Section BSC:
${parentContext}

Produce 3-5 scorecard rows representing this individual staff member's personal deliverables and KPIs.
Use the platform-standard 14-column template. Call submit_scorecard.`;

      const staffRows = await generateRows(staffPrompt);
      await saveScorecard(
        pos,
        "individual",
        {
          scorecard_type: "individual",
          name: `${fullName} — Individual Staff BSC`,
          parent_scorecard_id: parentScorecardId,
        },
        staffRows,
      );

      return; // Staff only get one BSC, no office/dept BSC
    }

    // ─── 1. Office / Department / Section BSC ─────────────

    let levelLabel: string;
    let bscFocus: string;
    let rowCountHint: string;
    let scorecardType: string;
    let bscSuffix: string;

    if (isExecutive) {
      levelLabel = "Strategic / Executive";
      bscFocus = "This BSC must be strategic, high-level, covering the full mandate of this executive office including all subordinate departments.";
      rowCountHint = "8-12";
      scorecardType = "executive";
      bscSuffix = "Executive Office BSC";
    } else if (isDepartment) {
      levelLabel = "Operational / Departmental";
      bscFocus = "This BSC must be operational and delivery-focused, covering day-to-day KPIs, team output, and process efficiency.";
      rowCountHint = "5-8";
      scorecardType = "departmental";
      bscSuffix = "Department BSC";
    } else if (isSection) {
      levelLabel = "Process / Supervisory";
      bscFocus = `This is a Section BSC. Focus on the operational processes and outputs managed within this specific section.
Emphasise Internal Processes and Organisational Capacity BSC perspectives.
Include KPIs that are measurable at the section/unit level (e.g., turnaround time, accuracy rate, volume processed).
Derive all objectives directly from the parent Department BSC above.`;
      rowCountHint = "4-6";
      scorecardType = "departmental";
      bscSuffix = "Section BSC";
    } else {
      levelLabel = "Operational";
      bscFocus = "This BSC must be operational.";
      rowCountHint = "5-8";
      scorecardType = "departmental";
      bscSuffix = "BSC";
    }

    const officeBscPrompt = `You are an expert corporate strategist and Balanced Scorecard architect.
You are generating a ${bscSuffix} for the "${posName}" at ${companyName}.

This position is held by: ${fullName} (${pos.job_title})
Level: ${levelLabel}
${bscFocus}

The Corporate Strategic Plan and parent BSC context:
${themesContext}
Parent BSC rows:
${parentContext}

Produce ${rowCountHint} scorecard rows covering all four BSC perspectives (Financial, Customer & Stakeholder, Internal Processes, Organisational Capacity), each cascaded from and aligned with the parent BSC above.
Use the platform-standard 14-column template. Call submit_scorecard.`;

    let officeScorecardId = officeScorecardIds.get(pos.id);
    let officeContext: string;
    if (officeScorecardId) {
      // Saved by an earlier request that didn't get to the individual one.
      officeContext = await loadScorecardContext(officeScorecardId);
    } else {
      const officeRows = await generateRows(officeBscPrompt);
      officeScorecardId = await saveScorecard(
        pos,
        "office_department",
        {
          scorecard_type: scorecardType,
          name: `${posName} — ${bscSuffix}`,
          parent_scorecard_id: parentScorecardId,
        },
        officeRows,
      );
      officeScorecardIds.set(pos.id, officeScorecardId);
      officeContext = describeRows(officeRows);
    }
    if (!missing.includes("individual") || outOfTime()) return;

    // ─── 2. Individual BSC for this person ────────────────

    let individualFocus: string;
    if (isSection) {
      individualFocus = `This is a Section Supervisor Individual BSC.
Focus on the supervisor's personal responsibility for section performance and team management.
Be narrower in scope than the Section BSC.
Include personal KPIs related to reporting, team coaching, and process compliance.
Emphasise Internal Processes and Customer & Stakeholder perspectives.`;
    } else if (isDepartment) {
      individualFocus = `This is a Department Manager Individual BSC.
Focus on the manager's personal operational contributions, team leadership, and delivery accountability.`;
    } else {
      individualFocus = `This is an Executive Individual BSC.
Focus on the executive's personal strategic contributions, leadership, and cross-functional accountability.`;
    }

    const individualPrompt = `You are an expert corporate strategist and Balanced Scorecard architect.
You are generating an Individual Balanced Scorecard for ${fullName}, ${pos.job_title} at ${companyName}.

This is a PERSONAL BSC showing what this individual must specifically deliver in their role.
${individualFocus}

${posName} BSC (the parent):
${officeContext}

Produce 4-6 scorecard rows representing this individual's personal KPIs and contribution, cascaded from and aligned with the ${posName} BSC above.
Use the platform-standard 14-column template. Call submit_scorecard.`;

    const individualRows = await generateRows(individualPrompt);
    await saveScorecard(
      pos,
      "individual",
      {
        scorecard_type: "individual",
        name: `${fullName} — Individual BSC`,
        parent_scorecard_id: officeScorecardId,
      },
      individualRows,
    );
  }
}
