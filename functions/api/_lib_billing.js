// Shared billing helpers used by chat/stream.js and usage/index.js
//
// File name starts with "_" so Cloudflare Pages Functions skips it from
// routing. It's importable as a regular module.

import { toSqlTime } from "./_lib_period.js";

export function usdToMicro(usd) {
  return Math.round(usd * 1_000_000);
}

// Resolve the BASE monthly limit (in microdollars) for a plan, before adding
// any one-time credits. Reads from env vars so values can be tuned without
// code changes.
export function basePlanLimitMicro(env, plan) {
  if (plan === "plus") {
    return usdToMicro(parseFloat(env.MONTHLY_COST_LIMIT_USD_PLUS || "6.50"));
  }
  // 'premium' (and any unknown paid plan) falls back to standard limit
  return usdToMicro(parseFloat(env.MONTHLY_COST_LIMIT_USD || "3.00"));
}

// Sum of unexpired one-time credits for the user (microdollars).
// expires_at is the end of the billing period the credit was bought in
// ('YYYY-MM-DD HH:MM:SS'). Credits sold before schema-v11 hold a bare date and
// stay valid through the end of that day.
export async function getActiveCreditsMicro(db, userId, now = Date.now()) {
  const row = await db.prepare(
    "SELECT COALESCE(SUM(amount_micro), 0) as total FROM user_credits WHERE user_id = ? AND (CASE WHEN length(expires_at) = 10 THEN expires_at || ' 23:59:59' ELSE expires_at END) > ?"
  )
    .bind(userId, toSqlTime(now))
    .first();
  return row?.total || 0;
}

// Effective limit = base plan limit + active credits
export async function getEffectiveLimitMicro(db, env, userId, plan) {
  const base = basePlanLimitMicro(env, plan);
  const credits = await getActiveCreditsMicro(db, userId);
  return { base, credits, effective: base + credits };
}
