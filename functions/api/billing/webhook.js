// Stripe webhook handler - processes subscription events and credit purchases
// This endpoint is public (no JWT required, verified by Stripe signature)

import { usdToMicro } from "../_lib_billing.js";
import { getBillingPeriod } from "../_lib_period.js";
import { startSubscription, syncSubscription } from "../_lib_stripe.js";

async function verifyStripeSignature(payload, sigHeader, secret) {
  const encoder = new TextEncoder();
  const parts = sigHeader.split(",").reduce((acc, part) => {
    const [key, value] = part.split("=");
    acc[key.trim()] = value;
    return acc;
  }, {});

  const timestamp = parts["t"];
  const signature = parts["v1"];
  if (!timestamp || !signature) return null;

  // Reject if timestamp is too old (5 min tolerance)
  const age = Math.floor(Date.now() / 1000) - parseInt(timestamp);
  if (Math.abs(age) > 300) return null;

  const signedPayload = `${timestamp}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  // Convert hex signature to Uint8Array for constant-time verify
  const sigBytes = new Uint8Array(
    signature.match(/.{2}/g).map((b) => parseInt(b, 16))
  );

  // crypto.subtle.verify is constant-time (not vulnerable to timing attacks)
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    encoder.encode(signedPayload)
  );

  if (!valid) return null;

  return JSON.parse(payload);
}

async function addCredit(env, userId, paymentIntent) {
  const amountMicro = usdToMicro(parseFloat(env.CREDIT_AMOUNT_USD || "2.00"));
  const { end: expiresAt } = await getBillingPeriod(env.DB, userId);
  // One credit per payment, however often the event is delivered. Any other
  // failure surfaces, so that Stripe resends it: the user has already paid.
  await env.DB.prepare(
    "INSERT INTO user_credits (user_id, amount_micro, source, stripe_payment_intent, expires_at) VALUES (?, ?, 'purchase', ?, ?) ON CONFLICT(stripe_payment_intent) DO NOTHING"
  )
    .bind(userId, amountMicro, paymentIntent, expiresAt)
    .run();
}

// Since API version 2025-03-31 the subscription id sits under `parent`.
const invoiceSubscription = (invoice) =>
  invoice?.subscription ?? invoice?.parent?.subscription_details?.subscription;

// Every branch is safe to repeat: failed events are resent and run again.
async function handleEvent(env, event) {
  const object = event.data?.object;

  switch (event.type) {
    case "checkout.session.completed": {
      const userId = object?.metadata?.user_id;
      if (!userId) return;
      if (object.mode === "subscription" && object.subscription) {
        await startSubscription(env, {
          userId,
          customerId: object.customer,
          subscriptionId: object.subscription,
          // Default to 'premium' for backward compat
          plan: object.metadata.plan === "plus" ? "plus" : "premium",
          createdSeconds: event.created,
        });
      } else if (object.mode === "payment" && object.metadata.purpose === "credit_topup" && object.payment_intent) {
        await addCredit(env, userId, object.payment_intent);
      }
      return;
    }

    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return syncSubscription(env, object?.customer, object?.id);

    case "invoice.paid":
    case "invoice.payment_failed":
      return syncSubscription(env, object?.customer, invoiceSubscription(object));
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const payload = await request.text();
  const sigHeader = request.headers.get("Stripe-Signature");

  if (!sigHeader) {
    return new Response("Missing signature", { status: 400 });
  }

  const event = await verifyStripeSignature(
    payload,
    sigHeader,
    env.STRIPE_WEBHOOK_SECRET
  );

  if (!event) {
    return new Response("Invalid signature", { status: 400 });
  }

  const seenKey = `stripe_event:${event.id}`;
  if (env.KV && (await env.KV.get(seenKey))) {
    return new Response("Already processed", { status: 200 });
  }

  try {
    await handleEvent(env, event);
  } catch (e) {
    // Not marked as processed: Stripe resends it (for up to 3 days in live mode).
    console.error(`[billing] ${event.type} ${event.id} failed:`, e?.message || e);
    return new Response("Processing failed", { status: 500 });
  }

  // Only skips needless work, so failing to write it is not an error.
  try {
    await env.KV?.put(seenKey, "1", { expirationTtl: 86400 });
  } catch (e) {
    console.error("[billing] could not mark event as processed:", e?.message || e);
  }

  return new Response("OK", { status: 200 });
}
