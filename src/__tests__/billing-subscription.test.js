// 契約の状態とプランを一致させる。Stripe を模した「現在の契約」を持たせ、
// 通知の遅れ・重複・順序の入れ替わり・途中の失敗があっても正しく落ち着くことを確かめる。
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost as webhook } from "../../functions/api/billing/webhook.js";
import { onRequestPost as checkout } from "../../functions/api/billing/checkout.js";

const ANCHOR = Date.parse("2027-01-10T00:00:00Z") / 1000;
const PRICES = { premium: "price_premium", plus: "price_plus" };

function setup() {
  const sqlite = new DatabaseSync(":memory:");
  ["", ...Array.from({ length: 10 }, (_, i) => `-v${i + 2}`)].forEach((v) =>
    sqlite.exec(readFileSync(new URL(`../../functions/schema${v}.sql`, import.meta.url), "utf8")));
  sqlite.exec("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')");
  const state = { failSql: null, stripeDown: false, subs: {}, kv: new Map(), calls: [] };
  const stmt = (sql, binds = []) => {
    const guard = (fn) => async () => {
      if (state.failSql?.test(sql)) throw new Error("D1_ERROR: unavailable");
      return fn();
    };
    return {
      bind: (...b) => stmt(sql, b),
      first: guard(() => sqlite.prepare(sql).get(...binds) ?? null),
      run: guard(() => { sqlite.prepare(sql).run(...binds); return {}; }),
    };
  };
  const env = {
    DB: { prepare: (sql) => stmt(sql) },
    KV: { get: async (k) => state.kv.get(k) ?? null, put: async (k, v) => { state.kv.set(k, v); } },
    STRIPE_WEBHOOK_SECRET: "whsec", STRIPE_SECRET_KEY: "sk",
    STRIPE_PRICE_ID: PRICES.premium, STRIPE_PRICE_ID_PLUS: PRICES.plus,
  };
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    const url = new URL(input);
    state.calls.push(`${init.method} ${url.pathname}`);
    if (state.stripeDown) throw new Error("down");
    const id = url.pathname.split("/v1/subscriptions/")[1];
    if (id) return state.subs[id] ? Response.json(state.subs[id]) : new Response("", { status: 404 });
    // Stripe と同じく、解約済みは既定の一覧に出ない。
    if (url.pathname === "/v1/subscriptions") return Response.json({ data: Object.values(state.subs).filter((s) => s.status !== "canceled") });
    if (url.pathname === "/v1/customers") return Response.json({ id: "cus_1" });
    if (url.pathname === "/v1/billing_portal/sessions") return Response.json({ url: "https://portal.test" });
    return Response.json({ url: "https://checkout.test" });
  }));

  const stripeHas = (id, status, plan = "premium", extra = {}) => {
    state.subs = { ...state.subs, [id]: { id, status, billing_cycle_anchor: ANCHOR, metadata: { plan }, items: { data: [{ price: { id: PRICES[plan] } }] }, ...extra } };
  };
  let n = 0;
  const event = (type, object) => ({ id: `evt_${++n}`, type, created: ANCHOR + 5, data: { object } });
  const deliver = async (evt) => {
    const body = JSON.stringify(evt);
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", "whsec").update(`${t}.${body}`).digest("hex");
    return (await webhook({ env, request: new Request("https://x.test", { method: "POST", body, headers: { "Stripe-Signature": `t=${t},v1=${v1}` } }) })).status;
  };
  const user = () => sqlite.prepare("SELECT plan, stripe_subscription_id AS sub, billing_anchor AS anchor FROM users WHERE id='u1'").get();
  const given = (plan, sub) => sqlite.prepare("UPDATE users SET plan=?, stripe_customer_id='cus_1', stripe_subscription_id=? WHERE id='u1'").run(plan, sub);
  const buy = async (plan) => {
    const res = await checkout({ env, data: { user: { sub: "u1", email: "a@example.com" } }, request: new Request("https://x.test/api", { method: "POST", body: JSON.stringify({ plan }) }) });
    return { status: res.status, body: await res.json() };
  };
  return { sqlite, state, stripeHas, event, deliver, user, given, buy };
}

