/**
 * #1468 — the seam the eval stage of `gate run` asks the holdout through: `admit` before any model is called, `run` after the
 * visible suites passed, on a project whose suite pins a hidden set. Real `ssh-keygen` keys made for the test.
 */
import type { EvalRunReport } from "@agboss/core/eval";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { holdoutSeamOf, passRateOf, type HoldoutSeamAsk } from "../../src/eval/holdout-seam.js";
import { hasOpenSsh, released, SUITE } from "./holdout-released.js";

describe("the pass rate the gate counts", () => {
  it("is the cases that passed every run over the cases that ran", () => {
    expect(passRateOf({ cases: 5, passHatK: 3 })).toEqual({ passed: 3, total: 5 });
  });
});

const visible = (passHatK: number, cases = 10) =>
  asFixture<readonly EvalRunReport[]>([
    { suite: SUITE, summary: { cases, passHatK }, judges: [{ provider: "p", model: "m" }] },
  ]);
const ask = (over: Partial<HoldoutSeamAsk> = {}): HoldoutSeamAsk => ({
  trigger: "release",
  isRun: true,
  ...over,
});

describe.skipIf(!hasOpenSsh)("the eval stage's holdout seam", () => {
  it("admits a protected release with a store that verifies", async () => {
    const { context } = await released();
    expect(await holdoutSeamOf().admit(context(), ask())).toBeUndefined();
  });

  it.each([
    ["a laptop", { CI: "" }, "not-protected"],
    ["a pull request", { GITHUB_EVENT_NAME: "pull_request" }, "not-protected"],
    ["an unprotected ref", { GITHUB_REF_PROTECTED: "false" }, "not-protected"],
  ])("refuses %s before a model is called", async (_what, over, reason) => {
    const { context } = await released();
    const refused = await holdoutSeamOf().admit(context({}, over), ask());
    expect(refused).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
    expect(refused?.message).toContain(reason);
  });

  it("refuses with no store and with a chain no pin holds", async () => {
    const { context, store } = await released();
    const bare = context({ "holdout-store": "" });
    expect((await holdoutSeamOf().admit(bare, ask()))?.message).toContain("no-store");
    expect(store).toBeTruthy();
    const unpinned = context({}, { AGBOSS_HOLDOUT_CHECKPOINT: "" });
    expect((await holdoutSeamOf().admit(unpinned, ask()))?.message).toContain("state-invalid");
  });

  it("asks a protected gate for a recent hidden pass, and a hidden run gives it one", async () => {
    const { context } = await released();
    const protectedAsk = ask({ trigger: "protected", isRun: false, maxAgeMs: 24 * 3600_000 });
    // no hidden run yet: stale
    const stale = await holdoutSeamOf().admit(context(), protectedAsk);
    expect(stale).toMatchObject({ code: "eval.holdout-unavailable" });
    expect(stale?.message).toContain("stale");
    // a release runs the hidden cases (every one passes: no gap)
    const seam = holdoutSeamOf(async (_context, _suite, cases) => ({
      passed: cases.length,
      total: cases.length,
    }));
    expect(await seam.run(context(), ask(), visible(10))).toBeUndefined();
    expect(await holdoutSeamOf().admit(context(), protectedAsk)).toBeUndefined();
    // a protected gate that asks for no age asks nothing of the runs
    expect(
      await holdoutSeamOf().admit(context(), ask({ trigger: "protected", isRun: false })),
    ).toBeUndefined();
  });

  it("stops the stage with eval.holdout-gap when the visible set passes more than the hidden one, and shows only the gap", async () => {
    const { context } = await released();
    const seam = holdoutSeamOf(async () => ({ passed: 1, total: 3 }));
    const failure = await seam.run(context(), ask(), visible(10));
    expect(failure).toMatchObject({ kind: "quality", code: "eval.holdout-gap" });
    expect(failure?.message).not.toContain("hidden-");
    expect(failure?.message).not.toContain("CANARY");
  });

  it("refuses to run with no hidden runner wired, and with no visible report of a pinned suite: fail closed", async () => {
    const { context } = await released();
    const bare = await holdoutSeamOf().run(context(), ask(), visible(10));
    expect(bare).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
    const seam = holdoutSeamOf(async (_c, _s, cases) => ({
      passed: cases.length,
      total: cases.length,
    }));
    const missing = await seam.run(context(), ask(), []);
    expect(missing).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
  });

  it("does not run the hidden cases for a gate that asks only for their age", async () => {
    const { context } = await released();
    let ran = false;
    const seam = holdoutSeamOf(async () => {
      ran = true;
      return { passed: 3, total: 3 };
    });
    expect(
      await seam.run(
        context(),
        ask({ trigger: "protected", isRun: false, maxAgeMs: 1 }),
        visible(10),
      ),
    ).toBeUndefined();
    expect(ran).toBe(false);
  });

  it("is stale for a protected gate once a newer hidden run failed, even with an older pass", async () => {
    const { context } = await released();
    const protectedAsk = ask({ trigger: "protected", isRun: false, maxAgeMs: 24 * 3600_000 });
    const pass = holdoutSeamOf(async (_c, _s, cases) => ({
      passed: cases.length,
      total: cases.length,
    }));
    expect(await pass.run(context(), ask(), visible(10))).toBeUndefined();
    expect(await holdoutSeamOf().admit(context(), protectedAsk)).toBeUndefined();
    const fail = holdoutSeamOf(async () => ({ passed: 0, total: 3 }));
    expect(await fail.run(context(), ask(), visible(10))).toMatchObject({
      code: "eval.holdout-gap",
    });
    const stale = await holdoutSeamOf().admit(context(), protectedAsk);
    expect(stale?.message).toContain("stale");
  });
});
