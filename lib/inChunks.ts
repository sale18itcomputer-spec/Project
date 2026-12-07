/**
 * Run a PostgREST `.in(column, ids)` query in batches.
 *
 * `.in()` puts every id in the request URL. Each UUID adds ~37 characters, and the
 * API gateway rejects URLs over ~24 KB with "400 Bad Request". At 623 journal entries
 * the Journal Entries tab crossed that limit (Dec 2026), and the ledger-wide
 * reports (Trial Balance, Balance Sheet, P&L, Cash Flow) send the same shape of
 * request. Batching keeps every URL small no matter how big the ledger grows, and
 * also keeps each response far below the API's max-rows cap.
 *
 * `run` builds the query for one batch of ids. Any batch error throws, so a
 * failed batch can never silently produce a partial (wrong) total.
 */
export const IN_CHUNK_SIZE = 150; // 150 UUIDs ≈ 5.6 KB of URL

export async function selectInChunks<T = any>(
    ids: readonly string[],
    run: (chunk: string[]) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
    size: number = IN_CHUNK_SIZE,
): Promise<T[]> {
    const unique = Array.from(new Set(ids));
    if (unique.length === 0) return [];
    const batches: string[][] = [];
    for (let i = 0; i < unique.length; i += size) batches.push(unique.slice(i, i + size));
    const results = await Promise.all(batches.map(async batch => {
        const { data, error } = await run(batch);
        if (error) throw new Error(error.message);
        return data ?? [];
    }));
    return results.flat();
}
