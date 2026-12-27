"use client";

import { useState, type ComponentProps } from "react";
import ActionButton from "@/components/ActionButton";
import { MAX_SUPPORTING_DOCUMENTS } from "@/app/dashboard/questionnaire/constants";

/** An ActionButton whose action returns the names of the uploaded files the AI could not use. */
export default function GenerateSectionsButton({
  action,
  ...buttonProps
}: Omit<ComponentProps<typeof ActionButton>, "action"> & { action: () => Promise<string[]> }) {
  const [unreadFiles, setUnreadFiles] = useState<string[]>([]);

  return (
    <div className="max-w-xs">
      <ActionButton {...buttonProps} action={async () => setUnreadFiles(await action())} />
      {unreadFiles.length > 0 && (
        <p className="mt-2 text-xs text-amber-600">
          Generated without these uploaded files, which could not be used: {unreadFiles.join(", ")}. The AI reads
          .docx, .pptx and PDF files that contain selectable text, and up to {MAX_SUPPORTING_DOCUMENTS} supporting
          documents.
        </p>
      )}
    </div>
  );
}
