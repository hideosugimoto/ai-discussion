#!/usr/bin/env node
// Applies a model-update PROPOSAL to src/models.config.js, deterministically.
//
// Why this exists instead of letting the agent edit the file: the agent that
// produces the proposal reads vendor pricing PAGES, which are untrusted input.
// An agent with both file editing and a way to execute repository code can be
// talked into running whatever a compromised or hostile page says — and
// src/models.config.js is executable JavaScript that the app, the tests and
// the build all import. So the agent never edits a file and never runs a
// command. Its only output is a JSON proposal, and this script is the sole
// thing that writes code, from values it has validated field by field.
//
// Everything the proposal can express is a number, an id, a short label, a
// date and a URL. Nothing from it is ever written verbatim into executable
// positions: prices become numeric literals re-serialised from Number(), and
// the free-text evidence fields are escaped and emitted as line comments.
//
// Usage:
//   node scripts/apply-model-updates.mjs <proposal.json> <detector.json> [--check]
//
//   proposal.json  what the agent produced
//   detector.json  CHECK_MODELS_JSON output; the proposal may only register
//                  ids the detector actually found (so a page cannot smuggle
//                  in a model nobody asked about)
//   --check        validate and print the plan, write nothing
//
// Exit codes: 0 applied (or valid, with --check), 1 the proposal is invalid,
//             2 could not run.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = path.join(ROOT, "src/models.config.js");

// Insertion anchors in src/models.config.js. Hand-written rows live outside
// them and are never touched.
const PRICING_ANCHOR = "// [auto:pricing] 自動登録された行はこの下に入る。";
const LABELS_ANCHOR = "// [auto:labels] 自動登録された行はこの下に入る。";

// Pages a price may be sourced from. A proposal citing anything else is
// rejected: it means the agent followed a link off the vendor's own docs.
const ALLOWED_HOSTS = new Set([
  "platform.claude.com",
  "docs.claude.com",
  "www.anthropic.com",
  "anthropic.com",
  "developers.openai.com",
  "platform.openai.com",
  "openai.com",
  "ai.google.dev",
  "aistudio.google.com",
  "cloud.google.com",
]);

const ID_RE = /^[a-z0-9][a-z0-9.\-]{2,48}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9.\- ]{0,23}$/;
const MAX_RATE = 1000;

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkRate(value, field, errors) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    errors.push(`${field}: not a finite number (${JSON.stringify(value)})`);
    return false;
  }
  if (!(value > 0)) {
    errors.push(`${field}: must be > 0 (got ${value}) — a zero rate bills nothing`);
    return false;
  }
  if (value > MAX_RATE) {
    errors.push(`${field}: ${value} exceeds the ${MAX_RATE} sanity ceiling — misread table?`);
    return false;
  }
  return true;
}

