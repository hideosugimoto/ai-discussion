// Tests for pure helpers in functions/api/_lib_billing.js
import { describe, it, expect } from "vitest";
import {
  usdToMicro,
  basePlanLimitMicro,
} from "../../functions/api/_lib_billing.js";

describe("usdToMicro", () => {
  it("converts USD to integer microdollars", () => {
    expect(usdToMicro(1.96)).toBe(1_960_000);
    expect(usdToMicro(5.0)).toBe(5_000_000);
    expect(usdToMicro(0.01)).toBe(10_000);
    expect(usdToMicro(0)).toBe(0);
  });

  it("rounds to avoid floating point drift", () => {
    expect(Number.isInteger(usdToMicro(0.1 + 0.2))).toBe(true);
  });
});

describe("basePlanLimitMicro", () => {
  it("returns plus limit when plan is plus", () => {
    const env = { MONTHLY_COST_LIMIT_USD: "1.96", MONTHLY_COST_LIMIT_USD_PLUS: "5.00" };
    expect(basePlanLimitMicro(env, "plus")).toBe(5_000_000);
  });

  it("returns premium limit for premium plan", () => {
    const env = { MONTHLY_COST_LIMIT_USD: "1.96", MONTHLY_COST_LIMIT_USD_PLUS: "5.00" };
    expect(basePlanLimitMicro(env, "premium")).toBe(1_960_000);
  });

  it("falls back to premium limit for unknown plan strings", () => {
    const env = { MONTHLY_COST_LIMIT_USD: "1.96", MONTHLY_COST_LIMIT_USD_PLUS: "5.00" };
    expect(basePlanLimitMicro(env, "unknown")).toBe(1_960_000);
    expect(basePlanLimitMicro(env, undefined)).toBe(1_960_000);
  });

  it("uses default when env vars are missing", () => {
    expect(basePlanLimitMicro({}, "premium")).toBe(3_000_000);
    expect(basePlanLimitMicro({}, "plus")).toBe(6_500_000);
  });
});