const signup = (sub, plan = "premium") => ({ mode: "subscription", subscription: sub, customer: "cus_1", metadata: { user_id: "u1", plan } });
const subObj = (id, status) => ({ id, customer: "cus_1", status });
let t;
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); t = setup(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("加入", () => {
  it.each(["premium", "plus"])("初めての %s 加入", async (plan) => {
    t.given("free", null);
    t.stripeHas("sub_1", "active", plan);
    const evt = t.event("checkout.session.completed", signup("sub_1", plan));
    expect(await t.deliver(evt)).toBe(200);
    expect(t.user()).toEqual({ plan, sub: "sub_1", anchor: "2027-01-10 00:00:00" });
    const calls = t.state.calls.length;
    expect(await t.deliver(evt)).toBe(200);
    expect(t.state.calls.length).toBe(calls); // 2回目は処理しない
  });

  it("遅れて届いた古い加入通知は、今の契約を置き換えない", async () => {
    t.given("plus", "sub_2");
    t.stripeHas("sub_1", "canceled");
    t.stripeHas("sub_2", "active", "plus");
    expect(await t.deliver(t.event("checkout.session.completed", signup("sub_1")))).toBe(200);
    expect(t.user()).toMatchObject({ plan: "plus", sub: "sub_2" });
  });

  it("顧客が二重に作られても、支払った側の顧客で記録し、解約が反映される", async () => {
    t.given("free", null);
    t.stripeHas("sub_1", "active");
    await t.deliver(t.event("checkout.session.completed", { ...signup("sub_1"), customer: "cus_other" }));
    expect(t.user()).toMatchObject({ plan: "premium", anchor: "2027-01-10 00:00:00" });
    t.stripeHas("sub_1", "canceled");
    await t.deliver(t.event("customer.subscription.deleted", { id: "sub_1", customer: "cus_other" }));
    expect(t.user().plan).toBe("free");
  });

  it("Stripe に接続できなくても使え、契約中の人の契約は動かさない", async () => {
    t.given("free", null);
    t.state.stripeDown = true;
    expect(await t.deliver(t.event("checkout.session.completed", signup("sub_1", "plus")))).toBe(500);
    expect(t.user()).toMatchObject({ plan: "plus", sub: "sub_1" });
    expect(await t.deliver(t.event("checkout.session.completed", signup("sub_0")))).toBe(500);
    expect(t.user()).toMatchObject({ plan: "plus", sub: "sub_1" });
  });
});

describe("支払いの失敗と回復", () => {
  const invoice = { customer: "cus_1", subscription: "sub_1" };
  const invoiceNew = { customer: "cus_1", parent: { subscription_details: { subscription: "sub_1" } } };

  it.each([["従来の形式", invoice], ["新しい形式", invoiceNew]])("再決済が成功すると元のプランに戻る（請求書が%s）", async (_n, inv) => {
    t.given("plus", "sub_1");
    t.stripeHas("sub_1", "past_due", "plus");
    await t.deliver(t.event("invoice.payment_failed", inv));
    expect(t.user().plan).toBe("free");
    t.stripeHas("sub_1", "active", "plus");
    await t.deliver(t.event("invoice.paid", inv));
    expect(t.user().plan).toBe("plus");
  });

  it("契約の更新通知だけでも戻る", async () => {
    t.given("free", "sub_1");
    t.stripeHas("sub_1", "active");
    await t.deliver(t.event("customer.subscription.updated", subObj("sub_1", "active")));
    expect(t.user().plan).toBe("premium");
  });

  it("回復した後に失敗の通知が届いても、有料のまま", async () => {
    t.given("premium", "sub_1");
    t.stripeHas("sub_1", "active");
    await t.deliver(t.event("invoice.payment_failed", invoice));
    await t.deliver(t.event("customer.subscription.updated", subObj("sub_1", "past_due")));
    expect(t.user().plan).toBe("premium");
  });

  it.each(["past_due", "unpaid", "canceled", "incomplete", "incomplete_expired", "paused"])("%s は無料", async (status) => {
    t.given("premium", "sub_1");
    t.stripeHas("sub_1", status);
    await t.deliver(t.event("customer.subscription.updated", subObj("sub_1", status)));
    expect(t.user().plan).toBe("free");
  });

  it("契約と関係ない請求書では何も変えない", async () => {
    t.given("premium", "sub_1");
    expect(await t.deliver(t.event("invoice.payment_failed", { customer: "cus_1" }))).toBe(200);
    expect(t.user().plan).toBe("premium");
  });
});

describe("解約とプラン変更", () => {
  it("今の契約の解約で無料になる", async () => {
    t.given("premium", "sub_1");
    t.stripeHas("sub_1", "canceled");
    await t.deliver(t.event("customer.subscription.deleted", subObj("sub_1", "canceled")));
    expect(t.user().plan).toBe("free");
  });

  it.each(["customer.subscription.deleted", "customer.subscription.updated"])("古い契約の %s では、今の契約が落ちない", async (type) => {
    t.given("plus", "sub_2");
    t.stripeHas("sub_1", "canceled");
    t.stripeHas("sub_2", "active", "plus");
    await t.deliver(t.event(type, subObj("sub_1", "canceled")));
    expect(t.user()).toMatchObject({ plan: "plus", sub: "sub_2" });
  });

  it("管理ページでのプラン変更は価格で判定し、知らない価格なら今のプランを保つ", async () => {
    t.given("premium", "sub_1");
    t.stripeHas("sub_1", "active", "plus", { metadata: { plan: "premium" } });
    await t.deliver(t.event("customer.subscription.updated", subObj("sub_1", "active")));
    expect(t.user().plan).toBe("plus");
    t.stripeHas("sub_1", "active", "plus", { metadata: {}, items: { data: [{ price: { id: "price_x" } }] } });
    await t.deliver(t.event("customer.subscription.updated", subObj("sub_1", "active")));
    expect(t.user().plan).toBe("plus");
  });
});

describe("途中で失敗した通知は、再送で反映する", () => {
  it.each([["DBエラー", { failSql: /UPDATE users/ }], ["Stripe の障害", { stripeDown: true }]])("%s", async (_n, failure) => {
    t.given("premium", "sub_1");
    t.stripeHas("sub_1", "canceled");
    const evt = t.event("customer.subscription.deleted", subObj("sub_1", "canceled"));
    Object.assign(t.state, failure);
    expect(await t.deliver(evt)).toBe(500);
    expect(t.user().plan).toBe("premium");
    Object.assign(t.state, { failSql: null, stripeDown: false });
    expect(await t.deliver(evt)).toBe(200);
    expect(t.user().plan).toBe("free");
  });

  it("クレジット: DBエラーの後の再送で1回だけ付く", async () => {
    t.given("premium", "sub_1");
    const credits = () => t.sqlite.prepare("SELECT COUNT(*) AS n FROM user_credits").get().n;
    const paid = { mode: "payment", payment_intent: "pi_1", metadata: { user_id: "u1", purpose: "credit_topup" } };
    const evt = t.event("checkout.session.completed", paid);
    t.state.failSql = /INSERT INTO user_credits/;
    expect(await t.deliver(evt)).toBe(500);
    expect(credits()).toBe(0);
    t.state.failSql = null;
    expect(await t.deliver(evt)).toBe(200);
    expect(await t.deliver(t.event("checkout.session.completed", paid))).toBe(200); // 別IDの重複
    expect(credits()).toBe(1);
  });
});

describe("加入ボタン", () => {
  it("初めての人は決済ページへ", async () => {
    expect(await t.buy("premium")).toEqual({ status: 200, body: { url: "https://checkout.test" } });
  });

  it("解約済みの人も決済ページへ", async () => {
    t.given("free", "sub_1");
    t.stripeHas("sub_1", "canceled");
    expect((await t.buy("plus")).body.url).toBe("https://checkout.test");
  });

  it.each(["past_due", "unpaid", "paused", "active"])("%s の契約が残る人は管理ページへ案内し、2本目を作らない", async (status) => {
    t.given("free", "sub_1");
    t.stripeHas("sub_1", status);
    expect((await t.buy("premium")).body.url).toBe("https://portal.test");
    expect(t.state.calls).not.toContain("POST /v1/checkout/sessions");
  });

  it("契約を確認できないときは決済へ進めない", async () => {
    t.given("free", "sub_1");
    t.state.stripeDown = true;
    expect((await t.buy("premium")).status).toBe(502);
  });

  it("同じプランを契約中なら従来どおり400", async () => {
    t.given("premium", "sub_1");
    expect((await t.buy("premium")).status).toBe(400);
  });
});
