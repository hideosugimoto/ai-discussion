// chat/stream.js reserves the estimated cost before calling upstream, so
// concurrent requests cannot race past the monthly cap. Until 2026-12-06 that
// reservation was only ever rewritten on success: a 402 from a depleted
// provider balance, a missing key, or a mid-stream error left the full
// estimate charged for a request that returned nothing.
//
// These tests pin the three things that can go wrong with undoing it: the
// wrong settlement decision, a refund that drives a shared total negative, and
// a refund that orders its writes so the second one cannot find its row.
import { describe, it, expect, vi } from "vitest";
import {
  refundPlan,
  refundPreDebit,
  settlementFor,
  todayUtc,
} from "../../functions/api/_lib_predebit.js";

describe("settlementFor", () => {
  it("reconciles whenever usage was reported", () => {
    expect(settlementFor({ inputTokens: 10, outputTokens: 0, forwardedBytes: 0 })).toBe("reconcile");
    expect(settlementFor({ inputTokens: 0, outputTokens: 7, forwardedBytes: 0 })).toBe("reconcile");
    expect(settlementFor({ inputTokens: 10, outputTokens: 7, forwardedBytes: 900 })).toBe("reconcile");
  });

  it("refunds when nothing was delivered and nothing was measured", () => {
    // The 402 shape: upstream refused, so no bytes and no usage.
    expect(settlementFor({ inputTokens: 0, outputTokens: 0, forwardedBytes: 0 })).toBe("refund");
  });

  it("keeps the estimate when bytes reached the client but no usage was parsed", () => {
    // Refunding here would make the proxy eat a cost it really incurred.
    // Keeping it over-charges at most one request, and input/output tokens
    // stay 0 on the row, so the anomaly is visible.
    expect(settlementFor({ inputTokens: 0, outputTokens: 0, forwardedBytes: 1 })).toBe("keep");
  });
});

describe("settlementFor when the client left mid-answer", () => {
  it("keeps the estimate until an output count is known", () => {
    expect(settlementFor({ inputTokens: 900, outputTokens: 0, forwardedBytes: 500, clientGone: true })).toBe("keep");
    expect(settlementFor({ inputTokens: 900, outputTokens: 40, forwardedBytes: 500, clientGone: true })).toBe("reconcile");
  });
});

describe("refundPlan", () => {
  const plan = refundPlan({ rowId: 42, userId: "u1", estimatedMicro: 6000, today: "2026-12-06" });

  it("adjusts usage_daily before deleting the usage_monthly row", () => {
    // reconcileUsage reaches usage_daily through a subquery on usage_monthly.
    // Deleting first would leave the daily total charged forever.
    expect(plan[0].sql).toMatch(/UPDATE usage_daily/);
    expect(plan[1].sql).toMatch(/DELETE FROM usage_monthly/);
  });

  it("identifies the daily row by user and date, not by a subquery", () => {
    expect(plan[0].sql).toMatch(/WHERE user_id = \? AND date = \?/);
    expect(plan[0].sql).not.toMatch(/SELECT/);
    expect(plan[0].binds).toEqual([6000, "u1", "2026-12-06"]);
  });

  it("clamps both daily columns at zero", () => {
    // The daily row is shared by every request that day: a double refund must
    // not hand back budget the user did spend.
    expect(plan[0].sql).toMatch(/total_cost_micro = max\(0, total_cost_micro - \?\)/);
    expect(plan[0].sql).toMatch(/request_count = max\(0, request_count - 1\)/);
  });

  it("deletes exactly the pre-debit row", () => {
    expect(plan[1].binds).toEqual([42]);
  });
});

describe("todayUtc", () => {
  it("matches the YYYY-MM-DD form preDebitUsage writes", () => {
    expect(todayUtc(Date.parse("2026-12-06T23:30:00Z"))).toBe("2026-12-06");
  });
});

// Minimal D1 double: records what was prepared and bound.
function fakeDb({ failOn } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      const stmt = {
        sql,
        binds: null,
        bind(...binds) {
          stmt.binds = binds;
          calls.push({ sql, binds });
          return stmt;
        },
      };
      return stmt;
    },
    async batch(stmts) {
      if (failOn === "batch") throw new Error("D1 unavailable");
      return stmts.map(() => ({ success: true }));
    },
  };
}

describe("refundPreDebit", () => {
  it("issues both writes in one batch", async () => {
    const db = fakeDb();
    const ok = await refundPreDebit(db, {
      rowId: 42,
      userId: "u1",
      estimatedMicro: 6000,
      now: Date.parse("2026-12-06T10:00:00Z"),
    });
    expect(ok).toBe(true);
    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toMatch(/UPDATE usage_daily/);
    expect(db.calls[0].binds).toEqual([6000, "u1", "2026-12-06"]);
    expect(db.calls[1].sql).toMatch(/DELETE FROM usage_monthly/);
    expect(db.calls[1].binds).toEqual([42]);
  });

  it.each([
    ["no row id (the pre-debit never landed)", { rowId: undefined, userId: "u1", estimatedMicro: 6000 }],
    ["no user id", { rowId: 42, userId: null, estimatedMicro: 6000 }],
    ["a zero estimate", { rowId: 42, userId: "u1", estimatedMicro: 0 }],
    ["a non-numeric estimate", { rowId: 42, userId: "u1", estimatedMicro: Number.NaN }],
  ])("writes nothing for %s", async (_label, args) => {
    const db = fakeDb();
    expect(await refundPreDebit(db, args)).toBe(false);
    expect(db.calls).toHaveLength(0);
  });

  it("writes nothing when there is no database", async () => {
    expect(await refundPreDebit(null, { rowId: 42, userId: "u1", estimatedMicro: 6000 })).toBe(false);
  });

  it("swallows a database failure instead of replacing the caller's error", async () => {
    // Every caller is already returning an error response to the user. A
    // throw here would turn a 402-induced 502 into an unhandled rejection.
    const db = fakeDb({ failOn: "batch" });
    await expect(
      refundPreDebit(db, { rowId: 42, userId: "u1", estimatedMicro: 6000 }),
    ).resolves.toBe(false);
  });

  it("defaults to the current clock when `now` is omitted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2027-01-02T03:04:05Z"));
    try {
      const db = fakeDb();
      await refundPreDebit(db, { rowId: 1, userId: "u1", estimatedMicro: 10 });
      expect(db.calls[0].binds[2]).toBe("2027-01-02");
    } finally {
      vi.useRealTimers();
    }
  });
});