// EVERY value interpolated into a generated comment goes through this. A
// `//` comment ends at the first line terminator, and JavaScript counts more
// than \n as one: U+2028 (LINE SEPARATOR) and U+2029 (PARAGRAPH SEPARATOR)
// terminate a line too, so a single such character inside a comment turns the
// rest of that line into code. Cc/Cf also removes bidi overrides, which can
// make a reviewed diff read differently from what the parser sees.
function sanitizeComment(text, max = 300) {
  return String(text)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\*\//g, "* /")
    .replace(/[`\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// Validates the proposal and returns { plan, errors }. Exported for tests:
// every rule here is one an injected page would have to get past.
export function validatePayload(payload, detectorIds, current) {
  const errors = [];
  if (!isPlainObject(payload)) return { plan: null, errors: ["proposal is not an object"] };

  const register = payload.register === undefined ? [] : payload.register;
  const route = payload.route === undefined ? [] : payload.route;
  if (!Array.isArray(register)) errors.push("register: must be an array");
  if (!Array.isArray(route)) errors.push("route: must be an array");
  if (errors.length) return { plan: null, errors };

  if (register.length > 12) errors.push(`register: ${register.length} entries — more than one week of releases, refusing`);

  const rows = [];
  const seen = new Set();
  for (const [i, raw] of register.entries()) {
    const at = `register[${i}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${at}: not an object`);
      continue;
    }
    const { id, label, input, output, until, after, sourceUrl } = raw;

    if (typeof id !== "string" || !ID_RE.test(id)) {
      errors.push(`${at}.id: ${JSON.stringify(id)} does not match ${ID_RE}`);
      continue;
    }
    // The decisive check: only ids the detector itself reported.
    if (!detectorIds.has(id)) {
      errors.push(`${at}.id: "${id}" was not reported by the detector — refusing to register an id nobody asked about`);
      continue;
    }
    if (current.pricing[id]) {
      errors.push(`${at}.id: "${id}" is already registered`);
      continue;
    }
    if (seen.has(id)) {
      errors.push(`${at}.id: "${id}" appears twice`);
      continue;
    }
    seen.add(id);

    if (typeof label !== "string" || !LABEL_RE.test(label)) {
      errors.push(`${at}.label: ${JSON.stringify(label)} does not match ${LABEL_RE}`);
      continue;
    }

    const rateErrors = [];
    checkRate(input, `${at}.input`, rateErrors);
    checkRate(output, `${at}.output`, rateErrors);
    if (rateErrors.length) {
      errors.push(...rateErrors);
      continue;
    }
    // Same invariant the routing guards pin: every provider charges more for
    // output than input, so the reverse means the columns were swapped.
    if (output < input) {
      errors.push(`${at}: output ${output} < input ${input} — price columns look swapped`);
      continue;
    }

    let promo = null;
    if (until !== undefined && until !== null) {
      // Strict shape first: Date.parse is lenient enough to accept a string
      // with trailing junk, and `until` is also printed into a comment.
      const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
      if (typeof until !== "string" || !ISO_RE.test(until) || !Number.isFinite(Date.parse(until))) {
        errors.push(`${at}.until: ${JSON.stringify(until)} is not a strict ISO 8601 instant`);
        continue;
      }
      if (!isPlainObject(after)) {
        errors.push(
          `${at}: has a promotional price but no published post-promo rate. ` +
            `Such a model must NOT be registered (it under-charges the moment the promo lapses).`,
        );
        continue;
      }
      const afterErrors = [];
      checkRate(after.input, `${at}.after.input`, afterErrors);
      checkRate(after.output, `${at}.after.output`, afterErrors);
      if (afterErrors.length) {
        errors.push(...afterErrors);
        continue;
      }
      if (after.output < after.input) {
        errors.push(`${at}.after: output ${after.output} < input ${after.input} — columns look swapped`);
        continue;
      }
      if (!(after.input >= input) || !(after.output >= output)) {
        errors.push(
          `${at}: post-promo rate ($${after.input}/$${after.output}) is not higher than the promo ` +
            `($${input}/$${output}) — then it is not a promo, and the wrong figure is in one of them`,
        );
        continue;
      }
      // Re-serialised from the parsed date, so nothing of the input string
      // survives into the file.
      promo = {
        until: new Date(until).toISOString(),
        after: { input: Number(after.input), output: Number(after.output) },
      };
    } else if (after !== undefined && after !== null) {
      errors.push(`${at}: has \`after\` without \`until\``);
      continue;
    }

    if (typeof sourceUrl !== "string") {
      errors.push(`${at}.sourceUrl: required (the page the rate was read from)`);
      continue;
    }
    let url;
    try {
      url = new URL(sourceUrl);
      if (url.protocol !== "https:") throw new Error("not https");
    } catch {
      errors.push(`${at}.sourceUrl: ${JSON.stringify(sourceUrl)} is not an https URL`);
      continue;
    }
    if (!ALLOWED_HOSTS.has(url.host)) {
      errors.push(`${at}.sourceUrl: host "${url.host}" is not a provider documentation host`);
      continue;
    }
    // The URL parser tolerates more than it normalises away: it strips tabs and
    // newlines but keeps U+2028/U+2029, and `u.host` ignores credentials. A URL
    // that does not round-trip, or carries credentials or a port, is not a docs
    // page — and this value is printed into a comment.
    if (url.href !== sourceUrl || url.username || url.password || url.port) {
      errors.push(
        `${at}.sourceUrl: ${JSON.stringify(sourceUrl)} is not a plain https docs URL ` +
          `(does not round-trip, or carries credentials/port)`,
      );
      continue;
    }

    rows.push({
      id,
      label,
      input: Number(input),
      output: Number(output),
      promo,
      // origin + pathname only: a query string or fragment adds nothing to the
      // evidence and is one more string to escape.
      sourceUrl: sanitizeComment(url.origin + url.pathname, 200),
      verbatim: sanitizeComment(raw.verbatim ?? ""),
      note: sanitizeComment(raw.note ?? ""),
    });
  }

  const routes = [];
  for (const [i, raw] of route.entries()) {
    const at = `route[${i}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${at}: not an object`);
      continue;
    }
    const { slot, id } = raw;
    if (typeof slot !== "string" || !current.slots.has(slot)) {
      errors.push(`${at}.slot: ${JSON.stringify(slot)} is not an existing MODE_MODELS slot (${[...current.slots].join(", ")})`);
      continue;
    }
    if (typeof id !== "string" || !ID_RE.test(id)) {
      errors.push(`${at}.id: ${JSON.stringify(id)} does not match ${ID_RE}`);
      continue;
    }
    if (!seen.has(id) && !current.pricing[id]) {
      errors.push(`${at}.id: "${id}" is neither registered in this proposal nor already priced`);
      continue;
    }
    routes.push({ slot, id });
  }
  if (routes.length > 3) errors.push(`route: ${routes.length} slot changes in one unattended run, refusing`);

  if (errors.length) return { plan: null, errors };
  return { plan: { rows, routes, skipped: Array.isArray(payload.skipped) ? payload.skipped : [] }, errors: [] };
}

