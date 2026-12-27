export type AuthHash = {
  tokens: { access_token: string; refresh_token: string } | null;
  /** The link itself reported a problem, for example that it has expired. */
  failed: boolean;
};

/**
 * Reads what Supabase puts after the # of a link that can't use PKCE. Invites
 * are the case that matters: they are opened by someone other than the person
 * who requested them. The browser client only accepts PKCE links and ignores
 * these, so the page has to start the session itself.
 */
export function parseAuthHash(hash: string): AuthHash {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const access_token = params.get("access_token");
  const refresh_token = params.get("refresh_token");
  return {
    tokens: access_token && refresh_token ? { access_token, refresh_token } : null,
    failed: params.has("error") || params.has("error_code"),
  };
}
