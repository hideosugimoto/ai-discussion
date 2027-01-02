// 議論まわりのAI呼び出し（React に依存しない部分）。
import { callClaude, callChatGPT, callGemini } from "../api";
import { callProxyClaude, callProxyChatGPT, callProxyGemini } from "../apiProxy";
import { CRITIC_MODEL, SUMMARY_MAX_TOKENS, SUMMARY_MODEL } from "../models.config";
import { normalizeAgreements } from "./agreements";
import { sourceFields } from "./sources";
import { createAliases, restoreNames } from "./anonymize";
import { shouldSummarize } from "./fileParser";
import { buildCombinedSummaryInput, buildCritiqueInput, buildVerdictInput } from "./analysisPrompts";
import { sanitizeCritique, sanitizeRolling, sanitizeVerdict } from "./discussionRecord";
import { formatTranscript, hasText } from "./transcript";
import combinedSummaryPromptText from "../prompts/combined-summary.txt?raw";
import detailedPromptText from "../prompts/detailed-analysis.txt?raw";
import finalVerdictPromptText from "../prompts/final-verdict.txt?raw";
import finalVerdictCritiquePromptText from "../prompts/final-verdict-critique.txt?raw";

const PROXY_CALLS = {
  claude: (c) => callProxyClaude(c.authToken, c.tag, c.sys, c.user, c.onChunk, c.signal, c.sessionId, c.turn, c.userParts, c.nativeSearch, c.opts),
  chatgpt: (c) => callProxyChatGPT(c.authToken, c.tag, c.sys, c.user, c.onChunk, c.signal, c.sessionId, c.turn, c.nativeSearch, c.opts),
  gemini: (c) => callProxyGemini(c.authToken, c.tag, c.sys, c.user, c.onChunk, c.signal, c.sessionId, c.turn, c.nativeSearch, c.opts),
};
const DIRECT_CALLS = {
  claude: (c) => callClaude(c.keys.claude, c.tag, c.sys, c.user, c.onChunk, c.signal, c.userParts, c.nativeSearch, c.opts),
  chatgpt: (c) => callChatGPT(c.keys.chatgpt, c.tag, c.sys, c.user, c.onChunk, c.signal, c.nativeSearch, c.opts),
  gemini: (c) => callGemini(c.keys.gemini, c.tag, c.sys, c.user, c.onChunk, c.signal, c.nativeSearch, c.opts),
};

// Premium はプラン経由（キー不要）、それ以外はユーザー自身のキーで直接呼ぶ。
export function callPanelModel(modelId, viaProxy, call) {
  return (viaProxy ? PROXY_CALLS : DIRECT_CALLS)[modelId](call);
}

// 1人分の発言を取得する。途中で止まっても、そこまでの本文を捨てずに返す。
export async function askPanelModel(modelId, viaProxy, call) {
  let partial = "";
  const onChunk = (chunk) => { partial += chunk; call.onChunk(chunk); };
  let sources = [];
  const onSource = (found) => { sources = [...sources, ...found]; };
  const done = (fields) => ({ modelId, error: null, loading: false, ...fields, ...sourceFields({ sources, search: call.search }) });
  const stopped = () => (partial.trim()
    ? done({ text: partial, stopped: true })
    : done({ text: "", error: "停止しました", stopped: true }));
  try {
    const text = await callPanelModel(modelId, viaProxy, { ...call, onChunk, opts: { ...call.opts, onSource } });
    if (call.signal?.aborted) return stopped();
    return done({ text, error: text.trim() ? null : "回答が空でした" });
  } catch (e) {
    if (call.signal?.aborted) return stopped();
    return done({ text: partial, error: e.message });
  }
}

// 出力は短い JSON だが、Claude は思考の分も上限に含まれるので余裕を持たせる。
const CRITIC_MAX_TOKENS = 4000;

const ATTACHMENT_SUMMARY_SYSTEM =
  "あなたは資料を議論用に要約するアシスタントです。重要な数値・固有名詞・主張は省略せず、引用可能な形で簡潔にまとめます。";

function buildAttachmentSummaryUser(name, text) {
  return `ファイル名: ${name}\n以下の内容を、議論で参照しやすいよう 600〜800字程度で要約してください。重要な数値・固有名詞・主張は省略せず保持してください。元の文書の意図と論点を残してください。\n\n${text}`;
}

