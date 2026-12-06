// The proposal validator is the only thing between a vendor pricing page and
// src/models.config.js in the unattended flow. Every case below is a way an
// injected or misread page could put a wrong value — or executable text — into
// the file that prices every request, so each one is pinned here.
import { describe, it, expect } from "vitest";
import { validatePayload } from "../../scripts/apply-model-updates.mjs";

const DETECTED = new Set(["gpt-9.9-nova", "gemini-9-xenon"]);

const CURRENT = {
  pricing: {
    "gpt-6.2-sol": { input: 2.0, output: 10.0 },
    "gemini-3.8-flash": {
      input: 0.75,
      output: 3.75,
      until: "2026-12-31T23:59:59Z",
      after: { input: 1.5, output: 7.5 },
    },
  },
  labels: { "gpt-6.2-sol": "GPT-6.2 Sol" },
  slots: new Set(["best.claude", "best.chatgpt", "best.gemini", "fast.claude", "fast.chatgpt", "fast.gemini"]),
};

const valid = (over = {}) => ({
  id: "gpt-9.9-nova",
  label: "GPT-9.9 Nova",
  input: 1.5,
  output: 7.5,
  sourceUrl: "https://developers.openai.com/api/docs/pricing",
  verbatim: "| gpt-9.9-nova | $1.50 | $7.50 |",
  ...over,
});

function run(payload) {
  return validatePayload(payload, DETECTED, CURRENT);
}

describe("proposal validation", () => {
  it("accepts a well-formed registration", () => {
    const { plan, errors } = run({ register: [valid()] });
    expect(errors).toEqual([]);
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0]).toMatchObject({ id: "gpt-9.9-nova", input: 1.5, output: 7.5, promo: null });
  });

  it("refuses an id the detector never reported", () => {
    // The core containment rule: a page cannot introduce a model of its own.
    const { plan, errors } = run({ register: [valid({ id: "gpt-evil-1" })] });
    expect(plan).toBeNull();
    expect(errors.join(" ")).toMatch(/not reported by the detector/);
  });

  it("refuses an already registered id", () => {
    // The detector cannot report a registered id, so this needs a detector set
    // that does — it pins the duplicate guard itself, not the ordering.
    const { errors } = validatePayload(
      { register: [valid({ id: "gpt-6.2-sol", label: "GPT-6.2 Sol" })] },
      new Set(["gpt-6.2-sol"]),
      CURRENT,
    );
    expect(errors.join(" ")).toMatch(/already registered/);
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["absurd", 5000],
    ["a string", "2.00"],
    ["null", null],
    ["NaN", Number.NaN],
  ])("refuses %s input price", (_label, input) => {
    const { plan } = run({ register: [valid({ input })] });
    expect(plan).toBeNull();
  });

  it("refuses output priced below input (swapped columns)", () => {
    const { errors } = run({ register: [valid({ input: 10, output: 2 })] });
    expect(errors.join(" ")).toMatch(/columns look swapped/);
  });

  it("refuses a promo with no published post-promo rate", () => {
    // models.config.js rule 2: registering only the cheap half under-charges
    // from the day it lapses. This is the gpt-6.2-*-healthcare shape.
    const { errors } = run({ register: [valid({ until: "2027-06-30T23:59:59Z" })] });
    expect(errors.join(" ")).toMatch(/no published post-promo rate/);
  });

  it("refuses a post-promo rate that is not higher than the promo", () => {
    const { errors } = run({
      register: [valid({ until: "2027-06-30T23:59:59Z", after: { input: 0.5, output: 1 } })],
    });
    expect(errors.join(" ")).toMatch(/not a promo/);
  });

  it("accepts a promo with both until and after", () => {
    const { plan, errors } = run({
      register: [valid({ until: "2027-06-30T23:59:59Z", after: { input: 3, output: 15 } })],
    });
    expect(errors).toEqual([]);
    expect(plan.rows[0].promo).toEqual({ until: "2027-06-30T23:59:59Z", after: { input: 3, output: 15 } });
  });

  it("refuses an unparseable until", () => {
    const { errors } = run({ register: [valid({ until: "sometime next year", after: { input: 3, output: 15 } })] });
    expect(errors.join(" ")).toMatch(/ISO 8601/);
  });

  it.each([
    ["a non-provider host", "https://evil.example.com/pricing"],
    ["http", "http://developers.openai.com/api/docs/pricing"],
    ["not a URL", "see the email"],
  ])("refuses %s as sourceUrl", (_label, sourceUrl) => {
    const { plan } = run({ register: [valid({ sourceUrl })] });
    expect(plan).toBeNull();
  });

  it("refuses a label carrying anything but a short display name", () => {
    for (const label of [
      'X");process.exit(1);//',
      "a".repeat(40),
      "Nova\n// injected",
      "<script>alert(1)</script>",
    ]) {
      expect(run({ register: [valid({ label })] }).plan).toBeNull();
    }
  });

  it("neutralises comment-breaking text in the evidence fields", () => {
    // verbatim/note are emitted as `//` comments, so a newline or a comment
    // terminator in them would otherwise become code.
    const { plan, errors } = run({
      register: [valid({ verbatim: "row */ ; import('node:fs')\n// x", note: "a\r\nb `cmd` \\x" })],
    });
    expect(errors).toEqual([]);
    expect(plan.rows[0].verbatim).not.toMatch(/[\r\n]/);
    expect(plan.rows[0].verbatim).not.toContain("*/");
    expect(plan.rows[0].note).not.toMatch(/[\r\n`\\]/);
  });

  it("refuses a routing change to an unknown slot", () => {
    const { errors } = run({ register: [valid()], route: [{ slot: "best.perplexity", id: "gpt-9.9-nova" }] });
    expect(errors.join(" ")).toMatch(/not an existing MODE_MODELS slot/);
  });

  it("refuses routing to a model with no price", () => {
    const { errors } = run({ route: [{ slot: "best.chatgpt", id: "gemini-9-xenon" }] });
    expect(errors.join(" ")).toMatch(/neither registered in this proposal nor already priced/);
  });

  it("accepts routing to a model registered in the same proposal", () => {
    const { plan, errors } = run({ register: [valid()], route: [{ slot: "best.chatgpt", id: "gpt-9.9-nova" }] });
    expect(errors).toEqual([]);
    expect(plan.routes).toEqual([{ slot: "best.chatgpt", id: "gpt-9.9-nova" }]);
  });

  it("caps how much one unattended run may change", () => {
    const many = Array.from({ length: 20 }, (_, i) => valid({ id: `gpt-9.9-nova`, label: `N${i}` }));
    expect(run({ register: many }).plan).toBeNull();
  });

  it("refuses a non-object proposal", () => {
    for (const bad of [null, "register everything", 42, ["gpt-9.9-nova"]]) {
      expect(run(bad).plan).toBeNull();
    }
  });

  it("treats an empty proposal as a no-op rather than an error", () => {
    const { plan, errors } = run({ register: [], route: [], skipped: [] });
    expect(errors).toEqual([]);
    expect(plan).toMatchObject({ rows: [], routes: [] });
  });
});
