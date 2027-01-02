// プラン経由の応答が、どう終わっても利用量の精算まで到達することを確かめる。
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { onRequestPost } from "../../functions/api/chat/stream.js";

const enc = new TextEncoder();
const line = (o) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const START = line({ type: "message_start", message: { usage: { input_tokens: 900 } } });
const TEXT = line({ type: "content_block_delta", delta: { text: "本文" } });
const END = line({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } });

function fakeDb() {
  const writes = [];
  const prepare = (sql) => {
    const stmt = {
      sql, binds: [],
      bind: (...binds) => { const s = { ...stmt, binds }; s.run = async () => { writes.push(s); return {}; }; return s; },
      first: async () => ({ plan: "premium", total: 0 }),
      all: async () => ({ results: [] }),
      run: async () => ({}),
    };
    return stmt;
  };
  return {
    writes, prepare,
    batch: async (stmts) => { writes.push(...stmts); return stmts.map(() => ({ meta: { last_row_id: 7 } })); },
  };
}

// onUpstream(controller, signal) が上流AIの振る舞いを決める。
async function call(onUpstream) {
  const db = fakeDb();
  let background;
  let upstreamCancelled = false;
  global.fetch = vi.fn(async (_url, init) => new Response(new ReadableStream({
    start: (c) => onUpstream(c, init.signal),
    cancel: () => { upstreamCancelled = true; },
  })));
  const res = await onRequestPost({
    request: new Request("https://x.test/api/chat/stream", { method: "POST", body: JSON.stringify({ model: "claude-sonnet-5-5", system: "s", message: "m" }) }),
    env: { DB: db, ANTHROPIC_API_KEY: "k" },
    data: { user: { sub: "u1" } },
    waitUntil: (p) => { background = p; },
  });
  const sql = () => db.writes.map((w) => w.sql).join("\n");
  return { res, sql, done: () => background, cancelled: () => upstreamCancelled };
}

const RECONCILED = /UPDATE usage_monthly SET input_tokens/;
const REFUNDED = /DELETE FROM usage_monthly/;
const LOGGED = /INSERT INTO llm_request_log/;

afterEach(() => { vi.useRealTimers(); delete global.fetch; });

describe("プラン経由の精算", () => {
  it("最後まで届いたら実測で精算する", async () => {
    const t = await call((c) => { [START, TEXT, END].forEach((x) => c.enqueue(x)); c.close(); });
    expect(await t.res.text()).toContain("本文");
    await t.done();
    expect(t.sql()).toMatch(RECONCILED);
    expect(t.sql()).toMatch(LOGGED);
  });

  it("ユーザーが途中で停止しても処理が最後まで進み、上流も止める", async () => {
    let upstream;
    const t = await call((c) => { upstream = c; c.enqueue(START); c.enqueue(TEXT); });
    const reader = t.res.body.getReader();
    await reader.read();
    await reader.cancel();
    upstream.enqueue(TEXT);
    await expect(t.done()).resolves.toBeUndefined();
    expect(t.cancelled()).toBe(true);
    expect(t.sql()).toMatch(LOGGED);
    // 出力量が分からないので、出力0で精算も返金もせず、見積もりを残す。
    expect(t.sql()).not.toMatch(RECONCILED);
    expect(t.sql()).not.toMatch(REFUNDED);
  });

  describe("上流の無応答", () => {
    beforeEach(() => vi.useFakeTimers());
    it("何も届かないまま止まったら中断して返金する", async () => {
      const t = await call((c, signal) => signal.addEventListener("abort", () => c.error(new Error("aborted"))));
      const text = t.res.text();
      await vi.advanceTimersByTimeAsync(80_010);
      expect(await text).toBe("");
      await t.done();
      expect(t.sql()).toMatch(REFUNDED);
    });
  });
});