export async function callGPTMini(apiKey, authToken, viaProxy, sys, user, sessionId, turnNumber) {
  const opts = { maxTokens: SUMMARY_MAX_TOKENS };
  if (viaProxy && authToken) {
    return await callProxyChatGPT(authToken, SUMMARY_MODEL, sys, user, () => {}, undefined, sessionId, turnNumber, false, opts);
  }
  return await callChatGPT(apiKey, SUMMARY_MODEL, sys, user, () => {}, undefined, false, opts);
}

// Returns a new attachments array with `summary` filled in on any items that
// were not already summarised. Returns the same reference (===) when nothing
// changed so callers can avoid extra renders. Falls back to the original
// attachment on individual summary failures — degraded but never blocking.
export async function ensureAttachmentSummaries({ attachments, summaryMode, apiKey, authToken, viaProxy, sessionId }) {
  if (!attachments || attachments.length === 0) return attachments;
  if (!shouldSummarize(summaryMode, attachments)) return attachments;
  if (!authToken && !apiKey) return attachments; // can't reach the summary model

  const pending = attachments.some((a) => !a.summary);
  if (!pending) return attachments;

  let changed = false;
  const next = await Promise.all(attachments.map(async (a) => {
    if (a.summary) return a;
    try {
      const sys = ATTACHMENT_SUMMARY_SYSTEM;
      const user = buildAttachmentSummaryUser(a.name, a.text);
      const summary = await callGPTMini(apiKey, authToken, viaProxy, sys, user, sessionId, 0);
      const cleaned = (summary || "").trim();
      if (!cleaned) return a;
      changed = true;
      return { ...a, summary: cleaned };
    } catch {
      return a;
    }
  }));
  return changed ? next : attachments;
}

// Generate up to 3 facet sub-queries for this round from the topic, the user's
// profile, and (round 2+) the most recent intervention so re-searches follow
// the discussion's evolving focus. Splitting one broad topic (e.g. a trip into
// 食事 / 酒 / 観光) yields concrete material instead of one shallow result set.
// Each query is tagged place/general so the backend routes place queries
// (restaurants/spots/lodging) to Maps grounding. Returns [{q,type}]; falls back
// to a single general raw-topic query on any failure.
export async function generateSearchQueries(apiKey, authToken, viaProxy, topic, profile, intervention, sessionId) {
  const fallback = (topic || "").trim() ? [{ q: topic.slice(0, 200), type: "general" }] : [];
  const sys = "あなたは検索クエリ作成アシスタントです。与えられた議題で最新情報が必要な観点を最大3つに分け、それぞれの簡潔で具体的な日本語検索クエリを作ります。各クエリの先頭に種別を付けます: 店・施設・観光地・宿・場所に関するものは「place:」、それ以外（事実・統計・トレンド・一般情報）は「general:」。観点が1つで十分なら1つだけでよい。出力は1行に1クエリ、最大3行。形式は「place: 〇〇」または「general: 〇〇」。説明・番号・引用符・前置きは不要。";
  const user = `議題: ${(topic || "").slice(0, 500)}`
    + (profile ? `\n質問者の背景: ${profile.slice(0, 300)}` : "")
    + (intervention ? `\n直近の論点（今回はこの観点を優先）: ${intervention.slice(0, 300)}` : "");
  try {
    const raw = await callGPTMini(apiKey, authToken, viaProxy, sys, user, sessionId, 0);
    const queries = (raw || "")
      .split("\n")
      .map((line) => line.replace(/^[\s\d.、)）-]+/, "").trim())
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^(place|general)\s*[:：]\s*(.+)$/i);
        const type = m && m[1].toLowerCase() === "place" ? "place" : "general";
        const q = (m ? m[2] : line).replace(/^["'「」]+|["'「」]+$/g, "").trim();
        return { q, type };
      })
      .filter((item) => item.q)
      .slice(0, 3);
    return queries.length ? queries : fallback;
  } catch {
    return fallback;
  }
}