// Prices are re-serialised from validated numbers, never copied as text.
function priceLiteral(row) {
  const base = `{ input: ${row.input.toFixed(2)}, output: ${row.output.toFixed(2)}`;
  if (!row.promo) return `${base} },`;
  return (
    `${base}, until: ${JSON.stringify(row.promo.until)}, ` +
    `after: { input: ${row.promo.after.input.toFixed(2)}, output: ${row.promo.after.output.toFixed(2)} } },`
  );
}

// A comment line, with the content sanitised a second time after
// interpolation. row.id is constrained by ID_RE, sourceUrl/verbatim/note are
// already sanitised and `today`/`until` are generated here — doing it again
// costs nothing and means no future edit can quietly widen what reaches a
// comment.
function commentLine(content) {
  return `  // ${sanitizeComment(content, 400)}`;
}

function renderPricingRows(rows, today) {
  const out = [];
  for (const row of rows) {
    out.push(commentLine(`${row.id}: ${today} に ${row.sourceUrl} で確認（自動登録）。`));
    if (row.verbatim) out.push(commentLine(`価格表の該当行: ${row.verbatim}`));
    if (row.note) out.push(commentLine(row.note));
    if (row.promo) out.push(commentLine(`導入価格。${row.promo.until} 以降は公式記載の定価に切り替わる。`));
    out.push(`  ${JSON.stringify(row.id)}: ${priceLiteral(row)}`);
  }
  return out;
}

function renderLabelRows(rows) {
  return rows.map((row) => `  ${JSON.stringify(row.id)}: ${JSON.stringify(row.label)},`);
}

function insertAfterAnchor(text, anchor, lines, label) {
  const idx = text.indexOf(anchor);
  if (idx === -1) throw new Error(`anchor not found in src/models.config.js: ${label}`);
  const lineEnd = text.indexOf("\n", idx);
  if (lineEnd === -1) throw new Error(`anchor is the last line: ${label}`);
  return text.slice(0, lineEnd + 1) + lines.join("\n") + "\n" + text.slice(lineEnd + 1);
}

function applyRoute(text, slot, id) {
  const [mode, provider] = slot.split(".");
  // Narrow, anchored rewrite: the provider line inside this mode's block only.
  const re = new RegExp(
    `(\\n  ${mode}:\\s*\\{[\\s\\S]*?\\n    ${provider}:\\s*mm\\()"[^"]+"(\\))`,
  );
  if (!re.test(text)) throw new Error(`could not locate MODE_MODELS.${mode}.${provider}`);
  return text.replace(re, `$1${JSON.stringify(id)}$2`);
}

