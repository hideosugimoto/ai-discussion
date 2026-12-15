// Gate 4 of the unattended model update. It is the only thing between an
// agent's routing proposal and the model that answers paying users: when it
// returns no violations the workflow merges to main without a human reading
// the diff. Until 2026-12-15 it had no test at all, and running it against
// fabricated swaps found two ways to raise the bill while it reported
// "no price increase" (today's rate behind a promo, and Anthropic cache reads).
// Both are pinned below.
import { describe, it, expect } from "vitest";
import { evaluateRouting } from "../../scripts/check-routing-policy.mjs";
import * as realConfig from "../models.config.js";

const { detectProvider } = realConfig;

// A stand-in for src/models.config.js. pricingFor mirrors the real one's promo
// rule (MODEL_PRICING.input is the promo rate; after `until` passes the `after`
// rate is what is actually billed) so these cases read the table the way the
// app does.
function cfg({ routes, pricing, cache = {}, now = Date.parse("2026-12-15T00:00:00Z") }) {
  return {
    MODE_MODELS: Object.fromEntries(
      Object.entries(routes).map(([mode, panel]) => [
        mode,
        Object.fromEntries(Object.entries(panel).map(([provider, tag]) => [provider, { tag }])),
      ]),
    ),
    MODEL_PRICING: pricing,
    detectProvider,
    pricingFor(model) {
      const entry = pricing[model];
      if (!entry) return null;
      if (entry.until && entry.after && now > Date.parse(entry.until)) {
        return { input: entry.after.input, output: entry.after.output };
      }
      return { input: entry.input, output: entry.output };
    },
    anthropicCacheReadMultiplier(model) {
      return cache[model] === undefined ? 0.1 : cache[model];
    },
  };
}

const SOL = { input: 2.0, output: 10.0 };
const LUNA = { input: 0.1, output: 0.5 };

// best.chatgpt is the slot every case below moves, so only the "to" model and
// the price table change between them.
const swap = (from, to, pricing, cache) => ({
  base: cfg({ routes: { best: { chatgpt: from } }, pricing, cache }),
  head: cfg({ routes: { best: { chatgpt: to } }, pricing, cache }),
});

const run = ({ base, head }) => evaluateRouting(base, head);

