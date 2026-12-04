import { describe, expect, it } from "vitest";
import { amountOf, dollarsOf } from "../../src/mesh/mesh-durations.js";

/**
 * #1390: an amount on the wire is never negative. A negative remaining budget — a remote call that starts already overspent —
 * is `"0"`, not `"-0.5"`: the callee reads `"-0.5"` as no amount at all (`dollarsOf` refuses it) and so as no budget.
 */
describe("#1390: the amount of a mesh call's budget", () => {
  it("an overspent budget is zero, and the callee reads a zero budget, not no budget", () => {
    expect(amountOf(-0.5)).toBe("0");
    expect(dollarsOf(amountOf(-0.5))).toBe(0);
    expect(dollarsOf("-0.5")).toBeUndefined();
  });

  it("a budget is to the millionth of a dollar", () => {
    expect(amountOf(0.42)).toBe("0.42");
    expect(amountOf(0.1234564)).toBe("0.123456");
    expect(amountOf(0.1234566)).toBe("0.123457");
  });
});
