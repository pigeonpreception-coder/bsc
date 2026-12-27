"use server";

import { revalidatePath } from "next/cache";
import { requireCompanyAdminForPlan } from "./shared";
import { generateStrategyMapConnections } from "@/lib/strategy-map-generation";
import { computeMapOrder, resolveConnections } from "@/lib/strategy-map-layout";
import { checkAiGenerationRateLimit, recordAiGenerationAttempt } from "@/lib/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";
import { UserError } from "@/lib/user-error";

export async function generateStrategyMap(planId: string) {
  const { user, plan } = await requireCompanyAdminForPlan(planId);

  const rateLimit = await checkAiGenerationRateLimit(user.id);
  if (!rateLimit.allowed) throw new UserError(rateLimit.reason);

  try {
    const { objectives, connections } = await generateStrategyMapConnections(planId, plan.tenant_id);

    // Laid out in full before the previous map is deleted. Only the resolved
    // set is stored: a lateral edge between non-adjacent objectives would be
    // drawn behind the boxes that sit between them.
    const mapOrder = computeMapOrder(objectives, connections);
    const resolved = resolveConnections(connections, mapOrder);

    const admin = createAdminClient();

    const { error: deleteError } = await admin
      .from("strategy_map_connections")
      .delete()
      .eq("plan_id", planId)
      .eq("tenant_id", plan.tenant_id);
    if (deleteError) throw deleteError;

    if (resolved.length > 0) {
      const { error: insertError } = await admin.from("strategy_map_connections").insert(
        resolved.map((c) => ({
          plan_id: planId,
          tenant_id: plan.tenant_id,
          from_objective_id: c.from,
          to_objective_id: c.to,
          connection_type: c.type,
        })),
      );
      if (insertError) throw insertError;
    }

    for (const [objectiveId, order] of mapOrder) {
      const { error } = await admin
        .from("strategic_objectives")
        .update({ map_order: order })
        .eq("id", objectiveId)
        .eq("tenant_id", plan.tenant_id);
      if (error) throw error;
    }
  } finally {
    await recordAiGenerationAttempt(user.id);
  }

  revalidatePath(`/dashboard/plan/${planId}`);
}
