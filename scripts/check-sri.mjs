#!/usr/bin/env node
// Fails the build when a local script or stylesheet in dist/index.html has no
// integrity attribute.
//
// Why: the vite 5 -> 8 upgrade made vite-plugin-subresource-integrity emit
// nothing, and every test still passed. Dependency bumps now merge without a
// human (.github/workflows/dependabot-sweep.yml), so the build itself has to
// say when SRI disappears.
//
// Scope: only same-origin URLs ("/..."). Third-party URLs (Turnstile, Google
// Fonts) change under us and are not ours to pin. dist/lp.html is not checked:
// it is a hand-written page outside the vite entry and has never had SRI.
//
// Usage: node scripts/check-sri.mjs [path/to/index.html]

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED_LINK_RELS = new Set(["stylesheet", "modulepreload", "icon"]);

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? (m[2] ?? m[3] ?? m[4]) : null;
}

const isLocal = (url) => typeof url === "string" && url.startsWith("/") && !url.startsWith("//");

export function findMissingIntegrity(html) {
  const missing = [];
  let pinned = 0;
  for (const tag of html.match(/<(script|link)\b[^>]*>/gi) ?? []) {
    const isScript = /^<script/i.test(tag);
    const url = isScript ? attr(tag, "src") : attr(tag, "href");
    if (!isLocal(url)) continue;
    if (!isScript) {
      const rels = (attr(tag, "rel") ?? "").toLowerCase().split(/\s+/);
      if (!rels.some((r) => PINNED_LINK_RELS.has(r))) continue;
    }
    if (attr(tag, "integrity")) pinned += 1;
    else missing.push(tag);
  }
  return { missing, pinned };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const file = process.argv[2] ?? "dist/index.html";
  let html;
  try {
    html = readFileSync(file, "utf8");
  } catch (e) {
    console.error(`[check-sri] cannot read ${file}: ${e.message}. Run the build first.`);
    process.exit(1);
  }
  const { missing, pinned } = findMissingIntegrity(html);
  if (missing.length > 0) {
    console.error(`[check-sri] ${missing.length} local asset(s) in ${file} have no integrity attribute:`);
    for (const tag of missing) console.error(`  ${tag}`);
    process.exit(1);
  }
  // Zero pinned means the plugin emitted nothing and the entry lost its
  // scripts too — still a broken build, not a pass.
  if (pinned === 0) {
    console.error(`[check-sri] no local script or stylesheet found in ${file}; the build looks wrong.`);
    process.exit(1);
  }
  console.log(`[check-sri] ${pinned} local asset(s) pinned with integrity`);
}
