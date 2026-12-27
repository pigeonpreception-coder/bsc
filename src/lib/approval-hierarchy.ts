import "server-only";
import { SupabaseClient } from "@supabase/supabase-js";
import { fetchAll } from "./fetch-all";

// The exact wording the spec requires when the org chart can't resolve an
// approver -- shown to the submitter/editor, and used as the message to
// company_admins who alone can fix the org structure.
export const HIERARCHY_NOT_CONFIGURED_MESSAGE =
  "Approval cannot proceed because the required departmental manager or division head has not been configured. Please contact an authorized administrator.";

export const BOARD_MEMBER_NOT_LINKED_MESSAGE =
  "Approval cannot proceed because nobody is set up to approve for the Board. A Company Admin has to link a board member to the Board position on the Team page.";

export type OrgPositionLite = {
  id: string;
  user_id: string | null;
  reports_to_id: string | null;
  position_type: string;
};

export type ApprovalChain = {
  ownerPositionId: string | null;
  firstApproverId: string | null;
  firstApproverPositionId: string | null;
  finalApproverId: string | null;
  finalApproverPositionId: string | null;
  /** True when the first- and final-level positions resolved to the same
   * person -- a shallow org chart with no separate executive layer above the
   * immediate manager. Spec §12 allows this as a recorded exception rather
   * than blocking the chain outright; callers must audit-log it. */
  sameApprover: boolean;
  blockedReason: string | null;
};

const MAX_HOPS = 20; // cycle guard, mirrors computePositionDepth()'s visited-set approach

function blocked(ownerPositionId: string | null = null, reason = HIERARCHY_NOT_CONFIGURED_MESSAGE): ApprovalChain {
  return {
    ownerPositionId,
    firstApproverId: null,
    firstApproverPositionId: null,
    finalApproverId: null,
    finalApproverPositionId: null,
    sameApprover: false,
    blockedReason: reason,
  };
}

// This schema has no distinct "division" concept (confirmed by a full-repo
// grep before writing this) -- office_department_name/section_name are the
// only groupings that exist. The nearest existing analog to "Head of
// Division" is the 'executive' position layer departments already report
// up through (e.g. "Office of the COO"), so the final approver is resolved
// as the nearest ancestor position of that type rather than inventing new
// schema for a literal division concept.
function isDivisionLevel(positionType: string): boolean {
  return positionType === "executive";
}

function chainAbove(byId: Map<string, OrgPositionLite>, ownerPosition: OrgPositionLite): ApprovalChain {
  const firstApproverPosition = ownerPosition.reports_to_id ? byId.get(ownerPosition.reports_to_id) : undefined;
  // Nobody but the Board stands above the top of the organisation, so the
  // board member linked to that position gives both approvals. The Board never
  // takes part in anyone else's.
  const reportsToBoard = firstApproverPosition?.position_type === "board";
  if (reportsToBoard && !firstApproverPosition.user_id) return blocked(ownerPosition.id, BOARD_MEMBER_NOT_LINKED_MESSAGE);
  if (!firstApproverPosition || !firstApproverPosition.user_id) return blocked(ownerPosition.id);

  let cursor: OrgPositionLite = firstApproverPosition;
  let finalApproverPosition: OrgPositionLite | null = reportsToBoard || isDivisionLevel(cursor.position_type) ? cursor : null;
  const visited = new Set([cursor.id]);
  let hops = 0;
  while (!finalApproverPosition && cursor.reports_to_id && hops < MAX_HOPS) {
    hops++;
    const next = byId.get(cursor.reports_to_id);
    if (!next || visited.has(next.id)) break;
    visited.add(next.id);
    cursor = next;
    if (isDivisionLevel(cursor.position_type)) finalApproverPosition = cursor;
  }
  if (!finalApproverPosition || !finalApproverPosition.user_id) return blocked(ownerPosition.id);

  return {
    ownerPositionId: ownerPosition.id,
    firstApproverId: firstApproverPosition.user_id,
    firstApproverPositionId: firstApproverPosition.id,
    finalApproverId: finalApproverPosition.user_id,
    finalApproverPositionId: finalApproverPosition.id,
    sameApprover: finalApproverPosition.id === firstApproverPosition.id,
    blockedReason: null,
  };
}

