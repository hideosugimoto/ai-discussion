// The Slack notifier is the only channel that does not depend on the owner
// reading GitHub mail, so the two ways it could quietly do nothing — an absent
// webhook and a rejected POST — must not look like success, and must not fail
// the run either.
import { describe, it, expect, vi } from "vitest";
import { buildPayload, notify } from "../../scripts/notify-slack.mjs";

const ok = () => ({ ok: true, status: 200, text: async () => "ok" });

describe("slack payload", () => {
  it("bolds the title and keeps each line", () => {
    expect(buildPayload("判断待ち", ["best.chatgpt を変更", "https://example.test/pr/1"])).toEqual({
      text: "*判断待ち*\nbest.chatgpt を変更\nhttps://example.test/pr/1",
    });
  });

  it("escapes the three characters mrkdwn reserves", () => {
    // An unescaped "<" eats the rest of the line in Slack.
    expect(buildPayload("a<b>c&d", ["x<y"]).text).toBe("*a&lt;b&gt;c&amp;d*\nx&lt;y");
  });

  it("drops empty lines so a missing value is not a blank row", () => {
    expect(buildPayload("t", ["a", "", undefined, null, "b"]).text).toBe("*t*\na\nb");
  });
});

describe("delivery", () => {
  it("does nothing and reports it when the webhook secret is absent", async () => {
    const fetchImpl = vi.fn();
    const r = await notify("", "t", ["l"], fetchImpl);
    expect(r).toEqual({ sent: false, reason: "no-webhook" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts JSON to the webhook", async () => {
    const fetchImpl = vi.fn(ok);
    const r = await notify("https://hooks.example.test/abc", "t", ["l"], fetchImpl);
    expect(r).toEqual({ sent: true });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://hooks.example.test/abc");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ text: "*t*\nl" });
  });

  it("reports a rejected POST instead of claiming it was sent", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 403, text: async () => "invalid_token" }));
    const r = await notify("https://hooks.example.test/abc", "t", ["l"], fetchImpl);
    expect(r).toEqual({ sent: false, reason: "http-403" });
  });

  it("survives a network error rather than throwing into the workflow", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    });
    const r = await notify("https://hooks.example.test/abc", "t", ["l"], fetchImpl);
    expect(r).toEqual({ sent: false, reason: "network" });
  });
});
