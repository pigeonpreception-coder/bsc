const PAGE_SIZE = 1000;

/**
 * Reads every row of a query. Supabase cuts a response at 1,000 rows by
 * default without saying so, so the query is read page by page until a short
 * page comes back. `fetchPage` must end its ordering on a unique column
 * (normally `id`), or rows can repeat or go missing between pages. Throws on
 * the first error, so a failed read is never taken for an empty table.
 */
export async function fetchAll<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await fetchPage(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}
