// 発言ごとの出典（各AIが自分のWeb検索で引いたページ）と、検索の有無の扱い。
//
// Claude と Gemini は本文にURLを書かず、出典を別データで返すことが多い。ここで
// 拾わないと、検索した事実が根拠のない主張に見える。

const MAX_SOURCES = 20;
export const SEARCH_KINDS = ["native", "shared", "none"];

const isHttp = (url) => typeof url === "string" && /^https?:\/\//i.test(url);

// リンクとして描画するので http(s) 以外は落とし、同じページは1つにまとめる。
export function sanitizeLinks(list) {
  const links = (Array.isArray(list) ? list : [])
    .filter((s) => isHttp(s?.url))
    .map((s) => ({ title: (typeof s.title === "string" ? s.title.trim().slice(0, 300) : "") || s.url.slice(0, 300), url: s.url.slice(0, 2000) }));
  return links.filter((s, i) => links.findIndex((x) => x.url === s.url) === i).slice(0, MAX_SOURCES);
}

// 3社のストリームイベントから出典を取り出す。
export function readSources(json) {
  const claude = json?.delta?.type === "citations_delta" ? [json.delta.citation] : [];
  const openai = json?.type === "response.output_text.annotation.added" ? [json.annotation] : [];
  const gemini = (json?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [])
    .map((c) => ({ url: c?.web?.uri, title: c?.web?.title }));
  return sanitizeLinks([...claude, ...openai, ...gemini]);
}

// 保存・復元の境界で使う。項目の無い旧データには何も足さない。
export function sourceFields(message) {
  const sources = sanitizeLinks(message?.sources);
  return {
    ...(sources.length ? { sources } : {}),
    ...(SEARCH_KINDS.includes(message?.search) ? { search: message.search } : {}),
  };
}

export function withSafeSources({ sources: _sources, search: _search, ...message }) {
  return { ...message, ...sourceFields({ sources: _sources, search: _search }) };
}

// 検索を使える状態だったのに、出典が1件も返らなかった発言。
export const lacksSources = (m) =>
  m?.search === "native" && !m.loading && !!(m.text || "").trim() && !m.sources?.length;

export const NO_SOURCES_TEXT = "出典なし（検索せずに答えた可能性があります）";

const ROUND_TEXT = {
  native: "各AIが個別に検索",
  shared: "共通の検索結果を3AIに渡した",
  none: "なし",
};

// 書き出しに載せる、そのラウンドの検索の有無。記録の無い旧データは空文字。
export function roundSearchText(round) {
  const kinds = (round?.messages || []).map((m) => m?.search);
  return ROUND_TEXT[SEARCH_KINDS.find((k) => kinds.includes(k))] ?? "";
}

const EVIDENCE_RE = /事実|ファクト|データ|統計|根拠|エビデンス|出典|最新|相場|市場規模/;

// 検索なしだと記憶だけで数値や事例を語ることになる議題。
export const wantsEvidence = (topic, discussionMode) =>
  discussionMode === "factcheck" || EVIDENCE_RE.test(topic || "");
