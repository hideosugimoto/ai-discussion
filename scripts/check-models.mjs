#!/usr/bin/env node
// Polls each provider's /v1/models endpoint and reports models that aren't yet
// declared in src/models.config.js. Designed to run from a GitHub Actions
// scheduled workflow; emits a markdown report on stdout when something new
// shows up so the workflow can pipe it into `gh issue create`.
//
// Exit codes:
//   0  no new models found (or dry-run)
//   2  new models found (report on stdout)
//   1  unexpected error
//
// Env:
//   ANTHROPIC_API_KEY  Anthropic — optional; provider is skipped when absent
//   OPENAI_API_KEY     OpenAI    — optional
//   GOOGLE_AI_API_KEY  Google    — optional

import fs from "node:fs";
import { MODEL_PRICING, VALIDATION_MODELS } from "../src/models.config.js";

const FAMILIES = {
  anthropic: { prefix: ["claude-"], label: "Anthropic" },
  openai:    { prefix: ["gpt-"],    label: "OpenAI"    },
  google:    { prefix: ["gemini-", "models/gemini-"], label: "Google" },
};

function knownIds() {
  const fromPricing    = Object.keys(MODEL_PRICING);
  const fromValidation = Object.values(VALIDATION_MODELS);
  return new Set([...fromPricing, ...fromValidation]);
}

function familyOf(id) {
  for (const [name, { prefix }] of Object.entries(FAMILIES)) {
    if (prefix.some((p) => id.startsWith(p))) return name;
  }
  return null;
}

// Strip Google's "models/" prefix so we compare against the same form used in
// src/models.config.js (e.g. "gemini-2.5-pro").
function normalizeId(provider, id) {
  if (provider === "google" && id.startsWith("models/")) return id.slice("models/".length);
  return id;
}

// "YYYYMMDD" or "-YYYY-MM-DD" suffixes — provider-internal snapshot dates that
// shouldn't be reported as new model launches.
function isDatedSnapshot(id) {
  return /-\d{8}$/.test(id) || /-\d{4}-\d{2}-\d{2}$/.test(id);
}

// Special-purpose variants that aren't the general-purpose chat models we
// route the discussion through. Each addition below was checked against the
// provider's own models/pricing page on 2026-12-06 before being filtered out —
// filtering by guesswork is how a real flagship gets silently dropped.
//   OpenAI:  gpt-image-*  = Images section; gpt-live-*     = Voice and speech;
//            *-healthcare = "Specialized models > Healthcare model
//            configurations" (and its price is promotional with no published
//            post-promo rate, so it could not be registered anyway).
//   Google:  nano-banana  = image generation; omni-*-flash  = video generation;
//            robotics-er  = embodied reasoning; decision-*   = Decisions API
//            (zero output tokens); transcribe = speech-to-text.
// Deliberately NOT filtered, because the pages present them as general-purpose
// text models: gpt-5.x-pro, gemini-3.5-flash-lite, gemini-3-flash-preview,
// gemini-3.1-pro-preview.
function isVariant(provider, id) {
  if (provider === "openai") {
    return /(search-preview|transcribe|tts|realtime|audio|codex|chat-latest|instruct|embedding|moderation|dall-e|whisper|babbage|davinci|healthcare|^gpt-image-|^gpt-live-)/i.test(id);
  }
  if (provider === "google") {
    return /(embedding|tts|live|imagen|veo|aqa|text-bison|chat-bison|image|customtools|vision-only|nano-banana|omni|robotics|decision|transcribe)/i.test(id);
  }
  return false;
}

// Floating aliases ("gemini-flash-latest", "gpt-*-chat-latest") point at
// whatever model the provider currently considers newest. They are pointers,
// not releases: reporting one would ask us to register a price for a target
// that can change under us. The models page does not name their target, so
// there is nothing to verify a price against either.
function isAlias(id) {
  return /-latest$/.test(id);
}

// Only the main chat-completion series count as "main": Claude
// opus/sonnet/haiku/fable/mythos, gpt-*, gemini-*. Anything else (OpenAI has
// many side products, Google has gemma/imagen/etc.) is filtered out.
// fable/mythos are in the list because Anthropic does expose series beyond
// opus/sonnet/haiku now (the API lists claude-fable-5-1); without them a whole
// Anthropic series can ship and never be reported.
const CLAUDE_SERIES = "opus|sonnet|haiku|fable|mythos";

function isMainSeries(provider, id) {
  if (provider === "anthropic") return new RegExp(`^claude-(${CLAUDE_SERIES})-`).test(id);
  if (provider === "openai")    return /^gpt-/.test(id) && !isVariant(provider, id);
  if (provider === "google")    return /^gemini-/.test(id) && !isVariant(provider, id);
  return false;
}

