// 議論1件の保存形式。端末（IndexedDB）・クラウド・一括アップロード・復元が
// 同じ定義を通るようにする。項目を増やすときはここを直せば全経路に届く。

import { supportersOf } from "./agreements";

const CONFIDENCE = ["high", "medium", "low"];
const PRIORITIES = ["high", "medium", "low"];
const SURVIVES = ["yes", "partial", "no"];
const AI_IDS = ["claude", "chatgpt", "gemini"];

const str = (v, max = 2000) => (typeof v === "string" ? v.slice(0, max) : "");
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const oneOf = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

export function sanitizeCritique(c) {
  if (!isObject(c)) return null;
  return {
    survives: oneOf(c.survives, SURVIVES, "partial"),
    strongestObjection: str(c.strongestObjection),
    weakness: str(c.weakness),
    fix: str(c.fix),
    ...(AI_IDS.includes(c.by) ? { by: c.by } : {}), // 検証したAI
  };
}

// 再ジャッジに差し戻す反論の文面。
export const objectionOf = (critique) =>
  [critique.strongestObjection, critique.weakness].filter(Boolean).join(" / ");

// 生成失敗の表示（error: true）は保存対象にしない。
export function sanitizeVerdict(v) {
  if (!isObject(v) || v.error || !str(v.recommendation).trim()) return null;
  const critique = sanitizeCritique(v.critique);
  return {
    recommendation: str(v.recommendation, 5000),
    confidence: oneOf(v.confidence, CONFIDENCE, "medium"),
    resolved: list(v.resolved, 10)
      .map((r) => ({
        point: str(r?.point),
        verdict: str(r?.verdict),
        reason: str(r?.reason),
        confidence: oneOf(r?.confidence, CONFIDENCE, "medium"),
      }))
      .filter((r) => r.point || r.verdict),
    caveats: list(v.caveats, 10).filter((x) => typeof x === "string").map((x) => str(x)),
    decisionHint: str(v.decisionHint),
    ...(v.rejudged === true ? { rejudged: true } : {}),
    ...(critique ? { critique } : {}),
  };
}

export function sanitizeActionPlan(p) {
  if (!isObject(p) || p.error) return null;
  const plan = {
    conclusion: str(p.conclusion),
    actions: list(p.actions, 10)
      .filter((a) => typeof a?.task === "string" && a.task.trim())
      .map((a) => ({
        task: str(a.task),
        priority: oneOf(a.priority, PRIORITIES, "medium"),
        timeframe: str(a.timeframe, 50),
        rationale: str(a.rationale),
      })),
    risks: list(p.risks, 5).filter((x) => typeof x === "string").map((x) => str(x)),
    nextQuestion: str(p.nextQuestion),
  };
  return plan.conclusion || plan.actions.length ? plan : null;
}

const points = (v) => list(v, 5)
  .map((x) => ({ point: str(typeof x === "string" ? x : x?.point, 1000) }))
  .filter((x) => x.point);

// 合意点だけは、誰が賛成したかも残す。
const agreementPoints = (v) => list(v, 5)
  .map((x) => ({ source: x, item: points([x])[0] }))
  .filter(({ item }) => item)
  .map(({ source, item }) => {
    const supporters = supportersOf(source);
    return supporters ? { ...item, supporters } : item;
  });

// throughRound = この要約が反映済みの最後のラウンド。これが無い・議論の長さを
// 超えるもの・中身が空のものは使わない（ラウンドごとの要約から作り直す）。
export function sanitizeRolling(r, roundCount) {
  if (!isObject(r) || r.error) return null;
  if (!Number.isInteger(r.throughRound) || r.throughRound < 1 || r.throughRound > roundCount) return null;
  const stances = isObject(r.stances) ? r.stances : {};
  const rolling = {
    agreements: agreementPoints(r.agreements),
    disagreements: points(r.disagreements),
    unresolved: points(r.unresolved),
    stances: Object.fromEntries(
      AI_IDS.filter((id) => str(stances[id]).trim()).map((id) => [id, str(stances[id], 1000)]),
    ),
    throughRound: r.throughRound,
  };
  const isEmpty = !rolling.agreements.length && !rolling.disagreements.length
    && !rolling.unresolved.length && !Object.keys(rolling.stances).length;
  return isEmpty ? null : rolling;
}

// 出典はリンクとして描画されるので http(s) 以外は落とす。
export function sanitizeSources(sources) {
  return list(sources, 20)
    .filter((s) => typeof s?.url === "string" && /^https?:\/\//i.test(s.url))
    .map((s) => ({ title: str(s.title, 300), url: str(s.url), snippet: str(s.snippet, 1000) }));
}

// プロフィール・憲法・APIキーは意図的に含めない。
export function buildDataJson(record) {
  return JSON.stringify({
    discussion: record.discussion,
    summaries: record.summaries,
    mode: record.mode,
    discussionMode: record.discussionMode,
    personas: record.personas,
    conclusionTarget: record.conclusionTarget,
    researchPlan: record.researchPlan || null,
    researchReport: record.researchReport || "",
    verdict: sanitizeVerdict(record.verdict),
    actionPlan: sanitizeActionPlan(record.actionPlan),
    rollingSummary: sanitizeRolling(record.rollingSummary, record.discussion.length),
  });
}

export function recordFromDataJson(dataJson) {
  const p = JSON.parse(dataJson);
  const discussion = Array.isArray(p.discussion) ? p.discussion : [];
  return {
    discussion,
    summaries: Array.isArray(p.summaries) ? p.summaries : [],
    mode: p.mode || "best",
    discussionMode: p.discussionMode || "standard",
    conclusionTarget: p.conclusionTarget || "claude",
    personas: p.personas || { claude: "", chatgpt: "", gemini: "" },
    researchPlan: p.researchPlan || null,
    researchReport: str(p.researchReport, 60000),
    verdict: sanitizeVerdict(p.verdict),
    actionPlan: sanitizeActionPlan(p.actionPlan),
    rollingSummary: sanitizeRolling(p.rollingSummary, discussion.length),
  };
}
