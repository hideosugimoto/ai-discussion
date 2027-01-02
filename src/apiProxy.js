// Premium API proxy - calls AI through server-side proxy
// Reuses the same SSE parsing logic as direct API calls
import { createDeadline, streamAI } from "./lib/aiStream";

// Premium-only web search (Architecture B). Runs one or more facet retrievals
// server-side and returns merged { provider, results: [{title,url,snippet}] }.
// Accepts a single query string or an array of facet queries. Non-streaming.
// Returns { results: [] } on any failure so the discussion never blocks on
// search — a round just proceeds without injected evidence.
export async function callProxySearch(token, queries, signal, sessionId) {
  const deadline = createDeadline(signal);
  try {
    const body = Array.isArray(queries)
      ? { queries, sessionId }
      : { query: queries, sessionId };
    const res = await fetch("/api/search/query", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: deadline.signal,
    });
    if (!res.ok) return { results: [] };
    const json = await res.json();
    return { providers: json?.providers || [], results: Array.isArray(json?.results) ? json.results : [] };
  } catch {
    return { results: [] };
  } finally {
    deadline.clear();
  }
}

// `opts` carries the research-round levers: { searchMaxUses, nativeFetch,
// maxTokens }. All three are re-validated and clamped server-side — they map
// straight onto billable upstream limits.
export async function callProxyClaude(token, model, sys, user, onChunk, signal, sessionId, turnNumber, userParts, nativeSearch, opts) {
  const body = { model, system: sys, message: user, sessionId, turnNumber };
  if (userParts && userParts.cachePrefix && userParts.variable) {
    body.userParts = { cachePrefix: userParts.cachePrefix, variable: userParts.variable };
  }
  if (nativeSearch) {
    body.nativeSearch = true;
    if (opts?.searchMaxUses) body.searchMaxUses = opts.searchMaxUses;
    if (opts?.nativeFetch) body.nativeFetch = true;
  }
  if (opts?.maxTokens) body.maxTokens = opts.maxTokens;
  return streamAI("/api/chat/stream", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  }, { signal, onChunk, onSource: opts?.onSource, label: "Proxy" });
}

export async function callProxyChatGPT(token, model, sys, user, onChunk, signal, sessionId, turnNumber, nativeSearch, opts) {
  const body = { model, system: sys, message: user, sessionId, turnNumber };
  if (nativeSearch) body.nativeSearch = true;
  if (opts?.maxTokens) body.maxTokens = opts.maxTokens;
  return streamAI("/api/chat/stream", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  }, { signal, onChunk, onSource: opts?.onSource, label: "Proxy" });
}

export async function callProxyGemini(token, model, sys, user, onChunk, signal, sessionId, turnNumber, nativeSearch, opts) {
  const body = { model, system: sys, message: user, sessionId, turnNumber };
  if (nativeSearch) body.nativeSearch = true;
  if (opts?.maxTokens) body.maxTokens = opts.maxTokens;
  return streamAI("/api/chat/stream", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  }, { signal, onChunk, onSource: opts?.onSource, label: "Proxy" });
}
