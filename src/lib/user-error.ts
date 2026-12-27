const DIGEST_PREFIX = "USER_ERROR;";

/**
 * An error whose message is written for the person using the app. In
 * production Next.js replaces the message of anything a Server Action throws,
 * but passes an error's own digest to the browser unchanged, so the message
 * travels in the digest. Never put a database or other internal message in one.
 */
export class UserError extends Error {
  readonly digest: string;

  constructor(message: string) {
    super(message);
    this.name = "UserError";
    this.digest = DIGEST_PREFIX + message;
  }
}

/** Goes by the digest, not the class: what reaches the browser is a plain Error. */
export function isUserError(err: unknown): err is Error & { digest: string } {
  return err instanceof Error && "digest" in err && String(err.digest).startsWith(DIGEST_PREFIX);
}

/**
 * The text to show for an error caught around a Server Action call. For
 * browser code: on the server an internal error has no digest yet, and its own
 * message would be returned.
 */
export function actionErrorMessage(err: unknown, fallback = "Something went wrong. Please try again."): string {
  if (isUserError(err)) return err.digest.slice(DIGEST_PREFIX.length);
  // Any digest, even an empty one, means the error came from the server.
  if (err instanceof Error && !("digest" in err)) return err.message || fallback;
  return fallback;
}

// Supabase Auth refusals that tell the person what to do differently.
const AUTH_ADVICE_CODES = ["weak_password", "email_address_invalid", "validation_failed", "over_email_send_rate_limit"];

/** Lets the person see a Supabase Auth error they can act on, and leaves any other as it is. */
export function authErrorForUser<T extends { code?: string; message: string }>(error: T): T | UserError {
  return AUTH_ADVICE_CODES.includes(error.code ?? "") ? new UserError(error.message) : error;
}
