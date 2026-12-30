// The sweep merges to main, and main is production (Cloudflare Pages deploys
// every push). So every path that is not plainly safe must end in "hold" (a
// human is told) or "wait" (try again next hour) — never in "merge".
import { describe, it, expect } from "vitest";
import {
  parseBumpTitle,
  classifyBump,
  summarizeChecks,
  decide,
  holdMarker,
  alreadyNotified,
  alertsWithoutPr,
  stalePrs,
} from "../../scripts/dependabot-policy.mjs";

const NOW = new Date("2026-12-30T12:00:00Z");
const OLD_RELEASE = "2026-12-20T00:00:00Z";

const passed = [
  { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
  { __typename: "CheckRun", name: "Cloudflare Pages", status: "COMPLETED", conclusion: "SUCCESS" },
];

function pr(overrides = {}) {
  return {
    number: 48,
    title: "chore(deps): bump mammoth from 1.12.0 to 1.12.3",
    headRefName: "dependabot/npm_and_yarn/mammoth-1.12.3",
    headRefOid: "abc123",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: passed,
    comments: [],
    ...overrides,
  };
}

const ctx = (o = {}) => ({ releasedAt: OLD_RELEASE, now: NOW, minAgeHours: 24, ...o });

describe("parseBumpTitle", () => {
  it("reads a production bump", () => {
    expect(parseBumpTitle("chore(deps): bump mammoth from 1.12.0 to 1.12.3")).toEqual({
      name: "mammoth",
      from: "1.12.0",
      to: "1.12.3",
    });
  });

  it("reads a dev bump with a scoped name and a directory suffix", () => {
    expect(parseBumpTitle("chore(deps-dev): bump @scope/pkg from 2.0.1 to 2.1.0 in /sub")).toEqual({
      name: "@scope/pkg",
      from: "2.0.1",
      to: "2.1.0",
    });
  });

  it("reads the capitalised title used without a commit prefix", () => {
    expect(parseBumpTitle("Bump vite from 7.3.8 to 7.3.9")).toEqual({
      name: "vite",
      from: "7.3.8",
      to: "7.3.9",
    });
  });

  it("returns null for a grouped update, which names no single version", () => {
    expect(parseBumpTitle("chore(deps): bump the npm_and_yarn group across 1 directory with 2 updates")).toBeNull();
  });
});

describe("classifyBump", () => {
  it.each([
    ["1.12.0", "1.12.3", "patch"],
    ["1.12.0", "1.13.0", "minor"],
    ["1.12.0", "2.0.0", "major"],
    // Below 1.0 a minor bump is allowed to break, by semver's own rule.
    ["0.4.1", "0.5.0", "major"],
    ["0.4.1", "0.4.2", "patch"],
    // Below 0.1 every bump may break.
    ["0.0.3", "0.0.4", "major"],
  ])("%s -> %s is %s", (from, to, kind) => {
    expect(classifyBump(from, to).kind).toBe(kind);
  });

  it.each([
    ["1.0.0", "1.0.1-beta.1"],
    ["1.0.1", "1.0.0"],
    ["1.0.0", "1.0.0"],
    ["1.0", "1.0.1"],
    ["v1.0.0", "v1.0.1"],
  ])("refuses %s -> %s", (from, to) => {
    expect(classifyBump(from, to).kind).toBe("unsupported");
  });
});

describe("summarizeChecks", () => {
  it("is success only when test passed and nothing failed", () => {
    expect(summarizeChecks(passed)).toBe("success");
  });

  it("is pending before any check has reported", () => {
    expect(summarizeChecks([])).toBe("pending");
    expect(summarizeChecks(undefined)).toBe("pending");
  });

  it("is pending while the test job has not reported, even if others passed", () => {
    expect(summarizeChecks([passed[1]])).toBe("pending");
  });

  it("is pending while any check is still running", () => {
    expect(summarizeChecks([...passed, { __typename: "CheckRun", name: "x", status: "IN_PROGRESS", conclusion: null }])).toBe(
      "pending",
    );
  });

  it("is failure when any check failed, even one other than test", () => {
    expect(
      summarizeChecks([passed[0], { __typename: "CheckRun", name: "Cloudflare Pages", status: "COMPLETED", conclusion: "FAILURE" }]),
    ).toBe("failure");
  });

  it("reads commit statuses as well as check runs", () => {
    expect(summarizeChecks([...passed, { __typename: "StatusContext", context: "legacy", state: "FAILURE" }])).toBe("failure");
    expect(summarizeChecks([...passed, { __typename: "StatusContext", context: "legacy", state: "PENDING" }])).toBe("pending");
  });

  it("accepts neutral and skipped conclusions", () => {
    expect(summarizeChecks([...passed, { __typename: "CheckRun", name: "n", status: "COMPLETED", conclusion: "SKIPPED" }])).toBe(
      "success",
    );
  });
});

describe("decide", () => {
  it("merges a patch whose checks passed and whose release has aged", () => {
    expect(decide(pr(), ctx()).action).toBe("merge");
  });

  it("merges a minor bump at 1.x or above", () => {
    expect(decide(pr({ title: "chore(deps): bump mammoth from 1.12.0 to 1.13.0" }), ctx()).action).toBe("merge");
  });

  it("holds a major bump", () => {
    const d = decide(pr({ title: "chore(deps-dev): bump vite from 7.3.8 to 8.0.0" }), ctx());
    expect(d.action).toBe("hold");
    expect(d.reason).toMatch(/メジャー/);
  });

  it("holds a title it cannot read", () => {
    expect(decide(pr({ title: "chore(deps): bump the npm group with 3 updates" }), ctx()).action).toBe("hold");
  });

  it("holds an ecosystem other than npm", () => {
    expect(decide(pr({ headRefName: "dependabot/github_actions/actions/checkout-7.1.0" }), ctx()).action).toBe("hold");
  });

  it("waits while checks run", () => {
    expect(decide(pr({ statusCheckRollup: [] }), ctx()).action).toBe("wait");
  });

  it("holds failed checks and points at the lock-file fix", () => {
    const d = decide(
      pr({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }] }),
      ctx(),
    );
    expect(d.action).toBe("hold");
    expect(d.reason).toMatch(/package-lock-only/);
  });

  it("holds a conflict with main", () => {
    expect(decide(pr({ mergeStateStatus: "DIRTY" }), ctx()).action).toBe("hold");
  });

  it("waits while GitHub has not computed mergeability", () => {
    expect(decide(pr({ mergeStateStatus: "UNKNOWN" }), ctx()).action).toBe("wait");
  });

  it("waits until the release is old enough", () => {
    const d = decide(pr(), ctx({ releasedAt: "2026-12-30T00:00:00Z" }));
    expect(d.action).toBe("wait");
    expect(d.reason).toMatch(/24/);
  });

  it("holds when the release time is unknown rather than guessing it is old", () => {
    expect(decide(pr(), ctx({ releasedAt: null })).action).toBe("hold");
    expect(decide(pr(), ctx({ releasedAt: "not a date" })).action).toBe("hold");
  });

  it("checks version kind before checks, so a major bump never waits silently", () => {
    const d = decide(pr({ title: "chore(deps): bump x from 1.0.0 to 2.0.0", statusCheckRollup: [] }), ctx());
    expect(d.action).toBe("hold");
  });
});

