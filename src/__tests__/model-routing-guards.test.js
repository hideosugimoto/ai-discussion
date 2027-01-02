// Guards that make an UNATTENDED model update safe to merge.
//
// The weekly detector can open a PR that edits src/models.config.js without a
// human reading the diff (.github/workflows/model-autoupdate.yml). These tests
// are what stands between that PR and production, so each one pins a failure
// that would otherwise reach users or the bill:
//
//   1. A routed model missing from MODEL_PRICING is a 100% outage for that
//      panel, because MODEL_PRICING is the proxy's allowlist
//      (functions/api/chat/stream.js: `!MODEL_PRICING[body.model]` → 400).
//   2. A zero or negative price bills nothing: the proxy absorbs the cost and
//      the monthly cap never trips.
//   3. An output price below the input price is the signature of a swapped
//      column — the single most likely mistake when a price table is read off
//      a vendor page. Every provider charges more for output than input.
//   4. A promo (`until`) with no `after` under-charges from the day it lapses.
//      models.config.js documents this as a rule; it is enforced here for
//      routed models and in model-pricing.test.js for the table as a whole.
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import * as config from "../models.config.js";
import {
  MODE_MODELS,
  MODEL_PRICING,
  VALIDATION_MODELS,
  SUMMARY_MODEL,
  pricingFor,
  detectProvider,
} from "../models.config.js";

// Every tag the app can send upstream, with the routing slot it came from, so
// a failure names the slot to fix rather than just a model id.
function routedTags() {
  const out = [];
  for (const [mode, panel] of Object.entries(MODE_MODELS)) {
    for (const [provider, cell] of Object.entries(panel)) {
      out.push({ tag: cell.tag, where: `MODE_MODELS.${mode}.${provider}` });
    }
  }
  for (const [provider, tag] of Object.entries(VALIDATION_MODELS)) {
    out.push({ tag, where: `VALIDATION_MODELS.${provider}` });
  }
  out.push({ tag: SUMMARY_MODEL, where: "SUMMARY_MODEL" });
  return out;
}

describe("routed models are billable", () => {
  it("every routed model has a MODEL_PRICING entry (it is the proxy allowlist)", () => {
    const missing = routedTags()
      .filter(({ tag }) => !MODEL_PRICING[tag])
      .map(({ tag, where }) => `${where} = "${tag}"`);
    expect(missing).toEqual([]);
  });

  it("every routed model has a positive input and output price now and after any promo", () => {
    const bad = [];
    // Check both sides of every promo boundary in the table, so a model whose
    // introductory price lapses into 0 (or into nothing) is caught today.
    const instants = [Date.now()];
    for (const entry of Object.values(MODEL_PRICING)) {
      if (entry.until) instants.push(Date.parse(entry.until) + 1);
    }
    for (const { tag, where } of routedTags()) {
      for (const now of instants) {
        const p = pricingFor(tag, now);
        if (!p) {
          bad.push(`${where} = "${tag}": no pricing at ${new Date(now).toISOString()}`);
          continue;
        }
        if (!(p.input > 0)) bad.push(`${where} = "${tag}": input ${p.input} at ${new Date(now).toISOString()}`);
        if (!(p.output > 0)) bad.push(`${where} = "${tag}": output ${p.output} at ${new Date(now).toISOString()}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("never prices output below input (catches swapped price columns)", () => {
    const suspicious = [];
    for (const [tag, entry] of Object.entries(MODEL_PRICING)) {
      const rates = [{ label: "current", input: entry.input, output: entry.output }];
      if (entry.after) rates.push({ label: "after promo", input: entry.after.input, output: entry.after.output });
      for (const r of rates) {
        if (r.output < r.input) suspicious.push(`${tag} (${r.label}): in ${r.input} > out ${r.output}`);
      }
    }
    expect(suspicious).toEqual([]);
  });

  it("gives every routed promo a published post-promo price", () => {
    const unsafe = routedTags()
      .filter(({ tag }) => MODEL_PRICING[tag]?.until && !MODEL_PRICING[tag]?.after)
      .map(({ tag, where }) => `${where} = "${tag}"`);
    expect(unsafe).toEqual([]);
  });

  it("maps every routed model to a provider", () => {
    // detectProvider drives key selection and the upstream call in
    // stream.js; an unmappable tag 500s instead of answering.
    const unmapped = routedTags()
      .filter(({ tag }) => !detectProvider(tag))
      .map(({ tag, where }) => `${where} = "${tag}"`);
    expect(unmapped).toEqual([]);
  });
});

// 自動の価格登録はキャッシュ読取倍率を埋めない。5.6 は倍率の無いまま登録されており、
// そのままルーティングすると既定の 0.1 倍で計上され、利用者の上限を倍の速さで削る。
describe("routed Claude のキャッシュ読取倍率", () => {
  // https://platform.claude.com/docs/en/about-claude/pricing （2027-01-02 確認）
  const PUBLISHED = { "claude-opus-5-6": 0.05, "claude-sonnet-5-6": 0.05, "claude-opus-5-5": 0.05, "claude-sonnet-5-5": 0.05 };
  const routed = Object.values(config.MODE_MODELS).map((m) => m.claude.tag);
  it.each(routed)("%s は公式の倍率を確認済みで、設定と一致する", (tag) => {
    expect(PUBLISHED[tag]).toBeDefined();
    expect(config.anthropicCacheReadMultiplier(tag)).toBe(PUBLISHED[tag]);
  });
});

// LP の上限表記は手書きなので、実際の設定とずれる（2027-01-02 まで $5 / $10 と表示していた）。
describe("LP の月間上限の表記", () => {
  it("wrangler.toml の設定と一致する", () => {
    const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
    const toml = read("wrangler.toml");
    const limit = (name) => Number(toml.match(new RegExp(`^${name} = "([\\d.]+)"`, "m"))[1]);
    expect(read("public/lp.html")).toContain(
      `Premium は月 $${limit("MONTHLY_COST_LIMIT_USD")} 相当、Plus は月 $${limit("MONTHLY_COST_LIMIT_USD_PLUS")} 相当`,
    );
  });
});
