#!/usr/bin/env node
// Sends ONE real request to every routed model and checks that a usable answer
// and a usage block come back. Run before merging any model change.
//
// Why this exists: `npm test` proves the price table and the display strings
// are consistent, and `npm run build` proves the bundle compiles. Neither
// touches a provider. The 2026-10 Claude 5.5 migration passed both and still
// broke the LP's free trial, because the model stopped putting text in
// content[0] (a thinking block took the slot and the thinking spent the whole
// max_tokens budget). That class of failure is only visible against the live
// API, so it gets its own script.
//
// What it proves: each routed model accepts the exact parameters this app
// sends (output_config.effort / reasoning_effort / thinkingLevel), returns
// non-empty text that the app's own extraction shape can find, and reports
// token usage so the proxy can bill it.
//
// What it does NOT prove: the SSE streaming path in
// functions/api/chat/stream.js, or the trial path. Those call the same models
// with the same parameters but parse incrementally; this script uses the
// non-streaming endpoints so one failure is one readable error.
//
// Exit codes: 0 all routed models answered, 1 at least one failed.
//
// Env: ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_AI_API_KEY. A provider
// whose key is absent is reported as SKIP and does not fail the run, so the
// script stays usable locally with one key.

import {
  MODE_MODELS,
  VALIDATION_MODELS,
  SUMMARY_MODEL,
  ANTHROPIC_EFFORT,
  detectProvider,
  labelFor,
} from "../src/models.config.js";

const SYSTEM = "You answer in exactly one short sentence.";
const MESSAGE = "In one short sentence: why is water wet?";
const MAX_TOKENS = 400;

const ENV_KEY = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_AI_API_KEY",
};

// Every tag the app can actually send upstream, with where it is routed from.
function routedTargets() {
  const seen = new Map();
  const add = (tag, where) => {
    if (!tag) return;
    if (seen.has(tag)) seen.get(tag).push(where);
    else seen.set(tag, [where]);
  };
  for (const [mode, panel] of Object.entries(MODE_MODELS)) {
    for (const [provider, cell] of Object.entries(panel)) add(cell.tag, `${mode}.${provider}`);
  }
  for (const [provider, tag] of Object.entries(VALIDATION_MODELS)) add(tag, `validation.${provider}`);
  add(SUMMARY_MODEL, "summary");
  return [...seen.entries()].map(([tag, where]) => ({ tag, where: where.join(", ") }));
}

async function post(url, headers, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    // 402/429 is the account, not the model: depleted prepaid credits, an
    // unpaid invoice, or a rate limit. It still fails the run — a routing
    // change that could not be verified must not merge — but the message says
    // so plainly, because the fix is in a billing console, not in this repo.
    const kind = res.status === 402 || res.status === 429 ? "BILLING/QUOTA" : "HTTP";
    const err = new Error(`${kind} ${res.status}: ${text.replace(/\s+/g, " ").slice(0, 240)}`);
    err.billing = kind === "BILLING/QUOTA";
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`non-JSON response: ${text.slice(0, 200)}`);
  }
}

// Each prober returns { text, inputTokens, outputTokens }. The extraction
// mirrors what the streaming path looks for, so "the model answered but not
// where we read" fails here too.
async function probeAnthropic(apiKey, model) {
  const json = await post(
    "https://api.anthropic.com/v1/messages",
    { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    {
      model,
      max_tokens: MAX_TOKENS,
      output_config: { effort: ANTHROPIC_EFFORT },
      system: [{ type: "text", text: SYSTEM }],
      messages: [{ role: "user", content: [{ type: "text", text: MESSAGE }] }],
    },
  );
  const blocks = json.content || [];
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  const thinkingOnly = blocks.length > 0 && !blocks.some((b) => b.type === "text");
  if (thinkingOnly) {
    throw new Error(
      `no text block: content types = [${blocks.map((b) => b.type).join(", ")}], ` +
        `stop_reason=${json.stop_reason}. This is the 2026-10 trial failure shape — ` +
        `thinking consumed max_tokens before any answer.`,
    );
  }
  return { text, inputTokens: json.usage?.input_tokens, outputTokens: json.usage?.output_tokens };
}

async function probeOpenAI(apiKey, model) {
  const json = await post(
    "https://api.openai.com/v1/chat/completions",
    { Authorization: `Bearer ${apiKey}` },
    {
      model,
      max_completion_tokens: Math.max(MAX_TOKENS, 8192),
      reasoning_effort: "low",
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: MESSAGE },
      ],
    },
  );
  const choice = (json.choices || [])[0];
  if (choice && choice.finish_reason === "length" && !choice.message?.content) {
    throw new Error("finish_reason=length with empty content — reasoning spent the whole budget");
  }
  return {
    text: choice?.message?.content || "",
    inputTokens: json.usage?.prompt_tokens,
    outputTokens: json.usage?.completion_tokens,
  };
}

