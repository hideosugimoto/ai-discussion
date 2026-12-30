// The weekly health check is the only thing that notices when the unattended
// machinery has stopped. Its own failure modes must therefore be loud: an
// unknown answer is reported, never read as healthy.
import { describe, it, expect } from "vitest";
import {
  SCHEDULED,
  workflowProblems,
  runProblems,
  keepaliveProblem,
  classifySlackProbe,
  redactSecret,
  probeErrorLabel,
} from "../../scripts/health-policy.mjs";

const NOW = new Date("2027-01-04T00:40:00Z");
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

describe("workflowProblems", () => {
  it("is quiet when every workflow is active", () => {
    const all = [{ path: ".github/workflows/ci.yml", state: "active" }, ...SCHEDULED.map((s) => ({ path: s.path, state: "active" }))];
    expect(workflowProblems(all)).toEqual([]);
  });

  it("reports the 60-day inactivity disable, and marks it re-enableable", () => {
    const [p] = workflowProblems([{ path: ".github/workflows/key-canary.yml", state: "disabled_inactivity", id: 7 }]);
    expect(p.text).toMatch(/60日/);
    expect(p.reenable).toBe(7);
  });

  it("reports a manual disable without undoing it", () => {
    const [p] = workflowProblems([{ path: ".github/workflows/ci.yml", state: "disabled_manually", id: 1 }]);
    expect(p.text).toMatch(/手動/);
    expect(p.reenable).toBeUndefined();
  });

  it("reports a scheduled workflow that is missing altogether", () => {
    const listed = SCHEDULED.slice(1).map((s) => ({ path: s.path, state: "active" }));
    expect(workflowProblems(listed).map((p) => p.text).join()).toMatch(new RegExp(SCHEDULED[0].path.replace(/\./g, "\\.")));
  });
});

describe("runProblems", () => {
  const sweep = SCHEDULED.find((s) => s.path.endsWith("dependabot-sweep.yml"));

  it("is quiet for a recent successful run", () => {
    expect(runProblems(sweep, { created_at: hoursAgo(1), status: "completed", conclusion: "success" }, NOW)).toEqual([]);
  });

  it("reports a schedule that has stopped firing", () => {
    expect(runProblems(sweep, { created_at: hoursAgo(sweep.maxAgeHours + 1), status: "completed", conclusion: "success" }, NOW)[0]).toMatch(
      /時間/,
    );
  });

  it("reports a schedule that never ran", () => {
    expect(runProblems(sweep, null, NOW)[0]).toMatch(/一度も/);
  });

  it("reports a last run that failed", () => {
    expect(runProblems(sweep, { created_at: hoursAgo(1), status: "completed", conclusion: "failure" }, NOW)[0]).toMatch(/failure/);
  });

  it("does not count a run still in progress as a failure", () => {
    expect(runProblems(sweep, { created_at: hoursAgo(0.1), status: "in_progress", conclusion: null }, NOW)).toEqual([]);
  });
});

describe("keepaliveProblem", () => {
  it("is quiet when the last keepalive is recent", () => {
    expect(keepaliveProblem(hoursAgo(24 * 20), NOW)).toBeNull();
  });

  it("reports a keepalive older than the limit", () => {
    expect(keepaliveProblem(hoursAgo(24 * 41), NOW)).toMatch(/41日/);
  });

  it("reports a missing or unreadable stamp", () => {
    expect(keepaliveProblem(null, NOW)).not.toBeNull();
    expect(keepaliveProblem("garbage", NOW)).not.toBeNull();
  });
});

describe("redactSecret", () => {
  // The issue is public. The webhook URL is the secret.
  const url = "https://hooks.slack.com/services/T000/B000/XXXX";

  it("removes the secret wherever it appears", () => {
    expect(redactSecret(`Failed to parse URL from ${url} (x ${url})`, url)).toBe("Failed to parse URL from [REDACTED] (x [REDACTED])");
  });

  it("also removes the path and the final token, which are secret on their own", () => {
    expect(redactSecret("path /services/T000/B000/XXXX and token XXXX", url)).toBe("path [REDACTED] and token [REDACTED]");
  });

  it("leaves text alone when no secret is set", () => {
    expect(redactSecret("abc", "")).toBe("abc");
    expect(redactSecret("abc", undefined)).toBe("abc");
  });
});

describe("probeErrorLabel", () => {
  it("keeps only the error code, never the message", () => {
    const e = new TypeError("Failed to parse URL from https://hooks.slack.com/services/T/B/SECRET");
    expect(probeErrorLabel(e)).toBe("TypeError");
    const net = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    expect(probeErrorLabel(net)).toBe("ECONNRESET");
  });
});

describe("classifySlackProbe", () => {
  // The probe posts a payload with no text. A live webhook refuses it.
  it("reads no_text as alive", () => {
    expect(classifySlackProbe({ status: 400, body: "no_text" }).state).toBe("alive");
  });

  // Measured 2026-12-30: the live webhook answered `{}` with 400
  // invalid_payload, and a made-up hook answered 404 no_team for both `{}` and
  // a valid payload — Slack checks the hook before it reads the payload.
  it("reads invalid_payload as alive, as the live webhook answered", () => {
    expect(classifySlackProbe({ status: 400, body: "invalid_payload" }).state).toBe("alive");
  });

  it("reads no_team as dead, as a made-up hook answered", () => {
    expect(classifySlackProbe({ status: 404, body: "no_team" }).state).toBe("dead");
  });

  it.each([
    [{ status: 404, body: "no_service" }],
    [{ status: 403, body: "no_active_hooks" }],
    [{ status: 403, body: "invalid_token" }],
    [{ status: 410, body: "" }],
    [{ status: 404, body: "channel_is_archived" }],
  ])("reads %o as dead", (r) => {
    expect(classifySlackProbe(r).state).toBe("dead");
  });

  it("reads an unset secret as dead", () => {
    expect(classifySlackProbe({ unset: true }).state).toBe("dead");
  });

  it("never echoes the response body into a public issue beyond a short token", () => {
    expect(classifySlackProbe({ status: 500, body: "x".repeat(500) }).text.length).toBeLessThan(120);
  });

  it("does not echo an arbitrary body on the dead path either", () => {
    const d = classifySlackProbe({ status: 404, body: "Not found: /services/T000/B000/XXXX" });
    expect(d.state).toBe("dead");
    expect(d.text).not.toMatch(/services|XXXX/);
  });

  it("does not guess on anything else", () => {
    expect(classifySlackProbe({ status: 200, body: "ok" }).state).toBe("unknown");
    expect(classifySlackProbe({ status: 500, body: "x" }).state).toBe("unknown");
    expect(classifySlackProbe({ error: "ECONNRESET" }).state).toBe("unknown");
  });
});
