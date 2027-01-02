import { useState, useRef, useEffect } from "react";
import { MODELS, MODE_MODELS, RESEARCH_CONFIG } from "../constants";
import { buildPrompt, buildReportPrompt } from "../prompt";
import { parseLedgerBlock, parseOpenItems, mergeLedger, ledgerIndex, serializeLedger, sanitizeLedger, sanitizeOpenItems } from "../research/ledger";
import { generateResearchPlan } from "../research/plan";
import { callProxySearch } from "../apiProxy";
import { saveDiscussion } from "../history";
import { buildActionPlanPrompt, parseActionPlan } from "../actionPlan";
import { pickRollingBase } from "../lib/analysisPrompts";
import {
  askPanelModel, callGPTMini, callPanelModel, ensureAttachmentSummaries, generateCombinedSummary,
  generateDetailedAnalysis, generateFinalVerdict, generateSearchQueries, generateVerdictCritique,
} from "../lib/discussionAi";
import { withSafeSources } from "../lib/sources";
import { buildDataJson, objectionOf, sanitizeActionPlan, sanitizeRolling, sanitizeSources, sanitizeVerdict } from "../lib/discussionRecord";
import { canCreateSummary, summaryStatus } from "../lib/summaryStatus";
import { hasText, isIncomplete, settleRound } from "../lib/transcript";
import useSyncedState from "./useSyncedState";
import actionPlanPromptText from "../prompts/action-plan.txt?raw";
import researchPlanPromptText from "../prompts/research-plan.txt?raw";
import researchReportPromptText from "../prompts/research-report.txt?raw";
import { restoreSummaries } from "../lib/roundSummary";

const SUMMARY_FAILED = { agreements: [], disagreements: [], unresolved: [], positionChanges: [], error: true };

// おまかせ実行で進める議論のラウンド数。1ラウンドでは互いの主張への反論が出ない。
export const AUTO_ROUNDS = 2;

const isFreshSearchRound = (roundNum, intervention) => roundNum === 1 || !!(intervention || "").trim();

const replaceAt = (list, index, value) =>
  Array.from({ length: Math.max(list.length, index + 1) }, (_, i) => (i === index ? value : list[i]));

// 再試行の結果を元の発言に重ねる。再試行でも本文が得られなかったときは、
// 前回の途中までの本文を残す（理由だけ更新する）。
function mergeRetried(previous, retried) {
  if (!retried) return previous;
  if (hasText(retried) || !hasText(previous)) return retried;
  return { ...previous, error: retried.stopped ? previous.error : retried.error };
}

