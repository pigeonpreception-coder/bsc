import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/client", () => ({ createClient: vi.fn() }));
const { withoutSlot, withSlotFile } = await import("./SupportingDocumentsList");

describe("a document that finishes uploading after the list has changed", () => {
  const first = { url: "", fileName: "" };
  const uploading = { url: "", fileName: "" };
  const last = { url: "t/last.pdf", fileName: "last.pdf" };

  it("lands in its own slot when one above it was removed", () => {
    const remaining = withoutSlot([first, uploading, last], first);
    expect(withSlotFile(remaining, uploading, "t/new.pdf", "new.pdf")).toEqual([{ url: "t/new.pdf", fileName: "new.pdf" }, last]);
  });

  it("is dropped when its own slot was removed", () => {
    const remaining = withoutSlot([first, uploading, last], uploading);
    expect(withSlotFile(remaining, uploading, "t/new.pdf", "new.pdf")).toEqual([first, last]);
  });
});
