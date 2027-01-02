// 検索の無料枠は運営のAPIキーに1つだけ。全ユーザーの合計で数えることを、
// 本物のSQLite（node:sqlite）に対して確かめる。
import { describe, it, expect, vi, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { countMonthlySearches } from "../../functions/api/_lib_search_quota.js";
import { emptyUsage, usageCostMicro } from "../../functions/api/_lib_stream_usage.js";
import { SEARCH_PRICING } from "../models.config.js";

function d1(rows) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE llm_request_log (user_id TEXT, provider TEXT, search_requests INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')))");
  for (const [user, provider, n, at] of rows) {
    db.prepare("INSERT INTO llm_request_log VALUES (?, ?, ?, COALESCE(?, datetime('now')))").run(user, provider, n, at ?? null);
  }
  return { prepare: (sql) => ({ bind: (...args) => ({ first: async () => db.prepare(sql).get(...args) }) }) };
}

afterEach(() => vi.restoreAllMocks());

describe("countMonthlySearches", () => {
  const rows = [
    ["u1", "gemini-grounding", 2], ["u2", "gemini-grounding", 1], ["u3", "google", 4],
    ["u1", "google", 0], ["u1", "gemini-maps-grounding", 8], ["u1", "anthropic", 16],
    ["u1", "gemini-grounding", 32, "2020-01-31 23:59:59"],
  ];
  it("全ユーザーの今月分を、共有検索と Gemini 自身の検索の合計で数える", async () => {
    expect(await countMonthlySearches(d1(rows), "gemini-grounding")).toBe(7);
  });
  it("別の枠は混ぜない", async () => {
    expect(await countMonthlySearches(d1(rows), "gemini-maps-grounding")).toBe(8);
    expect(await countMonthlySearches(d1([]), "gemini-grounding")).toBe(0);
  });
  it("数えられないときも処理を止めない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await countMonthlySearches({ prepare: () => { throw new Error("D1 down"); } }, "gemini-grounding")).toBe(0);
  });
});

describe("Gemini 自身の検索の料金", () => {
  const free = SEARCH_PRICING["gemini-grounding"].freeTierPerMonth;
  const u = { ...emptyUsage(), searchCount: 1 };
  it("無料枠の中は0、使い切った後は課金する", () => {
    expect(usageCostMicro("gemini-3.8-flash", u, true, free - 1)).toBe(0);
    expect(usageCostMicro("gemini-3.8-flash", u, true, free)).toBe(14_000);
  });
  it("枠をまたぐときは、超えた分だけ課金する", () => {
    expect(usageCostMicro("gemini-3.8-flash", { ...u, searchCount: 3 }, true, free - 1)).toBe(28_000);
  });
});
