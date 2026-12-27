import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { BusinessProfileDraft } from "./actions";
import { createDraftSaver } from "./draft-saver";

const draft = (vision: string) => ({ vision }) as BusinessProfileDraft;

/**
 * Behaves like saveBusinessProfileDraft: refuses a save not based on the
 * stored plan. While `lost` is "reply" a save is stored but the form gets an
 * error; a lost "request" never reaches the server.
 */
function fakeServer() {
  let stored: { planId: string; lastSavedAt: string; vision: string } | null = null;
  const server = {
    lost: null as null | "reply" | "request",
    stored: () => stored,
    save: vi.fn(async (_planId: string | null, data: BusinessProfileDraft, basedOn: (string | null)[], savedAt: string) => {
      vi.advanceTimersByTime(1000);
      if (server.lost === "request") throw new Error("offline");
      if (stored && !basedOn.includes(stored.lastSavedAt)) throw new Error("conflict");
      stored = { planId: "plan-1", lastSavedAt: savedAt, vision: data.vision };
      if (server.lost === "reply") throw new Error("offline");
      return { planId: stored.planId, lastSavedAt: stored.lastSavedAt };
    }),
  };
  return server;
}

const blank = { planId: null, lastSavedAt: null, draft: draft("") };
/** The clock moves on by a second with each save. */
const T = (seconds: number) => new Date(seconds * 1000).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ now: 0, toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createDraftSaver", () => {
  it("has nothing to save until an answer changes, and again after each successful save", async () => {
    const saver = createDraftSaver(fakeServer().save, blank);
    expect(saver.hasChanges(draft(""))).toBe(false);
    expect(saver.hasChanges(draft("A"))).toBe(true);
    await saver.save(() => draft("A"));
    expect(saver.hasChanges(draft("A"))).toBe(false);
    expect(saver.hasChanges(draft("B"))).toBe(true);
  });

  it("does not conflict with itself when Save Progress is pressed while the timer's first save is running", async () => {
    const server = fakeServer();
    const saver = createDraftSaver(server.save, blank);
    let current = draft("A");
    const timerSave = saver.save(() => current);
    const buttonSave = saver.save(() => current);
    current = draft("B");

    await expect(Promise.all([timerSave, buttonSave])).resolves.toEqual([
      { planId: "plan-1", lastSavedAt: T(0) },
      { planId: "plan-1", lastSavedAt: T(1) },
    ]);
    expect(server.save.mock.calls.map(([planId, , basedOn]) => [planId, basedOn])).toEqual([
      [null, [null]],
      ["plan-1", [T(0)]],
    ]);
    expect(server.stored()?.vision).toBe("B");
  });

  it("is refused once another tab has saved, and keeps its changes marked as unsaved", async () => {
    const server = fakeServer();
    const opened = await server.save(null, draft("Monday"), [null], T(0));
    const officeTab = createDraftSaver(server.save, { ...opened, draft: draft("Monday") });
    const homeTab = createDraftSaver(server.save, { ...opened, draft: draft("Monday") });

    await homeTab.save(() => draft("Rewritten"));
    await expect(officeTab.save(() => draft("Monday, edited"))).rejects.toThrow("conflict");
    await expect(officeTab.save(() => draft("Monday, edited"))).rejects.toThrow("conflict");
    expect(officeTab.hasChanges(draft("Monday, edited"))).toBe(true);
    expect(server.stored()?.vision).toBe("Rewritten");
  });

  it.each(["reply", "request"] as const)("saves again after saves whose %s got lost, from the first one on", async (lost) => {
    const server = fakeServer();
    const saver = createDraftSaver(server.save, blank);
    server.lost = lost;
    await expect(saver.save(() => draft("A"))).rejects.toThrow("offline");
    await expect(saver.save(() => draft("B"))).rejects.toThrow("offline");
    server.lost = null;

    await expect(saver.save(() => draft("C"))).resolves.toEqual({ planId: "plan-1", lastSavedAt: T(2) });
    await saver.save(() => draft("D"));
    expect(server.stored()?.vision).toBe("D");
  });

  it("does not take another tab's save for its own lost one", async () => {
    const server = fakeServer();
    const opened = await server.save(null, draft("Monday"), [null], T(0));
    const officeTab = createDraftSaver(server.save, { ...opened, draft: draft("Monday") });
    const homeTab = createDraftSaver(server.save, { ...opened, draft: draft("Monday") });

    server.lost = "request";
    await expect(officeTab.save(() => draft("Edited"))).rejects.toThrow("offline");
    server.lost = null;
    await homeTab.save(() => draft("Rewritten"));
    await expect(officeTab.save(() => draft("Edited"))).rejects.toThrow("conflict");
    expect(server.stored()?.vision).toBe("Rewritten");
  });
});
