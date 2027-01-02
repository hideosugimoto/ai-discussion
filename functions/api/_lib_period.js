// The one-month window a user's allowance is counted over.
//
// Stripe bills from the sign-up date, so the allowance has to follow the same
// date: on a calendar month, joining on the 31st gave two full allowances for
// one payment.
//
// File name starts with "_" so Cloudflare Pages Functions skips it from routing.

// Same form as SQLite's datetime('now'), so it compares directly to created_at.
export const toSqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

const parseSqlTime = (text) =>
  (typeof text === "string" && text ? Date.parse(`${text.replace(" ", "T")}Z`) : NaN);

// `months` after the anchor, always measured from the anchor itself and clamped
// to the month's last day, as Stripe does: 31 Jan → 28 Feb → 31 Mar.
function addMonths(anchorMs, months) {
  const a = new Date(anchorMs);
  const year = a.getUTCFullYear();
  const month = a.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(a.getUTCDate(), lastDay), a.getUTCHours(), a.getUTCMinutes(), a.getUTCSeconds());
}

// { start, end }: start is inclusive, end is exclusive. Without a usable anchor
// (not subscribed through Stripe, or not recorded yet) it is the calendar month.
export function billingPeriod(anchor, now = Date.now()) {
  const parsed = parseSqlTime(anchor);
  const today = new Date(now);
  const origin = Number.isNaN(parsed) ? Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) : parsed;
  const from = new Date(origin);
  const elapsed = (today.getUTCFullYear() - from.getUTCFullYear()) * 12 + today.getUTCMonth() - from.getUTCMonth();
  const n = Math.max(0, addMonths(origin, elapsed) > now ? elapsed - 1 : elapsed);
  return { start: toSqlTime(addMonths(origin, n)), end: toSqlTime(addMonths(origin, n + 1)) };
}

// schema-v11 may not be applied yet. Anything else must surface: guessing a
// period during an outage would misjudge the cap.
const isMissingColumn = (e) => /no such column/i.test(String(e?.message || e));

export async function getBillingPeriod(db, userId, now = Date.now()) {
  try {
    const row = await db.prepare("SELECT billing_anchor FROM users WHERE id = ?").bind(userId).first();
    return billingPeriod(row?.billing_anchor, now);
  } catch (e) {
    if (!isMissingColumn(e)) throw e;
    return billingPeriod(null, now);
  }
}

// WHERE clause selecting a user's usage inside a period. year_month is redundant
// with created_at but is what the index covers.
export const PERIOD_WHERE = "user_id = ? AND year_month >= ? AND created_at >= ?";
export const periodBinds = (userId, period) => [userId, period.start.slice(0, 7), period.start];

export async function checkUsageLimit(db, userId, limitMicro, period) {
  const row = await db
    .prepare(`SELECT COALESCE(SUM(cost_micro), 0) as total FROM usage_monthly WHERE ${PERIOD_WHERE}`)
    .bind(...periodBinds(userId, period))
    .first();
  const total = row?.total || 0;
  return { totalMicro: total, exceeded: total >= limitMicro };
}

// Remember when a subscription's billing month starts. Scoped to the stored
// subscription id, so an event about another subscription cannot move it.
export async function saveBillingAnchor(db, { customerId, subscriptionId, anchorSeconds }) {
  if (!customerId || !subscriptionId || !Number.isFinite(anchorSeconds) || anchorSeconds <= 0) return;
  try {
    await db
      .prepare("UPDATE users SET billing_anchor = ? WHERE stripe_customer_id = ? AND stripe_subscription_id = ?")
      .bind(toSqlTime(anchorSeconds * 1000), customerId, subscriptionId)
      .run();
  } catch (e) {
    if (!isMissingColumn(e)) throw e;
    console.error("[billing] billing_anchor not saved: schema-v11 is not applied");
  }
}
