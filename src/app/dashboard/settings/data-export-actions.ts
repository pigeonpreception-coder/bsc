"use server";

import { getCurrentUser } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeAuditLog } from "@/lib/audit-log";
import { fetchAll } from "@/lib/fetch-all";
import { UserError } from "@/lib/user-error";

const SIGNED_URL_TTL_SECONDS = 60 * 60;

// A structured JSON dump, not a formatted document — this is a data-
// portability/termination export (GDPR-style "give me my data"), not a
// board-ready report, so raw structured data is more useful here than a
// rendered PDF. Deliberately scoped to the core governance-relevant tables
// (org structure, strategic plan, scorecards, users, audit trail) rather
// than every table in the schema — high-volume/secondary tables
// (performance_snapshots, scorecard_versions, notifications, daily_tasks,
// weekly_advisories) are left out to keep the export bounded and legible;
// a future pass can add a table-selection option if that's ever needed.
export async function exportTenantData() {
  const user = await getCurrentUser();
  if (!user || user.role !== "company_admin" || !user.tenant_id) throw new UserError("Not authorized");

  const admin = createAdminClient();
  const tenantId = user.tenant_id;

  // Any failed read throws: a customer may keep this file as their only copy,
  // so an incomplete one must never look complete.
  const [{ data: tenant, error: tenantError }, strategicPlans, orgPositions, scorecards, scorecardRows, users, auditLog] =
    await Promise.all([
      admin
        .from("tenants")
        .select("id, company_name, license_tier, license_status, license_start, license_end, created_at")
        .eq("id", tenantId)
        .maybeSingle(),
      fetchAll((from, to) =>
        admin
          .from("strategic_plans")
          .select("*")
          .eq("tenant_id", tenantId)
          .order("created_at", { ascending: false })
          .order("id")
          .range(from, to),
      ),
      fetchAll((from, to) =>
        admin
          .from("org_positions")
          .select("*")
          .eq("tenant_id", tenantId)
          .order("sort_order", { ascending: true })
          .order("id")
          .range(from, to),
      ),
      fetchAll((from, to) =>
        admin.from("scorecards").select("*").eq("tenant_id", tenantId).order("id").range(from, to),
      ),
      fetchAll((from, to) =>
        admin.from("scorecard_rows").select("*").eq("tenant_id", tenantId).order("id").range(from, to),
      ),
      fetchAll((from, to) =>
        admin
          .from("users")
          .select("id, email, full_name, role, department, status, created_at")
          .eq("tenant_id", tenantId)
          .order("id")
          .range(from, to),
      ),
      // Oldest first, so an entry written while the export runs is added at
      // the end instead of shifting every page after it.
      fetchAll((from, to) =>
        admin
          .from("audit_log")
          .select("*")
          .eq("tenant_id", tenantId)
          .order("timestamp", { ascending: true })
          .order("id")
          .range(from, to),
      ),
    ]);
  if (tenantError) throw tenantError;
  if (!tenant) throw new Error("Tenant not found");

  const tables = {
    strategic_plans: strategicPlans,
    org_positions: orgPositions,
    scorecards,
    scorecard_rows: scorecardRows,
    users,
    audit_log: auditLog,
  };
  const exportPayload = {
    exported_at: new Date().toISOString(),
    exported_by: user.email,
    row_counts: Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.length])),
    tenant,
    ...tables,
  };

  // A dedicated bucket, not company-documents — that bucket's storage RLS
  // is intentionally tenant-wide read (KPI evidence, plan documents), which
  // would let any tenant member download this admin-only export directly.
  // See 0038_isolate_tenant_data_exports_bucket.sql.
  const path = `${tenantId}/tenant-export-${Date.now()}.json`;
  const { error: uploadError } = await admin.storage
    .from("tenant-data-exports")
    .upload(path, Buffer.from(JSON.stringify(exportPayload, null, 2), "utf-8"), { contentType: "application/json" });
  if (uploadError) throw uploadError;

  await writeAuditLog(admin, {
    tenant_id: tenantId,
    user_id: user.id,
    action: "export_tenant_data",
    resource_type: "tenant",
    resource_id: tenantId,
    old_value: null,
    new_value: { path },
  });

  const { data: signed, error: signError } = await admin.storage
    .from("tenant-data-exports")
    .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
  if (signError) throw signError;

  return { url: signed.signedUrl };
}
