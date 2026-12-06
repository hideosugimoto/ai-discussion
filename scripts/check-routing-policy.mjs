#!/usr/bin/env node
// Compares MODE_MODELS between a base commit and the working tree, and allows
// an UNATTENDED routing change only when it cannot cost more per token.
//
// Why a separate check: the model-autoupdate workflow lets Claude edit
// src/models.config.js without a human reading the diff. Registering a price
// is reversible bookkeeping; changing which model actually answers users is
// not — it moves both the product's quality and its bill. So automation is
// allowed exactly one routing move: swap a slot to a model of the same
// provider whose input AND output rates are both <= the current one (today's
// rates and post-promo rates alike). Everything else — a different provider,
// any price increase, a slot added or removed — exits non-zero, and the
// workflow leaves the PR for a human instead of merging it.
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
import { join } from "node:path";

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

// Every rate a model is ever billed at in this table: the current one plus the
// post-promo one. Comparing the worst case of both sides stops "cheaper today,
// dearer in January" from passing as a cost-neutral swap.
function rates(pricing, tag) {
  const entry = pricing[tag];
  if (!entry) return null;
  const out = [{ input: entry.input, output: entry.output }];
  if (entry.after) out.push({ input: entry.after.input, output: entry.after.output });
  return out;
}

function worst(rateList) {
  return {
    input: Math.max(...rateList.map((r) => r.input)),
    output: Math.max(...rateList.map((r) => r.output)),
  };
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
    head = await import(`../${CONFIG_PATH}`);
  } catch (e) {
    console.error(`[routing-policy] could not load configs: ${e.message}`);
    return 2;
  }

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

    const beforeRates = rates(base.MODEL_PRICING, beforeTag);
    const afterRates = rates(head.MODEL_PRICING, afterTag);
    if (!beforeRates || !afterRates) {
      violations.push(
        `${slot}: ${beforeTag} → ${afterTag} — ` +
          `${!afterRates ? `"${afterTag}" has no MODEL_PRICING entry` : `"${beforeTag}" had no MODEL_PRICING entry`}`,
      );
      continue;
    }

    const b = worst(beforeRates);
    const a = worst(afterRates);
    if (a.input > b.input || a.output > b.output) {
      violations.push(
        `${slot}: ${beforeTag} ($${b.input}/$${b.output}) → ${afterTag} ($${a.input}/$${a.output}) — ` +
          `costs more per token (worst case incl. post-promo rates)`,
      );
      continue;
    }
    allowed.push(`${slot}: ${beforeTag} ($${b.input}/$${b.output}) → ${afterTag} ($${a.input}/$${a.output})`);
  }

  for (const [slot, beforeTag] of beforeSlots) {
    if (!afterSlots.has(slot)) {
      violations.push(`${slot}: slot removed (was "${beforeTag}") — a human decides to drop a panel`);
    }
  }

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

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("[routing-policy] unexpected error:", e);
    process.exit(2);
  });
