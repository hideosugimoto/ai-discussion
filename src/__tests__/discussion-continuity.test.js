import { describe, it, expect } from "vitest";
import { pickRollingBase, buildCombinedSummaryInput, buildVerdictInput, buildCritiqueInput } from "../lib/analysisPrompts";
import { sanitizeVerdict, sanitizeActionPlan, sanitizeRolling, sanitizeSources, buildDataJson, recordFromDataJson } from "../lib/discussionRecord";
import { buildActionPlanPrompt } from "../actionPlan";
import { sanitizeForSharing } from "../../functions/api/share/_lib";

const round = (n, extra = {}) => ({
  messages: ["claude", "chatgpt", "gemini"].map((id) => ({ modelId: id, text: `R${n}-${id}`, error: null, loading: false })),
  userIntervention: "",
  ...extra,
});
const sum = (p) => ({ agreements: [{ point: p }], disagreements: [], unresolved: [], positionChanges: [] });
const verdict = {
  recommendation: "段階的に始める", confidence: "high",
  resolved: [{ point: "時期", verdict: "半年後", reason: "資金", confidence: "low" }],
  caveats: ["収入減"], decisionHint: "固定費", rejudged: true,
  critique: { survives: "partial", strongestObjection: "機会損失", weakness: "前提", fix: "期限" },
};
const plan = { conclusion: "始める", actions: [{ task: "調べる", priority: "high", timeframe: "今日", rationale: "根拠" }], risks: ["r"], nextQuestion: "q" };

describe("累積要約の入力", () => {
  it("3000字を超える累積要約も捨てない", () => {
    const base = { agreements: Array.from({ length: 5 }, (_, i) => ({ point: `点${i}` + "長".repeat(700) })), disagreements: [], unresolved: [], stances: {}, throughRound: 1 };
    const out = buildCombinedSummaryInput({ topic: "t", rounds: [round(1), round(2)], base, summaries: [] });
    expect(out).toContain("前回までの累積要約");
    expect(out).toContain("点4");
  });

  it("累積要約が無い（履歴復元後）場合は、過去の各ラウンドを補う", () => {
    const out = buildCombinedSummaryInput({ topic: "t", rounds: [round(1), round(2), round(3)], base: null, summaries: [sum("R1要約"), undefined] });
    expect(out).toContain("R1要約");
    expect(out).toContain("R2-claude");
    expect(out).toContain("【Round 3の発言】");
  });

  it("反映済みのラウンドは二重に渡さない", () => {
    const out = buildCombinedSummaryInput({ topic: "t", rounds: [round(1), round(2)], base: { ...sum("累積"), throughRound: 1 }, summaries: [sum("R1要約")] });
    expect(out).not.toContain("R1要約");
    expect(out).not.toContain("R1-claude");
  });

  it("介入文は要約に渡さない（要約は共有データに含まれるため）", () => {
    const out = buildCombinedSummaryInput({ topic: "t", rounds: [round(1, { userIntervention: "秘密A" }), round(2, { userIntervention: "秘密B" })], base: null, summaries: [] });
    expect(out).not.toContain("秘密");
  });

  it("発言できなかったAIを明示し、立場を作らせない", () => {
    const r = round(1);
    const broken = { ...r, messages: r.messages.map((m) => (m.modelId === "chatgpt" ? { ...m, text: "", error: "500" } : m)) };
    const out = buildCombinedSummaryInput({ topic: "t", rounds: [broken], base: null, summaries: [] });
    expect(out).toContain("発言を取得できなかったAI: ChatGPT");
  });

  it("再要約の土台には、対象ラウンドより前までの累積要約だけを使う", () => {
    const r2 = { throughRound: 2 }, r3 = { throughRound: 3 };
    expect(pickRollingBase([r3, r2], 3)).toBe(r2);
    expect(pickRollingBase([r3, r2], 4)).toBe(r3);
    expect(pickRollingBase([null, { error: true }], 4)).toBe(null);
  });
});