/**
 * Pure resolver: given every org_positions row for a tenant, determines who
 * approves a scorecard -- first approval from the immediate position above,
 * final approval from the nearest executive-level ancestor above that.
 *
 * "Above" starts from the position the scorecard belongs to, not from the
 * position its owner holds now: a submitted scorecard keeps its owner when
 * that person moves on, and still has to be approved where it was made. The
 * owner's own position is used for a scorecard without one, and when the
 * owner moved up into the approver's seat, since nobody approves their own.
 *
 * Deliberately takes a flat position list (not a Supabase client) so this
 * can be unit-tested without mocking any I/O.
 */
export function resolveApprovalChainFromPositions(
  positions: OrgPositionLite[],
  ownerId: string,
  scorecardPositionId?: string | null,
): ApprovalChain {
  const byId = new Map(positions.map((p) => [p.id, p]));
  const isOwnApprover = (chain: ApprovalChain) => chain.firstApproverId === ownerId || chain.finalApproverId === ownerId;

  const heldNow = positions.find((p) => p.user_id === ownerId);
  const start = (scorecardPositionId && byId.get(scorecardPositionId)) || heldNow;
  if (!start) return blocked();

  let chain = chainAbove(byId, start);
  if (isOwnApprover(chain) && heldNow) chain = chainAbove(byId, heldNow);
  return isOwnApprover(chain) ? blocked(start.id) : chain;
}

/** Throws on a failed read: an empty list would look like a missing approver. */
export function loadApprovalPositions(supabase: SupabaseClient, tenantId: string): Promise<OrgPositionLite[]> {
  return fetchAll<OrgPositionLite>((from, to) =>
    supabase
      .from("org_positions")
      .select("id, user_id, reports_to_id, position_type")
      .eq("tenant_id", tenantId)
      .order("id")
      .range(from, to),
  );
}

// The ids travel in the request URL, which has a length limit.
const ID_BATCH_SIZE = 100;

/** The position each scorecard belongs to, by scorecard id. */
export async function loadScorecardPositions(
  supabase: SupabaseClient,
  tenantId: string,
  scorecardIds: string[],
): Promise<Map<string, string>> {
  const positionOf = new Map<string, string>();
  for (let i = 0; i < scorecardIds.length; i += ID_BATCH_SIZE) {
    const { data, error } = await supabase
      .from("position_scorecards")
      .select("scorecard_id, position_id")
      .eq("tenant_id", tenantId)
      .in("scorecard_id", scorecardIds.slice(i, i + ID_BATCH_SIZE))
      .order("created_at");
    if (error) throw error;
    for (const link of data ?? []) positionOf.set(link.scorecard_id, link.position_id);
  }
  return positionOf;
}

export async function resolveApprovalChain(
  supabase: SupabaseClient,
  tenantId: string,
  scorecard: { id: string; ownerId: string },
): Promise<ApprovalChain> {
  const [positions, positionOf] = await Promise.all([
    loadApprovalPositions(supabase, tenantId),
    loadScorecardPositions(supabase, tenantId, [scorecard.id]),
  ]);
  return resolveApprovalChainFromPositions(positions, scorecard.ownerId, positionOf.get(scorecard.id));
}

export type PendingApprovalItem = {
  id: string;
  ownerId: string | null;
  /** The position the scorecard belongs to. */
  positionId?: string | null;
  workflowStatus: string;
};

export type PendingApprovalEntry = { itemId: string; level: "first" | "final" };

/**
 * Pure: given every org_positions row for a tenant and every scorecard
 * currently in a state that needs someone's action, returns which ones the
 * given user is authorized to act on and at which level -- the same
 * resolution used for authorization, reused here so the dashboard only ever
 * shows what the API would actually accept (spec §27). Unlock is
 * deliberately not resolved here -- it's a company_admin role power, not
 * hierarchy-based (see workflow-actions.ts's unlockScorecard).
 */
export function listPendingApprovalsForUser(
  positions: OrgPositionLite[],
  items: PendingApprovalItem[],
  userId: string,
): PendingApprovalEntry[] {
  const entries: PendingApprovalEntry[] = [];
  for (const item of items) {
    if (!item.ownerId) continue;
    const chain = resolveApprovalChainFromPositions(positions, item.ownerId, item.positionId);
    if (chain.blockedReason) continue;
    if (item.workflowStatus === "pending_manager_review" && chain.firstApproverId === userId) {
      entries.push({ itemId: item.id, level: "first" });
    } else if (item.workflowStatus === "pending_final_review" && chain.finalApproverId === userId) {
      entries.push({ itemId: item.id, level: "final" });
    }
  }
  return entries;
}
