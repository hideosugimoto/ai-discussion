// ラウンドのサマリーの形を整える。AIの出力と保存済みデータの両方が通る。
// 項目が1つ壊れているだけで、画面全体が落ちるのを防ぐ。
import { normalizeAgreements } from "./agreements";

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v) => (typeof v === "string" ? v.trim() : "");

const textMap = (v) => Object.fromEntries(
  Object.entries(isObject(v) ? v : {}).filter(([, value]) => text(value)));

// 文字列だけの項目は point とみなす。key が空の項目は捨てる。
const items = (list, key) => (Array.isArray(list) ? list : [])
  .map((x) => (typeof x === "string" ? { [key]: x } : x))
  .filter((x) => isObject(x) && text(x[key]))
  .map(({ quote, ...rest }) => (text(quote) ? { ...rest, quote } : rest));

export function cleanRoundSummary(summary, speakers) {
  const s = isObject(summary) ? summary : {};
  return {
    agreements: normalizeAgreements(items(s.agreements, "point")
      .map(({ supporters, ...rest }) => (Array.isArray(supporters) ? { ...rest, supporters } : rest)), speakers),
    disagreements: items(s.disagreements, "point")
      .map(({ positions, ...rest }) => (isObject(positions) ? { ...rest, positions: textMap(positions) } : rest)),
    unresolved: items(s.unresolved, "point"),
    positionChanges: items(s.positionChanges, "description"),
    stances: textMap(s.stances),
    ...(s.error ? { error: true } : {}),
  };
}

// 表示できる中身が1つも無いか。
export const isEmptySummary = ({ stances, error: _error, ...sections }) =>
  !Object.keys(stances).length && Object.values(sections).every((list) => !list.length);

// 保存済みのサマリー。null は「生成中」の印なので、復元後は「なし」として扱う。
export const restoreSummaries = (list) =>
  (Array.isArray(list) ? list : []).map((s) => (isObject(s) ? cleanRoundSummary(s) : undefined));
