import type { BusinessProfileDraft } from "./actions";

type SavedState = { planId: string; lastSavedAt: string };
type SaveDraft = (
  planId: string | null,
  draft: BusinessProfileDraft,
  basedOn: (string | null)[],
  savedAt: string,
) => Promise<SavedState>;

/**
 * Runs one form's saves one after another. Each save names the saved-at time
 * it is based on: the server refuses anything older than the stored plan,
 * taking it for a stale tab.
 *
 * A save that seems to have failed may still have reached the database, with
 * only its reply lost on the way. That is why the form picks the saved-at
 * time itself: later saves also name the times of the unanswered ones, so the
 * server can tell the form's own save from someone else's.
 */
export function createDraftSaver(
  saveDraft: SaveDraft,
  initial: { planId: string | null; lastSavedAt: string | null; draft: BusinessProfileDraft },
) {
  let { planId } = initial;
  let basedOn = [initial.lastSavedAt];
  let savedDraft = JSON.stringify(initial.draft);
  let previousSave: Promise<unknown> = Promise.resolve();

  return {
    hasChanges: (draft: BusinessProfileDraft) => JSON.stringify(draft) !== savedDraft,

    /** getDraft is read when this save's turn comes, so it sends the latest answers. */
    save(getDraft: () => BusinessProfileDraft): Promise<SavedState> {
      const thisSave = previousSave.then(async () => {
        const draft = getDraft();
        const savedAt = new Date().toISOString();
        const knownTimes = basedOn;
        basedOn = [...knownTimes, savedAt];
        const saved = await saveDraft(planId, draft, knownTimes, savedAt);
        planId = saved.planId;
        basedOn = [saved.lastSavedAt];
        savedDraft = JSON.stringify(draft);
        return saved;
      });
      previousSave = thisSave.catch(() => {});
      return thisSave;
    },
  };
}