export default function useDiscussion({ keys, topic, profile, mode, discussionMode, setDiscussionMode, conclusionTarget, personas, constitution, contextDiscussions, attachments, setAttachments, summaryMode, authToken, isPremium, useOwnKeys, searchMode, cloudUpsertFn }) {
  // When a premium user opts to use their own keys, route all AI/summary/search
  // calls through the direct API path (their keys) instead of the plan proxy, so
  // nothing is charged to the monthly plan budget. `viaProxy` is the single
  // decision used everywhere a request is dispatched.
  const viaProxy = isPremium && !!authToken && !useOwnKeys;
  const [discussion, setDiscussion, discussionRef] = useSyncedState([]);
  // summaries[i]: undefined = 要約なし / null = 生成中 / object = 結果
  const [summaries, setSummaries, summariesRef] = useSyncedState([]);
  const [rollingSummary, setRollingSummary, rollingSummaryRef] = useSyncedState(null);
  const [verdict, setVerdict, verdictRef] = useSyncedState(null);
  const [actionPlan, setActionPlan, actionPlanRef] = useSyncedState(null);
  const [discussionId, setDiscussionId, discussionIdRef] = useSyncedState(null);
  const [detailedAnalyses, setDetailedAnalyses] = useState([]);
  const [running, setRunning]   = useState(false);
  const [started, setStarted]   = useState(false);
  const [intervention, setIntervention] = useState("");
  const [showIntervention, setShowIntervention] = useState(false);
  const [sidePanel, setSidePanel] = useState(false);
  const [actionPlanLoading, setActionPlanLoading] = useState(false);
  const [verdictLoading, setVerdictLoading] = useState(false);
  // おまかせ実行: null / { message } = 進行中 / { message, halted: true } = 途中で停止
  const [autoStatus, setAutoStatus] = useState(null);
  // 調査モード state. `ledger` is derived from the rounds (each round stores the
  // facts it added), so reload and history load rebuild it instead of trusting
  // a separate blob.
  const [ledger, setLedger, ledgerRef] = useSyncedState([]);
  const [openItems, setOpenItems, openItemsRef] = useSyncedState([]);
  const [researchPlan, setResearchPlan, researchPlanRef] = useSyncedState(null);
  const [report, setReport, reportRef] = useSyncedState("");
  const [reportLoading, setReportLoading] = useState(false);

  const bottomRef = useRef(null);
  const abortRef = useRef(null);
  // Last search results, reused across rounds that don't search fresh (cost opt).
  const lastSearchSourcesRef = useRef([]);
  // 遅れて届いた結果を捨てるための世代番号。
  //   session … 議論そのものが入れ替わった（開始・リセット・履歴読込）
  //   content … 発言が変わった（新ラウンド・再試行）。裁定とプランはこれで無効になる
  const sessionRef = useRef(0);
  const contentRef = useRef(0);
  const summaryTokensRef = useRef({});
  // 最新ラウンドを含まない累積要約。再試行で最新ラウンドを要約し直す土台。
  const rollingBaseRef = useRef(null);
  const localQueueRef = useRef(Promise.resolve());
  const cloudQueueRef = useRef(Promise.resolve());

  // 非同期処理の完了時に読む、その時点の設定値。
  const latestRef = useRef(null);
  const latest = { topic, mode, discussionMode, personas, conclusionTarget, attachments, summaryMode, setAttachments, cloudUpsertFn };
  useEffect(() => { latestRef.current = latest; });

  // 現在の議論を端末とクラウドに保存する。ラウンド完了だけでなく、要約・裁定・
  // プランができた時点でも呼ぶ。順番が入れ替わって古い内容で上書きしないよう直列化する。
  // 直後にもう一度保存する途中経過は cloud: false にする（APIは1分30回の制限がある）。
  const persist = ({ cloud = true } = {}) => {
    const now = latestRef.current;
    const rounds = discussionRef.current;
    if (!rounds.length || !now?.topic.trim()) return;
    if (!discussionIdRef.current) setDiscussionId(crypto.randomUUID());
    const record = {
      id: discussionIdRef.current,
      topic: now.topic,
      discussion: rounds.map(settleRound),
      summaries: summariesRef.current,
      mode: now.mode,
      discussionMode: now.discussionMode,
      personas: now.personas,
      conclusionTarget: now.conclusionTarget,
      researchPlan: researchPlanRef.current,
      researchReport: reportRef.current,
      verdict: verdictRef.current,
      actionPlan: actionPlanRef.current,
      rollingSummary: rollingSummaryRef.current,
    };
    // Best-effort: never block the UI on save failures
    localQueueRef.current = localQueueRef.current.then(() => saveDiscussion(record)).catch(() => {});
    if (cloud && now.cloudUpsertFn) {
      const payload = { topic: record.topic, data_json: buildDataJson(record), tags: [] };
      cloudQueueRef.current = cloudQueueRef.current.then(() => now.cloudUpsertFn(record.id, payload)).catch(() => {});
    }
  };
  const persistRef = useRef(persist);
  useEffect(() => { persistRef.current = persist; });
  useEffect(() => {
    const handler = () => { persistRef.current(); };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, []);

  const runSummary = async (roundNum) => {
    if (!keys.chatgpt && !isPremium) return;
    const session = sessionRef.current;
    const token = {};
    summaryTokensRef.current = { ...summaryTokensRef.current, [roundNum]: token };
    const isCurrent = () => sessionRef.current === session && summaryTokensRef.current[roundNum] === token;
    const base = pickRollingBase([rollingSummaryRef.current, rollingBaseRef.current], roundNum);
    const input = { topic, rounds: discussionRef.current.slice(0, roundNum), personas, base, summaries: summariesRef.current };
    setSummaries((s) => replaceAt(s, roundNum - 1, null));
    try {
      // One call returns both the round summary and the updated rolling summary.
      const { round, rolling } = await generateCombinedSummary(keys.chatgpt, authToken, viaProxy, input, discussionIdRef.current);
      if (!isCurrent()) return;
      setSummaries((s) => replaceAt(s, roundNum - 1, round));
      // 次のラウンドの要約が先に終わっていたら、古い累積要約で戻さない。
      if (rolling && roundNum > (rollingSummaryRef.current?.throughRound ?? 0)) {
        rollingBaseRef.current = base;
        setRollingSummary(rolling);
      }
    } catch {
      if (!isCurrent()) return;
      // 累積要約は前回のまま。throughRound が進まないので、このラウンドは次回の
      // プロンプトと要約に個別に補われる。
      setSummaries((s) => replaceAt(s, roundNum - 1, SUMMARY_FAILED));
    }
    persist();
  };

  // 停止・失敗・再読み込みで要約が無いラウンドの要約を、後から作る。
  const canSummarize = !!keys.chatgpt || isPremium;
  const handleCreateSummary = (roundIdx) => {
    const status = summaryStatus(discussionRef.current[roundIdx], summariesRef.current[roundIdx]);
    if (canCreateSummary(status)) runSummary(roundIdx + 1);
  };

  // 発言を差し替えるラウンドの要約を無効にする。
  const invalidateSummary = (roundNum) => {
    summaryTokensRef.current = { ...summaryTokensRef.current, [roundNum]: null };
    setSummaries((s) => (roundNum <= s.length ? replaceAt(s, roundNum - 1, undefined) : s));
    setRollingSummary(pickRollingBase([rollingSummaryRef.current, rollingBaseRef.current], roundNum));
    setDetailedAnalyses((s) => s.slice(0, roundNum - 1));
  };

  const runDetailedAnalysis = async (roundIdx) => {
    if ((!keys.chatgpt && !isPremium) || detailedAnalyses[roundIdx]) return;
    const content = contentRef.current;
    const put = (value) => { if (contentRef.current === content) setDetailedAnalyses((s) => replaceAt(s, roundIdx, value)); };
    put(null);
    try {
      put(await generateDetailedAnalysis(keys.chatgpt, authToken, viaProxy, discussion.slice(0, roundIdx + 1), topic, personas, discussionIdRef.current));
    } catch {
      put({ themes: [], consensus: [], unresolved: [], error: true });
    }
  };

  const beginRun = () => {
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setShowIntervention(false);
    return controller;
  };

  const endRun = (controller) => {
    if (abortRef.current !== controller) return; // リセット後に別の実行が始まっている
    abortRef.current = null;
    setRunning(false);
  };

    // Search modes (premium-only, skipped on conclusion rounds):
    //  - "shared":  Architecture B — one server-side search, same evidence
    //    injected into all three models.
    //  - "native":  each AI uses its own web search tool (different sources →
    //    richer debate). No shared injection.
    // Cost optimization (both modes): search only on Round 1 and after a user
    // intervention (focus shifts); other rounds carry context forward.
    //
    // Two different gates, because the two modes need different things:
    //  - native: each provider's own search tool, so it works on ANY path that
    //    can reach the provider — the plan proxy or the user's own keys (the
    //    search is then billed to their key, not the plan budget).
    //  - shared: Architecture B retrieval runs on the operator's grounding key
    //    behind /api/search/query, so it needs the plan proxy. On own keys the
    //    mode stays unavailable (the UI says so) rather than silently no-op.
  const usesNativeSearch = (roundMode, roundNum, userIntervention) => {
    if (!(viaProxy || useOwnKeys) || roundMode === "conclusion") return false;
    // Native search runs per-AI this round only when fresh search is warranted;
    // reuse rounds rely on conversation history instead of new tool calls.
    // 調査モード always searches natively, every round: each AI works its own
    // lane, so a shared result set would be the wrong evidence for two of them,
    // and a round that cannot search cannot add a fact.
    return roundMode === "research" || (searchMode === "native" && isFreshSearchRound(roundNum, userIntervention));
  };

  // 最新ラウンドの発言を取得する。新しいラウンドと再試行の共通処理。
  const askModels = async ({ targets, history, round, controller }) => {
    const session = sessionRef.current;
    const roundNum = history.length + 1;
    const { userIntervention, searchSources } = round;
    const isResearchRound = round.discussionMode === "research";
    const useNativeThisRound = usesNativeSearch(round.discussionMode, roundNum, userIntervention);
    const searchContext = searchSources.length ? { results: searchSources } : null;

    // 調査モードは常に fast。best(Opus $5/$25)で回すと1回の調査が$1.5〜2に達し、
    // Premiumの月次枠($3)の半分以上を1回で消費する。調査は検索して読んで書き
    // 写す作業で、実測でも sonnet/mini/flash-lite で十分な品質が出ている。
    // UI側だけで塞ぐと履歴復元などで抜けるので、ここで強制する。
    const models = MODE_MODELS[isResearchRound ? "fast" : mode];

    // Summarise attachments before the round if mode demands it. Sets summary
    // on the original attachment records so subsequent rounds reuse them and
    // the UI can show that a file was compressed.
    const current = latestRef.current;
    const effectiveAttachments = await ensureAttachmentSummaries({
      attachments: current.attachments,
      summaryMode: current.summaryMode,
      apiKey: keys.chatgpt,
      authToken,
      viaProxy,
      sessionId: discussionIdRef.current,
    });
    if (effectiveAttachments !== current.attachments && sessionRef.current === session) {
      current.setAttachments?.(effectiveAttachments);
    }

    // Same for all three AIs this round — built once, not per model.
    const research = isResearchRound
      ? {
          plan: researchPlanRef.current,
          ledgerIndex: ledgerIndex(ledgerRef.current),
          openItems: openItemsRef.current,
          // 0 when this round has no search path (非Premium, or a conclusion
          // round): the prompt then tells the AI it cannot search, instead of
          // inviting it to fill the ledger from memory.
          searchBudget: useNativeThisRound ? RESEARCH_CONFIG.searchBudget : 0,
        }
      : undefined;
    // Research rounds need room for the ledger block after the tool calls; the
    // panel default (1500) truncates it mid-table.
    const opts = isResearchRound
      ? { searchMaxUses: RESEARCH_CONFIG.searchBudget, nativeFetch: true, maxTokens: RESEARCH_CONFIG.roundMaxTokens }
      : undefined;
    // Pass userParts to Claude when the cacheable prefix is large enough to
    // benefit from cache_control: when there are attachments OR injected
    // search results (both live in the prefix and are stable across reuse
    // rounds). Otherwise the prefix is too small to be worth a cache block.
    // 調査モード always splits: the topic block is re-sent unchanged every
    // round and research runs several rounds, so the 1.25x write pays back
    // from round 2 (and is silently ignored if the prefix is under the
    // model's cache minimum).
    const splitsPrefix = effectiveAttachments?.length > 0 || searchSources.length > 0 || isResearchRound;

    return Promise.all(targets.map((model) => {
      const { sys, user, userCachePrefix, userVariable } = buildPrompt(model.id, topic, profile, history, roundNum, userIntervention, round.discussionMode, personas, constitution, contextDiscussions, summariesRef.current, rollingSummaryRef.current, effectiveAttachments, searchContext, useNativeThisRound, research);
      const onChunk = (chunk) => {
        if (sessionRef.current !== session) return;
        setDiscussion((d) => d.map((r, i) => (i !== d.length - 1 ? r : {
          ...r,
          messages: r.messages.map((m) => (m.modelId === model.id ? { ...m, text: (m.text || "") + chunk } : m)),
        })));
      };
      return askPanelModel(model.id, viaProxy, {
        authToken, keys, tag: models[model.id].tag, sys, user, onChunk, opts,
        signal: controller.signal,
        sessionId: discussionIdRef.current,
        turn: roundNum,
        userParts: splitsPrefix ? { cachePrefix: userCachePrefix, variable: userVariable } : undefined,
        nativeSearch: useNativeThisRound,
        search: useNativeThisRound ? "native" : searchContext ? "shared" : "none",
      });
    }));
  };

  // 発言が出そろった後の確定処理（台帳・保存・要約）。
  const finishRound = ({ history, round, messages, controller }) => {
    const roundNum = history.length + 1;
    const isResearchRound = round.discussionMode === "research";
    // 調査モード: pull each AI's 【台帳】 / 【未確認】 blocks out of its own turn.
    // Parsing client-side (rather than asking a summariser model to extract
    // them) keeps values verbatim — a paraphrased price or URL is worthless —
    // and adds no extra call to the round.
    // 途中で切れた発言は、行の途中で値やURLが欠けうるので台帳に入れない。
    const sources = isResearchRound ? messages.filter((m) => !isIncomplete(m)) : [];
    const ledgerAdds = sources.flatMap((m) => parseLedgerBlock(m.text, { modelId: m.modelId, round: roundNum }));
    const roundOpenItems = sources.flatMap((m) => parseOpenItems(m.text));
    const rounds = [...history, { ...round, messages, ledgerAdds, openItems: roundOpenItems }];
    setDiscussion(rounds);
    if (isResearchRound) {
      // ラウンドから作り直す。再試行で同じラウンドの事実を二重に足さないため。
      setLedger(rounds.reduce((acc, r) => mergeLedger(acc, sanitizeLedger(r.ledgerAdds)), []));
      setOpenItems(roundOpenItems);
    }

    // 中立まとめラウンドはサマリー生成をスキップ（3AI前提の機能のため）
    // 調査モードも同様。合意/対立/未解決の要約は調査の役に立たないうえ、
    // ラウンドごとに要約モデルの呼び出しが1回増えるだけになる。
    const { aborted } = controller.signal;
    const needsSummary = !aborted && !round.isConclusion && !isResearchRound && messages.some(hasText);
    endRun(controller);
    setShowIntervention(true);
    persist({ cloud: !needsSummary }); // 要約するときは runSummary の完了時に同期する
    if (aborted) return;

    if (needsSummary) runSummary(roundNum);
    // 結論ラウンド完了後は自動でstandardモードに戻す
    if (round.isConclusion && setDiscussionMode) setDiscussionMode("standard");
  };

  // 全員の発言が最後まで取れたら true（おまかせ実行が次へ進む条件）。
  const runRound = async (history, userIntervention) => {
    const session = sessionRef.current;
    const roundNum = history.length + 1;
    const controller = beginRun();
    const isConclusionRound = discussionMode === "conclusion";
    const isResearchRound = discussionMode === "research";
    const targets = isConclusionRound
      ? MODELS.filter((m) => m.id === (conclusionTarget || "claude"))
      : MODELS;

    // 発言を始める前（計画・検索中）に停止された。ラウンドは作らず元の画面に戻す。
    const cancelBeforeRound = () => {
      endRun(controller);
      if (sessionRef.current !== session) return;
      if (history.length) setShowIntervention(true);
      else setStarted(false);
    };

    // 調査モード: the plan is produced once, by the cheap summary model, and then
    // reused verbatim every round — it is what keeps the three AIs on disjoint
    // slices instead of all verifying the same first item.
    if (isResearchRound && !researchPlanRef.current) {
      const plan = await generateResearchPlan(
        (sys, user) => callGPTMini(keys.chatgpt, authToken, viaProxy, sys, user, discussionIdRef.current, 0),
        researchPlanPromptText,
        topic,
        profile,
        MODELS.map((m) => m.id),
      );
      if (controller.signal.aborted) { cancelBeforeRound(); return false; }
      setResearchPlan(plan);
    }

    // Architecture B shared search. Cost optimization: only search fresh on
    // Round 1 and when the user intervenes; other rounds REUSE the last results
    // so we don't re-pay grounding calls + injection every round. The reused
    // block stays stable, so it also stays in the cacheable prefix.
    let searchContext = null;
    if (searchMode === "shared" && viaProxy && !isConclusionRound && !isResearchRound) {
      if (isFreshSearchRound(roundNum, userIntervention)) {
        try {
          const queries = await generateSearchQueries(keys.chatgpt, authToken, viaProxy, topic, profile, userIntervention, discussionIdRef.current);
          if (queries.length && !controller.signal.aborted) {
            searchContext = await callProxySearch(authToken, queries, controller.signal, discussionIdRef.current);
          }
        } catch {
          searchContext = null;
        }
        if (Array.isArray(searchContext?.results) && searchContext.results.length) {
          lastSearchSourcesRef.current = searchContext.results;
        }
      } else if (lastSearchSourcesRef.current.length) {
        searchContext = { results: lastSearchSourcesRef.current };
      }
    }
    if (controller.signal.aborted) { cancelBeforeRound(); return false; }

    const round = {
      messages: targets.map((m) => ({ modelId: m.id, text: "", error: null, loading: true })),
      userIntervention,
      isConclusion: isConclusionRound,
      discussionMode,
      searchSources: Array.isArray(searchContext?.results) ? searchContext.results : [],
    };
    contentRef.current += 1;
    setIntervention("");
    setVerdict(null); // a new round invalidates any prior final verdict
    setDiscussion([...history, round]);

    const messages = await askModels({ targets, history, round, controller });
    if (sessionRef.current !== session) return false;
    finishRound({ history, round, messages, controller });
    return !controller.signal.aborted && !messages.some(isIncomplete);
  };

  // 最新ラウンドの未完了の発言（失敗・停止）だけを取り直す。modelIds 省略で全部。
  const handleRetryMessages = async (modelIds) => {
    if (running || !discussionRef.current.length) return;
    const history = discussionRef.current.slice(0, -1);
    const last = discussionRef.current[history.length];
    const targets = MODELS.filter((m) =>
      (!modelIds || modelIds.includes(m.id)) && last.messages.some((x) => x.modelId === m.id && isIncomplete(x)));
    if (!targets.length) return;
    setAutoStatus(null);

    const session = sessionRef.current;
    const controller = beginRun();
    const round = {
      ...last,
      // この項目が無い古い履歴では、中立まとめ以外は現在のモードで実行する。
      discussionMode: last.discussionMode || (last.isConclusion ? "conclusion" : discussionMode),
      searchSources: last.searchSources || [],
    };
    contentRef.current += 1;
    setVerdict(null);
    invalidateSummary(history.length + 1);
    setDiscussion([...history, {
      ...round,
      messages: last.messages.map((m) => (targets.some((t) => t.id === m.modelId)
        ? { modelId: m.modelId, text: "", error: null, loading: true }
        : m)),
    }]);

    const results = await askModels({ targets, history, round, controller });
    if (sessionRef.current !== session) return;
    const messages = last.messages.map((m) => mergeRetried(m, results.find((r) => r.modelId === m.modelId)));
    finishRound({ history, round, messages, controller });
  };

  const resetResearch = () => {
    setLedger([]); setOpenItems([]); setResearchPlan(null); setReport("");
  };

  // 別の議論に切り替える。前の議論の実行を止め、遅れて届く結果を無効にする。
  const beginSession = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    sessionRef.current += 1;
    contentRef.current += 1;
    summaryTokensRef.current = {};
    rollingBaseRef.current = null;
    lastSearchSourcesRef.current = [];
    setRunning(false);
    setAutoStatus(null);
  };

  const clearDiscussion = () => {
    beginSession();
    resetResearch();
    setDiscussion([]);
    setSummaries([]);
    setDetailedAnalyses([]);
    setRollingSummary(null);
    setActionPlan(null);
    setVerdict(null);
  };

  // 最終レポート: one call, no tools, the ledger as the only source material.
  // This is the deliverable the panel never produced — the rounds gather facts,
  // this turns them into the document the topic actually asked for.
  const handleGenerateReport = async () => {
    if (reportLoading || running) return;
    const entries = ledgerRef.current;
    if (!entries.length) {
      setReport("台帳が空です。調査ラウンドを実行してから作成してください。");
      return;
    }
    setReportLoading(true);
    setReport("");
    const target = MODELS.find((m) => m.id === (conclusionTarget || "claude")) || MODELS[0];
    const tag = MODE_MODELS["fast"][target.id].tag;
    const user = buildReportPrompt(topic, serializeLedger(entries), profile, constitution);
    const opts = { maxTokens: RESEARCH_CONFIG.reportMaxTokens };
    let full = "";
    const onChunk = (chunk) => { full += chunk; setReport((prev) => prev + chunk); };
    try {
      await callPanelModel(target.id, viaProxy, {
        authToken, keys, tag, sys: researchReportPromptText, user, onChunk, opts,
        sessionId: discussionIdRef.current,
        turn: discussionRef.current.length || 1,
        nativeSearch: false,
      });
      // Persist as soon as it exists: a report is the session's deliverable and
      // must survive a reload without waiting for another round.
      setReport(full);
      if (discussionIdRef.current) persist();
    } catch (e) {
      // 途中まで書けていれば残す。調査の成果物を、末尾が切れただけで失わない。
      setReport(full.trim() ? `${full}\n\n---\n\n⚠ ここで途切れました: ${e.message}` : `レポートの生成に失敗しました: ${e.message}`);
      if (full.trim() && discussionIdRef.current) persist();
    } finally {
      setReportLoading(false);
    }
  };

  const handleStart = async () => {
    if (!topic.trim() || running) return;
    clearDiscussion();
    setStarted(true);
    await runRound([], "");
  };

  // おまかせ実行: 議論 → 裁定 → 反論の検証まで続けて進め、覆ったら1回だけ裁定し直す。
  // 発言が欠けたまま結論を出さないよう、未完了の発言があればそこで止めて任せる。
  // 完走して裁定が出たら true。
  const handleAutoRun = async () => {
    if (!topic.trim() || running) return false;
    clearDiscussion();
    setStarted(true);
    const session = sessionRef.current;
    const report = (status) => { if (sessionRef.current === session) setAutoStatus(status); };
    for (let n = 1; n <= AUTO_ROUNDS; n++) {
      report({ message: `議論 ${n}/${AUTO_ROUNDS} ラウンド` });
      if (!(await runRound(discussionRef.current, ""))) {
        report(discussionRef.current.length
          ? { halted: true, message: "おまかせ実行を途中で止めました。未完了の発言があれば再試行してから、次のラウンドや最終ジャッジに進んでください。" }
          : null);
        return false;
      }
    }
    report({ message: "最終ジャッジと反論の検証" });
    const first = await handleGenerateVerdict();
    const critique = first?.critique;
    if (critique?.survives === "no") {
      report({ message: "反論で結論が覆ったため、再ジャッジ" });
      await handleGenerateVerdict(objectionOf(critique));
    }
    report(null);
    return !!first;
  };

  const handleNextRound = async () => {
    if (running) return;
    setAutoStatus(null);
    await runRound(discussionRef.current, intervention);
  };

  const handleStop = () => { abortRef.current?.abort(); };

  const handleReset = () => {
    persist();
    clearDiscussion();
    setStarted(false); setShowIntervention(false); setSidePanel(false); setDiscussionId(null);
  };

  const handleGenerateActionPlan = async () => {
    if ((!keys.chatgpt && !isPremium) || actionPlanLoading) return;
    const content = contentRef.current;
    const isCurrent = () => contentRef.current === content;
    setActionPlanLoading(true);
    try {
      const userMsg = buildActionPlanPrompt(topic, discussion, summaries);
      const raw = await callGPTMini(keys.chatgpt, authToken, viaProxy, actionPlanPromptText, userMsg, discussionIdRef.current, discussion.length);
      if (isCurrent()) { setActionPlan(parseActionPlan(raw)); persist(); }
    } catch {
      if (isCurrent()) setActionPlan({ conclusion: "生成に失敗しました", actions: [], risks: [], nextQuestion: "", error: true });
    } finally {
      setActionPlanLoading(false);
    }
  };

  const handleGenerateVerdict = async (priorObjection) => {
    const rounds = discussionRef.current;
    if ((!keys.chatgpt && !isPremium) || verdictLoading || rounds.length === 0) return null;
    // priorObjection is a string only when invoked from the "re-judge" CTA;
    // the ↻ button passes a click event, which we must ignore here.
    const objection = typeof priorObjection === "string" ? priorObjection : "";
    const input = { topic, rounds, personas, constitution, profile, priorObjection: objection };
    const content = contentRef.current;
    const isCurrent = () => contentRef.current === content;
    setVerdictLoading(true);
    try {
      const base = await generateFinalVerdict(keys.chatgpt, authToken, viaProxy, input, discussionIdRef.current);
      if (!isCurrent()) return null;
      // Mark re-judged verdicts so the UI can show a "反論を反映済み" badge.
      const v = objection ? { ...base, rejudged: true } : base;
      setVerdict(v); // show the verdict immediately
      persist({ cloud: false });
      // Then stress-test it adversarially (best-effort; attaches when ready).
      const critique = await generateVerdictCritique(keys, authToken, viaProxy, { ...input, recommendation: v.recommendation }, discussionIdRef.current);
      if (!isCurrent()) return null;
      const result = critique ? { ...v, critique } : v;
      setVerdict(result);
      persist();
      return result;
    } catch {
      if (isCurrent()) setVerdict({ recommendation: "生成に失敗しました。もう一度お試しください。", confidence: "low", resolved: [], caveats: [], decisionHint: "", error: true });
      return null;
    } finally {
      setVerdictLoading(false);
    }
  };

  const loadFromHistory = (item, setTopic, setDiscussionMode, setPersonas, setConclusionTarget, setAttachments) => {
    if (!item?.topic || !Array.isArray(item.discussion)) return;
    setTopic(item.topic.slice(0, 2000));
    const restored = restoreSummaries(item.summaries);
    const rounds = item.discussion.map(settleRound).map((r, i) => ({
      ...r,
      // 種別の記録が無い古い調査ラウンドを、サマリーの作り忘れと見分ける。
      ...(!r.discussionMode && !r.isConclusion && !restored[i] && item.discussionMode === "research" ? { discussionMode: "research" } : {}),
      messages: r.messages.map(withSafeSources),
      searchSources: sanitizeSources(r.searchSources),
    }));
    beginSession();
    setDiscussion(rounds);
    setSummaries(restored);
    setDetailedAnalyses([]);
    setRollingSummary(sanitizeRolling(item.rollingSummary, rounds.length));
    lastSearchSourcesRef.current = [...rounds].reverse().find((r) => r.searchSources.length)?.searchSources ?? [];
    // 調査モード: the ledger is derived state — rebuild it from the rounds so a
    // loaded session can keep researching (and report) from where it stopped.
    // Re-sanitize here, not only in history.js: the cloud path builds the item
    // by hand (HistoryPanel → handleLoadCloud) and never passes through
    // validateDiscussion, so this is the one place every restore path crosses.
    // sanitizeLedger is also what guarantees `url` is http(s) — the ledger's
    // URLs are rendered as links in the panel and in the HTML export.
    const rebuilt = rounds.reduce((acc, r) => mergeLedger(acc, sanitizeLedger(r?.ledgerAdds)), []);
    const lastOpen = sanitizeOpenItems(
      [...rounds].reverse().find((r) => (r?.openItems || []).length)?.openItems,
    );
    setLedger(rebuilt);
    setOpenItems(lastOpen);
    setResearchPlan(item.researchPlan || null);
    setReport(typeof item.researchReport === "string" ? item.researchReport.slice(0, 60000) : "");
    setDiscussionMode(item.discussionMode || "standard");
    if (setConclusionTarget) {
      setConclusionTarget(["claude", "chatgpt", "gemini"].includes(item.conclusionTarget) ? item.conclusionTarget : "claude");
    }
    setPersonas(item.personas && typeof item.personas === "object"
      ? { claude: item.personas.claude || "", chatgpt: item.personas.chatgpt || "", gemini: item.personas.gemini || "" }
      : { claude:"", chatgpt:"", gemini:"" });
    // Attachments are session-scoped (their text is consumed by past rounds
    // already in the saved discussion). Clear on load so the next round
    // doesn't re-inject stale file context.
    if (setAttachments) setAttachments([]);
    setDiscussionId(item.id || null);
    setVerdict(sanitizeVerdict(item.verdict));
    setActionPlan(sanitizeActionPlan(item.actionPlan));
    setStarted(true);
    setShowIntervention(true);
  };

  return {
    discussion, summaries, detailedAnalyses, rollingSummary,
    running, started, intervention, setIntervention, showIntervention,
    sidePanel, setSidePanel,
    actionPlan, actionPlanLoading,
    // 調査モードの状態はひとまとめで返す（個別に7つ返すとApp側の受け渡しが散る）
    research: { plan: researchPlan, ledger, openItems, report, reportLoading, generateReport: handleGenerateReport },
    verdict, verdictLoading, handleGenerateVerdict,
    bottomRef,
    handleStart, handleAutoRun, autoStatus, handleNextRound, handleRetryMessages, handleStop, handleReset,
    handleGenerateActionPlan, runDetailedAnalysis, loadFromHistory,
    canSummarize, handleCreateSummary,
  };
}
