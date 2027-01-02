// How many searches of a provider's monthly free tier are already used.
//
// The free tier belongs to the operator's API key, so it is counted across ALL
// users. Counting per user gave every account its own free allowance while the
// provider billed the operator for everything past the first.
//
// File name starts with "_" so Cloudflare Pages Functions skips it from routing.

// llm_request_log.provider values that draw on the same Google Search grounding
// quota: the shared search endpoint and Gemini's own search tool.
const GROUNDING_POOL = ["gemini-grounding", "google"];

const poolOf = (pricingKey) => (GROUNDING_POOL.includes(pricingKey) ? GROUNDING_POOL : [pricingKey]);

// Counted from the request log (kept 90 days), which has an index on
// created_at. Months are UTC, like the usage tables; the provider's own reset
// time may differ by some hours. A failed count returns 0, i.e. "still free":
// search billing must not fail a request whose answer was already delivered.
export async function countMonthlySearches(db, pricingKey) {
  const pool = poolOf(pricingKey);
  try {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(search_requests), 0) AS n FROM llm_request_log
         WHERE created_at >= ? AND provider IN (${pool.map(() => "?").join(", ")})`
      )
      .bind(`${new Date().toISOString().slice(0, 7)}-01 00:00:00`, ...pool)
      .first();
    return row?.n || 0;
  } catch (e) {
    console.error("[search-quota] count failed:", e?.message || e);
    return 0;
  }
}
