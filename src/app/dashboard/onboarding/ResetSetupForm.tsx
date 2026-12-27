"use client";

import { useState, useTransition } from "react";
import { resetOrgSetup } from "./actions";
import { actionErrorMessage } from "@/lib/user-error";

export default function ResetSetupForm({
  companyName,
  counts,
}: {
  companyName: string;
  counts: { total: number; locked: number; inReview: number };
}) {
  const [confirmName, setConfirmName] = useState("");
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const canSubmit = confirmName.trim() === companyName.trim();

  const handleReset = () => {
    setError(null);
    startTransition(async () => {
      try {
        await resetOrgSetup(confirmName);
      } catch (err) {
        setError(actionErrorMessage(err));
      }
    });
  };

  return (
    <div className="rounded-lg border-2 border-red-200 bg-red-50 p-6">
      <h2 className="text-sm font-semibold text-red-700">Reset &amp; redo setup</h2>
      <p className="mt-1 text-sm text-red-700">
        This deletes every scorecard and reopens the setup wizard so they can be generated again. Your organisation
        chart is kept, and people stay linked to their positions. You will permanently lose:
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-red-700">
        <li>
          Every scorecard, the corporate one included: {counts.total} in total, {counts.locked} approved and locked,{" "}
          {counts.inReview} waiting for review.
        </li>
        <li>Every result entered so far, and the links to its supporting evidence.</li>
        <li>Every approval, with the approved versions on record.</li>
        <li>The performance scores and history behind the trend charts.</li>
      </ul>
      <p className="mt-2 text-sm font-semibold text-red-700">This cannot be undone.</p>

      <div className="mt-3 space-y-2">
        <div>
          <label htmlFor="reset-confirm-name" className="block text-xs font-medium text-red-700">
            Type <span className="font-mono">{companyName}</span> to confirm
          </label>
          <input
            id="reset-confirm-name"
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
            autoComplete="off"
            className="mt-1 w-full rounded border border-red-300 bg-white px-2 py-1.5 text-sm focus:border-red-500 focus:outline-none"
          />
        </div>
        <button
          type="button"
          disabled={!canSubmit || isPending}
          onClick={handleReset}
          className="rounded-md bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isPending ? "Resetting…" : "Delete all scorecards and redo setup"}
        </button>
      </div>

      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
