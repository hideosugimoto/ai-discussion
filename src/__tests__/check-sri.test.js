// Upgrading vite once removed every integrity attribute from the production
// build without failing anything (vite 5 -> 8, vite-plugin-subresource-integrity).
// Now that dependency bumps merge unattended, that has to fail CI instead.
import { describe, it, expect } from "vitest";
import { findMissingIntegrity } from "../../scripts/check-sri.mjs";

const ok = `
<link rel="icon" href="/favicon.svg" integrity="sha512-a">
<script type="module" src="/assets/index-1.js" crossorigin integrity="sha512-b"></script>
<link rel="modulepreload" href="/assets/vendor-1.js" integrity="sha512-c">
<link rel="stylesheet" href="/assets/index-1.css" integrity="sha512-d">
<script type="application/ld+json">{}</script>
<script>inline()</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
`;

describe("findMissingIntegrity", () => {
  it("passes a build where every local script and stylesheet is pinned", () => {
    expect(findMissingIntegrity(ok)).toEqual({ missing: [], pinned: 4 });
  });

  it("reports a local module script without integrity", () => {
    const html = ok.replace(' integrity="sha512-b"', "");
    expect(findMissingIntegrity(html).missing).toEqual(['<script type="module" src="/assets/index-1.js" crossorigin>']);
  });

  it("reports a stylesheet and a modulepreload without integrity", () => {
    const html = ok.replace(' integrity="sha512-c"', "").replace(' integrity="sha512-d"', "");
    expect(findMissingIntegrity(html).missing).toHaveLength(2);
  });

  it("reads rel in any attribute order", () => {
    const html = '<link href="/assets/a.css" rel="stylesheet">';
    expect(findMissingIntegrity(html).missing).toHaveLength(1);
  });

  it("leaves third-party URLs alone: their content is not ours to hash", () => {
    const html = '<script src="https://challenges.cloudflare.com/x.js"></script><link rel="stylesheet" href="https://fonts.googleapis.com/c">';
    expect(findMissingIntegrity(html)).toEqual({ missing: [], pinned: 0 });
  });

  it("does not treat a protocol-relative URL as local", () => {
    expect(findMissingIntegrity('<script src="//cdn.example/x.js"></script>').missing).toEqual([]);
  });
});
