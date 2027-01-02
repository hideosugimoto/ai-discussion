import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { readStreamEvent, streamAI, IDLE_TIMEOUT_MS, TOTAL_TIMEOUT_MS } from "../lib/aiStream";
import { callChatGPT, callGemini } from "../api";
import { OUTPUT_FLOOR_TOKENS } from "../models.config";

const enc = new TextEncoder();
const data = (o) => `data: ${JSON.stringify(o)}\n\n`;

// signal に従って中断する、本物に近い fetch。steps は文字列（送信）か数値（待ち時間ms）。
// "hang" は以後何も送らない。
function fakeFetch(steps) {
  return vi.fn(async (_url, init) => new Response(new ReadableStream({
    async start(c) {
      init.signal?.addEventListener("abort", () => { try { c.error(new DOMException("Aborted", "AbortError")); } catch { /* closed */ } });
      for (const s of steps) {
        if (s === "hang") return;
        if (typeof s === "number") await new Promise((r) => setTimeout(r, s));
        else try { c.enqueue(enc.encode(s)); } catch { return; }
      }
      try { c.close(); } catch { /* errored */ }
    },
  }), { status: 200 }));
}
const run = (steps, opts = {}) => {
  global.fetch = fakeFetch(steps);
  return streamAI("https://example.test", { method: "POST" }, { onChunk: () => {}, label: "X", ...opts });
};

afterEach(() => { vi.useRealTimers(); delete global.fetch; });