async function currentState() {
  const mod = await import(`file://${CONFIG}`);
  const slots = new Set();
  for (const [mode, panel] of Object.entries(mod.MODE_MODELS)) {
    for (const provider of Object.keys(panel)) slots.add(`${mode}.${provider}`);
  }
  return { pricing: mod.MODEL_PRICING, labels: mod.MODEL_LABELS, slots, modeModels: mod.MODE_MODELS };
}

// Ids the detector reported, from both its sections.
function detectorIdSet(detector) {
  const ids = new Set();
  for (const group of ["unknown", "unclassified"]) {
    for (const list of Object.values(detector?.[group] ?? {})) {
      for (const id of list) ids.add(id);
    }
  }
  return ids;
}

function jstDate() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const [proposalPath, detectorPath] = args.filter((a) => !a.startsWith("--"));
  if (!proposalPath || !detectorPath) {
    console.error("usage: node scripts/apply-model-updates.mjs <proposal.json> <detector.json> [--check]");
    return 2;
  }

  let proposal;
  let detector;
  try {
    proposal = JSON.parse(fs.readFileSync(proposalPath, "utf8"));
    detector = JSON.parse(fs.readFileSync(detectorPath, "utf8"));
  } catch (e) {
    console.error(`[apply-model-updates] could not read inputs: ${e.message}`);
    return 2;
  }

  const current = await currentState();
  const { plan, errors } = validatePayload(proposal, detectorIdSet(detector), current);

  if (errors.length) {
    console.error(`[apply-model-updates] proposal rejected (${errors.length}):`);
    for (const e of errors) console.error(`  - ${e}`);
    return 1;
  }

  console.log("[apply-model-updates] plan:");
  for (const row of plan.rows) {
    const promo = row.promo ? ` (promo until ${row.promo.until}, then $${row.promo.after.input}/$${row.promo.after.output})` : "";
    console.log(`  register ${row.id} "${row.label}" $${row.input}/$${row.output}${promo}  ${row.sourceUrl}`);
  }
  for (const r of plan.routes) console.log(`  route    ${r.slot} → ${r.id}`);
  for (const s of plan.skipped) {
    const id = typeof s?.id === "string" ? s.id : "?";
    console.log(`  skipped  ${id}: ${sanitizeComment(s?.reason ?? "", 160)}`);
  }
  if (!plan.rows.length && !plan.routes.length) {
    console.log("  (nothing to apply)");
    return 0;
  }
  if (check) return 0;

  let text = fs.readFileSync(CONFIG, "utf8");
  if (plan.rows.length) {
    text = insertAfterAnchor(text, PRICING_ANCHOR, renderPricingRows(plan.rows, jstDate()), "MODEL_PRICING");
    text = insertAfterAnchor(text, LABELS_ANCHOR, renderLabelRows(plan.rows), "MODEL_LABELS");
  }
  for (const r of plan.routes) text = applyRoute(text, r.slot, r.id);
  fs.writeFileSync(CONFIG, text);

  // Post-condition: re-import and confirm the file still parses and now holds
  // exactly the validated values. A silent mis-insertion fails here, not in
  // production.
  const after = await import(`file://${CONFIG}?t=${Date.now()}`);
  const bad = [];
  for (const row of plan.rows) {
    const got = after.MODEL_PRICING[row.id];
    if (!got) bad.push(`${row.id}: missing after write`);
    else if (got.input !== row.input || got.output !== row.output) {
      bad.push(`${row.id}: wrote $${row.input}/$${row.output} but read back $${got.input}/$${got.output}`);
    }
    if (after.MODEL_LABELS[row.id] !== row.label) bad.push(`${row.id}: label mismatch after write`);
  }
  for (const r of plan.routes) {
    const [mode, provider] = r.slot.split(".");
    if (after.MODE_MODELS[mode]?.[provider]?.tag !== r.id) bad.push(`${r.slot}: not routed to ${r.id} after write`);
  }
  if (bad.length) {
    console.error("[apply-model-updates] post-write verification failed:");
    for (const b of bad) console.error(`  - ${b}`);
    return 1;
  }

  console.log(`[apply-model-updates] applied ${plan.rows.length} row(s), ${plan.routes.length} routing change(s)`);
  return 0;
}

// Only run when invoked as a script: the tests import validatePayload.
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error("[apply-model-updates] unexpected error:", e);
      process.exit(2);
    });
}
