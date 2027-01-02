// 裁定の公平さ: 発言者を伏せること、反論の検証を別会社のAIが行うこと。
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../api", () => ({ callClaude: vi.fn(), callChatGPT: vi.fn(), callGemini: vi.fn() }));
vi.mock("../apiProxy", () => ({ callProxyClaude: vi.fn(), callProxyChatGPT: vi.fn(), callProxyGemini: vi.fn() }));

import { callClaude, callChatGPT } from "../api";
import { callProxyClaude } from "../apiProxy";
import { createAliases, hideNames, restoreNames } from "../lib/anonymize";
import { buildCritiqueInput, buildVerdictInput } from "../lib/analysisPrompts";
import { generateFinalVerdict, generateVerdictCritique } from "../lib/discussionAi";
import { sanitizeCritique } from "../lib/discussionRecord";
import { CRITIC_MODEL, MODEL_PRICING, SUMMARY_MODEL, detectProvider } from "../models.config";

const aliases = { claude: "発言者B", chatgpt: "発言者C", gemini: "発言者A" };
const rounds = [{ messages: [
  { modelId: "claude", text: "段階案がよい。" },
  { modelId: "chatgpt", text: "Claudeさんに賛成。Claude Code は別の話。" },
  { modelId: "gemini", text: "chatgptの案は危険。" },
] }];
const input = { topic: "副業", rounds, personas: { claude: "慎重派" }, constitution: "", profile: "" };

describe("発言者の匿名化", () => {
  it("3人に別々の呼び名を割り当て、対応は毎回変わる", () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const a = createAliases(["副業"]);
      expect(Object.values(a).sort()).toEqual(["発言者A", "発言者B", "発言者C"]);
      seen.add(JSON.stringify([a.claude, a.chatgpt, a.gemini]));
    }
    expect(seen.size).toBe(6);
  });
  it("AIそのものが話題なら伏せない", () => {
    expect(createAliases(["ClaudeとGeminiのどちらを契約すべきか"])).toBe(null);
    expect(createAliases(["副業", "chatgptの意見を重視して"])).toBe(null);
    expect(hideNames("Claude", null)).toBe("Claude");
  });
  it("見出しと本文の名前を伏せ、並びも呼び名の順にする", () => {
    for (const out of [buildVerdictInput({ ...input, aliases }), buildCritiqueInput({ ...input, aliases, recommendation: "Claudeの案" })]) {
      expect(out).not.toMatch(/ChatGPT|Gemini|Claude(?! Code)/i);
      expect(out).toContain("Claude Code");
      expect(out).toContain("[発言者B（慎重派）] 段階案がよい。");
      expect(out.indexOf("[発言者A]")).toBeLessThan(out.indexOf("[発言者B（"));
      expect(out.indexOf("[発言者B（")).toBeLessThan(out.indexOf("[発言者C]"));
    }
  });
  it("差し戻す反論の中の名前も伏せる", () => {
    expect(buildVerdictInput({ ...input, aliases, priorObjection: "Geminiの指摘" })).toContain("発言者Aの指摘");
  });
  it("結果では元の名前に戻す", () => {
    expect(restoreNames({ a: "発言者Bが妥当", b: ["発言者 C", 1, null] }, aliases)).toEqual({ a: "Claudeが妥当", b: ["ChatGPT", 1, null] });
  });
});

describe("裁定と反論の検証", () => {
  const verdictJson = JSON.stringify({ recommendation: "発言者Bの案で進める", confidence: "high", resolved: [] });
  const critiqueJson = JSON.stringify({ survives: "no", strongestObjection: "発言者Aの指摘", weakness: "w", fix: "f" });
  const args = { ...input, recommendation: "Claudeの案で進める" };
  const keys = { claude: "ck", chatgpt: "ok", gemini: "gk" };
  beforeEach(() => vi.clearAllMocks());

  it("検証役は裁定役と別の会社で、課金対象として登録済み", () => {
    expect(detectProvider(CRITIC_MODEL)).not.toBe(detectProvider(SUMMARY_MODEL));
    expect(MODEL_PRICING[CRITIC_MODEL]).toBeDefined();
  });
  it("裁定に名前を渡さず、結果の呼び名は画面に出さない", async () => {
    callChatGPT.mockResolvedValue(verdictJson);
    const v = await generateFinalVerdict("ok", null, false, input, "s");
    expect(v.recommendation).toMatch(/^(Claude|ChatGPT|Gemini)の案で進める$/);
    expect(callChatGPT.mock.calls[0][3]).not.toMatch(/\[(Claude|ChatGPT|Gemini)/);
  });
  it("検証は Claude が行い、だれが検証したかを残す", async () => {
    callClaude.mockResolvedValue("検証しました。\n```json\n" + critiqueJson + "\n```");
    const c = await generateVerdictCritique(keys, null, false, args, "s");
    expect(callClaude.mock.calls[0].slice(0, 2)).toEqual(["ck", CRITIC_MODEL]);
    expect(callChatGPT).not.toHaveBeenCalled();
    expect(c).toMatchObject({ survives: "no", by: "claude" });
    expect(c.strongestObjection).not.toContain("発言者");
  });
  it("プラン経由でも Claude が検証する", async () => {
    callProxyClaude.mockResolvedValue(critiqueJson);
    expect(await generateVerdictCritique(keys, "jwt", true, args, "s")).toMatchObject({ by: "claude" });
    expect(callProxyClaude.mock.calls[0].slice(0, 2)).toEqual(["jwt", CRITIC_MODEL]);
  });
  it.each([
    ["失敗", keys, () => callClaude.mockRejectedValue(new Error("529"))],
    ["JSON でない応答", keys, () => callClaude.mockResolvedValue("わかりません")],
    ["キーが無い", { chatgpt: "ok" }, () => {}],
  ])("Claude が使えないとき（%s）は裁定役が代わりに検証し、その事実を残す", async (_n, k, arrange) => {
    arrange();
    callChatGPT.mockResolvedValue(critiqueJson);
    expect(await generateVerdictCritique(k, null, false, args, "s")).toMatchObject({ survives: "no", by: "chatgpt" });
  });
  it("どちらも失敗したら検証なしにする", async () => {
    callClaude.mockRejectedValue(new Error("x"));
    callChatGPT.mockRejectedValue(new Error("x"));
    expect(await generateVerdictCritique(keys, null, false, args, "s")).toBe(null);
  });
  it("保存しても検証役が残り、知らない値は捨てる", () => {
    expect(sanitizeCritique({ survives: "yes", by: "claude" }).by).toBe("claude");
    expect(sanitizeCritique({ survives: "yes", by: "<b>" })).not.toHaveProperty("by");
    expect(sanitizeCritique({ survives: "yes" })).not.toHaveProperty("by");
  });
});
