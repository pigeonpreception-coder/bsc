import { createClient } from "@/lib/supabase/server";

export type UserRole = "super_admin" | "company_admin" | "manager" | "staff" | "viewer";
export type UserStatus = "active" | "suspended" | "deactivated";

export type CurrentUser = {
  id: string;
  email: string;
  full_name: string | null;
  role: UserRole;
  tenant_id: string | null;
  status: UserStatus;
};

/** Pulled out as a pure function so the blocking rule is unit-testable
 *  without a live Supabase connection (see auth.test.ts). */
export function isBlockedUserStatus(status: UserStatus): boolean {
  return status === "suspended" || status === "deactivated";
}

/** A user whose tenant row can't be read at all is blocked too: since
 *  0041, current_tenant_id() is NULL for a suspended/expired tenant (or a
 *  non-active user), so RLS hides the row instead of exposing its status. */
export function isTenantAccessBlocked(tenant: { license_status: string } | null): boolean {
  return !tenant || tenant.license_status === "suspended" || tenant.license_status === "expired";
}

export async function getCurrentUser(): Promise<CurrentUser | null> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return null;

  const { data: profile } = await supabase
    .from("users")
    .select("id, email, full_name, role, tenant_id, status")
    .eq("id", user.id)
    .single();

  if (!profile) return null;

  // A suspended/deactivated user loses access immediately, even mid-session
  // — same "check on every request rather than only at login" pattern the
  // tenant license_status check below already uses, and for the same
  // reason: this is the one place every page and server action goes
  // through to find out who's logged in.
  if (isBlockedUserStatus(profile.status)) {
    return null;
  }

  // A suspended or expired tenant loses access immediately, even mid-session
  // (not just at the next login) — this is the one place every page and
  // server action goes through to find out who's logged in.
  if (profile.tenant_id) {
    const { data: tenant } = await supabase
      .from("tenants")
      .select("license_status")
      .eq("id", profile.tenant_id)
      .single();

    if (isTenantAccessBlocked(tenant)) {
      return null;
    }
  }

  return profile as CurrentUser | null;
}

/**
 * True when this session has passed the two-factor challenge. For server code
 * that uses the service role, where the aal2 rule in is_super_admin() never
 * applies. Call it after getCurrentUser(), which is what verifies the token.
 *
 * Only currentLevel is read: it comes from the signed token, while nextLevel
 * comes from the factor list in the caller's own cookie, which they can edit.
 */
export async function hasAal2Session(): Promise<boolean> {
  const supabase = await createClient();
  const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  return data?.currentLevel === "aal2";
}
