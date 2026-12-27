import "server-only";
import { SupabaseClient } from "@supabase/supabase-js";
import { writeAuditLog } from "./audit-log";

/**
 * Only the owner may enter results on an owned scorecard, so an owner who is
 * read-only by role (viewer) or can't sign in would leave nobody able to.
 */
export function canOwnScorecards(user: { role: string; status: string }): boolean {
  return user.role !== "viewer" && user.status === "active";
}

/**
 * Makes a position's holder the owner of the scorecards linked to it: those
 * without an owner, and those of a previous holder that are not submitted.
 * Submitted and approved ones stay with the person who submitted them. A new
 * holder who can't own scorecards leaves them without an owner, so that the
 * company admin can enter the results.
 *
 * Needs the service-role client (scorecards are not writable under RLS), so
 * every query here is scoped to `tenantId`.
 */
export async function assignScorecardOwner(
  admin: SupabaseClient,
  { tenantId, positionId, userId, actorId }: { tenantId: string; positionId: string; userId: string; actorId: string },
): Promise<void> {
  const { data: holder, error: holderError } = await admin
    .from("users")
    .select("role, status")
    .eq("id", userId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (holderError) throw holderError;
  if (!holder) return;
  const newOwnerId = canOwnScorecards(holder) ? userId : null;

  const { data: links, error: linksError } = await admin
    .from("position_scorecards")
    .select("scorecard_id")
    .eq("position_id", positionId)
    .eq("tenant_id", tenantId);
  if (linksError) throw linksError;
  if (!links || links.length === 0) return;

  const scorecardIds = links.map((l) => l.scorecard_id);
  const { data: scorecards, error: scorecardsError } = await admin
    .from("scorecards")
    .select("id, owner_user_id")
    .in("id", scorecardIds)
    .eq("tenant_id", tenantId)
    .eq("workflow_status", "owner_editing")
    .not("owner_user_id", "is", null);
  if (scorecardsError) throw scorecardsError;

  for (const scorecard of scorecards) {
    if (scorecard.owner_user_id === newOwnerId) continue;
    // The previous owner may submit it in the meantime: then it stays theirs
    const { data: moved, error: moveError } = await admin
      .from("scorecards")
      .update({ owner_user_id: newOwnerId })
      .eq("id", scorecard.id)
      .eq("tenant_id", tenantId)
      .eq("workflow_status", "owner_editing")
      .select("id");
    if (moveError) throw moveError;
    if (moved.length === 0) continue;
    await writeAuditLog(admin, {
      tenant_id: tenantId,
      user_id: actorId,
      action: "transfer_scorecard_owner",
      resource_type: "scorecard",
      resource_id: scorecard.id,
      old_value: { owner_user_id: scorecard.owner_user_id },
      new_value: { owner_user_id: newOwnerId, position_id: positionId },
    });
  }

  if (!newOwnerId) return;
  const { error: ownerError } = await admin
    .from("scorecards")
    .update({ owner_user_id: newOwnerId })
    .in("id", scorecardIds)
    .eq("tenant_id", tenantId)
    .is("owner_user_id", null);
  if (ownerError) throw ownerError;
}
