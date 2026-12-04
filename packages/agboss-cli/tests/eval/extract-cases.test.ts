import { describe, expect, it } from "vitest";
import { notDataAt } from "../../src/eval/extract-cases-cli.js";

/** #888: which cases `eval extract-cases` can write as a line of data. */
describe("notDataAt: where in a case the first thing that is not data is", () => {
  it("plain values are data, undefined keys are left out", () => {
    expect(
      notDataAt({
        name: "a",
        turns: [{ input: { text: "x", n: 1.5, ok: true, none: null, skipped: undefined } }],
      }),
    ).toBeUndefined();
  });

  it("a class, a function, a Date, a non-finite number, a class instance are not, and are placed", () => {
    class Tool {
      readonly marker = "tool";
    }
    expect(notDataAt({ name: "a", tools: { required: [Tool] } })).toBe("tools.required[0]");
    expect(notDataAt({ name: "a", beforeAttempt: () => undefined })).toBe("beforeAttempt");
    expect(notDataAt({ name: "a", at: new Date(0) })).toBe("at");
    expect(notDataAt({ name: "a", n: Number.NaN })).toBe("n");
    expect(notDataAt({ turns: [{ input: new Tool() }] })).toBe("turns[0].input");
    expect(notDataAt(Symbol("x"))).toBe("(case)");
  });
});
