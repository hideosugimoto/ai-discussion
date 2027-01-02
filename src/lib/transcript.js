// 発言（message）の状態判定と、次のAI呼び出しに渡す議事録の組み立て。
//
// message の約束:
//   text    … 表示・引き継ぎできる本文。途中で切れた場合はそこまでの本文
//   error   … 失敗理由（本文が途中まである場合もある）
//   stopped … ユーザーの停止などで途中までしか無い
import { MODELS } from "../constants";

const MAX_INTERVENTION_LEN = 1000;
// 介入文は毎ラウンド全AIに再送されるので総量に上限を置く。溢れたら古い順に落とす。
const MAX_INTERVENTIONS_TOTAL = 4000;
const INTERRUPTED = "中断されたため回答がありません";

export const modelName = (id) => MODELS.find((m) => m.id === id)?.name ?? id;

export const hasText = (m) => !!(m?.text || "").trim();
export const isIncomplete = (m) => !!(m?.error || m?.stopped);

// 保存・復元の境界で使う。生成中のまま保存された発言は再開できないので、
// 本文があれば「途中まで」、無ければ「再試行できるエラー」に確定させる。
export function settleMessage(m) {
  const interrupted = m.loading === true;
  const error = m.error || (hasText(m) ? null : INTERRUPTED);
  return {
    ...m,
    error,
    loading: false,
    ...(m.stopped === true || (interrupted && hasText(m)) ? { stopped: true } : {}),
  };
}

export function settleRound(round) {
  return {
    ...round,
    messages: (Array.isArray(round?.messages) ? round.messages : [])
      .filter((m) => m && typeof m === "object")
      .map(settleMessage),
  };
}

// 本文の無い発言は渡さない。「(エラー)」と書いて渡すと、他のAIがそれを
// 発言として扱ってしまう。
// aliases を渡すと名前を伏せ、並びも呼び名の順にする（lib/anonymize.js）。
export function formatRoundMessages(round, personas, separator = "\n", aliases = null) {
  const spoken = round.messages.filter(hasText);
  const ordered = aliases
    ? [...spoken].sort((a, b) => (aliases[a.modelId] || "").localeCompare(aliases[b.modelId] || ""))
    : spoken;
  const lines = ordered.map((m) => {
    const persona = (personas?.[m.modelId] || "").trim();
    const name = aliases?.[m.modelId] ?? modelName(m.modelId);
    const cut = isIncomplete(m) ? "（※途中で途切れた発言）" : "";
    return `[${persona ? `${name}（${persona}）` : name}]${cut} ${m.text}`;
  });
  return lines.length ? lines.join(separator) : "（このラウンドの発言は取得できませんでした）";
}

export function formatTranscript(rounds, personas, aliases = null) {
  return rounds
    .map((r, i) => `【Round ${i + 1}】\n${formatRoundMessages(r, personas, "\n\n", aliases)}`)
    .join("\n\n---\n\n");
}

// 過去の介入文を原文のまま並べる。ラウンド要約には混ぜない: 要約は共有データに
// 含まれるが、介入文は共有しない約束のため。原文なら圧縮で欠けることもない。
export function formatInterventions(rounds) {
  const all = (rounds || [])
    .map((r, i) => ({ round: i + 1, text: (r?.userIntervention || "").slice(0, MAX_INTERVENTION_LEN).trim() }))
    .filter((x) => x.text);
  if (!all.length) return "";
  const { kept } = [...all].reverse().reduce(
    (acc, x) => {
      const total = acc.total + x.text.length;
      return acc.full || total > MAX_INTERVENTIONS_TOTAL
        ? { ...acc, full: true }
        : { kept: [x, ...acc.kept], total, full: false };
    },
    { kept: [], total: 0, full: false },
  );
  const omitted = all.length - kept.length;
  const note = omitted > 0 ? `（古い指示${omitted}件は省略）\n` : "";
  return note + kept.map((x) => `- Round ${x.round}: ${x.text}`).join("\n");
}
