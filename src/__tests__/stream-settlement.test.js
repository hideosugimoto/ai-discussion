// プラン経由の応答が、どう終わっても利用量の精算まで到達することを確かめる。
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { onRequestPost } from "../../functions/api/chat/stream.js";
import { applyUsageEvent, completeUsage, emptyUsage, usageCeiling, usageCostMicro } from "../../functions/api/_lib_stream_usage.js";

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
  const reconciled = () => db.writes.find((w) => RECONCILED.test(w.sql))?.binds;
  return { res, sql, reconciled, done: () => background, cancelled: () => upstreamCancelled };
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
    expect(t.reconciled().slice(0, 3)).toEqual([900, 50, 900 * 2 + 50 * 10]);
    expect(t.sql()).toMatch(LOGGED);
  });

  it("上流が途中で落ちても、出力0で精算しない", async () => {
    const t = await call((c) => { c.enqueue(START); c.enqueue(TEXT); setTimeout(() => c.error(new Error("reset")), 5); });
    await t.res.text();
    await t.done();
    expect(t.reconciled()[1]).toBeGreaterThan(0);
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
    expect(t.sql()).not.toMatch(REFUNDED);
    // 入力は実測、出力は見えない思考がありうるので、許した上限で計上する。
    const [input, output, cost] = t.reconciled();
    expect(input).toBe(900);
    expect(output).toBe(1500);
    expect(cost).toBe(900 * 2 + output * 10);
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

describe("利用量の読み取り", () => {
  const read = (...events) => events.reduce(applyUsageEvent, emptyUsage());

  it("ChatGPT 検索が出力上限で終わっても、実測を読み落とさない", () => {
    const u = read({ type: "response.incomplete", response: { usage: { input_tokens: 3000, output_tokens: 4000 }, output: [{ type: "web_search_call" }, { type: "message" }] } });
    expect(u).toMatchObject({ inputTokens: 3000, outputTokens: 4000, searchCount: 1, final: true });
  });
  it("Claude: 検索で増えた最終値を使い、無い項目は開始時の値を残す", () => {
    const start = { type: "message_start", message: { usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 } } };
    expect(read(start)).toMatchObject({ inputTokens: 10, final: false });
    expect(read(start, { type: "message_delta", usage: { output_tokens: 5, cache_creation_input_tokens: 99, server_tool_use: { web_search_requests: 2 } } }))
      .toMatchObject({ inputTokens: 10, outputTokens: 5, cacheCreationTokens: 99, cacheReadTokens: 30, searchCount: 2, final: true });
  });
  it("ChatGPT", () => {
    expect(read({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 3 } } }))
      .toMatchObject({ inputTokens: 7, outputTokens: 8, cacheReadTokens: 3, final: true });
  });
  it("Gemini: 途中の累計は確定とみなさず、思考も出力に数える", () => {
    const part = { candidates: [{ content: { parts: [{ text: "あい" }] } }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2, thoughtsTokenCount: 4 } };
    expect(read(part)).toMatchObject({ inputTokens: 9, outputTokens: 6, receivedChars: 2, final: false });
    expect(read(part, { ...part, candidates: [{ finishReason: "STOP", groundingMetadata: {} }] })).toMatchObject({ searchCount: 1, final: true });
  });

  it("途中で終わったら、送った量と届いた量から補う", () => {
    const u = completeUsage({ ...emptyUsage(), receivedChars: 1200 }, { promptChars: 8000, nativeSearch: true });
    expect(u).toMatchObject({ inputTokens: 8000, searchCount: 1 });
    expect(u.outputTokens).toBeGreaterThan(1200);
  });
  it("利用者が検索中に離脱したら、許した検索回数と読み込み量の上限で計上する", () => {
    const ceiling = usageCeiling({ outputTokens: 4000, nativeSearch: true, maxUses: 3, fetchTokens: 6000 });
    const u = completeUsage({ ...emptyUsage(), inputTokens: 100 }, { promptChars: 8000, nativeSearch: true, ceiling });
    expect(u).toMatchObject({ inputTokens: 100 + 3 * 16000, outputTokens: 4000, searchCount: 3 });
    const off = usageCeiling({ outputTokens: 4000, nativeSearch: false, maxUses: 3 });
    expect(completeUsage(emptyUsage(), { promptChars: 50, nativeSearch: false, ceiling: off })).toMatchObject({ inputTokens: 50, searchCount: 0 });
  });
  it("ChatGPT の検索は回数の制限が無いので、離脱までに始まった回数で計上する", () => {
    const search = { type: "response.output_item.added", item: { type: "web_search_call" } };
    const seen = read(search, { type: "response.output_item.added", item: { type: "message" } }, search);
    expect(seen.searchCount).toBe(2);
    const ceiling = usageCeiling({ outputTokens: 4000, nativeSearch: true });
    expect(completeUsage(seen, { promptChars: 100, nativeSearch: true, ceiling })).toMatchObject({ inputTokens: 100 + 2 * 10000, searchCount: 2 });
    // 最後まで届いたときは、最終の回数に置き換える（二重に数えない）。
    expect(read(search, { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: "web_search_call" }] } }).searchCount).toBe(1);
  });
  it("確定した利用量は変えない", () => {
    const u = { ...emptyUsage(), inputTokens: 1, outputTokens: 2, receivedChars: 900, final: true };
    expect(completeUsage(u, { promptChars: 8000, nativeSearch: true })).toEqual(u);
  });
  it("ChatGPT のキャッシュ書き込みを、検索あり・なしの両方で読む", () => {
    const details = { cached_tokens: 3, cache_write_tokens: 4473 };
    expect(read({ type: "response.completed", response: { usage: { input_tokens: 8675, output_tokens: 366, input_tokens_details: details }, output: [] } }))
      .toMatchObject({ inputTokens: 8675, cacheCreationTokens: 4473, cacheReadTokens: 3, final: true });
    expect(read({ choices: [], usage: { prompt_tokens: 8675, completion_tokens: 366, prompt_tokens_details: details } }))
      .toMatchObject({ inputTokens: 8675, cacheCreationTokens: 4473, cacheReadTokens: 3, final: true });
  });

  it("ChatGPT は書き込みの割増分だけを足し、Gemini には足さない", () => {
    const u = { ...emptyUsage(), inputTokens: 8675, outputTokens: 366, cacheCreationTokens: 4473 };
    const base = (input, output) => 8675 * input + 366 * output;
    expect(usageCostMicro("gpt-6.2-sol", u, false)).toBeCloseTo(base(2, 10) + 4473 * 2 * 0.25, -1);
    expect(usageCostMicro("gpt-5.6-luna", u, false)).toBeGreaterThan(Math.round(base(0.2, 1.2)));
    expect(usageCostMicro("gemini-3.1-flash-lite", u, false)).toBe(usageCostMicro("gemini-3.1-flash-lite", { ...u, cacheCreationTokens: 0 }, false));
  });

  it("キャッシュの全額は Claude だけ、検索料は検索を有効にしたときだけ加算する", () => {
    const u = { ...emptyUsage(), inputTokens: 100, outputTokens: 10, cacheCreationTokens: 1000, searchCount: 1 };
    expect(usageCostMicro("claude-sonnet-5-5", u, false)).toBe(100 * 2 + 10 * 10 + 1000 * 2 * 1.25);
    expect(usageCostMicro("claude-sonnet-5-5", u, true)).toBe(100 * 2 + 10 * 10 + 1000 * 2 * 1.25 + 10000);
    expect(usageCostMicro("gpt-6.2-sol", { ...u, cacheCreationTokens: 0 }, false)).toBe(100 * 2 + 10 * 10);
  });
});
