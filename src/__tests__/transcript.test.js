import { describe, it, expect } from "vitest";
import { isIncomplete, settleMessage, settleRound, formatRoundMessages, formatInterventions } from "../lib/transcript";
import { compressHistory, buildPrompt } from "../prompt";

const msg = (modelId, text, extra = {}) => ({ modelId, text, error: null, loading: false, ...extra });
const round = (n, extra = {}) => ({
  messages: ["claude", "chatgpt", "gemini"].map((id) => msg(id, `R${n}-${id}`)),
  userIntervention: "",
  ...extra,
});
const sum = (p) => ({ agreements: [{ point: p }], disagreements: [], unresolved: [], positionChanges: [] });

describe("発言の状態", () => {
  it("停止・失敗した発言だけを未完了とみなす", () => {
    expect(isIncomplete(msg("claude", "本文"))).toBe(false);
    expect(isIncomplete(msg("claude", "途中", { stopped: true }))).toBe(true);
    expect(isIncomplete(msg("claude", "", { error: "500" }))).toBe(true);
  });

  it("生成中のまま保存された発言は、本文を残して停止扱いにする", () => {
    expect(settleMessage({ modelId: "claude", text: "途中", error: null, loading: true }))
      .toMatchObject({ text: "途中", stopped: true, loading: false, error: null });
  });

  it("本文もエラーも無い発言は再試行できるエラーにする（永久に「考えています」にしない）", () => {
    const m = settleMessage({ modelId: "claude", text: "", error: null, loading: false });
    expect(m.error).toBeTruthy();
    expect(isIncomplete(m)).toBe(true);
  });

  it("完了済みの発言は変えず、元のオブジェクトも変更しない", () => {
    const m = msg("claude", "本文");
    expect(settleMessage(m)).toEqual(m);
    const r = { messages: [{ modelId: "claude", text: "x", error: null, loading: true }] };
    settleRound(r);
    expect(r.messages[0].loading).toBe(true);
  });
});

describe("次の入力に渡す発言", () => {
  it("失敗した発言は渡さない", () => {
    const out = formatRoundMessages({ messages: [msg("claude", "意見"), msg("chatgpt", "", { error: "500" })] });
    expect(out).toContain("意見");
    expect(out).not.toContain("エラー");
    expect(out).not.toContain("ChatGPT");
  });

  it("途中で切れた発言は、途中までと分かる形で渡す", () => {
    const out = formatRoundMessages({ messages: [msg("claude", "途中まで", { stopped: true })] });
    expect(out).toContain("途中まで");
    expect(out).toContain("途切れ");
  });
});

describe("介入文の引き継ぎ", () => {
  const history = [round(1), round(2, { userIntervention: "予算は300万円以内" }), round(3), round(4)];

  it("過去の介入文をラウンド番号付きで原文のまま並べる", () => {
    const out = formatInterventions(history);
    expect(out).toContain("Round 2");
    expect(out).toContain("予算は300万円以内");
    expect(formatInterventions([round(1)])).toBe("");
  });

  it("圧縮後のラウンドでも介入文が残る", () => {
    const rolling = { ...sum("累積"), throughRound: 4 };
    const { user } = buildPrompt("claude", "議題", "", history, 5, "", "standard", null, "", [], [], rolling);
    expect(user).toContain("予算は300万円以内");
  });

  it("調査モードでも介入文が残る", () => {
    const { user } = buildPrompt("claude", "議題", "", history, 5, "", "research", null, "", [], [], null, [], null, true, {});
    expect(user).toContain("予算は300万円以内");
    expect(user).not.toContain("R2-claude");
  });

  it("長すぎるときは新しい指示を優先し、省略したことを書く", () => {
    const many = Array.from({ length: 8 }, (_, i) => round(i + 1, { userIntervention: `指示${i + 1}:` + "あ".repeat(900) }));
    const out = formatInterventions(many);
    expect(out).toContain("指示8:");
    expect(out).not.toContain("指示1:");
    expect(out).toContain("省略");
  });
});

describe("累積要約に未反映のラウンド", () => {
  const history = [round(1), round(2), round(3), round(4)];

  it("要約に失敗したラウンドは全文で補う", () => {
    const rolling = { ...sum("累積R1"), throughRound: 1 };
    const out = compressHistory(history, [sum("R1"), { error: true }, sum("R3要約"), undefined], null, rolling);
    expect(out).toContain("累積R1");
    expect(out).toContain("R2-claude");
    expect(out).toContain("R3要約");
    expect(out).not.toContain("R3-claude");
    expect(out).toContain("R4-claude");
  });

  it("全ラウンド反映済みなら補わない", () => {
    const out = compressHistory(history, [], null, { ...sum("累積"), throughRound: 4 });
    expect(out).not.toContain("R2-claude");
    expect(out).not.toContain("R3-claude");
  });
});
