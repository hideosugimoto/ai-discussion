// Stripe API calls and the rules that turn a subscription into a plan.
//
// Webhook events can arrive late, twice or out of order, so the plan is always
// derived from the subscription as Stripe has it now, never from the event body.
//
// File name starts with "_" so Cloudflare Pages Functions skips it from routing.

import { saveBillingAnchor } from "./_lib_period.js";

// Everything that still bills, or can start billing again, without a new sign-up.
const LIVE = new Set(["active", "trialing", "past_due", "unpaid", "paused"]);
const ENTITLED = new Set(["active", "trialing"]);
const ENDED = new Set(["canceled", "incomplete_expired"]);

async function stripe(env, path, form) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: form ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      ...(form && { "Content-Type": "application/x-www-form-urlencoded" }),
    },
    ...(form && { body: new URLSearchParams(form) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Stripe ${path.split(/[/?]/)[0]}: ${res.status}`);
  return res.json();
}

const fetchSubscription = (env, id) => stripe(env, `subscriptions/${encodeURIComponent(id)}`);

export const createPortalSession = (env, customerId, returnUrl) =>
  stripe(env, "billing_portal/sessions", { customer: customerId, return_url: returnUrl });

export async function hasLiveSubscription(env, customerId) {
  const query = new URLSearchParams({ customer: customerId, limit: "100" });
  const { data } = await stripe(env, `subscriptions?${query}`);
  return data.some((s) => LIVE.has(s.status));
}

// The price decides, because a plan switched in the customer portal does not
// touch the metadata written at checkout. null: neither one says.
function paidPlan(env, sub) {
  const prices = (sub.items?.data || []).map((item) => item.price?.id).filter(Boolean);
  if (prices.includes(env.STRIPE_PRICE_ID_PLUS)) return "plus";
  if (prices.includes(env.STRIPE_PRICE_ID)) return "premium";
  const named = sub.metadata?.plan;
  return named === "plus" || named === "premium" ? named : null;
}

const planFor = (env, sub) => (ENTITLED.has(sub.status) ? paidPlan(env, sub) : "free");

const saveAnchor = (env, customerId, sub) =>
  saveBillingAnchor(env.DB, { customerId, subscriptionId: sub.id, anchorSeconds: sub.billing_cycle_anchor });

// Bring the user in line with their current subscription. Events about any other
// subscription (an old one being cancelled, say) are ignored.
export async function syncSubscription(env, customerId, subscriptionId) {
  if (!customerId || !subscriptionId) return;
  const known = await env.DB.prepare("SELECT id FROM users WHERE stripe_customer_id = ? AND stripe_subscription_id = ?")
    .bind(customerId, subscriptionId)
    .first();
  if (!known) return;

  const sub = await fetchSubscription(env, subscriptionId);
  // An unrecognised price keeps the paid plan the user already has.
  await env.DB.prepare(
    "UPDATE users SET plan = COALESCE(?, CASE WHEN plan = 'plus' THEN 'plus' ELSE 'premium' END), updated_at = datetime('now') WHERE stripe_customer_id = ? AND stripe_subscription_id = ?"
  )
    .bind(planFor(env, sub), customerId, subscriptionId)
    .run();
  await saveAnchor(env, customerId, sub);
}

// The customer is stored with its subscription: two first checkouts started at
// once create two customers, and later events only match the pair that was paid.
const assignSubscription = (env, { userId, customerId, subscriptionId, plan }) =>
  env.DB.prepare("UPDATE users SET plan = ?, stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(plan, customerId ?? null, subscriptionId, userId)
    .run();

// A finished checkout makes its subscription the user's current one.
export async function startSubscription(env, { userId, customerId, subscriptionId, plan, createdSeconds }) {
  const user = await env.DB.prepare("SELECT plan, stripe_subscription_id FROM users WHERE id = ?").bind(userId).first();
  if (!user) return;

  let sub;
  try {
    sub = await fetchSubscription(env, subscriptionId);
  } catch (e) {
    // They have just paid, so open the plan from what the event says. Rethrowing
    // makes Stripe resend the event, which then settles it from the real state.
    if (user.plan === "free") {
      await assignSubscription(env, { userId, customerId, subscriptionId, plan });
      await saveBillingAnchor(env.DB, { customerId, subscriptionId, anchorSeconds: createdSeconds });
    }
    throw e;
  }

  // A late copy of an old checkout must not replace the subscription in use.
  const replaces = user.stripe_subscription_id && user.stripe_subscription_id !== subscriptionId;
  if (replaces && ENDED.has(sub.status)) return;
  await assignSubscription(env, { userId, customerId, subscriptionId, plan: planFor(env, sub) ?? plan });
  await saveAnchor(env, customerId, sub);
}