// Extract a comparable major.minor version. Returns null when no recognisable
// version is present (the model is then filtered out, which is what we want
// for unparseable IDs).
function extractVersion(id) {
  if (id.startsWith("claude-")) {
    // The minor is optional: Anthropic ships both "claude-opus-5-5" (5.5) and
    // "claude-opus-5" (5.0). Requiring the minor made every x.0 release
    // unparseable, so claude-opus-5 / claude-sonnet-5 / claude-fable-5 were
    // silently dropped instead of reported.
    const m = id.match(new RegExp(`^claude-(?:${CLAUDE_SERIES})-(\\d+)(?:-(\\d+))?(?:$|-)`));
    if (m) return parseFloat(`${m[1]}.${m[2] || 0}`);
    return null;
  }
  if (id.startsWith("gpt-")) {
    const m = id.match(/^gpt-(\d+(?:\.\d+)?)/);
    if (m) return parseFloat(m[1]);
    return null;
  }
  if (id.startsWith("gemini-")) {
    const m = id.match(/^gemini-(\d+(?:\.\d+)?)/);
    if (m) return parseFloat(m[1]);
    return null;
  }
  return null;
}

// Highest version we already track per provider. That version or newer is
// "new" (see the >= in collectUnknown); anything below it is a previous
// generation we deliberately don't list anymore.
function maxKnownVersionByProvider(known) {
  const max = { anthropic: 0, openai: 0, google: 0 };
  for (const id of known) {
    const fam = familyOf(id);
    if (!fam) continue;
    const v = extractVersion(id);
    if (v !== null && v > max[fam]) max[fam] = v;
  }
  return max;
}

async function fetchAnthropic(apiKey) {
  const res = await fetch("https://api.anthropic.com/v1/models?limit=100", {
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text().catch(() => "")}`);
  const json = await res.json();
  return (json.data || []).map((m) => m.id).filter(Boolean);
}

async function fetchOpenAI(apiKey) {
  const res = await fetch("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text().catch(() => "")}`);
  const json = await res.json();
  return (json.data || []).map((m) => m.id).filter(Boolean);
}

async function fetchGoogle(apiKey) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}&pageSize=100`);
  if (!res.ok) throw new Error(`Google ${res.status}: ${await res.text().catch(() => "")}`);
  const json = await res.json();
  return (json.models || []).map((m) => m.name).filter(Boolean);
}

const FETCHERS = {
  anthropic: { envKey: "ANTHROPIC_API_KEY", fn: fetchAnthropic },
  openai:    { envKey: "OPENAI_API_KEY",    fn: fetchOpenAI    },
  google:    { envKey: "GOOGLE_AI_API_KEY", fn: fetchGoogle    },
};

async function collectUnknown() {
  const known = knownIds();
  const maxKnown = maxKnownVersionByProvider(known);
  const result = { unknown: {}, unclassified: {}, skipped: [], errors: [] };

  for (const [provider, { envKey, fn }] of Object.entries(FETCHERS)) {
    const apiKey = process.env[envKey];
    if (!apiKey) {
      result.skipped.push({ provider, reason: `${envKey} not set` });
      continue;
    }
    try {
      const raw = await fn(apiKey);
      const ids = raw.map((id) => normalizeId(provider, id));
      const candidates = ids
        // Same provider only
        .filter((id) => familyOf(id) === provider)
        // Not in our config
        .filter((id) => !known.has(id))
        // Main chat series (drops variants like -tts / -search-preview)
        .filter((id) => isMainSeries(provider, id))
        // Drop dated snapshots — model release events, not new models
        .filter((id) => !isDatedSnapshot(id))
        // Drop floating aliases — pointers, not releases
        .filter((id) => !isAlias(id));

      // The generation we already track, or newer. ">=" and not ">" because a
      // provider can add a new SERIES at a version we already have:
      // gpt-6.1-terra shipped alongside the tracked gpt-6.1-sol (both parse as
      // 6.1), and a strict ">" dropped it — it sat unregistered and unreported
      // from its release until 2026-10-29, when a manual probe without the
      // filter found it. The same bug hid gemini-4-carbon / -neon / -hydrogen
      // behind the tracked gemini-4-argon for weeks. Known ids are filtered
      // out above, so an equal version can only be a series we don't track.
      const unknown = candidates.filter((id) => {
        const v = extractVersion(id);
        return v !== null && v >= maxKnown[provider];
      });
      if (unknown.length) result.unknown[provider] = unknown.sort();

      // Ids whose series name isn't numeric (a hypothetical "gemini-helium" or
      // "gpt-vega") can't be version-compared. These used to be dropped in
      // silence, which is the same failure mode as the ">" bug: a whole new
      // flagship series could ship and never be reported. They are surfaced in
      // their own section instead, for a human to classify once. Everything
      // currently in this shape is a known specialty model or alias and is
      // already filtered above, so this section is empty in steady state.
      const unparseable = candidates.filter((id) => extractVersion(id) === null);
      if (unparseable.length) result.unclassified[provider] = unparseable.sort();
    } catch (e) {
      result.errors.push({ provider, message: e.message });
    }
  }
  return result;
}

// 検出時刻を JST の "YYYY-MM-DD HH:mm" で返す。
function detectedAtJst() {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} (JST)`;
}

