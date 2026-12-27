"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { parseAuthHash } from "@/lib/auth-hash";
import { revokeOtherSessions } from "./actions";
import { actionErrorMessage } from "@/lib/user-error";

const inputClass =
  "mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-gold focus:outline-none focus:ring-1 focus:ring-gold";

// True when there is a session to set a password for. What the link itself says
// wins over a session already in this browser: falling back to that one for a
// failed invite would change the password of whoever is signed in here.
async function openLinkSession(): Promise<boolean> {
  const { tokens, failed } = parseAuthHash(window.location.hash);
  if (tokens || failed) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  if (failed) return false;

  const supabase = createClient();
  if (tokens) {
    const { error } = await supabase.auth.setSession(tokens);
    return !error;
  }
  const { data } = await supabase.auth.getUser();
  return !!data.user;
}

export default function ResetPasswordForm() {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [hasSession, setHasSession] = useState(false);

  // Kept across effect re-runs: the tokens can be read from the address once.
  const linkSession = useRef<Promise<boolean> | null>(null);

  useEffect(() => {
    linkSession.current ??= openLinkSession().catch(() => false);
    linkSession.current.then((opened) => {
      setHasSession(opened);
      setCheckingSession(false);
    });
  }, []);

  const handleSubmit = (formData: FormData) => {
    setError(null);
    const password = String(formData.get("password") ?? "");
    const confirmPassword = String(formData.get("confirm_password") ?? "");

    if (password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    startTransition(async () => {
      try {
        const supabase = createClient();
        const { error } = await supabase.auth.updateUser({ password });
        if (error) throw error;

        // Best-effort — awaited so it actually runs before navigation, but
        // errors are swallowed inside the action itself: if this fails, the
        // password change already succeeded and shouldn't be blocked.
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData.session?.access_token) {
          await revokeOtherSessions(sessionData.session.access_token);
        }

        router.push("/");
      } catch (err) {
        setError(actionErrorMessage(err));
      }
    });
  };

  if (checkingSession) {
    return <p className="text-sm text-gray-500">Checking the link…</p>;
  }

  if (!hasSession) {
    return (
      <p className="text-sm text-red-600">
        This link is invalid or has expired. If you were invited, ask your administrator to send the invite again.
        Otherwise, use &ldquo;Forgot password&rdquo; on the login page to get a new link.
      </p>
    );
  }

  return (
    <form action={handleSubmit} className="space-y-4">
      {error && <div className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      <div>
        <label htmlFor="password" className="block text-sm font-medium text-gray-700">
          New password
        </label>
        <input id="password" name="password" type="password" required minLength={8} className={inputClass} />
      </div>
      <div>
        <label htmlFor="confirm_password" className="block text-sm font-medium text-gray-700">
          Confirm new password
        </label>
        <input
          id="confirm_password"
          name="confirm_password"
          type="password"
          required
          minLength={8}
          className={inputClass}
        />
      </div>

      <button
        type="submit"
        disabled={isPending}
        className="w-full rounded-md bg-navy px-3 py-2 text-sm font-semibold text-white hover:bg-navy-light disabled:opacity-50"
      >
        {isPending ? "Updating…" : "Update password"}
      </button>
    </form>
  );
}
