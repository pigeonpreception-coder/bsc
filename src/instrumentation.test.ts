import { describe, it, expect, beforeEach, vi } from "vitest";

const { captureRequestErrorMock } = vi.hoisted(() => ({ captureRequestErrorMock: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ init: vi.fn(), captureRequestError: captureRequestErrorMock }));

const { onRequestError } = await import("./instrumentation");
const { UserError } = await import("@/lib/user-error");

const request = { path: "/signup", method: "POST", headers: {} };
const context = { routerKind: "App Router", routePath: "/signup", routeType: "action" };

describe("onRequestError", () => {
  beforeEach(() => {
    captureRequestErrorMock.mockReset();
  });

  it("does not report an expected refusal", () => {
    onRequestError(new UserError("Password must be at least 8 characters."), request, context);
    expect(captureRequestErrorMock).not.toHaveBeenCalled();
  });

  it("reports everything else, with its request details", () => {
    // Next.js has already given an ordinary error a digest by this point.
    const fault = Object.assign(new Error("relation does not exist"), { digest: "2873450462" });
    for (const error of [fault, { message: "duplicate key value" }, "text"]) {
      onRequestError(error, request, context);
      expect(captureRequestErrorMock).toHaveBeenLastCalledWith(error, request, context);
    }
  });
});
