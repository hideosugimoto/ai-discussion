// Token usage of one proxied AI stream, and what to bill when it ends early.
//
// File name starts with "_" so Cloudflare Pages Functions skips it from routing.

import {
  calcAnthropicCacheCostMicro,
  calcCostMicro,
  calcOpenAICacheWriteMicro,
  calcSearchCostMicro,
  detectProvider,
  nativeSearchPricingKey,
} from "../../src/models.config.js";
import { readStreamEvent } from "../../src/lib/aiStream.js";

// Reasoning the provider billed but never showed us. Panel turns run at effort
// "low", measured at 0-34 hidden tokens on Claude (ANTHROPIC_EFFORT in
// src/models.config.js); this leaves room for the other two.
const HIDDEN_OUTPUT_ALLOWANCE = 500;

// `final` = the provider's closing usage report arrived, so the counts are the
// billed ones. Without it they are partial at best.
export const emptyUsage = () => ({
  inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
  searchCount: 0, receivedChars: 0, final: false,
});

const RESPONSES_TERMINAL = ["response.completed", "response.incomplete", "response.failed"];

function anthropicUsage(usage, parsed) {
  const isStart = parsed.type === "message_start";
  const u = isStart ? parsed.message?.usage : parsed.type === "message_delta" ? parsed.usage : null;
  if (!u) return usage;
  // Cache tokens appear on message_start, but with native web search the
  // agentic loop adds more, and message_delta carries the final cumulative
  // usage. Its input/cache counts are only present on tool turns, so fall back
  // to the message_start values.
  return {
    ...usage,
    inputTokens: u.input_tokens ?? usage.inputTokens,
    cacheCreationTokens: u.cache_creation_input_tokens ?? usage.cacheCreationTokens,
    cacheReadTokens: u.cache_read_input_tokens ?? usage.cacheReadTokens,
    outputTokens: isStart ? usage.outputTokens : u.output_tokens || 0,
    searchCount: Math.max(usage.searchCount, u.server_tool_use?.web_search_requests || 0),
    final: !isStart,
  };
}

// Returns the usage after one SSE event. The providers' event shapes do not
// overlap, so each branch can test for its own.
export function applyUsageEvent(usage, parsed) {
  const next = { ...usage, receivedChars: usage.receivedChars + readStreamEvent(parsed).text.length };

  if (parsed.type === "message_start" || parsed.type === "message_delta") return anthropicUsage(next, parsed);

  // OpenAI Responses API (native search). An answer cut off at the output
  // ceiling ends in response.incomplete, which is billed like any other.
  if (RESPONSES_TERMINAL.includes(parsed.type) && parsed.response?.usage) {
    const u = parsed.response.usage;
    return {
      ...next,
      inputTokens: u.input_tokens || 0,
      outputTokens: u.output_tokens || 0,
      cacheCreationTokens: u.input_tokens_details?.cache_write_tokens || 0,
      cacheReadTokens: u.input_tokens_details?.cached_tokens || 0,
      searchCount: (parsed.response.output || []).filter((o) => String(o.type || "").includes("web_search")).length,
      final: true,
    };
  }

  // Searches as they start: nothing bounds their number on the Responses API, so
  // a client that leaves mid-answer must be billed for the ones it triggered.
  // The terminal event above replaces this with the final count.
  if (parsed.type === "response.output_item.added") {
    const isSearch = String(parsed.item?.type || "").includes("web_search");
    return isSearch ? { ...next, searchCount: next.searchCount + 1 } : next;
  }

  // OpenAI Chat Completions (stream_options.include_usage), sent once at the end.
  if (parsed.usage?.prompt_tokens) {
    return {
      ...next,
      inputTokens: parsed.usage.prompt_tokens,
      outputTokens: parsed.usage.completion_tokens || 0,
      cacheCreationTokens: parsed.usage.prompt_tokens_details?.cache_write_tokens || 0,
      cacheReadTokens: parsed.usage.prompt_tokens_details?.cached_tokens || 0,
      final: true,
    };
  }

  // Gemini repeats cumulative usage on every chunk; only the one that carries a
  // finishReason is final. thoughtsTokenCount is billed at the output rate but
  // is NOT part of candidatesTokenCount, so it must be added. A grounded
  // response counts as one search: the API exposes no per-call count.
  const candidate = parsed.candidates?.[0];
  const g = parsed.usageMetadata;
  return {
    ...next,
    ...(g ? {
      inputTokens: g.promptTokenCount || 0,
      outputTokens: (g.candidatesTokenCount || 0) + (g.thoughtsTokenCount || 0),
      cacheReadTokens: g.cachedContentTokenCount || 0,
    } : {}),
    searchCount: candidate?.groundingMetadata ? Math.max(next.searchCount, 1) : next.searchCount,
    final: next.final || !!(g && candidate?.finishReason),
  };
}

// Fill in what an interrupted stream never reported, from what is known: the
// prompt we sent and the text that came back (one token per character is on the
// high side for Japanese).
//
// `ceiling` is passed when the CLIENT ended the stream. Hidden reasoning and
// search results are invisible at that point, so any guess below what the call
// was allowed to spend could be repeated to slip past the monthly cap; the call
// is billed at its limits instead. An upstream failure is not in the client's
// control and is billed on what arrived.
export function completeUsage(usage, { promptChars, nativeSearch, ceiling = null }) {
  if (usage.final) return usage;
  const knownInput = usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens;
  const input = knownInput > 0 ? usage.inputTokens : promptChars;
  const searchCount = nativeSearch ? Math.max(usage.searchCount, ceiling?.searches || 1) : usage.searchCount;
  return {
    ...usage,
    inputTokens: input + (ceiling ? searchCount * ceiling.tokensPerSearch : 0),
    outputTokens: Math.max(usage.outputTokens, usage.receivedChars + HIDDEN_OUTPUT_ALLOWANCE, ceiling?.outputTokens || 0),
    searchCount,
  };
}

// The most a call may spend, for the `ceiling` above. Fetched pages are capped
// by the request; the size of search results is not reported before the closing
// usage, so SEARCH_RESULT_TOKENS is an assumption, not a measurement.
const SEARCH_RESULT_TOKENS = 10_000;
export function usageCeiling({ outputTokens, nativeSearch, maxUses, fetchTokens = 0 }) {
  return { outputTokens, searches: nativeSearch ? maxUses || 1 : 0, tokensPerSearch: SEARCH_RESULT_TOKENS + fetchTokens };
}

// Anthropic's input_tokens excludes cache tokens, so those are billed on top.
// OpenAI/Gemini already fold cached tokens into their counts; OpenAI adds only a
// surcharge for cache writes. `priorSearches` is how much of the provider's
// monthly free search tier is already used
// (_lib_search_quota.js); only Gemini has one.
export function usageCostMicro(model, usage, nativeSearch, priorSearches = 0) {
  const provider = detectProvider(model);
  const cache = provider === "anthropic"
    ? calcAnthropicCacheCostMicro(model, usage.cacheCreationTokens, usage.cacheReadTokens)
    : provider === "openai" ? calcOpenAICacheWriteMicro(model, usage.cacheCreationTokens) : 0;
  const searches = nativeSearch ? usage.searchCount : 0;
  const search = Array.from({ length: searches }, (_, i) =>
    calcSearchCostMicro(nativeSearchPricingKey(provider), priorSearches + i)).reduce((a, b) => a + b, 0);
  return calcCostMicro(model, usage.inputTokens, usage.outputTokens) + cache + search;
}
