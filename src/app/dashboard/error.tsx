"use client";

import { useEffect } from "react";
import * as Sentry from "@sentry/nextjs";

// Keeps the dashboard's own navigation on screen when one of its pages fails.
export default function DashboardError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    // One with a digest comes from the server, which has reported the original.
    if (!(error instanceof Error && "digest" in error)) Sentry.captureException(error);
  }, [error]);

  return (
    <div className="mx-auto max-w-md rounded-lg border border-gray-200 bg-white p-6 text-center">
      <h1 className="text-lg font-semibold text-navy">This page could not be loaded</h1>
      <p className="mt-2 text-sm text-gray-500">
        The error has been reported. Please try again. If it keeps happening, contact your administrator.
      </p>
      <button
        type="button"
        onClick={() => retry()}
        className="mt-4 rounded-md bg-navy px-4 py-2 text-sm font-semibold text-white hover:bg-navy-light"
      >
        Try again
      </button>
    </div>
  );
}
