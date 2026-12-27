import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Removes a login that provisioning failed to give a profile, so the email
 * isn't left unusable with nothing in the app to fix it. The profile is looked
 * up right before deleting: a simultaneous request for the same email gets the
 * same login, may have provisioned it since, and deleting it would take that
 * person's account with it. When the lookup fails, the login stays.
 */
export async function deleteLoginWithoutProfile(admin: SupabaseClient, userId: string): Promise<void> {
  const { data: profile, error } = await admin.from("users").select("id").eq("id", userId).maybeSingle();
  if (error || profile) return;
  await admin.auth.admin.deleteUser(userId);
}
