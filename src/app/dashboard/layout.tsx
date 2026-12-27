import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { logout } from "@/app/login/actions";
import NotificationBell from "./NotificationBell";

const ROLE_LABELS: Record<string, string> = {
  company_admin: "Company Admin",
  manager: "Manager",
  staff: "Staff",
  viewer: "Viewer",
};

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();

  if (!user) redirect("/login");
  if (user.role === "super_admin") redirect("/admin");

  let planId: string | null = null;
  let hasActivePlan = false;
  let notifications: { id: string; notification_type: string; message: string; link: string | null; created_at: string }[] = [];
  let unreadNotificationCount = 0;
  if (user.tenant_id) {
    const supabase = await createClient();
    // A tenant can end up with more than one plan: the active one wins, then
    // the newest.
    const { data: plans } = await supabase
      .from("strategic_plans")
      .select("id, status")
      .eq("tenant_id", user.tenant_id)
      .order("created_at", { ascending: false });
    const plan = plans?.find((p) => p.status === "active") ?? plans?.[0];
    planId = plan?.id ?? null;
    hasActivePlan = plan?.status === "active";

    const { data: recentNotifications } = await supabase
      .from("notifications")
      .select("id, notification_type, message, link, created_at")
      .eq("tenant_id", user.tenant_id)
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(10);
    notifications = recentNotifications ?? [];

    const { count } = await supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", user.tenant_id)
      .eq("user_id", user.id)
      .eq("is_read", false);
    unreadNotificationCount = count ?? 0;
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex items-center justify-between bg-navy px-6 py-4 text-white">
        <div className="flex items-center gap-4">
          <span className="font-bold">Safina BSC Platform</span>
          <span className="rounded bg-gold px-2 py-0.5 text-xs font-semibold text-navy">
            {ROLE_LABELS[user.role] ?? user.role}
          </span>
          <nav className="ml-4 flex gap-4 text-sm text-white/80">
            <Link href="/dashboard" className="hover:text-white">Dashboard</Link>
            {planId && <Link href="/dashboard/scorecards" className="hover:text-white">Scorecards</Link>}
            {/* Approval authority is resolved from the org hierarchy, not the
                role — every tenant member gets the link; the page itself
                only ever shows what that specific person is authorized to
                act on (see src/lib/approval-hierarchy.ts). */}
            <Link href="/dashboard/approvals" className="hover:text-white">Approvals</Link>
            {["company_admin", "manager"].includes(user.role) && (
              <Link href="/dashboard/tasks" className="hover:text-white">Tasks</Link>
            )}
            {user.role === "company_admin" && (
              <>
                {planId && <Link href={`/dashboard/plan/${planId}`} className="hover:text-white">Plan</Link>}
                {hasActivePlan && <Link href="/dashboard/onboarding" className="hover:text-white">Org Setup</Link>}
                <Link href="/dashboard/team" className="hover:text-white">Team</Link>
                <Link href="/dashboard/benchmarking" className="hover:text-white">Benchmarking</Link>
                <Link href="/dashboard/settings" className="hover:text-white">Settings</Link>
              </>
            )}
            <Link href="/account" className="hover:text-white">Account &amp; Security</Link>
          </nav>
        </div>
        <div className="flex items-center gap-4">
          {user.tenant_id && <NotificationBell notifications={notifications} unreadCount={unreadNotificationCount} />}
          <form action={logout}>
            <button className="text-sm text-white/80 hover:text-white">Sign out</button>
          </form>
        </div>
      </header>
      <main className="flex-1 bg-gray-50 p-6">{children}</main>
    </div>
  );
}