// GitHub Actions の既定環境変数から実行ランへのリンクを組み立てる（ローカル実行時は null）。
function runLink() {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  if (GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID) {
    return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
  }
  return null;
}

function buildReport(result) {
  const sections = [];
  for (const [provider, ids] of Object.entries(result.unknown)) {
    const label = FAMILIES[provider].label;
    sections.push(`### ${label}\n` + ids.map((id) => `- \`${id}\``).join("\n"));
  }

  for (const [provider, ids] of Object.entries(result.unclassified)) {
    const label = FAMILIES[provider].label;
    sections.push(
      `### ${label} — バージョン判定不能（要分類）\n` +
      "系列名に数字が無く、追跡済み世代と比較できなかった ID。公式ページで汎用チャットの\n" +
      "主力かを確認し、主力なら登録、そうでなければ `isVariant` / `isAlias` に追加する。\n" +
      ids.map((id) => `- \`${id}\``).join("\n"),
    );
  }

  const total = Object.values(result.unknown).reduce((n, ids) => n + ids.length, 0)
    + Object.values(result.unclassified).reduce((n, ids) => n + ids.length, 0);
  const link = runLink();

  const meta = [`**検出日時:** ${detectedAtJst()}　・　**検出数:** ${total} 件`];
  if (link) meta.push(`**実行ログ:** ${link}`);

  const checklist = [
    "### 対応チェックリスト",
    "- [ ] 各モデルが汎用チャットの主力モデルか公式ドキュメントで確認（コードネーム系はバリアントの可能性あり）",
    "- [ ] `MODEL_PRICING` に input/output 価格を登録（Anthropic はキャッシュ課金の登録も忘れずに）",
    "- [ ] `MODE_MODELS` の推奨マッピングを更新",
    "- [ ] `VALIDATION_MODELS` を更新",
    "- [ ] 対応不要と判断した場合は本Issueをクローズ",
  ];

  const footer = [];
  if (result.skipped.length) {
    footer.push("**スキップ:** " + result.skipped.map((s) => `${s.provider} (${s.reason})`).join(", "));
  }
  if (result.errors.length) {
    footer.push("**エラー:**\n" + result.errors.map((e) => `- ${e.provider}: ${e.message}`).join("\n"));
  }

  const body = [
    "## 未登録のモデルを検出しました",
    "",
    ...meta,
    "",
    "以下のモデルが各社のAPIで提供されていますが、`src/models.config.js` に登録されていません。",
    "新しい主力モデルであれば `MODEL_PRICING` / `MODE_MODELS` / `VALIDATION_MODELS` を更新してください。",
    "価格・推奨マッピングは公式ドキュメントで確認すること。",
    "",
    ...sections,
    "",
    ...checklist,
    "",
    ...footer,
  ].filter(Boolean).join("\n");

  return body;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");

  if (dryRun) {
    const known = [...knownIds()].sort();
    console.error(`[dry-run] known models in src/models.config.js: ${known.length}`);
    for (const id of known) console.error(`  - ${id}`);
    return 0;
  }

  const result = await collectUnknown();

  // Always print machine-readable JSON to stderr so workflows can inspect it
  console.error(JSON.stringify(result, null, 2));

  // CHECK_MODELS_JSON を設定すると同じ JSON をファイルにも書く。自動更新
  // ワークフローはこのファイルを読んで対象 ID を渡す（stderr を切り出すより
  // 壊れにくい）。
  if (process.env.CHECK_MODELS_JSON) {
    fs.writeFileSync(process.env.CHECK_MODELS_JSON, JSON.stringify(result, null, 2));
  }

  const hasNew =
    Object.keys(result.unknown).length > 0 || Object.keys(result.unclassified).length > 0;
  if (!hasNew) {
    console.error("[check-models] no new models");
    return 0;
  }

  // stdout is the issue body (workflow pipes this into `gh issue create`)
  console.log(buildReport(result));
  return 2;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error("[check-models] unexpected error:", e);
  process.exit(1);
});
