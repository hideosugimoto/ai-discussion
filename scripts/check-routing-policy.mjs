#!/usr/bin/env node
// Compares MODE_MODELS between a base commit and the working tree, and allows
// an UNATTENDED routing change only when it cannot cost more per token.
//
// Why a separate check: the model-autoupdate workflow lets Claude edit
// src/models.config.js without a human reading the diff. Registering a price
// is reversible bookkeeping; changing which model actually answers users is
// not — it moves both the product's quality and its bill. So automation is
// allowed exactly one routing move: swap a slot to a model of the same
// provider that cannot cost more per token — today's rate, the worst case
// including any post-promo rate, and (Anthropic only) the cache-read
// multiplier. Everything else — a different provider, any price increase, a
// slot added or removed — exits non-zero, and the workflow leaves the PR for a
// human instead of merging it.
//
// Two gaps found by running this gate against fabricated swaps on 2026-12-15,
// both of which it used to pass as "no price increase":
//
//   1. Only the worst case was compared, so while the current model sat on a
//      promo, a swap could raise TODAY's bill and still pass. Measured:
//      best.gemini 3.8 Flash (today $0.75/$3.75, post-promo $1.50/$7.50) to a
//      $1.00/$5.00 model was allowed, a 33% rise on every input token until
//      the promo expires. Both points are compared now.
//   2. Anthropic bills cache reads at a PER-MODEL multiple of the input rate
//      (0.05x for Opus 5.5 and Sonnet 5.5, 0.1x by default), and
//      apply-model-updates.mjs writes MODEL_PRICING and MODEL_LABELS only —
//      never ANTHROPIC_CACHE_READ_MULTIPLIERS. So an auto-registered model
//      falls back to 0.1x, and a swap at an identical input/output rate could
//      double the cache-read bill. This app caches every panel prompt, so that
//      is a real line on the invoice, not a rounding error.
//
// Usage: node scripts/check-routing-policy.mjs <base-git-ref>
//   e.g. node scripts/check-routing-policy.mjs origin/main
//
// Exit codes: 0 no routing change, or every change is within policy
//             1 a change needs a human
//             2 could not run the comparison

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_PATH = "src/models.config.js";

