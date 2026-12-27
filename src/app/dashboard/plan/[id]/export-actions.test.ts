import { describe, it, expect, beforeEach, vi } from "vitest";

const { captureExceptionMock, renderPdfMock, renderDocxMock, uploadMock, insertMock, writeAuditLogMock } = vi.hoisted(() => ({
  captureExceptionMock: vi.fn(),
  renderPdfMock: vi.fn(),
  renderDocxMock: vi.fn(),
  uploadMock: vi.fn(),
  insertMock: vi.fn(),
  writeAuditLogMock: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: captureExceptionMock }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("./shared", () => ({
  requireCompanyAdminForPlan: async () => ({ user: { id: "admin-1" }, plan: { tenant_id: "tenant-1" } }),
}));
vi.mock("@/lib/plan-document-model", () => ({ buildPlanDocumentModel: async () => ({}) }));
vi.mock("@/lib/plan-document-docx", () => ({ renderPlanDocx: renderDocxMock }));
vi.mock("@/lib/plan-document-pdf", () => ({ renderPlanPdf: renderPdfMock }));
vi.mock("@/lib/audit-log", () => ({ writeAuditLog: writeAuditLogMock }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    storage: {
      from: () => ({
        upload: uploadMock,
        createSignedUrl: async (path: string) => ({ data: { signedUrl: `signed:${path}` }, error: null }),
      }),
    },
    from: () => {
      const noOldVersions: { eq: () => typeof noOldVersions; order: () => Promise<{ data: unknown[] }> } = {
        eq: () => noOldVersions,
        order: async () => ({ data: [] }),
      };
      return { select: () => noOldVersions, insert: insertMock };
    },
  }),
}));

const { downloadStrategicPlan } = await import("./export-actions");

const savedTypes = () => insertMock.mock.calls[0][0].map((d: { document_type: string }) => d.document_type);

beforeEach(() => {
  vi.clearAllMocks();
  renderDocxMock.mockResolvedValue(Buffer.from("docx"));
  renderPdfMock.mockResolvedValue(Buffer.from("pdf"));
  uploadMock.mockResolvedValue({ error: null });
  insertMock.mockResolvedValue({ error: null });
});

describe("downloadStrategicPlan", () => {
  it("saves, records and offers both files", async () => {
    const result = await downloadStrategicPlan("plan-1");
    expect(result.docxUrl).toMatch(/^signed:tenant-1\/.*\.docx$/);
    expect(result.pdfUrl).toMatch(/^signed:tenant-1\/.*\.pdf$/);
    expect(savedTypes()).toEqual(["docx", "pdf"]);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it.each([
    ["can't be rendered", () => renderPdfMock.mockRejectedValue(new Error("no browser"))],
    [
      "can't be uploaded",
      () => uploadMock.mockImplementation(async (path: string) => ({ error: path.endsWith(".pdf") ? new Error("storage") : null })),
    ],
  ])("still offers the Word file, and reports the failure, when the PDF %s", async (_, breakPdf) => {
    breakPdf();
    const result = await downloadStrategicPlan("plan-1");
    expect(result.docxUrl).toMatch(/\.docx$/);
    expect(result.pdfUrl).toBeUndefined();
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(savedTypes()).toEqual(["docx"]);
    expect(writeAuditLogMock.mock.calls[0][1].new_value).toEqual({
      docx_path: expect.stringMatching(/\.docx$/),
      pdf_path: null,
    });
  });

  it("fails and records nothing when the Word file can't be made", async () => {
    renderDocxMock.mockRejectedValue(new Error("docx failed"));
    await expect(downloadStrategicPlan("plan-1")).rejects.toThrow("docx failed");
    expect(insertMock).not.toHaveBeenCalled();
  });
});
