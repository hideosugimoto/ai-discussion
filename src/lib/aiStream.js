// AI の応答ストリームを受け取る共通処理（自前キー・プラン経由の両方で使う）。
//
// 「途中で終わった」を「完了」と取り違えないことが目的。止まった・切れた・上限に
// 達した応答は、理由つきの Error にする。受信済みの本文は onChunk で渡し済み。

import { readSources } from "./sources";

// 本番の記録（2027-01-02 時点の180件）で最長45秒。その2倍を無応答の限度にする。
export const IDLE_TIMEOUT_MS = 90_000;
// 生存通知だけが届き続ける場合の歯止め。
export const TOTAL_TIMEOUT_MS = 300_000;

const IDLE_MESSAGE = "90秒間応答がなかったため中断しました";
const TOTAL_MESSAGE = "5分以内に完了しなかったため中断しました";
const TRUNCATED_MESSAGE = "出力の上限に達したため途中で切れました";
const REFUSED_MESSAGE = "AIが安全上の理由で回答を控えました";
const DISCONNECTED_MESSAGE = "通信が途中で切れました";

// ChatGPT の本文。Chat Completions と Responses API（検索あり）で形が違う。
export function extractChatGPTChunk(json) {
  if (json?.type === "response.output_text.delta") return json?.delta ?? "";
  return json?.choices?.[0]?.delta?.content ?? "";
}

const extractGeminiText = (json) =>
  (json?.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => typeof p?.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");

// 3社のイベントを共通の形にする。形が互いに重ならないので、送信元を知らなくてよい。
export function readStreamEvent(json) {
  const stop = json?.delta?.stop_reason;
  const finish = json?.choices?.[0]?.finish_reason;
  const geminiFinish = json?.candidates?.[0]?.finishReason;
  const incomplete = json?.type === "response.incomplete";
  const failure = json?.type === "response.failed" ? json.response?.error : json?.error;
  const failed = !!failure || json?.type === "error" || json?.type === "response.failed";
  return {
    text: json?.delta?.text || extractChatGPTChunk(json) || extractGeminiText(json),
    sources: readSources(json),
    end: !!(stop || finish || geminiFinish || incomplete || json?.type === "response.completed" || json?.type === "message_stop"),
    truncated: stop === "max_tokens" || stop === "model_context_window_exceeded" || finish === "length" || geminiFinish === "MAX_TOKENS" || incomplete,
    error: stop === "refusal" ? REFUSED_MESSAGE : failed ? String(failure?.message || json?.message || "AI側でエラーが発生しました").slice(0, 300) : "",
  };
}

function parseLine(line) {
  if (!line.startsWith("data:")) return null;
  const raw = line.slice(5).trim();
  if (!raw || raw === "[DONE]") return null;
  try {
    return readStreamEvent(JSON.parse(raw));
  } catch {
    return null; // JSON でない行は無視する
  }
}

// ユーザーの停止と時間切れの両方で中断できる signal を作る。
export function createDeadline(signal, { idleMs = IDLE_TIMEOUT_MS, totalMs = TOTAL_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  let reason = "";
  let idleTimer;
  const expire = (message) => () => { reason = message; controller.abort(); };
  const onUserAbort = () => controller.abort();
  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(expire(IDLE_MESSAGE), idleMs);
  };
  const totalTimer = setTimeout(expire(TOTAL_MESSAGE), totalMs);
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", onUserAbort, { once: true });
  touch();
  return {
    signal: controller.signal,
    touch,
    timeoutMessage: () => reason,
    clear: () => {
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      signal?.removeEventListener("abort", onUserAbort);
    },
  };
}

async function readEvents(res, onEvent, deadline) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (line) => {
    const event = parseLine(line);
    if (event) onEvent(event);
  };
  try {
    while (!deadline.signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      deadline.touch();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(handle);
    }
    handle(buffer);
  } finally {
    // 途中で抜けたときに受信を続けない。完了後の cancel は何も起こさない。
    Promise.resolve(reader.cancel()).catch(() => {});
  }
}

export async function streamAI(url, init, { signal, onChunk, onSource, label = "AI" }) {
  const deadline = createDeadline(signal);
  let full = "";
  let ended = false;
  let truncated = false;
  try {
    const res = await fetch(url, { ...init, signal: deadline.signal });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const message = typeof body?.error === "string" ? body.error : body?.error?.message;
      throw new Error(message || `${label}: ${res.status}`);
    }
    await readEvents(res, (event) => {
      if (event.text) { full += event.text; onChunk(event.text); }
      if (event.sources.length) onSource?.(event.sources);
      if (event.error) throw new Error(event.error);
      ended = ended || event.end;
      truncated = truncated || event.truncated;
    }, deadline);
  } catch (e) {
    throw deadline.timeoutMessage() ? new Error(deadline.timeoutMessage()) : e;
  } finally {
    deadline.clear();
  }
  if (signal?.aborted) return full; // 停止かどうかは呼び出し側が signal で判断する
  if (deadline.timeoutMessage()) throw new Error(deadline.timeoutMessage());
  if (truncated) throw new Error(TRUNCATED_MESSAGE);
  if (!ended) throw new Error(DISCONNECTED_MESSAGE);
  return full;
}
