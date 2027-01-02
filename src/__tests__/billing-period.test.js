// 利用枠を「加入日から1か月」で数える。実際のスキーマを読み込んだSQLiteで、
// Webhook・使用量API・チャットと検索の上限判定を通して確かめる。
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { billingPeriod } from "../../functions/api/_lib_period.js";
import { getActiveCreditsMicro } from "../../functions/api/_lib_billing.js";
import { onRequestPost as webhook } from "../../functions/api/billing/webhook.js";
import { onRequestPost as chat } from "../../functions/api/chat/stream.js";
import { onRequestPost as search } from "../../functions/api/search/query.js";
import { onRequestGet as usageApi } from "../../functions/api/usage/index.js";

const at = (iso) => Date.parse(iso);
const secs = (iso) => at(iso) / 1000;

function createDb({ migrated = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const versions = ["", ...Array.from({ length: migrated ? 10 : 9 }, (_, i) => `-v${i + 2}`)];
  versions.forEach((v) => sqlite.exec(readFileSync(new URL(`../../functions/schema${v}.sql`, import.meta.url), "utf8")));
  sqlite.exec("INSERT INTO users (id, email, plan, stripe_customer_id) VALUES ('u1', 'a@example.com', 'free', 'cus_1')");
  const stmt = (sql, binds = []) => ({
    bind: (...b) => stmt(sql, b),
    first: async () => sqlite.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...binds) }),
    run: async () => ({ meta: { last_row_id: Number(sqlite.prepare(sql).run(...binds).lastInsertRowid) } }),
  });
  const prepare = (sql) => stmt(sql);
  const use = (when, micro, userId = "u1") => sqlite
    .prepare("INSERT INTO usage_monthly (user_id, year_month, model, cost_micro, created_at) VALUES (?, ?, 'm', ?, ?)")
    .run(userId, when.slice(0, 7), micro, when);
  return { sqlite, prepare, use, batch: (list) => Promise.all(list.map((s) => s.run())), user: () => sqlite.prepare("SELECT * FROM users WHERE id='u1'").get() };
}

const env = (DB) => ({ DB, STRIPE_WEBHOOK_SECRET: "whsec", STRIPE_SECRET_KEY: "sk" });
async function send(DB, type, object) {
  const created = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: `evt_${Math.random()}`, type, created, data: { object } });
  const sig = createHmac("sha256", "whsec").update(`${created}.${body}`).digest("hex");
  return webhook({ env: env(DB), request: new Request("https://x.test", { method: "POST", body, headers: { "Stripe-Signature": `t=${created},v1=${sig}` } }) });
}
const signup = { mode: "subscription", subscription: "sub_1", customer: "cus_1", metadata: { user_id: "u1", plan: "premium" } };
const ctx = (DB, body) => ({
  env: env(DB), data: { user: { sub: "u1" } }, waitUntil() {},
  request: new Request("https://x.test", { method: "POST", body: JSON.stringify(body) }),
});
const usage = async (DB) => (await usageApi(ctx(DB, {}))).json();
const stripeSays = (anchor) => vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "sub_1", status: "active", metadata: { plan: "premium" }, billing_cycle_anchor: anchor })));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("billingPeriod", () => {
  it.each([
    ["加入直後", "2027-01-31 10:00:00", "2027-01-31T10:00:00Z", "2027-01-31 10:00:00", "2027-02-28 10:00:00"],
    ["月をまたいでもリセットしない", "2027-01-31 10:00:00", "2027-02-01T00:00:00Z", "2027-01-31 10:00:00", "2027-02-28 10:00:00"],
    ["更新の1秒前", "2027-01-31 10:00:00", "2027-02-28T09:59:59Z", "2027-01-31 10:00:00", "2027-02-28 10:00:00"],
    ["更新の瞬間", "2027-01-31 10:00:00", "2027-02-28T10:00:00Z", "2027-02-28 10:00:00", "2027-03-31 10:00:00"],
    ["31日加入は31日に戻る", "2027-01-31 10:00:00", "2027-04-01T00:00:00Z", "2027-03-31 10:00:00", "2027-04-30 10:00:00"],
    ["うるう年", "2028-01-30 00:00:00", "2028-02-29T12:00:00Z", "2028-02-29 00:00:00", "2028-03-30 00:00:00"],
    ["年またぎ", "2026-12-15 08:00:00", "2027-01-10T00:00:00Z", "2026-12-15 08:00:00", "2027-01-15 08:00:00"],
    ["1年後", "2026-12-15 08:00:00", "2027-12-20T00:00:00Z", "2027-12-15 08:00:00", "2028-01-15 08:00:00"],
    ["起点が少し未来でも起点より前に戻らない", "2027-02-01 00:00:05", "2027-02-01T00:00:00Z", "2027-02-01 00:00:05", "2027-03-01 00:00:05"],
    ["起点なしは暦月", null, "2027-02-10T00:00:00Z", "2027-02-01 00:00:00", "2027-03-01 00:00:00"],
    ["壊れた起点も暦月", "x", "2027-12-31T23:59:59Z", "2027-12-01 00:00:00", "2028-01-01 00:00:00"],
  ])("%s", (_name, anchor, now, start, end) => {
    expect(billingPeriod(anchor, at(now))).toEqual({ start, end });
  });
});