describe("hold notifications", () => {
  it("notifies once per head commit and reason", () => {
    const marker = holdMarker("abc123", "major");
    const notified = pr({ comments: [{ body: `理由…\n${marker}` }] });
    expect(alreadyNotified(notified, "abc123", "major")).toBe(true);
    expect(alreadyNotified(notified, "def456", "major")).toBe(false);
    expect(alreadyNotified(notified, "abc123", "checks-failed")).toBe(false);
  });

  it("is an HTML comment, so it does not show on the PR", () => {
    expect(holdMarker("abc", "x")).toMatch(/^<!-- .* -->$/);
  });
});

describe("stalePrs", () => {
  // #48 waited nine days because a PR, once opened, never asked again.
  it("lists PRs open longer than the grace period", () => {
    const prs = [pr({ number: 1, createdAt: "2026-12-21T00:00:00Z" }), pr({ number: 2, createdAt: "2026-12-30T06:00:00Z" })];
    expect(stalePrs(prs, NOW, 24).map((p) => p.number)).toEqual([1]);
  });
});

describe("alertsWithoutPr", () => {
  const alert = (name, created, number = 1) => ({
    number,
    created_at: created,
    html_url: `https://example.test/a/${number}`,
    security_advisory: { severity: "high", summary: "s" },
    dependency: { package: { name } },
  });

  it("lists alerts older than the grace period that no open PR fixes", () => {
    const prs = [pr()];
    const alerts = [alert("mammoth", "2026-12-01T00:00:00Z", 1), alert("lodash", "2026-12-01T00:00:00Z", 2)];
    expect(alertsWithoutPr(alerts, prs, NOW, 24).map((a) => a.number)).toEqual([2]);
  });

  it("gives Dependabot a day to open its PR before nagging", () => {
    expect(alertsWithoutPr([alert("lodash", "2026-12-30T00:00:00Z")], [], NOW, 24)).toEqual([]);
  });
});
