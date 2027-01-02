import { describe, it, expect, vi } from "vitest";
import { summaryStatus, missingSummaryText } from "../lib/summaryStatus";
import { exportToMarkdown, exportToHtml } from "../export";

// DOMPurify は DOM が無い Node では動かない。ここで見たいのは理由の表示だけ。
vi.mock("dompurify", () => ({ default: { sanitize: (html) => html } }));

const msg = (extra = {}) => ({ modelId: "claude", text: "本文", error: null, loading: false, ...extra });
const round = (message = {}, extra = {}) => ({ messages: [msg(message)], userIntervention: "", ...extra });
const done = { agreements: [{ point: "合意A" }], disagreements: [], unresolved: [], positionChanges: [] };
const failed = { agreements: [], disagreements: [], unresolved: [], positionChanges: [], error: true };

describe("summaryStatus", () => {
  it.each([
    ["結果あり", round(), done, "ready"],
    ["生成中", round(), null, "loading"],
    ["失敗", round(), failed, "failed"],
    ["未作成", round(), undefined, "missing"],
    ["停止した発言がある", round({ stopped: true }), undefined, "stopped"],
    ["途中で失敗した発言があっても停止とは呼ばない", round({ error: "500" }), undefined, "missing"],
    ["発言の生成中", round({ loading: true }), undefined, "none"],
    ["本文が1つも無い", round({ text: "", error: "500" }), undefined, "none"],
    ["中立まとめ", round({}, { isConclusion: true }), undefined, "none"],
    ["調査モード", round({}, { discussionMode: "research" }), undefined, "none"],
  ])("%s → %s", (_name, r, summary, expected) => {
    expect(summaryStatus(r, summary)).toBe(expected);
  });
});

describe("書き出しに、サマリーが無い理由を残す", () => {
  const cases = [
    ["生成中", round(), null, "loading"],
    ["失敗", round(), failed, "failed"],
    ["未作成", round(), undefined, "missing"],
    ["停止", round({ stopped: true }), undefined, "stopped"],
  ];
  it.each(cases)("%s: Markdown と HTML の両方", (_name, r, summary, status) => {
    const text = missingSummaryText(status);
    expect(text).toBeTruthy();
    expect(exportToMarkdown("t", [r], [summary])).toContain(text);
    expect(exportToHtml("t", [r], [summary])).toContain(text);
  });

  it("サマリーがある・対象外のラウンドには理由を出さない", () => {
    const reasons = cases.map((c) => missingSummaryText(c[3]));
    const rounds = [round(), round({}, { isConclusion: true }), round({}, { discussionMode: "research" })];
    for (const out of [exportToMarkdown("t", rounds, [done]), exportToHtml("t", rounds, [done])]) {
      expect(out).toContain("合意A");
      reasons.forEach((text) => expect(out).not.toContain(text));
    }
  });
});