describe("裁定とストレステストの入力", () => {
  const args = { topic: "t", rounds: [round(1, { userIntervention: "予算300万円" })], personas: {}, constitution: "家族優先", profile: "会社員" };
  it("介入文・憲法・プロフィールを渡す", () => {
    for (const out of [buildVerdictInput(args), buildCritiqueInput({ ...args, recommendation: "推奨X" })]) {
      expect(out).toContain("予算300万円");
      expect(out).toContain("家族優先");
      expect(out).toContain("会社員");
      expect(out).toContain("R1-claude");
      expect(out).toContain("JSON形式で出力してください。");
    }
  });
  it("未設定の項目は見出しも出さない", () => {
    const out = buildVerdictInput({ topic: "t", rounds: [round(1)], personas: {}, constitution: "", profile: " " });
    expect(out).not.toContain("プロフィール");
    expect(out).not.toContain("判断基準");
  });
  it("再判定では前回の反論を渡す", () => {
    expect(buildVerdictInput({ ...args, priorObjection: "機会損失" })).toContain("機会損失");
  });
  it("アクションプランにも介入文を渡す", () => {
    expect(buildActionPlanPrompt("t", args.rounds, [])).toContain("予算300万円");
  });
});

describe("保存と復元", () => {
  it("裁定・プラン・累積要約が保存形式を往復しても残る", () => {
    const json = buildDataJson({ discussion: [round(1)], summaries: [sum("a")], mode: "fast", discussionMode: "standard", personas: {}, conclusionTarget: "gemini", verdict, actionPlan: plan, rollingSummary: { ...sum("累積"), stances: { claude: "s" }, throughRound: 1 }, researchPlan: null, researchReport: "rep" });
    const r = recordFromDataJson(json);
    expect(r.verdict).toEqual(verdict);
    expect(r.actionPlan).toEqual(plan);
    expect(r.rollingSummary).toMatchObject({ throughRound: 1, agreements: [{ point: "累積" }] });
    expect(r.conclusionTarget).toBe("gemini");
    expect(r.researchReport).toBe("rep");
  });

  it("旧形式のデータも読める", () => {
    const r = recordFromDataJson(JSON.stringify({ discussion: [round(1)], summaries: [] }));
    expect(r).toMatchObject({ verdict: null, actionPlan: null, rollingSummary: null, mode: "best", discussionMode: "standard" });
  });

  it("生成失敗の裁定・プランは保存しない", () => {
    expect(sanitizeVerdict({ ...verdict, error: true })).toBe(null);
    expect(sanitizeVerdict({ recommendation: "" })).toBe(null);
    expect(sanitizeActionPlan({ ...plan, error: true })).toBe(null);
    expect(sanitizeVerdict({ recommendation: {}, resolved: "x" })).toBe(null);
  });

  it("実在しないラウンドまで反映済みとする累積要約は信用しない", () => {
    expect(sanitizeRolling({ ...sum("a"), throughRound: 5 }, 3)).toBe(null);
    expect(sanitizeRolling({ ...sum("a") }, 3)).toBe(null);
    expect(sanitizeRolling({ throughRound: 2 }, 3)).toBe(null);
  });

  it("出典は http(s) のURLだけを残す", () => {
    expect(sanitizeSources([{ title: "ok", url: "https://a.example", snippet: "s" }, { title: "ng", url: "javascript:alert(1)" }, null]))
      .toEqual([{ title: "ok", url: "https://a.example", snippet: "s" }]);
  });

  it("共有データに介入文・裁定・プラン・累積要約を含めない", () => {
    const json = buildDataJson({ discussion: [round(1, { userIntervention: "秘密" })], summaries: [], personas: {}, verdict, actionPlan: plan, rollingSummary: { ...sum("累積"), throughRound: 1 } });
    const out = JSON.stringify(sanitizeForSharing(json).sanitized);
    for (const s of ["秘密", "段階的に始める", "調べる", "累積"]) expect(out).not.toContain(s);
  });

  it("共有データでも途中で止まった発言と分かる", () => {
    const r = { messages: [{ modelId: "claude", text: "途中", error: null, stopped: true }] };
    expect(sanitizeForSharing(JSON.stringify({ discussion: [r] })).sanitized.discussion[0].messages[0].stopped).toBe(true);
  });
});