describe("月末加入で枠が二重にならない", () => {
  it("1/31に加入して使い切ると、2/1になっても使えず、次の請求日に戻る", async () => {
    const db = createDb();
    vi.setSystemTime(at("2027-01-31T10:00:05Z"));
    stripeSays(secs("2027-01-31T10:00:00Z"));
    await send(db, "checkout.session.completed", signup);
    expect(db.user()).toMatchObject({ plan: "premium", stripe_subscription_id: "sub_1", billing_anchor: "2027-01-31 10:00:00" });
    db.use("2027-01-31 12:00:00", 3_000_000);

    const blocked = async () => [
      (await chat(ctx(db, { model: "claude-opus-5-6", system: "s", message: "m" }))).status,
      (await search(ctx(db, { query: "q" }))).status,
    ];
    vi.setSystemTime(at("2027-02-01T00:00:00Z"));
    expect(await blocked()).toEqual([429, 429]);
    expect(await usage(db)).toMatchObject({ usage_percent: 100, used_usd: 3, period_start: "2027-01-31T10:00:00Z", period_end: "2027-02-28T10:00:00Z" });

    vi.setSystemTime(at("2027-02-28T10:00:00Z"));
    expect(await usage(db)).toMatchObject({ usage_percent: 0, used_usd: 0 });
    // 上限は通過し、その先のAPIキー未設定で止まる（上限の429ではない）。
    expect((await chat(ctx(db, { model: "claude-opus-5-6", system: "s", message: "m" }))).status).toBe(500);
  });

  it("加入前の利用（以前の契約分）と他人の利用は数えない", async () => {
    const db = createDb();
    db.sqlite.exec("UPDATE users SET plan='premium', billing_anchor='2027-01-20 00:00:00'");
    db.sqlite.exec("INSERT INTO users (id, email) VALUES ('u2', 'b@example.com')");
    db.use("2027-01-19 23:59:59", 1_000_000);
    db.use("2027-01-20 00:00:00", 200_000);
    db.use("2027-02-05 00:00:00", 300_000);
    db.use("2027-02-05 00:00:00", 900_000, "u2");
    vi.setSystemTime(at("2027-02-06T00:00:00Z"));
    expect(await usage(db)).toMatchObject({ used_usd: 0.5, request_count: 2 });
  });
});

describe("起点の記録", () => {
  const setup = () => { const db = createDb(); vi.setSystemTime(at("2027-01-31T10:00:05Z")); return db; };

  it("Stripe に聞けないときは通知の時刻で仮に有効にし、再送で正しい起点に直す", async () => {
    const db = setup();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect((await send(db, "checkout.session.completed", signup)).status).toBe(500);
    expect(db.user()).toMatchObject({ plan: "premium", billing_anchor: "2027-01-31 10:00:05" });
    stripeSays(secs("2027-01-31T10:00:00Z"));
    expect((await send(db, "checkout.session.completed", signup)).status).toBe(200);
    expect(db.user()).toMatchObject({ plan: "premium", billing_anchor: "2027-01-31 10:00:00" });
  });

  it("契約の更新通知で補い、別の契約の通知では動かさない", async () => {
    const db = setup();
    db.sqlite.exec("UPDATE users SET plan='premium', stripe_subscription_id='sub_1'");
    stripeSays(secs("2026-11-15T03:00:00Z"));
    await send(db, "customer.subscription.updated", { id: "sub_1", customer: "cus_1", status: "active", billing_cycle_anchor: secs("2026-11-15T03:00:00Z") });
    expect(db.user().billing_anchor).toBe("2026-11-15 03:00:00");
    await send(db, "customer.subscription.updated", { id: "sub_old", customer: "cus_1", status: "active", billing_cycle_anchor: secs("2026-01-01T00:00:00Z") });
    expect(db.user()).toMatchObject({ plan: "premium", billing_anchor: "2026-11-15 03:00:00" });
  });

  it("列を追加する前のDBでも、加入・上限判定・使用量が従来どおり動く", async () => {
    const db = createDb({ migrated: false });
    vi.setSystemTime(at("2027-01-31T10:00:05Z"));
    stripeSays(secs("2027-01-31T10:00:00Z"));
    expect((await send(db, "checkout.session.completed", signup)).status).toBe(200);
    expect(db.user().plan).toBe("premium");
    db.use("2027-01-31 12:00:00", 3_000_000);
    expect(await usage(db)).toMatchObject({ usage_percent: 100, period_end: "2027-02-01T00:00:00Z" });
    vi.setSystemTime(at("2027-02-01T00:00:00Z"));
    expect(await usage(db)).toMatchObject({ usage_percent: 0 });
  });
});

describe("追加クレジットの期限", () => {
  it("利用期間の終わりまで有効で、月末では切れない", async () => {
    const db = createDb();
    db.sqlite.exec("UPDATE users SET plan='premium', billing_anchor='2027-01-20 06:00:00'");
    vi.setSystemTime(at("2027-01-31T10:00:00Z"));
    await send(db, "checkout.session.completed", { mode: "payment", payment_intent: "pi_1", metadata: { user_id: "u1", purpose: "credit_topup" } });
    expect(await getActiveCreditsMicro(db, "u1", at("2027-02-20T05:59:59Z"))).toBe(2_000_000);
    expect(await getActiveCreditsMicro(db, "u1", at("2027-02-20T06:00:00Z"))).toBe(0);
  });

  it("以前に売ったクレジット（日付だけの期限）は、その日の終わりまで有効", async () => {
    const db = createDb();
    db.sqlite.exec("INSERT INTO user_credits (user_id, amount_micro, expires_at) VALUES ('u1', 2000000, '2027-01-31')");
    expect(await getActiveCreditsMicro(db, "u1", at("2027-01-31T23:59:58Z"))).toBe(2_000_000);
    expect(await getActiveCreditsMicro(db, "u1", at("2027-02-01T00:00:00Z"))).toBe(0);
  });
});