// One SUMMARY_MODEL (GPT-6 Luna) call produces BOTH the per-round summary and the updated
// cumulative (rolling) summary, halving the summary call count. Same round text
// and prev-rolling context the two separate calls used, so quality is preserved.
// Returns { round, rolling } with the same shapes the callers already expect.
export async function generateCombinedSummary(apiKey, authToken, viaProxy, { topic, rounds, personas, base, summaries }, sessionId) {
  const userMsg = buildCombinedSummaryInput({ topic, rounds, personas, base, summaries });

  const tryOnce = async () => {
    const text = await callGPTMini(apiKey, authToken, viaProxy, combinedSummaryPromptText, userMsg, sessionId, rounds.length);
    const cleaned = text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
    return JSON.parse(cleaned);
  };

  let parsed;
  try {
    parsed = await tryOnce();
  } catch {
    parsed = await tryOnce();
  }
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid summary format");

  const arr = (v) => (Array.isArray(v) ? v : []);
  const obj = (v) => (v && typeof v === "object" ? v : {});
  const r = obj(parsed.round);
  const ro = obj(parsed.rolling);
  const speakers = rounds.at(-1).messages.filter(hasText).map((m) => m.modelId);
  return {
    round: {
      agreements: normalizeAgreements(r.agreements, speakers),
      disagreements: arr(r.disagreements),
      unresolved: arr(r.unresolved),
      positionChanges: arr(r.positionChanges),
      stances: obj(r.stances),
    },
    // どこまで反映したかを必ず持たせる。次の要約が失敗しても、未反映のラウンドを
    // 個別に補えるようにするため。
    rolling: sanitizeRolling({ ...ro, agreements: normalizeAgreements(ro.agreements), throughRound: rounds.length }, rounds.length),
  };
}

export async function generateDetailedAnalysis(apiKey, authToken, viaProxy, allRounds, topic, personas, sessionId) {
  const allText = formatTranscript(allRounds, personas);
  const userMsg = `【議題】${topic}\n\n${allText}\n\nJSON形式で出力してください。`;

  const text = await callGPTMini(apiKey, authToken, viaProxy, detailedPromptText, userMsg, sessionId, allRounds.length);
  const cleaned = text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid analysis format");
  return {
    themes: Array.isArray(parsed.themes) ? parsed.themes : [],
    consensus: Array.isArray(parsed.consensus) ? parsed.consensus : [],
    unresolved: Array.isArray(parsed.unresolved) ? parsed.unresolved : [],
  };
}

// 前置きやコードブロックが付いていても、最初の { から最後の } までを読む。
const parseJson = (text) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

// 裁定・検証に、どのAIの発言かを伏せて渡すための呼び名。
const aliasesFor = ({ topic, rounds, constitution, profile }) =>
  createAliases([topic, constitution, profile, ...rounds.map((r) => r.userIntervention)]);

// "最終ジャッジ": resolve each disagreement and produce a single recommendation
// with confidence — Fugu's "one answer" deliverable, but with the reasoning and
// the underlying debate kept visible. `input` は buildVerdictInput の引数。
export async function generateFinalVerdict(apiKey, authToken, viaProxy, input, sessionId) {
  const aliases = aliasesFor(input);
  const text = await callGPTMini(apiKey, authToken, viaProxy, finalVerdictPromptText, buildVerdictInput({ ...input, aliases }), sessionId, input.rounds.length);
  const verdict = restoreNames(sanitizeVerdict(parseJson(text)), aliases);
  if (!verdict) throw new Error("Invalid verdict format");
  return verdict;
}

// Adversarial stress test of the verdict: an independent critic mounts the
// strongest objection from the debate and judges whether the recommendation
// survives. Makes the rigor visible — something a hidden one-shot answer can't
// show. Returns null on failure so the verdict still renders without it.
//
// 裁定と同じ会社のモデルに検証させないため Claude に頼む。使えないときだけ裁定役が
// 代わり、どちらが検証したかを `by` に残して画面に出す。
export async function generateVerdictCritique(keys, authToken, viaProxy, input, sessionId) {
  const aliases = aliasesFor(input);
  const user = buildCritiqueInput({ ...input, aliases });
  const turn = input.rounds.length;
  const critics = [
    ["claude", () => callPanelModel("claude", viaProxy, {
      authToken, keys, tag: CRITIC_MODEL, sys: finalVerdictCritiquePromptText, user, onChunk: () => {},
      sessionId, turn, nativeSearch: false, opts: { maxTokens: CRITIC_MAX_TOKENS },
    })],
    ["chatgpt", () => callGPTMini(keys.chatgpt, authToken, viaProxy, finalVerdictCritiquePromptText, user, sessionId, turn)],
  ].filter(([id]) => viaProxy || keys[id]);
  for (const [by, ask] of critics) {
    try {
      const critique = sanitizeCritique({ ...parseJson(await ask()), by });
      if (critique) return restoreNames(critique, aliases);
    } catch {
      // 次の検証役に任せる。全員失敗したら検証なしで裁定だけを出す。
    }
  }
  return null;
}
