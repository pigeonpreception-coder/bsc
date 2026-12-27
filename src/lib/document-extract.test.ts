import { describe, it, expect, vi } from "vitest";
import JSZip from "jszip";
import { buildUploadedDocumentContext, isPathOwnedByTenant, isPrivateOrReservedIp } from "./document-extract";

const { downloadMock } = vi.hoisted(() => ({ downloadMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ storage: { from: () => ({ download: downloadMock }) } }),
}));

describe("buildUploadedDocumentContext", () => {
  const plan = {
    tenant_id: "tenant-1",
    company_profile_url: null,
    strategic_plan_document_url: null,
    supporting_documents: null,
    website_url: null,
  };
  const supporting = (fileName: string) => ({ url: fileName && `tenant-1/supporting-documents/1700000000-${fileName}`, fileName });

  async function pptx(text: string): Promise<Blob> {
    const zip = new JSZip();
    zip.file("ppt/slides/slide1.xml", `<a:t>${text}</a:t>`);
    return new Blob([await zip.generateAsync({ type: "arraybuffer" })]);
  }

  it("names every upload it could not use, by its original file name", async () => {
    const readable = await pptx("Market research findings");
    downloadMock.mockImplementation(async (path: string) =>
      path.endsWith("missing.pdf") ? { data: null } : { data: path.endsWith(".pptx") ? readable : new Blob(["x"]) },
    );

    const { text, unreadFiles } = await buildUploadedDocumentContext({
      ...plan,
      company_profile_url: "tenant-1/company-profile/1700000000-Profile.doc",
      strategic_plan_document_url: "tenant-1/strategic-plan-draft/1700000000-2023-Strategic Plan.ppt",
      supporting_documents: [supporting("research.pptx"), supporting("missing.pdf")],
    });

    expect(text).toContain('supporting document "research.pptx":\nMarket research findings');
    expect(unreadFiles).toEqual(["Profile.doc", "2023-Strategic Plan.ppt", "missing.pdf"]);
  });

  it("reads the first five supporting documents, not counting empty slots, and names the rest", async () => {
    const readable = await pptx("Board paper");
    downloadMock.mockReset().mockResolvedValue({ data: readable });

    const { unreadFiles } = await buildUploadedDocumentContext({
      ...plan,
      supporting_documents: ["1.pptx", "", "2.pptx", "3.pptx", "4.pptx", "5.pptx", "6.pptx"].map(supporting),
    });

    expect(downloadMock).toHaveBeenCalledTimes(5);
    expect(unreadFiles).toEqual(["6.pptx"]);
  });

  it("has nothing to report when nothing was uploaded", async () => {
    expect(await buildUploadedDocumentContext(plan)).toEqual({ text: "", unreadFiles: [] });
  });
});

describe("isPathOwnedByTenant", () => {
  it("accepts a path under the tenant's own folder", () => {
    expect(isPathOwnedByTenant("tenant-1/onboarding/1700000000-profile.pdf", "tenant-1")).toBe(true);
  });

  it("rejects a path under a different tenant's folder", () => {
    expect(isPathOwnedByTenant("tenant-2/onboarding/1700000000-profile.pdf", "tenant-1")).toBe(false);
  });

  it("rejects a prefix collision (tenant-1 vs tenant-10) — requires an exact segment match", () => {
    expect(isPathOwnedByTenant("tenant-10/onboarding/file.pdf", "tenant-1")).toBe(false);
  });

  it("rejects a bare path with no folder segment at all", () => {
    expect(isPathOwnedByTenant("tenant-1", "tenant-1")).toBe(false);
  });

  it("rejects a path that climbs out of the tenant folder with a .. segment", () => {
    expect(isPathOwnedByTenant("tenant-1/../tenant-2/secret.pdf", "tenant-1")).toBe(false);
  });
});

describe("isPrivateOrReservedIp", () => {
  it("accepts a normal public IPv4 address", () => {
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
  });

  it("rejects loopback", () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
  });

  it("rejects RFC1918 private ranges", () => {
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.5.5")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.1")).toBe(true);
  });

  it("rejects link-local, including the cloud metadata address", () => {
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
  });

  it("does not treat a public address in the 172.x range outside 172.16.0.0/12 as private", () => {
    expect(isPrivateOrReservedIp("172.32.0.1")).toBe(false);
  });

  it("rejects IPv6 loopback and unique-local", () => {
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("fd00::1")).toBe(true);
  });

  it("fails closed on an unparseable address", () => {
    expect(isPrivateOrReservedIp("not-an-ip")).toBe(true);
  });
});
