"use client";

import { MAX_SUPPORTING_DOCUMENTS } from "./constants";
import FileUploadField from "./FileUploadField";

export type SupportingDocument = { url: string; fileName: string };

// A slot is known by its object, not by its place in the list: while a file
// uploads, removing a slot above it moves it up. The object is replaced only
// once its upload is done.
const slotKeys = new WeakMap<SupportingDocument, number>();
let nextSlotKey = 0;
function slotKey(slot: SupportingDocument): number {
  let key = slotKeys.get(slot);
  if (key === undefined) {
    key = nextSlotKey++;
    slotKeys.set(slot, key);
  }
  return key;
}

export const withoutSlot = (documents: SupportingDocument[], slot: SupportingDocument) => documents.filter((d) => d !== slot);
export const withSlotFile = (documents: SupportingDocument[], slot: SupportingDocument, url: string, fileName: string) =>
  documents.map((d) => (d === slot ? { url, fileName } : d));

export default function SupportingDocumentsList({
  tenantId,
  documents,
  onChange,
}: {
  tenantId: string;
  documents: SupportingDocument[];
  onChange: (update: (documents: SupportingDocument[]) => SupportingDocument[]) => void;
}) {
  // Updates apply to the current list, not the one from when an upload
  // started: another upload may have finished in between.
  const addSlot = () => onChange((prev) => [...prev, { url: "", fileName: "" }]);
  const removeSlot = (slot: SupportingDocument) => onChange((prev) => withoutSlot(prev, slot));
  const setSlot = (slot: SupportingDocument, url: string, fileName: string) =>
    onChange((prev) => withSlotFile(prev, slot, url, fileName));

  return (
    <div className="space-y-3">
      {documents.map((doc, index) => (
        <div key={slotKey(doc)} className="rounded-md border border-gray-100 bg-gray-50/50 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500">Additional Document #{index + 1}</span>
            <button type="button" onClick={() => removeSlot(doc)} className="text-xs text-red-600 hover:text-red-800">
              Remove
            </button>
          </div>
          <FileUploadField
            tenantId={tenantId}
            storageFolder="supporting-documents"
            label="Upload this document"
            path={doc.url || null}
            fileName={doc.fileName || null}
            onUploaded={(url, fileName) => setSlot(doc, url, fileName)}
            onRemoved={() => setSlot(doc, "", "")}
          />
        </div>
      ))}

      {documents.length < MAX_SUPPORTING_DOCUMENTS ? (
        <button
          type="button"
          onClick={addSlot}
          className="rounded-md border border-navy px-3 py-1.5 text-sm font-medium text-navy hover:bg-navy/5"
        >
          + Add Another Document
        </button>
      ) : (
        <p className="text-xs text-gray-500">
          Our AI reads up to {MAX_SUPPORTING_DOCUMENTS} supporting documents. Remove one to add another.
        </p>
      )}
    </div>
  );
}
