import { type NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/middleware";

export async function middleware(request: NextRequest) {
  return await updateSession(request);
}

// Only image files at the root (public/) are skipped. Skipping a path also
// skips the Server Actions posted to it, so an extension on a nested path such
// as /admin/tenants/x.png must not be a way around the checks.
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|[^/]+\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
