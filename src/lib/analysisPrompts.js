// 要約・裁定・ストレステストに渡す入力の組み立て（純粋関数）。
import { formatSummaryForCompression } from "../prompt";
import { hideNames } from "./anonymize";
import { formatInterventions, formatRoundMessages, formatTranscript, hasText, modelName } from "./transcript";

const JSON_ONLY = "JSON形式で出力してください。";

// roundNum の要約に使う土台。再試行で同じラウンドを要約し直すとき、そのラウンドの
// 古い内容を含む累積要約を土台にすると、消えたはずの発言が残ってしまう。
export function pickRollingBase(candidates, roundNum) {
  return candidates.find((r) => r && !r.error && r.throughRound < roundNum) ?? null;
}

export function buildCombinedSummaryInput({ topic, rounds, personas, base, summaries }) {
  const roundNum = rounds.length;
  const latest = rounds[roundNum - 1];
  const covered = base?.throughRound ?? 0;

  const { throughRound: _through, ...baseContent } = base || {};
  const prevText = base ? `【前回までの累積要約】\n${JSON.stringify(baseContent)}\n\n` : "";

  const gaps = rounds.slice(covered, roundNum - 1).map((r, k) => {
    const i = covered + k;
    return formatSummaryForCompression(summaries?.[i], i)
      ?? `【Round ${i + 1} 発言】\n${formatRoundMessages(r, personas, "\n\n")}`;
  });
  const gapText = gaps.length ? `【累積要約に未反映のラウンド】\n${gaps.join("\n\n")}\n\n` : "";

  const missing = latest.messages.filter((m) => !hasText(m)).map((m) => modelName(m.modelId));
  const missingText = missing.length ? `\n\n※発言を取得できなかったAI: ${missing.join("、")}` : "";

  return `${prevText}${gapText}【議題】${topic}\n【Round ${roundNum}の発言】\n${formatRoundMessages(latest, personas, "\n\n")}${missingText}\n\n${JSON_ONLY}`;
}

// ユーザーが明示した条件。これを渡さないと、予算などの制約を破る裁定が出うる。
function buildUserCriteria({ rounds, constitution, profile }) {
  const blocks = [
    ["司会者（ユーザー）が出した指示・前提", formatInterventions(rounds)],
    ["ユーザーの判断基準（議論の憲法）", (constitution || "").slice(0, 2000).trim()],
    ["ユーザーのプロフィール", (profile || "").slice(0, 5000).trim()],
  ];
  return blocks.filter(([, text]) => text).map(([title, text]) => `【${title}】\n${text}\n\n`).join("");
}

// aliases（lib/anonymize.js）を渡すと、どのAIの発言かを伏せる。
const hiddenTranscript = (rounds, personas, aliases) =>
  hideNames(formatTranscript(rounds, personas, aliases), aliases);

export function buildVerdictInput({ topic, rounds, personas, constitution, profile, priorObjection, aliases = null }) {
  // 再判定: ストレステストで出た反論を差し戻し、正面から扱わせる。
  const objection = typeof priorObjection === "string" ? hideNames(priorObjection.trim(), aliases) : "";
  const rebuttal = objection
    ? `\n\n【前回の推奨に出た最も強い反論（必ず正面から扱うこと）】\n${objection}\nこの反論に逃げず応答すること。推奨を維持するなら反論への反証を根拠に示し、覆るなら結論自体を見直して、改めて最も妥当な単一の推奨を導いてください。`
    : "";
  return `【議題】${topic}\n\n${buildUserCriteria({ rounds, constitution, profile })}${hiddenTranscript(rounds, personas, aliases)}${rebuttal}\n\n${JSON_ONLY}`;
}

export function buildCritiqueInput({ topic, rounds, personas, constitution, profile, recommendation, aliases = null }) {
  return `【議題】${topic}\n\n${buildUserCriteria({ rounds, constitution, profile })}【検証対象の最終推奨】\n${hideNames(recommendation, aliases)}\n\n【議論の記録】\n${hiddenTranscript(rounds, personas, aliases)}\n\n${JSON_ONLY}`;
}
