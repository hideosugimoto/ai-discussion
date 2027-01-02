// 各AIが検索で見つけた出典を、受信 → 保存 → 表示・書き出しまで失わないこと。
import { describe, it, expect, vi, afterEach } from "vitest";
// DOMPurify は DOM の無い環境で動かないので、本文の描画だけ差し替える。
vi.mock("../components/Markdown", () => ({ default: ({ text }) => text }));
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import MessageBubble from "../components/MessageBubble";
import { exportToMarkdown } from "../export";
import { askPanelModel } from "../lib/discussionAi";
import { lacksSources, readSources, roundSearchText, sanitizeLinks, sourceFields, wantsEvidence, withSafeSources } from "../lib/sources";

const A = { title: "論文A", url: "https://a.example/x" };
// 2027-01-02 に実際の応答で確認した形。
const EVENTS = {
  claude: [
    { type: "content_block_delta", delta: { type: "citations_delta", citation: { type: "web_search_result_location", cited_text: "c", ...A } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "本文" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
  ],
  chatgpt: [
    { type: "response.output_text.delta", delta: "本文" },
    { type: "response.output_text.annotation.added", annotation: { type: "url_citation", start_index: 0, end_index: 2, ...A } },
    { type: "response.completed" },
  ],
  gemini: [
    { candidates: [{ content: { parts: [{ text: "本文" }] }, finishReason: "STOP", groundingMetadata: { groundingChunks: [{ web: { uri: A.url, title: A.title } }] } }] },
  ],
};
const sse = (events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
const ask = (id, viaProxy, search = "native") => askPanelModel(id, viaProxy, {
  keys: { claude: "k", chatgpt: "k", gemini: "k" }, authToken: "t", tag: "m", sys: "s", user: "u", onChunk() {}, nativeSearch: search === "native", search,
});

describe("出典の受信", () => {
  afterEach(() => vi.unstubAllGlobals());

  for (const viaProxy of [false, true]) {
    it.each(Object.keys(EVENTS))(`%s: 出典を発言に付ける（プラン経由=${viaProxy}）`, async (id) => {
      const fetchMock = vi.fn(async () => sse([...EVENTS[id].slice(0, -1), ...EVENTS[id].slice(0, 1).filter(() => id === "claude"), EVENTS[id].at(-1)]));
      vi.stubGlobal("fetch", fetchMock);
      expect(await ask(id, viaProxy)).toMatchObject({ text: "本文", error: null, sources: [A], search: "native" });
      expect(fetchMock.mock.calls[0][1].body).not.toContain("onSource");
    });
  }

  it("出典が無ければ項目を作らない", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse(EVENTS.claude.slice(1))));
    const m = await ask("claude", false);
    expect(m).not.toHaveProperty("sources");
    expect(lacksSources(m)).toBe(true);
  });

  it("関係のないイベントから出典を作らない", () => {
    expect(readSources({})).toEqual([]);
    expect(readSources({ candidates: [{ groundingMetadata: { groundingChunks: [{ maps: {} }, null] } }] })).toEqual([]);
  });
});

describe("出典の保存と判定", () => {
  it("http(s) 以外を落とし、同じURLをまとめ、タイトルが無ければURLを使う", () => {
    expect(sanitizeLinks([A, A, { url: "javascript:alert(1)" }, null, { url: "https://b.example" }]))
      .toEqual([A, { title: "https://b.example", url: "https://b.example" }]);
  });

  it("復元時に不正な値を残さず、旧データには項目を足さない", () => {
    expect(withSafeSources({ text: "x", sources: [{ url: "javascript:1" }], search: "bad" })).toEqual({ text: "x" });
    expect(sourceFields({ sources: [A], search: "native" })).toEqual({ sources: [A], search: "native" });
  });

  it("ラウンドの検索の有無。記録の無い旧データは空", () => {
    expect(roundSearchText({ messages: [{ search: "none" }, { search: "native" }] })).toBe("各AIが個別に検索");
    expect(roundSearchText({ messages: [{ search: "none" }] })).toBe("なし");
    expect(roundSearchText({ messages: [{}] })).toBe("");
  });

  it("事実を求める議題だけを案内の対象にする", () => {
    expect(wantsEvidence("事実ベースで議論して", "standard")).toBe(true);
    expect(wantsEvidence("転職すべきか", "factcheck")).toBe(true);
    expect(wantsEvidence("転職すべきか", "standard")).toBe(false);
  });
});

describe("出典の表示と書き出し", () => {
  const html = (msg) => renderToStaticMarkup(createElement(MessageBubble, { msg: { modelId: "claude", error: null, loading: false, text: "本文", ...msg } }));

  it("発言に出典リンクを出し、検索オンで出典が無い発言はそう示す", () => {
    expect(html({ search: "native", sources: [A] })).toContain(`href="${A.url}"`);
    expect(html({ search: "native" })).toContain("出典なし");
    expect(html({ search: "none" })).not.toContain("出典なし");
    expect(html({})).not.toContain("出典");
  });

  it("Markdown に発言ごとの出典・共通の出典・検索の有無を書く", () => {
    const messages = [{ modelId: "claude", text: "本文", search: "native", sources: [{ title: "a]b", url: "https://a.example/x_(1)" }] }, { modelId: "gemini", text: "本文", search: "native" }];
    const md = exportToMarkdown("t", [{ messages, searchSources: [A] }], [], {});
    expect(md).toContain("- [a\\]b](https://a.example/x_%281%29)");
    expect(md).toContain(`- [論文A](${A.url})`);
    expect(md).toContain("Web検索: 各AIが個別に検索");
    expect(md).toContain("出典なし");
  });
});