async function probeGoogle(apiKey, model) {
  const json = await post(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {},
    {
      system_instruction: { parts: [{ text: SYSTEM }] },
      contents: [{ parts: [{ text: MESSAGE }] }],
      generationConfig: {
        maxOutputTokens: Math.max(MAX_TOKENS, 8192),
        thinkingConfig: { thinkingLevel: "low" },
      },
    },
  );
  const cand = (json.candidates || [])[0];
  const parts = cand?.content?.parts || [];
  const text = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("");
  if (!text && cand?.finishReason) {
    throw new Error(`no text part, finishReason=${cand.finishReason}`);
  }
  return {
    text,
    inputTokens: json.usageMetadata?.promptTokenCount,
    outputTokens: json.usageMetadata?.candidatesTokenCount,
  };
}

const PROBES = { anthropic: probeAnthropic, openai: probeOpenAI, google: probeGoogle };

async function main() {
  const targets = routedTargets();
  console.log(`[smoke-models] ${targets.length} routed models\n`);

  const failures = [];
  for (const { tag, where } of targets) {
    const provider = detectProvider(tag);
    const apiKey = provider ? process.env[ENV_KEY[provider]] : null;
    const head = `${labelFor(tag).padEnd(16)} ${tag.padEnd(24)} (${where})`;

    if (!provider) {
      failures.push({ tag, message: "detectProvider returned null — unroutable tag" });
      console.log(`FAIL ${head}\n       detectProvider returned null`);
      continue;
    }
    if (!apiKey) {
      console.log(`SKIP ${head}\n       ${ENV_KEY[provider]} not set`);
      continue;
    }

    try {
      const { text, inputTokens, outputTokens } = await PROBES[provider](apiKey, tag);
      const problems = [];
      if (!text || !text.trim()) problems.push("empty answer text");
      if (!Number.isFinite(inputTokens) || inputTokens <= 0) problems.push(`no input token count (${inputTokens})`);
      if (!Number.isFinite(outputTokens) || outputTokens <= 0) problems.push(`no output token count (${outputTokens})`);
      if (problems.length) {
        failures.push({ tag, message: problems.join("; ") });
        console.log(`FAIL ${head}\n       ${problems.join("; ")}`);
      } else {
        console.log(`OK   ${head}\n       in=${inputTokens} out=${outputTokens} "${text.trim().slice(0, 60)}"`);
      }
    } catch (e) {
      failures.push({ tag, message: e.message, billing: Boolean(e.billing) });
      console.log(`FAIL ${head}\n       ${e.message}`);
    }
  }

  if (failures.length) {
    console.log(`\n[smoke-models] ${failures.length} failed:`);
    for (const f of failures) console.log(`  - ${f.tag}: ${f.message}`);
    if (failures.every((f) => f.billing)) {
      console.log(
        "\n[smoke-models] every failure is BILLING/QUOTA, not a model or code problem.\n" +
          "Top up or re-enable the provider account, then re-run. Nothing in this repo fixes it.",
      );
    }
    return 1;
  }
  console.log("\n[smoke-models] all routed models answered");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("[smoke-models] unexpected error:", e);
    process.exit(1);
  });
