// 裁定と反論の検証で、どのAIの発言かを伏せる。
//
// 裁定役は議論に参加したAIと同じ会社のモデルなので、名前が見えると自社の発言を
// 有利に扱う余地がある。名前を「発言者A〜C」に置き換え、対応と並び順を毎回変える。
import { MODELS } from "../constants";
import { modelName } from "./transcript";

const LABELS = ["発言者A", "発言者B", "発言者C"];
// 「Claude Code」「Gemini API」のような製品名は、発言者を指していないので残す。
const PRODUCT_SUFFIX = "(?![\\s-]?(?:Code|API|Pro|Plus|Max|Team|Enterprise|Advanced|Opus|Sonnet|Haiku|Flash|\\d))";
const nameRe = (id) => new RegExp(modelName(id) + PRODUCT_SUFFIX, "gi");

function shuffle(items, random) {
  return items.reduce((acc, item, i) => {
    const j = Math.floor(random() * (i + 1));
    return [...acc.slice(0, j), item, ...acc.slice(j)];
  }, []);
}

// { claude: "発言者B", … }。contexts（議題・介入文など）にAIの名前が出てくる議論では
// null を返す。AIそのものが話題なので、伏せると議論の中身が変わってしまう。
export function createAliases(contexts, random = Math.random) {
  const about = contexts.filter(Boolean).join("\n");
  if (MODELS.some((m) => nameRe(m.id).test(about))) return null;
  const ids = shuffle(MODELS.map((m) => m.id), random);
  return Object.fromEntries(ids.map((id, i) => [id, LABELS[i]]));
}

export function hideNames(text, aliases) {
  if (!aliases) return text;
  return Object.entries(aliases).reduce((s, [id, label]) => s.replace(nameRe(id), label), text);
}

// 結果に含まれる「発言者A」を元の名前に戻す。文字列・配列・オブジェクトを再帰的に扱う。
export function restoreNames(value, aliases) {
  if (!aliases || value == null) return value;
  if (typeof value === "string") {
    return Object.entries(aliases).reduce(
      (s, [id, label]) => s.replace(new RegExp(`発言者\\s?${label.at(-1)}`, "g"), modelName(id)),
      value,
    );
  }
  if (Array.isArray(value)) return value.map((v) => restoreNames(v, aliases));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreNames(v, aliases)]));
  }
  return value;
}