describe("routing policy — what automation may merge unattended", () => {
  it("passes the real config against itself with nothing to report", () => {
    // Guards the exports this gate reads (MODE_MODELS, MODEL_PRICING,
    // detectProvider, pricingFor, anthropicCacheReadMultiplier): renaming one
    // would silently turn the gate into a no-op or a crash.
    const { allowed, violations } = evaluateRouting(realConfig, realConfig);
    expect(violations).toEqual([]);
    expect(allowed).toEqual([]);
  });

  it("allows a cheaper model from the same provider", () => {
    const { allowed, violations } = run(
      swap("gpt-6.2-sol", "gpt-6-luna", { "gpt-6.2-sol": SOL, "gpt-6-luna": LUNA }),
    );
    expect(violations).toEqual([]);
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toContain("best.chatgpt: gpt-6.2-sol → gpt-6-luna");
  });

  it("allows an identically priced model from the same provider", () => {
    const { allowed, violations } = run(
      swap("gpt-6.2-sol", "gpt-7-sol", { "gpt-6.2-sol": SOL, "gpt-7-sol": { ...SOL } }),
    );
    expect(violations).toEqual([]);
    expect(allowed).toHaveLength(1);
  });

  it("refuses a dearer input rate", () => {
    const { allowed, violations } = run(
      swap("gpt-6.2-sol", "gpt-7-astra", { "gpt-6.2-sol": SOL, "gpt-7-astra": { input: 8.0, output: 10.0 } }),
    );
    expect(allowed).toEqual([]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("costs more per token");
  });

  it("refuses a dearer output rate even when input is unchanged", () => {
    const { violations } = run(
      swap("gpt-6.2-sol", "gpt-7-astra", { "gpt-6.2-sol": SOL, "gpt-7-astra": { input: 2.0, output: 40.0 } }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("costs more per token");
  });

  // Gap 1, found 2026-12-15. Comparing only the worst case let a swap raise
  // today's bill whenever the current model sat on a promo. Measured against
  // the real table: best.gemini 3.8 Flash (today $0.75/$3.75, post-promo
  // $1.50/$7.50) to a flat $1.00/$5.00 model was reported "within policy".
  it("refuses a swap that is dearer today even though it beats the post-promo rate", () => {
    const { allowed, violations } = run(
      swap(
        "gemini-3.8-flash",
        "gemini-9-probe",
        {
          "gemini-3.8-flash": {
            input: 0.75,
            output: 3.75,
            until: "2026-12-31T23:59:59Z",
            after: { input: 1.5, output: 7.5 },
          },
          "gemini-9-probe": { input: 1.0, output: 5.0 },
        },
      ),
    );
    expect(allowed).toEqual([]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("today $0.75/$3.75 → $1/$5");
  });

  it("refuses a swap that is cheaper today but dearer once the promo ends", () => {
    const { allowed, violations } = run(
      swap(
        "gpt-6.2-sol",
        "gpt-7-promo",
        {
          "gpt-6.2-sol": SOL,
          "gpt-7-promo": {
            input: 1.0,
            output: 5.0,
            until: "2027-06-30T23:59:59Z",
            after: { input: 4.0, output: 20.0 },
          },
        },
      ),
    );
    expect(allowed).toEqual([]);
    expect(violations[0]).toContain("post-promo worst case");
  });

  it("reads today's rate through an expired promo rather than the table's promo column", () => {
    // The current model's promo is already over, so it is really billed at
    // $4/$20 and a $3/$15 replacement is a genuine saving.
    const { allowed, violations } = run(
      swap(
        "gpt-6.2-sol",
        "gpt-7-sol",
        {
          "gpt-6.2-sol": {
            input: 1.0,
            output: 5.0,
            until: "2026-01-31T23:59:59Z",
            after: { input: 4.0, output: 20.0 },
          },
          "gpt-7-sol": { input: 3.0, output: 15.0 },
        },
      ),
    );
    expect(violations).toEqual([]);
    expect(allowed[0]).toContain("today $4/$20 → $3/$15");
  });

  // Gap 2, found 2026-12-15. Anthropic bills cache reads at a per-model
  // multiple of the input rate, and apply-model-updates.mjs writes
  // MODEL_PRICING and MODEL_LABELS only — never the multiplier table — so an
  // auto-registered model falls back to the 0.1x default. At an identical
  // input/output rate that doubles the cache-read bill on a 0.05x model.
  it("refuses a same-price Anthropic swap whose cache reads cost more", () => {
    const { allowed, violations } = run(
      swap(
        "claude-sonnet-5-5",
        "claude-9-probe",
        { "claude-sonnet-5-5": SOL, "claude-9-probe": { ...SOL } },
        { "claude-sonnet-5-5": 0.05, "claude-9-probe": 0.1 },
      ),
    );
    expect(allowed).toEqual([]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("cache reads cost more");
    expect(violations[0]).toContain("0.05x → 0.1x");
  });

  it("allows an Anthropic swap whose cache reads cost less and says so", () => {
    const { allowed, violations } = run(
      swap(
        "claude-sonnet-5-5",
        "claude-9-probe",
        { "claude-sonnet-5-5": SOL, "claude-9-probe": { ...SOL } },
        { "claude-sonnet-5-5": 0.1, "claude-9-probe": 0.05 },
      ),
    );
    expect(violations).toEqual([]);
    expect(allowed[0]).toContain("cache read 0.1x → 0.05x");
  });

  it("ignores the cache multiplier for providers that do not bill reads separately", () => {
    // OpenAI and Gemini fold cached tokens into the input count, so the
    // Anthropic-only multiplier must not block a legitimate swap.
    const { allowed, violations } = run(
      swap(
        "gemini-3.8-flash",
        "gemini-9-probe",
        { "gemini-3.8-flash": { input: 0.75, output: 3.75 }, "gemini-9-probe": { input: 0.5, output: 2.0 } },
        { "gemini-3.8-flash": 0.05, "gemini-9-probe": 0.1 },
      ),
    );
    expect(violations).toEqual([]);
    expect(allowed).toHaveLength(1);
  });

  it("refuses a change of provider however much cheaper it is", () => {
    const { allowed, violations } = run(
      swap("gpt-6.2-sol", "claude-haiku-5-5", { "gpt-6.2-sol": SOL, "claude-haiku-5-5": LUNA }),
    );
    expect(allowed).toEqual([]);
    expect(violations[0]).toContain("changes provider");
  });

  it("refuses an unpriced replacement", () => {
    const { violations } = run(swap("gpt-6.2-sol", "gpt-7-ghost", { "gpt-6.2-sol": SOL }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('"gpt-7-ghost" has no MODEL_PRICING entry');
  });

  it("refuses a slot that did not exist before", () => {
    const pricing = { "gpt-6.2-sol": SOL, "gemini-3.8-flash": { input: 0.75, output: 3.75 } };
    const { violations } = run({
      base: cfg({ routes: { best: { chatgpt: "gpt-6.2-sol" } }, pricing }),
      head: cfg({ routes: { best: { chatgpt: "gpt-6.2-sol", gemini: "gemini-3.8-flash" } }, pricing }),
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("new routing slot");
  });

  it("refuses a slot that disappeared", () => {
    const pricing = { "gpt-6.2-sol": SOL, "gemini-3.8-flash": { input: 0.75, output: 3.75 } };
    const { violations } = run({
      base: cfg({ routes: { best: { chatgpt: "gpt-6.2-sol", gemini: "gemini-3.8-flash" } }, pricing }),
      head: cfg({ routes: { best: { chatgpt: "gpt-6.2-sol" } }, pricing }),
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("slot removed");
  });

  it("reports every offending slot, not just the first", () => {
    const pricing = {
      "gpt-6.2-sol": SOL,
      "gpt-7-astra": { input: 8.0, output: 40.0 },
      "gemini-3.8-flash": { input: 0.75, output: 3.75 },
      "claude-haiku-5-5": LUNA,
    };
    const { violations } = run({
      base: cfg({ routes: { best: { chatgpt: "gpt-6.2-sol", gemini: "gemini-3.8-flash" } }, pricing }),
      head: cfg({ routes: { best: { chatgpt: "gpt-7-astra", gemini: "claude-haiku-5-5" } }, pricing }),
    });
    expect(violations).toHaveLength(2);
  });
});
