// ラウンドのサマリーが今どういう状態か。画面と書き出しで同じ判定を使う。
//
// summaries[i] の約束: undefined = なし / null = 生成中 / object = 結果（error: true は失敗）
import { hasText } from "./transcript";

const TEXT = {
  loading: "サマリーを作成中です",
  failed: "サマリーの作成に失敗しました",
  stopped: "発言を途中で停止したため、サマリーは未作成です",
  missing: "サマリーは未作成です",
};

// "none" はサマリーの対象外（中立まとめ・調査モード・発言の生成中・本文なし）。
export function summaryStatus(round, summary) {
  const messages = round?.messages || [];
  if (round?.isConclusion || round?.discussionMode === "research") return "none";
  if (summary === null) return "loading";
  if (summary) return summary.error ? "failed" : "ready";
  if (messages.some((m) => m.loading) || !messages.some(hasText)) return "none";
  return messages.some((m) => m.stopped) ? "stopped" : "missing";
}

// 後から作れる状態か。
export const canCreateSummary = (status) => ["failed", "stopped", "missing"].includes(status);

// サマリーが無い理由。表示が要らない状態では空文字。
export const missingSummaryText = (status) => TEXT[status] ?? "";
