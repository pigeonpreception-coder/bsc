import { describe, it, expect, vi } from "vitest";
import { fetchAll } from "./fetch-all";

function pagesOf(total: number) {
  const table = Array.from({ length: total }, (_, id) => ({ id }));
  return vi.fn(async (from: number, to: number) => ({ data: table.slice(from, to + 1), error: null }));
}

describe("fetchAll", () => {
  it("reads past the 1,000-row cap, in order and without gaps", async () => {
    const fetchPage = pagesOf(2500);
    const rows = await fetchAll(fetchPage);
    expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 2500 }, (_, i) => i));
    expect(fetchPage.mock.calls).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]);
  });

  it("asks for one more page when the last one is exactly full", async () => {
    const fetchPage = pagesOf(1000);
    expect(await fetchAll(fetchPage)).toHaveLength(1000);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("returns an empty list for an empty table", async () => {
    expect(await fetchAll(pagesOf(0))).toEqual([]);
  });

  it("throws when a later page fails, rather than returning the rows read so far", async () => {
    const full = Array.from({ length: 1000 }, (_, id) => ({ id }));
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: full, error: null })
      .mockResolvedValueOnce({ data: null, error: new Error("statement timeout") });
    await expect(fetchAll(fetchPage)).rejects.toThrow("statement timeout");
  });
});