async function loadAt(ref) {
  // The base config is imported as a module rather than parsed, so this
  // compares the values the app actually uses, not text.
  const text = execFileSync("git", ["show", `${ref}:${CONFIG_PATH}`], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const dir = mkdtempSync(join(tmpdir(), "routing-policy-"));
  const file = join(dir, "base.models.config.mjs");
  writeFileSync(file, text);
  return import(file);
}

function worst(rateList) {
  return {
    input: Math.max(...rateList.map((r) => r.input)),
    output: Math.max(...rateList.map((r) => r.output)),
  };
}

// The two rate points a swap has to clear: what the model costs right now, and
// the dearest it is ever billed at in this table. `now` comes from the config's
// own pricingFor() so an expired promo is read the same way the app reads it —
// MODEL_PRICING.input is the promo rate, not necessarily today's.
function ratePoints(mod, tag) {
  const entry = mod.MODEL_PRICING[tag];
  if (!entry) return null;
  const now = mod.pricingFor(tag);
  if (!now) return null;
  const points = [{ input: entry.input, output: entry.output }];
  if (entry.after) points.push({ input: entry.after.input, output: entry.after.output });
  return { now: { input: now.input, output: now.output }, worst: worst(points) };
}

// Anthropic only. Returns null for the other providers, which fold cached
// tokens into the input count instead of billing them separately.
function cacheReadMultiplier(mod, tag) {
  if (mod.detectProvider(tag) !== "anthropic") return null;
  if (typeof mod.anthropicCacheReadMultiplier !== "function") return null;
  return mod.anthropicCacheReadMultiplier(tag);
}

function slots(modeModels) {
  const out = new Map();
  for (const [mode, panel] of Object.entries(modeModels)) {
    for (const [provider, cell] of Object.entries(panel)) {
      out.set(`${mode}.${provider}`, cell.tag);
    }
  }
  return out;
}

const money = (r) => `$${r.input}/$${r.output}`;

// Pure decision: takes two config modules (or anything with the same exports)
// and returns the lines to print. Exported so the policy can be tested without
// a git checkout — this is the only thing standing between an agent's proposal
// and the model that answers paying users.
export function evaluateRouting(base, head) {
  const beforeSlots = slots(base.MODE_MODELS);
  const afterSlots = slots(head.MODE_MODELS);

  const violations = [];
  const allowed = [];

  for (const [slot, afterTag] of afterSlots) {
    const beforeTag = beforeSlots.get(slot);
    if (beforeTag === undefined) {
      violations.push(`${slot}: new routing slot "${afterTag}" — a human decides what a new slot routes to`);
      continue;
    }
    if (beforeTag === afterTag) continue;

    const beforeProvider = base.detectProvider(beforeTag);
    const afterProvider = head.detectProvider(afterTag);
    if (beforeProvider !== afterProvider) {
      violations.push(
        `${slot}: ${beforeTag} (${beforeProvider}) → ${afterTag} (${afterProvider}) — ` +
          `changes provider, which changes who answers this panel`,
      );
      continue;
    }

    const b = ratePoints(base, beforeTag);
    const a = ratePoints(head, afterTag);
    if (!b || !a) {
      violations.push(
        `${slot}: ${beforeTag} → ${afterTag} — ` +
          `${!a ? `"${afterTag}" has no MODEL_PRICING entry` : `"${beforeTag}" had no MODEL_PRICING entry`}`,
      );
      continue;
    }

    // Both points must hold. Comparing only the worst case lets a swap raise
    // today's bill while the current model is on a promo; comparing only today
    // lets "cheaper now, dearer in January" through.
    const dearer = [];
    if (a.now.input > b.now.input || a.now.output > b.now.output) {
      dearer.push(`today ${money(b.now)} → ${money(a.now)}`);
    }
    if (a.worst.input > b.worst.input || a.worst.output > b.worst.output) {
      dearer.push(`post-promo worst case ${money(b.worst)} → ${money(a.worst)}`);
    }
    if (dearer.length) {
      violations.push(`${slot}: ${beforeTag} → ${afterTag} — costs more per token (${dearer.join("; ")})`);
      continue;
    }

    const bCache = cacheReadMultiplier(base, beforeTag);
    const aCache = cacheReadMultiplier(head, afterTag);
    if (bCache !== null && aCache !== null && aCache > bCache) {
      violations.push(
        `${slot}: ${beforeTag} → ${afterTag} — cache reads cost more ` +
          `(${bCache}x → ${aCache}x of the input rate). Auto-registration never writes ` +
          `ANTHROPIC_CACHE_READ_MULTIPLIERS, so a new model falls back to the default`,
      );
      continue;
    }

    const cacheNote = bCache !== null && aCache !== null && aCache < bCache ? `, cache read ${bCache}x → ${aCache}x` : "";
    allowed.push(
      `${slot}: ${beforeTag} → ${afterTag} ` +
        `(today ${money(b.now)} → ${money(a.now)}, worst ${money(b.worst)} → ${money(a.worst)}${cacheNote})`,
    );
  }

  for (const [slot, beforeTag] of beforeSlots) {
    if (!afterSlots.has(slot)) {
      violations.push(`${slot}: slot removed (was "${beforeTag}") — a human decides to drop a panel`);
    }
  }

  return { allowed, violations };
}

async function main() {
  const baseRef = process.argv[2];
  if (!baseRef) {
    console.error("usage: node scripts/check-routing-policy.mjs <base-git-ref>");
    return 2;
  }

  let base;
  let head;
  try {
    base = await loadAt(baseRef);
    // Literal, not `../${CONFIG_PATH}`: a template literal here makes the
    // bundler warn on every test run that imports this module.
    head = await import("../src/models.config.js");
  } catch (e) {
    console.error(`[routing-policy] could not load configs: ${e.message}`);
    return 2;
  }

  const { allowed, violations } = evaluateRouting(base, head);

  if (allowed.length) {
    console.log(`[routing-policy] within policy (same provider, no price increase):`);
    for (const line of allowed) console.log(`  OK  ${line}`);
  }
  if (!allowed.length && !violations.length) {
    console.log("[routing-policy] no routing change");
  }
  if (violations.length) {
    console.error(`\n[routing-policy] ${violations.length} change(s) need a human:`);
    for (const line of violations) console.error(`  NG  ${line}`);
    return 1;
  }
  return 0;
}

// Only run when invoked as a script: the tests import evaluateRouting.
const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error("[routing-policy] unexpected error:", e);
      process.exit(2);
    });
}
