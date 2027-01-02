// 実AIの書き出しで見つかった品質問題の再発防止。
// 1) Round 1 で、まだ見えない他AIの主張を作って反論する
// 2) 一部のAIの合意を、全員の合意として扱う
// 3) ストレステストの反論が、推奨への反論になっていない
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../api", () => ({ callClaude: vi.fn(), callChatGPT: vi.fn(), callGemini: vi.fn() }));
vi.mock("../apiProxy", () => ({ callProxyClaude: vi.fn(), callProxyChatGPT: vi.fn(), callProxyGemini: vi.fn() }));

import { callChatGPT } from "../api";
import { buildActionPlanPrompt } from "../actionPlan";
import { exportToMarkdown } from "../export";
import { agreementText, agreementTexts, normalizeAgreements } from "../lib/agreements";
import { generateCombinedSummary } from "../lib/discussionAi";
import { sanitizeRolling } from "../lib/discussionRecord";
import { buildPrompt, compressHistory } from "../prompt";
import critiquePrompt from "../prompts/final-verdict-critique.txt?raw";

const PANEL_MODES = ["standard", "debate", "brainstorm", "factcheck", "consensus", "decision"];
const round = (texts = {}) => ({
  messages: ["claude", "chatgpt", "gemini"].map((id) => ({ modelId: id, text: texts[id] ?? `${id}の発言` })),
});
const TWO = { point: "一般化には慎重", supporters: ["claude", "chatgpt"] };
const ALL = { point: "小さく試す", supporters: ["claude", "chatgpt", "gemini"] };

describe("Round 1 の指示", () => {
  it.each(PANEL_MODES)("%s: 他AIの発言がまだ無いことを伝え、反論・譲歩を求めない", (mode) => {
    const { sys } = buildPrompt("gemini", "t", "", [], 1, "", mode);
    expect(sys).toContain("他のAIの発言はまだありません");
    expect(sys).not.toContain("反論・譲歩のいずれか");
  });

  it.each(PANEL_MODES)("%s: Round 2 以降は従来どおり反論・譲歩を求める", (mode) => {
    const { sys } = buildPrompt("gemini", "t", "", [round()], 2, "", mode);
    expect(sys).not.toContain("他のAIの発言はまだありません");
    expect(sys).toContain("反論・譲歩のいずれか");
  });

  it("文字数を書かせない指示は、どのラウンドでも共通指示の末尾に残る", () => {
    for (const [history, n] of [[[], 1], [[round()], 2]]) {
      expect(buildPrompt("gemini", "t", "", history, n, "").sys).toMatch(/文字数や字数のカウントを本文に書かないでください。$/);
    }
  });
});

describe("合意点の賛成者", () => {
  it("一部のAIだけの合意には名前を付け、全員・不明の場合は付けない", () => {
    expect(agreementText(TWO)).toBe("一般化には慎重（Claude・ChatGPTのみ）");
    expect(agreementText(ALL)).toBe("小さく試す");
    expect(agreementTexts(["旧形式", { point: "旧データ" }, null, {}])).toEqual(["旧形式", "旧データ"]);
  });

  it("論点を切り詰めても賛成者の名前は残す", () => {
    expect(agreementText(TWO, 3)).toBe("一般化…（Claude・ChatGPTのみ）");
  });

  it("引用のあるAIだけを賛成者と数え、2者に満たなければ合意にしない", () => {
    const out = normalizeAgreements([
      { point: "a", evidence: { claude: "慎重に", chatgpt: "慎重", gemini: "" }, supporters: ["claude", "chatgpt", "gemini"] },
      { point: "b", evidence: { claude: "x" } },
      { point: "c", supporters: ["gemini"] },
      { point: "d" },
      null,
    ]);
    expect(out).toEqual([{ point: "a", supporters: ["claude", "chatgpt"] }, { point: "d" }]);
  });

  it("このラウンドで発言していないAIは賛成者にしない", () => {
    expect(normalizeAgreements([ALL], ["claude", "gemini"])[0].supporters).toEqual(["claude", "gemini"]);
  });

  it("累積要約の保存・復元で賛成者が消えない", () => {
    const r = sanitizeRolling({ agreements: [TWO, { point: "旧" }], throughRound: 1 }, 1);
    expect(r.agreements).toEqual([TWO, { point: "旧" }]);
  });

  it("次のラウンド・アクションプラン・書き出しに賛成者を渡す", () => {
    const expected = "一般化には慎重（Claude・ChatGPTのみ）";
    const rounds = [round(), round()];
    const summary = { agreements: [TWO], disagreements: [], unresolved: [], positionChanges: [] };
    const rolling = { ...summary, stances: {}, throughRound: 1 };
    expect(compressHistory(rounds, [summary], {}, rolling)).toContain(expected);
    expect(compressHistory(rounds, [summary], {}, null)).toContain(expected);
    expect(buildActionPlanPrompt("t", rounds, [summary])).toContain(expected);
    expect(exportToMarkdown("t", [round()], [summary], {})).toContain(expected);
  });
});

describe("要約の生成", () => {
  beforeEach(() => vi.clearAllMocks());

  it("賛成発言の無いAIを、ラウンド・累積の両方で賛成者から外す", async () => {
    const agreement = { point: "一般化には慎重", evidence: { claude: "慎重に見る", chatgpt: "一般化は早い" } };
    callChatGPT.mockResolvedValue(JSON.stringify({ round: { agreements: [agreement] }, rolling: { agreements: [agreement] } }));
    const out = await generateCombinedSummary("k", null, false, { topic: "t", rounds: [round()], personas: {}, base: null, summaries: [] }, "s");
    expect(out.round.agreements).toEqual([TWO]);
    expect(out.rolling.agreements).toEqual([TWO]);
  });

  it("以前のラウンドで賛成したAIは、今回発言が無くても累積の賛成者に残る", async () => {
    callChatGPT.mockResolvedValue(JSON.stringify({ round: { agreements: [ALL] }, rolling: { agreements: [ALL] } }));
    const out = await generateCombinedSummary("k", null, false, { topic: "t", rounds: [round(), round({ gemini: "" })], personas: {}, base: null, summaries: [] }, "s");
    expect(out.round.agreements[0].supporters).toEqual(["claude", "chatgpt"]);
    expect(out.rolling.agreements[0].supporters).toEqual(["claude", "chatgpt", "gemini"]);
  });
});

describe("ストレステストの指示", () => {
  it("推奨を覆す反論に限り、根拠の引用→反論→判定の順に書かせる", () => {
    expect(critiquePrompt).toContain("推奨どおりに行動すべきでない理由");
    const order = ["weakness", "basis", "strongestObjection", "survives", "fix"].map((k) => critiquePrompt.indexOf(`"${k}":`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
