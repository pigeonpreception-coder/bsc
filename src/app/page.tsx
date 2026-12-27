import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";

export default async function HomePage() {
  const user = await getCurrentUser();

  // Middleware only lets a signed-in visitor reach this page, and sends them
  // back here from /login. So a blocked user can't go to /login directly.
  if (!user) redirect("/auth/signed-out");

  redirect(user.role === "super_admin" ? "/admin" : "/dashboard");
}
