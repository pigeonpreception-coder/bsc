import { describe, it, expect } from "vitest";
import { parseAuthHash } from "./auth-hash";

describe("parseAuthHash", () => {
  it("reads the session an invite link carries", () => {
    expect(parseAuthHash("#access_token=a.b.c&expires_in=3600&refresh_token=r1&token_type=bearer&type=invite")).toEqual({
      tokens: { access_token: "a.b.c", refresh_token: "r1" },
      failed: false,
    });
  });

  it("recognises an expired link", () => {
    expect(parseAuthHash("#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid")).toEqual({
      tokens: null,
      failed: true,
    });
  });

  it("finds nothing in an ordinary address, and ignores half a session", () => {
    for (const hash of ["", "#", "#section-2", "#access_token=a.b.c"]) {
      expect(parseAuthHash(hash)).toEqual({ tokens: null, failed: false });
    }
  });
});
