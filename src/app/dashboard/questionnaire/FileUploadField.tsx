"use client";

import { useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";

// The formats document-extract.ts can read. Older .doc and .ppt files can't be.
const ACCEPTED_EXTENSIONS = [".pdf", ".docx", ".pptx"];
const MAX_SIZE_BYTES = 20 * 1024 * 1024;

export default function FileUploadField({
  tenantId,
  storageFolder,
  label,
  description,
  path,
  fileName,
  onUploaded,
  onRemoved,
}: {
  tenantId: string;
  storageFolder: string;
  label: string;
  description?: string;
  path: string | null;
  fileName: string | null;
  onUploaded: (path: string, fileName: string, fileSize: number) => void;
  onRemoved: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);

    const ext = "." + file.name.split(".").pop()?.toLowerCase();
    if (!ACCEPTED_EXTENSIONS.includes(ext)) {
      setError("Only PDF, .docx and .pptx files can be read. Save this file in one of these formats and upload it again.");
      if (inputRef.current) inputRef.current.value = "";
      return;
    }
    if (file.size > MAX_SIZE_BYTES) {
      setError("File is too large — maximum size is 20MB.");
      if (inputRef.current) inputRef.current.value = "";
      return;
    }

    setIsUploading(true);
    const supabase = createClient();
    const storagePath = `${tenantId}/${storageFolder}/${Date.now()}-${file.name}`;

    const { error: uploadError } = await supabase.storage
      .from("company-documents")
      .upload(storagePath, file);

    setIsUploading(false);
    if (uploadError) {
      setError(uploadError.message);
      return;
    }

    onUploaded(storagePath, file.name, file.size);
    if (inputRef.current) inputRef.current.value = "";
  };

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700">{label}</label>
      {description && <p className="text-xs text-gray-500">{description}</p>}

      {fileName && path ? (
        <div className="mt-2 flex items-center justify-between rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
          <span className="truncate text-gray-700">{fileName}</span>
          <button type="button" onClick={onRemoved} className="ml-3 text-red-600 hover:text-red-800">
            Remove
          </button>
        </div>
      ) : (
        <>
          <input
            ref={inputRef}
            type="file"
            accept={ACCEPTED_EXTENSIONS.join(",")}
            disabled={isUploading}
            onChange={handleFileChange}
            className="mt-1 w-full text-sm text-gray-600 file:mr-3 file:rounded-md file:border-0 file:bg-navy file:px-3 file:py-2 file:text-sm file:font-semibold file:text-white hover:file:bg-navy-light"
          />
          <p className="mt-1 text-xs text-gray-500">
            PDF, .docx or .pptx, up to 20MB. If you have an older .doc or .ppt file, save it as .docx, .pptx or PDF
            first.
          </p>
        </>
      )}

      {isUploading && <p className="mt-1 text-xs text-gray-500">Uploading…</p>}
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}
