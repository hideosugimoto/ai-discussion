// Guards the reason the OG image route is not affected by GHSA-wx4j-mvgx-mqwp
// (CVE-2026-94545, "Satori-generated SVG has improper escaping").
//
// workers-og@0.0.27 — the latest release, published 2025-06-12 — bundles satori
// 0.15.2 inside its own dist/index.js (its only external imports are the two
// .wasm files). The fix landed in satori 0.33.5, so an npm `overrides` entry
// would change node_modules/satori and silence the alert WITHOUT changing the
// code that actually runs. There is no workers-og release that carries the fix.
//
// The reason the route is safe today is that none of the sinks the upstream fix
// escapes (vercel/satori 26a52af: SVG attribute values built by buildXMLString,
// inline <svg> nodes, <image href>, and <text> content when embedFont is false)
// receive attacker-controlled input:
//
//   1. the only user-controlled value is card.topic, and it is rendered as
//      element TEXT, never inside an attribute
//   2. the card template contains no inline <svg>/<image> node
//   3. [id].js leaves embedFont at the workers-og default (true), so text is
//      emitted as glyph paths rather than as <text> content, and asks for PNG
//      so the SVG is never served to a browser
//
// These tests fail if any of those three stops being true, which is exactly
// when the vulnerability would become reachable.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deriveCard, buildHtml } from "../../functions/og/_card.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTE = resolve(HERE, "../../functions/og/[id].js");

// Plain letters so escapeHtmlAttr passes it through unchanged and we can tell
// exactly where in the markup the topic lands.
const SENTINEL = "SENTINELTOPICVALUE";

describe("OG card keeps user input out of satori's SVG attribute sinks", () => {
  it("never puts the topic inside an attribute value", () => {
    const html = buildHtml(deriveCard(SENTINEL, "{}"));
    const attrs = [...html.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)];
    expect(attrs.length).toBeGreaterThan(0);
    for (const [, name, value] of attrs) {
      expect(value, `topic leaked into the ${name} attribute`).not.toContain(SENTINEL);
    }
  });

  it("renders the topic as element text (so the check above is not vacuous)", () => {
    const html = buildHtml(deriveCard(SENTINEL, "{}"));
    expect(html).toContain(`>${SENTINEL}</div>`);
  });

  it("uses no inline svg/image node in the card template", () => {
    const html = buildHtml(deriveCard("T", "{}"));
    expect(html).not.toMatch(/<svg|<image|href=/i);
  });
});

describe("OG route keeps satori's text sink out of reach", () => {
  it("does not disable embedFont", () => {
    // embedFont: false makes satori emit <text> content, which is the sink the
    // upstream fix escapes. The workers-og default is true.
    expect(readFileSync(ROUTE, "utf8")).not.toMatch(/embedFont/);
  });

  it("asks workers-og for PNG, so the generated SVG is never served", () => {
    expect(readFileSync(ROUTE, "utf8")).toMatch(/format:\s*"png"/);
  });
});