describe("readStreamEvent", () => {
  it.each([
    ["Claude", { type: "content_block_delta", delta: { type: "text_delta", text: "あ" } }, "あ"],
    ["Claude の思考は出さない", { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "考" } }, ""],
    ["ChatGPT", { choices: [{ delta: { content: "い" } }] }, "い"],
    ["ChatGPT 検索", { type: "response.output_text.delta", delta: "う" }, "う"],
    ["Gemini（複数パート、思考は除く）", { candidates: [{ content: { parts: [{ text: "思", thought: true }, { text: "え" }, { text: "お" }] } }] }, "えお"],
  ])("本文: %s", (_n, json, text) => expect(readStreamEvent(json).text).toBe(text));

  it.each([
    ["Claude", { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_delta", delta: { stop_reason: "max_tokens" } }],
    ["ChatGPT", { choices: [{ delta: {}, finish_reason: "stop" }] }, { choices: [{ delta: {}, finish_reason: "length" }] }],
    ["ChatGPT 検索", { type: "response.completed", response: { error: null } }, { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }],
    ["Gemini", { candidates: [{ finishReason: "STOP" }] }, { candidates: [{ finishReason: "MAX_TOKENS" }] }],
  ])("終了と打ち切り: %s", (_n, ok, cut) => {
    expect(readStreamEvent(ok)).toMatchObject({ end: true, truncated: false, error: "" });
    expect(readStreamEvent(cut)).toMatchObject({ end: true, truncated: true });
  });

  it.each([
    ["Claude", { type: "error", error: { message: "Overloaded" } }, "Overloaded"],
    ["ChatGPT 検索", { type: "response.failed", response: { error: { message: "failed" } } }, "failed"],
    ["Gemini / ChatGPT", { error: { message: "boom" } }, "boom"],
  ])("途中のエラー: %s", (_n, json, message) => expect(readStreamEvent(json).error).toBe(message));

  it("Claude が回答を断ったら、空や途中の発言を完了扱いにしない", () => {
    expect(readStreamEvent({ type: "message_delta", delta: { stop_reason: "refusal" } })).toMatchObject({ end: true, error: "AIが安全上の理由で回答を控えました" });
  });

  it("対象外のイベントは無視する", () => {
    for (const j of [null, {}, { type: "ping" }, { usage: { prompt_tokens: 1 }, choices: [] }]) {
      expect(readStreamEvent(j)).toEqual({ text: "", sources: [], end: false, truncated: false, error: "" });
    }
  });
});

describe("streamAI", () => {
  const A = data({ delta: { text: "前半" } });
  const END = data({ type: "message_delta", delta: { stop_reason: "end_turn" } });

  it("最後まで届いたら全文を返す", async () => {
    await expect(run([A, data({ delta: { text: "後半" } }), END])).resolves.toBe("前半後半");
  });
  it("末尾に改行が無い終了通知も読む", async () => {
    await expect(run([A, END.trimEnd()])).resolves.toBe("前半");
  });
  it("文字の途中で分割されても壊れない", async () => {
    const bytes = enc.encode(A + END);
    global.fetch = vi.fn(async () => new Response(new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } })));
    await expect(streamAI("u", {}, { onChunk: () => {} })).resolves.toBe("前半");
  });
  it("終了通知なしで切れたらエラーにする（完了と見分ける）", async () => {
    await expect(run([A])).rejects.toThrow("通信が途中で切れました");
  });
  it("出力上限で切れたらエラーにする", async () => {
    await expect(run([A, data({ type: "message_delta", delta: { stop_reason: "max_tokens" } })])).rejects.toThrow("出力の上限");
  });
  it("途中のエラー通知を黙って無視しない", async () => {
    await expect(run([A, data({ type: "error", error: { message: "Overloaded" } })])).rejects.toThrow("Overloaded");
  });
  it("HTTPエラーは、各社とプロキシの両方の形式から理由を取り出す", async () => {
    for (const [body, msg] of [[{ error: { message: "bad key" } }, "bad key"], [{ error: "AI service error" }, "AI service error"], [{}, "X: 500"]]) {
      global.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 500 }));
      await expect(streamAI("u", {}, { onChunk: () => {}, label: "X" })).rejects.toThrow(msg);
    }
  });

  describe("時間切れ", () => {
    beforeEach(() => vi.useFakeTimers());
    it("無応答が続いたら中断する", async () => {
      const p = expect(run([A, "hang"])).rejects.toThrow("90秒");
      await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS + 10);
      await p;
    });
    it("接続自体が返らない場合も中断する", async () => {
      global.fetch = vi.fn((_u, init) => new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))));
      const p = expect(streamAI("u", {}, { onChunk: () => {} })).rejects.toThrow("90秒");
      await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS + 10);
      await p;
    });
    it("届き続けていれば、合計が90秒を超えても中断しない", async () => {
      const p = expect(run([A, 60_000, A, 60_000, END])).resolves.toBe("前半前半");
      await vi.advanceTimersByTimeAsync(121_000);
      await p;
    });
    it("届き続けても、全体の上限で中断する", async () => {
      const ping = data({ type: "ping" });
      const steps = Array.from({ length: 20 }, () => [ping, 30_000]).flat();
      const p = expect(run(steps)).rejects.toThrow("5分");
      await vi.advanceTimersByTimeAsync(TOTAL_TIMEOUT_MS + 10);
      await p;
    });
  });

  it("ユーザーの停止は時間切れと区別する", async () => {
    const user = new AbortController();
    const p = run([A, "hang"], { signal: user.signal }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 10));
    user.abort();
    const e = await p;
    if (e instanceof Error || e instanceof DOMException) expect(e.message).not.toContain("秒");
  });
});

describe("自前キー経路の出力上限と思考量", () => {
  const body = () => JSON.parse(global.fetch.mock.calls[0][1].body);
  it("ChatGPT", async () => {
    global.fetch = fakeFetch([data({ choices: [{ delta: { content: "a" }, finish_reason: "stop" }] })]);
    await callChatGPT("k", "gpt-6-luna", "s", "u", () => {});
    expect(body()).toMatchObject({ max_completion_tokens: OUTPUT_FLOOR_TOKENS, reasoning_effort: "low" });
  });
  it("Gemini", async () => {
    global.fetch = fakeFetch([data({ candidates: [{ content: { parts: [{ text: "a" }] }, finishReason: "STOP" }] })]);
    await callGemini("k", "gemini-3.8-flash", "s", "u", () => {}, undefined, false, { maxTokens: 8192 });
    expect(body().generationConfig).toEqual({ maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: "low" } });
  });
});
