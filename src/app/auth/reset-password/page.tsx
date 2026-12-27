import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import ResetPasswordForm from "./ResetPasswordForm";

export default async function ResetPasswordPage() {
  const supabase = await createClient();

  // Supabase refuses a password change at aal1 once a factor exists, and a
  // reset link always starts an aal1 session. listFactors() asks the server,
  // as the challenge page does, so the two can't disagree and loop.
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel === "aal1") {
    const { data: factors } = await supabase.auth.mfa.listFactors();
    if (factors?.totp.length) redirect("/auth/mfa-challenge?next=/auth/reset-password");
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-navy px-4">
      <div className="w-full max-w-sm rounded-lg bg-white p-8 shadow-xl">
        <div className="mb-6 text-center">
          <h1 className="text-xl font-bold text-navy">Set your password</h1>
        </div>

        <ResetPasswordForm />
      </div>
    </div>
  );
}
