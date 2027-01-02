// 合意点と、それに賛成したAI（supporters）の扱い。
//
// 賛成者を落として「合意: X」とだけ書くと、2者の合意が全員の合意として読まれ、
// 触れていないAIの意見まで作られてしまう。表示・書き出し・次のラウンドへの
// 引き継ぎは、すべて agreementText を通す。
import { MODELS } from "../constants";
import { modelName } from "./transcript";

const AI_IDS = MODELS.map((m) => m.id);

// 賛成者が記録されていない場合（旧データ・文字列だけの項目）は null。
export function supportersOf(agreement) {
  if (!Array.isArray(agreement?.supporters)) return null;
  return AI_IDS.filter((id) => agreement.supporters.includes(id));
}

// 全員の合意と、賛成者が不明なものには何も付けない。maxLen は論点だけに掛け、
// 賛成者の名前が切り落とされないようにする。
export function agreementText(agreement, maxLen = Infinity) {
  const point = (typeof agreement === "string" ? agreement : agreement?.point ?? "").toString().trim();
  if (!point) return "";
  const text = point.length > maxLen ? `${point.slice(0, maxLen)}…` : point;
  const supporters = supportersOf(agreement);
  return supporters?.length && supporters.length < AI_IDS.length
    ? `${text}（${supporters.map(modelName).join("・")}のみ）`
    : text;
}

export const agreementTexts = (list) =>
  (Array.isArray(list) ? list : []).map((a) => agreementText(a)).filter(Boolean);

const hasQuote = (v) => typeof v === "string" && v.trim() !== "";

// 要約役の出力を整える。evidence（AIごとの賛成発言の引用）があるAIだけを賛成者と
// 数え、2者に満たないものは合意として扱わない。evidence 自体は保存しない。
export function normalizeAgreements(list, speakers = AI_IDS) {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && typeof a === "object")
    .map(({ evidence, ...rest }) => {
      const quoted = evidence && typeof evidence === "object" && !Array.isArray(evidence)
        ? AI_IDS.filter((id) => hasQuote(evidence[id]))
        : supportersOf(rest);
      return quoted ? { ...rest, supporters: quoted.filter((id) => speakers.includes(id)) } : rest;
    })
    .filter((a) => !a.supporters || a.supporters.length >= 2);
}
