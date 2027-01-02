// Cancelling a pre-debit when the request it reserved budget for never got
// served.
//
// File name starts with "_" so Cloudflare Pages Functions skips it from
// routing. It's importable as a regular module.
//
// chat/stream.js reserves the estimated cost BEFORE calling upstream, so
// concurrent requests cannot race past the monthly cap. On success
// reconcileUsage() rewrites that reservation with the measured usage. Until
// 2026-12-06 nothing rewrote it on failure: an upstream 402, a missing key or
// a mid-stream error left the full estimate charged to the user's monthly cap
// for a request that returned no answer. With best.gemini at $0.75/$3.75 and a
// 1500-token output ceiling, that was 6000 µ$ ($0.006) per failed attempt
// against a $3.00 cap — invisible per request, and permanent.

// The writes that undo one pre-debit, as data so they can be asserted in a
// test without a database.
//
// Order matters: usage_daily is adjusted BEFORE the usage_monthly row is
// deleted. reconcileUsage() reaches usage_daily through a subquery on
// usage_monthly, which would find nothing if the row were already gone — so
// the user id is passed in explicitly instead of being looked up.
//
// max(0, …) because a refund must never drive a total negative: the daily row
// is shared by every request that day, and a double refund (a retry, a
// best-effort write that actually landed) would otherwise hand the user back
// budget they did spend.
export function refundPlan({ rowId, userId, estimatedMicro, today }) {
  return [
    {
      sql:
        "UPDATE usage_daily SET total_cost_micro = max(0, total_cost_micro - ?), " +
        "request_count = max(0, request_count - 1) WHERE user_id = ? AND date = ?",
      binds: [estimatedMicro, userId, today],
    },
    {
      sql: "DELETE FROM usage_monthly WHERE id = ?",
      binds: [rowId],
    },
  ];
}

// Today's date in the same form preDebitUsage/reconcileUsage use, so the
// refund hits the row the pre-debit created.
export function todayUtc(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

// Undo a pre-debit. Best-effort by design: this runs on a path that is already
// returning an error to the user, and a failed refund must not replace that
// error with a different one. Returns whether the writes went through, so a
// caller that cares can log it.
export async function refundPreDebit(db, { rowId, userId, estimatedMicro, now = Date.now() }) {
  // No row id means the pre-debit itself did not land (preDebitUsage returns
  // undefined when D1 reports no last_row_id) — there is nothing to undo.
  if (!db || !rowId || !userId) return false;
  if (!Number.isFinite(estimatedMicro) || estimatedMicro <= 0) return false;
  try {
    const plan = refundPlan({ rowId, userId, estimatedMicro, today: todayUtc(now) });
    await db.batch(plan.map((s) => db.prepare(s.sql).bind(...s.binds)));
    return true;
  } catch {
    return false;
  }
}

// How a finished stream should settle its pre-debit.
//
//   "reconcile"  usage was reported: bill the measured amount.
//   "refund"     nothing was delivered: cancel the reservation.
//   "keep"       bytes reached the client but no usage was parsed. Neither
//                figure is knowable, so the estimate stands. Refunding here
//                would make the proxy eat a cost it really incurred; keeping
//                it over-charges at most one request, and the anomaly is
//                visible because input/output tokens stay 0 on the row.
//                Also used when the client left before the output count came:
//                Claude reports input first, so reconciling on that alone would
//                bill the partial answer's output at zero.
export function settlementFor({ inputTokens, outputTokens, forwardedBytes, clientGone = false }) {
  if (clientGone && !outputTokens) return "keep";
  if (inputTokens > 0 || outputTokens > 0) return "reconcile";
  if (!forwardedBytes) return "refund";
  return "keep";
}
