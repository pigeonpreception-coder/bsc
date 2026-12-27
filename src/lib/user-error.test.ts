import { describe, it, expect } from "vitest";
import { UserError, actionErrorMessage, authErrorForUser, isUserError } from "./user-error";

const REDACTED = "Minified React error #441; visit https://react.dev/errors/441 for the full message";

/** What the browser gets in production: a new Error with a generic message and the server's digest. */
function asReceived(digest: string | undefined) {
  return Object.assign(new Error(REDACTED), { digest });
}

describe("actionErrorMessage", () => {
  it("recovers a UserError's message from the digest", () => {
    const message = 'Your license allows up to "10" users — please upgrade.\nThen try again.';
    expect(actionErrorMessage(asReceived(new UserError(message).digest))).toBe(message);
  });

  it("gives the same message for a UserError that was not redacted, as in development", () => {
    expect(actionErrorMessage(new UserError("Name is required."))).toBe("Name is required.");
  });

  it("gives the fallback for any other error from the server", () => {
    expect(actionErrorMessage(asReceived("2873450462"))).toBe("Something went wrong. Please try again.");
    expect(actionErrorMessage(asReceived("NEXT_REDIRECT;push;/login;307;"), "Save failed.")).toBe("Save failed.");
  });

  it("gives the fallback when the server sent an empty digest", () => {
    expect(actionErrorMessage(asReceived(""), "Save failed.")).toBe("Save failed.");
    expect(actionErrorMessage(asReceived(undefined), "Save failed.")).toBe("Save failed.");
  });

  it("gives an error raised in the browser its own message", () => {
    expect(actionErrorMessage(new TypeError("Failed to fetch"), "Save failed.")).toBe("Failed to fetch");
  });

  it("gives the fallback for an empty message and for anything that is not an Error", () => {
    for (const err of [new Error(""), "text", null, undefined, { message: "duplicate key value" }]) {
      expect(actionErrorMessage(err, "Save failed.")).toBe("Save failed.");
    }
  });
});

describe("isUserError", () => {
  it("recognizes a UserError before and after it crossed to the browser", () => {
    const err = new UserError("Not authorized");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("Not authorized");
    expect(isUserError(err)).toBe(true);
    expect(isUserError(asReceived(err.digest))).toBe(true);
  });

  it("does not recognize other errors", () => {
    for (const err of [new Error("USER_ERROR;x"), asReceived("2873450462"), asReceived(undefined), null, "USER_ERROR;x"]) {
      expect(isUserError(err)).toBe(false);
    }
  });
});

describe("authErrorForUser", () => {
  it("wraps a refusal the person can act on", () => {
    const wrapped = authErrorForUser(
      Object.assign(new Error("Password should be at least 8 characters."), { code: "weak_password" }),
    );
    expect(isUserError(wrapped)).toBe(true);
    expect(wrapped.message).toBe("Password should be at least 8 characters.");
  });

  it("leaves an internal fault as it is", () => {
    const fault = Object.assign(new Error("Database error saving new user"), { code: "unexpected_failure" });
    const noCode = new Error("fetch failed");
    expect(authErrorForUser(fault)).toBe(fault);
    expect(authErrorForUser(noCode)).toBe(noCode);
  });
});
