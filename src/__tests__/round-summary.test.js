import { describe, it, expect, vi, beforeEach } from "vitest";
import { cleanRoundSummary, isEmptySummary, restoreSummaries } from "../lib/roundSummary";
import { generateCombinedSummary } from "../lib/discussionAi";
import { callChatGPT } from "../api";

vi.mock("../api", () => ({ callClaude: vi.fn(), callChatGPT: vi.fn(), callGemini: vi.fn() }));

const good = { agreements: [], disagreements: [{ point: "対立", positions: { claude: "賛成" } }], unresolved: [], positionChanges: [], stances: { claude: "賛成" } };
const rounds = [{ messages: ["claude", "chatgpt", "gemini"].map((modelId) => ({ modelId, text: "本文" })), userIntervention: "" }];
const summarize = () => generateCombinedSummary("k", null, false, { topic: "t", rounds, personas: {}, base: null, summaries: [] }, "s");
const reply = (v) => JSON.stringify(v);

describe("サマリーの整形", () => {
  it("壊れた項目だけを捨て、正しい項目は変えない", () => {
    expect(cleanRoundSummary(good)).toEqual(good);
    expect(cleanRoundSummary({
      agreements: [null, { point: "合意", supporters: "claude" }],
      disagreements: [null, "文字列", { point: "対立", positions: { claude: {}, gemini: "反対" }, quote: 3 }],
      unresolved: [{ raisedBy: "claude" }, 5],
      positionChanges: "x",
      stances: { claude: null, gemini: "反対" },
    })).toEqual({
      agreements: [{ point: "合意" }],
      disagreements: [{ point: "文字列" }, { point: "対立", positions: { gemini: "反対" } }],
      unresolved: [], positionChanges: [], stances: { gemini: "反対" },
    });
  });

  it("復元: 生成中だったものは「なし」、失敗は失敗のまま", () => {
    const [loading, failed, ok] = restoreSummaries([null, { error: true }, good]);
    expect(loading).toBeUndefined();
    expect(failed.error).toBe(true);
    expect(ok).toEqual(good);
    expect(restoreSummaries(undefined)).toEqual([]);
  });

  it("立場の記録が無ければ、空の立場を足さない", () => {
    expect(cleanRoundSummary({ ...good, stances: undefined })).not.toHaveProperty("stances");
    expect(cleanRoundSummary({ ...good, stances: { claude: "" } })).not.toHaveProperty("stances");
  });

  it("何も書かれていないものを空と判定する", () => {
    expect(isEmptySummary(cleanRoundSummary({}))).toBe(true);
    expect(isEmptySummary(cleanRoundSummary(good))).toBe(false);
  });
});

describe("中身の無い返答", () => {
  beforeEach(() => vi.clearAllMocks());

  it("1回作り直し、2回目が正しければ使う", async () => {
    callChatGPT.mockResolvedValueOnce("{}").mockResolvedValueOnce(reply({ round: good, rolling: good }));
    expect((await summarize()).round).toEqual(good);
    expect(callChatGPT).toHaveBeenCalledTimes(2);
  });

  it.each([["空", "{}"], ["null", "null"], ["round が無い", reply({ rolling: good })]])("%s が続けば失敗にする", async (_n, text) => {
    callChatGPT.mockResolvedValue(text);
    await expect(summarize()).rejects.toThrow();
  });
});
