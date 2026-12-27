"use server";

import * as Sentry from "@sentry/nextjs";
import { revalidatePath } from "next/cache";
import { requireCompanyAdminForPlan } from "./shared";
import { createAdminClient } from "@/lib/supabase/admin";
import { buildPlanDocumentModel } from "@/lib/plan-document-model";
import { renderPlanDocx } from "@/lib/plan-document-docx";
import { renderPlanPdf } from "@/lib/plan-document-pdf";
import { writeAuditLog } from "@/lib/audit-log";

// Keep only the 3 most recent generated files per format, per plan.
const MAX_VERSIONS_PER_TYPE = 3;
const SIGNED_URL_TTL_SECONDS = 60 * 60;

async function pruneOldVersions(
  admin: ReturnType<typeof createAdminClient>,
  planId: string,
  documentType: "pdf" | "docx",
) {
  const { data: existing } = await admin
    .from("plan_documents")
    .select("id, file_url")
    .eq("plan_id", planId)
    .eq("document_type", documentType)
    .order("generated_at", { ascending: false });

  const stale = (existing ?? []).slice(MAX_VERSIONS_PER_TYPE);
  if (stale.length === 0) return;

  await admin.storage.from("company-documents").remove(stale.map((d) => d.file_url));
  await admin
    .from("plan_documents")
    .delete()
    .in(
      "id",
      stale.map((d) => d.id),
    );
}

export async function downloadStrategicPlan(planId: string): Promise<{ docxUrl: string; pdfUrl?: string }> {
  const { user, plan } = await requireCompanyAdminForPlan(planId);
  const admin = createAdminClient();

  const model = await buildPlanDocumentModel(planId, plan.tenant_id);

  const timestamp = Date.now();
  const docxPath = `${plan.tenant_id}/strategic-plan-documents/${planId}-${timestamp}.docx`;

  async function saveDocx() {
    const { error } = await admin.storage.from("company-documents").upload(docxPath, await renderPlanDocx(model), {
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    if (error) throw error;
  }

  // The PDF needs a browser on the server, which can fail on its own. The
  // Word file is still worth having then, so this reports instead of throwing.
  async function savePdf(): Promise<string | null> {
    const path = `${plan.tenant_id}/strategic-plan-documents/${planId}-${timestamp}.pdf`;
    try {
      const { error } = await admin.storage
        .from("company-documents")
        .upload(path, await renderPlanPdf(model), { contentType: "application/pdf" });
      if (error) throw error;
      return path;
    } catch (err) {
      Sentry.captureException(err, { extra: { context: "plan PDF export", planId } });
      return null;
    }
  }

  const [pdfPath] = await Promise.all([savePdf(), saveDocx()]);

  const documents = [{ document_type: "docx", file_url: docxPath }];
  if (pdfPath) documents.push({ document_type: "pdf", file_url: pdfPath });
  const { error: logError } = await admin
    .from("plan_documents")
    .insert(documents.map((d) => ({ ...d, tenant_id: plan.tenant_id, plan_id: planId, generated_by: user.id })));
  if (logError) throw logError;

  await pruneOldVersions(admin, planId, "docx");
  await pruneOldVersions(admin, planId, "pdf");

  await writeAuditLog(admin, {
    tenant_id: plan.tenant_id,
    user_id: user.id,
    action: "export_plan_document",
    resource_type: "strategic_plan",
    resource_id: planId,
    old_value: null,
    new_value: { docx_path: docxPath, pdf_path: pdfPath },
  });

  const signedUrl = async (path: string) => {
    const { data, error } = await admin.storage.from("company-documents").createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
    if (error) throw error;
    return data.signedUrl;
  };
  const [docxUrl, pdfUrl] = await Promise.all([signedUrl(docxPath), pdfPath ? signedUrl(pdfPath) : undefined]);

  revalidatePath(`/dashboard/plan/${planId}`);
  return { docxUrl, pdfUrl };
}
