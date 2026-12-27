import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { isBlockedUserStatus, isTenantAccessBlocked } from "@/lib/auth";

const BLOCKED_MESSAGES = {
  account: "Your account has been suspended. Contact your administrator.",
  tenant: "Your organization's access has been suspended. Contact your administrator.",
  noProfile: "Your account is not linked to an organization. Contact your administrator.",
} as const;

type BlockReason = keyof typeof BLOCKED_MESSAGES;

/**
 * Where a page sends someone who has a session but for whom getCurrentUser()
 * returned null. That is either a real block or a query that failed, and it
 * can't tell which, so the status is read again here and only a confirmed
 * block ends the session. A redirect in the other case could come straight
 * back, so it gets a plain page instead.
 */
export async function GET(request: Request) {
  const { origin } = new URL(request.url);
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(`${origin}/login`);

  const { data: profile, error: profileError } = await supabase
    .from("users")
    .select("status, tenant_id")
    .eq("id", user.id)
    .maybeSingle();
  if (profileError) return tryAgainPage();

  let reason: BlockReason | null = null;
  if (!profile) {
    reason = "noProfile";
  } else if (isBlockedUserStatus(profile.status)) {
    reason = "account";
  } else if (profile.tenant_id) {
    const { data: tenant, error: tenantError } = await supabase
      .from("tenants")
      .select("license_status")
      .eq("id", profile.tenant_id)
      .maybeSingle();
    if (tenantError) return tryAgainPage();
    if (isTenantAccessBlocked(tenant)) reason = "tenant";
  }
  if (!reason) return tryAgainPage();

  // "local" clears this browser's cookies even when the Auth server can't be
  // reached. With the cookies left in place, /login would redirect back here.
  await supabase.auth.signOut({ scope: "local" });
  return NextResponse.redirect(`${origin}/login?error=${encodeURIComponent(BLOCKED_MESSAGES[reason])}`);
}

function tryAgainPage() {
  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Safina BSC Platform</title>
  </head>
  <body style="font-family: system-ui, sans-serif; max-width: 24rem; margin: 20vh auto 0; padding: 0 1rem; text-align: center">
    <h1 style="font-size: 1.25rem">We couldn't load your account</h1>
    <p>This is usually temporary, and you are still signed in. Please try again in a moment.</p>
    <p><a href="/">Try again</a></p>
  </body>
</html>`;
  return new NextResponse(html, {
    status: 503,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
