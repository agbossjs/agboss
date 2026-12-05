/**
 * #1468 — the holdout step of the eval stage of `gate run`: where CI's attester key comes from and which keys are refused, how
 * the policy's budget and threshold and the suite's own are read, the order the suites run in and where the stage stops.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  holdoutStage,
  asksHoldoutRun,
  type HoldoutSuiteRun,
} from "../../src/eval/holdout-stage.js";
import { hasOpenSsh, released, SUITE } from "./holdout-released.js";

const pass = (passed: number) => async () => ({ passed, total: 3 });

const suiteRun = (over: Partial<HoldoutSuiteRun> = {}): HoldoutSuiteRun => ({
  suite: SUITE,
  holdoutReference:
    "holdout:sha256:ed8441165ec4f3b1c8ede6af99704aa2529a4a14070de69b9b24703756de7b96",
  holdoutBudget: undefined,
  holdoutMaxGap: undefined,
  visible: { passed: 10, total: 10 },
  holdoutJudgeHash: "j",
  evaluate: pass(3),
  ...over,
});

describe("which gate asks for the holdout", () => {
  it("is a release or a schedule with holdout: true, and no other gate whatever the policy says", () => {
    const on = (trigger: string) => ({ gates: { [trigger]: { eval: { holdout: true } } } });
    expect(asksHoldoutRun(on("release"), "release")).toBe(true);
    expect(asksHoldoutRun(on("schedule"), "schedule")).toBe(true);
    for (const trigger of ["pull-request", "protected"] as const)
      expect(asksHoldoutRun(on(trigger), trigger)).toBe(false);
    expect(asksHoldoutRun({ gates: { release: { eval: { holdout: false } } } }, "release")).toBe(
      false,
    );
    expect(asksHoldoutRun({ gates: { release: { eval: {} } } }, "release")).toBe(false);
    expect(asksHoldoutRun({ gates: { release: {} } }, "release")).toBe(false);
    expect(asksHoldoutRun({}, "release")).toBe(false);
    expect(asksHoldoutRun(on("release"), "schedule")).toBe(false);
  });
});

describe.skipIf(!hasOpenSsh)("the holdout step", () => {
  it("reports the gap and the verdict of each suite, in order, with nothing of the cases", async () => {
    const { dir, context } = await released();
    const outcome = await holdoutStage(context(), {
      root: dir,
      trigger: "release",
      policy: undefined,
      suites: [suiteRun()],
    });
    expect(outcome).toEqual({
      reports: [{ suite: SUITE, gap: 0, holdoutMaxGap: 0.1, verdict: "pass" }],
    });
  });

  it("takes CI's attester key from the environment when the command line names none", async () => {
    const { dir, context, ci } = await released();
    const byEnv = context(
      { "attest-key": undefined as unknown as string },
      { AGBOSS_ATTESTER_KEY_PATH: ci },
    );
    const outcome = await holdoutStage(byEnv, {
      root: dir,
      trigger: "release",
      policy: undefined,
      suites: [suiteRun()],
    });
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reports).toHaveLength(1);
  });

  it.each([
    ["no key is named", { "attest-key": "" }, {}],
    [
      "the option is empty and the environment names none",
      { "attest-key": "" },
      { AGBOSS_ATTESTER_KEY_PATH: "" },
    ],
  ])("refuses with no-attester when %s", async (_what, values, env) => {
    const { dir, context } = await released();
    const outcome = await holdoutStage(context(values, env), {
      root: dir,
      trigger: "release",
      policy: undefined,
      suites: [suiteRun()],
    });
    expect(outcome.failure).toMatchObject({
      kind: "eval-blocked",
      code: "eval.holdout-unavailable",
    });
    expect(outcome.failure?.message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (no-attester)",
    );
    expect(outcome.reports).toEqual([]);
  });

  it("refuses a key that is no attester of the registry, and a file that is no key", async () => {
    const { dir, context, bob } = await released();
    const custodian = await holdoutStage(context({ "attest-key": bob }), {
      root: dir,
      trigger: "release",
      policy: undefined,
      suites: [suiteRun()],
    });
    expect(custodian.failure?.message).toContain("no-attester");
    const keys = mkdtempSync(join(tmpdir(), "agboss-holdout-stage-"));
    writeFileSync(join(keys, "k"), "x");
    writeFileSync(join(keys, "k.pub"), "not a key");
    const none = await holdoutStage(context({ "attest-key": join(keys, "k") }), {
      root: dir,
      trigger: "release",
      policy: undefined,
      suites: [suiteRun()],
    });
    expect(none.failure?.message).toContain("no-attester");
  });

  it("refuses where the project has no registry, before any hidden case runs", async () => {
    const { context } = await released();
    let ran = false;
    const outcome = await holdoutStage(context(), {
      root: mkdtempSync(join(tmpdir(), "agboss-holdout-stage-empty-")),
      trigger: "release",
      policy: undefined,
      suites: [
        suiteRun({
          evaluate: async () => {
            ran = true;
            return { passed: 3, total: 3 };
          },
        }),
      ],
    });
    expect(outcome.failure?.message).toContain("state-invalid");
    expect(ran).toBe(false);
  });

  it("reads the threshold from the suite, then the policy, then 0.10", async () => {
    const { dir, context } = await released();
    const run = (
      policy: Parameters<typeof holdoutStage>[1]["policy"],
      over: Partial<HoldoutSuiteRun>,
    ) =>
      holdoutStage(context(), {
        root: dir,
        trigger: "release",
        policy,
        suites: [suiteRun({ evaluate: pass(2), ...over })],
      });
    // visible 10/10, hidden 2/3: a gap of 0.333
    expect((await run(undefined, {})).failure?.code).toBe("eval.holdout-gap");
    expect((await run({ eval: { holdoutMaxGap: 0.5 } }, {})).failure).toBeUndefined();
    expect(
      (await run({ eval: { holdoutMaxGap: 0.5 } }, { holdoutMaxGap: 0.2 })).failure?.code,
    ).toBe("eval.holdout-gap");
    expect(
      (await run({ eval: { holdoutMaxGap: 0.1 } }, { holdoutMaxGap: 0.5 })).failure,
    ).toBeUndefined();
    expect((await run({ eval: {} }, {})).failure?.code).toBe("eval.holdout-gap");
  });

  it("reads the budget from the suite, then the policy, then ten", async () => {
    const { dir, context } = await released();
    const run = (
      policy: Parameters<typeof holdoutStage>[1]["policy"],
      over: Partial<HoldoutSuiteRun>,
    ) =>
      holdoutStage(context(), { root: dir, trigger: "release", policy, suites: [suiteRun(over)] });
    const spent = "budget-exhausted";
    expect((await run({ eval: { holdoutBudget: 1 } }, {})).failure).toBeUndefined();
    expect((await run({ eval: { holdoutBudget: 1 } }, {})).failure?.message).toContain(spent);
    // the suite's own budget over the policy's: two more
    expect(
      (await run({ eval: { holdoutBudget: 1 } }, { holdoutBudget: 3 })).failure,
    ).toBeUndefined();
    expect(
      (await run({ eval: { holdoutBudget: 1 } }, { holdoutBudget: 3 })).failure,
    ).toBeUndefined();
    expect(
      (await run({ eval: { holdoutBudget: 1 } }, { holdoutBudget: 3 })).failure?.message,
    ).toContain(spent);
    // no policy, no budget of the suite: the default of ten, of which four are spent
    expect((await run(undefined, {})).failure).toBeUndefined();
  });

  it("stops at the first suite that fails, with the reports so far, and runs no suite after it", async () => {
    const { dir, context } = await released();
    let later = false;
    const outcome = await holdoutStage(context(), {
      root: dir,
      trigger: "release",
      policy: undefined,
      suites: [
        suiteRun({ evaluate: pass(0) }),
        suiteRun({
          suite: "other-eval-suite",
          evaluate: async () => {
            later = true;
            return { passed: 3, total: 3 };
          },
        }),
      ],
    });
    expect(outcome.failure).toMatchObject({ kind: "quality", code: "eval.holdout-gap" });
    expect(outcome.failure?.advice.details).toEqual({ suite: SUITE, gap: 1, holdoutMaxGap: 0.1 });
    expect(outcome.reports).toEqual([
      { suite: SUITE, gap: 1, holdoutMaxGap: 0.1, verdict: "fail" },
    ]);
    expect(later).toBe(false);
  });

  it("refuses on a laptop before the registry, the key or the store is read", async () => {
    const { dir, context } = await released();
    const outcome = await holdoutStage(
      context({ "attest-key": "/nowhere", "holdout-store": "/nowhere" }, { CI: "" }),
      {
        root: dir,
        trigger: "release",
        policy: undefined,
        suites: [suiteRun()],
      },
    );
    expect(outcome.failure?.message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (not-protected)",
    );
  });

  it("throws what is not a refusal of the holdout: a key file that is not there is a usage error, not a verdict", async () => {
    const { dir, context } = await released();
    await expect(
      holdoutStage(context({ "attest-key": "/nowhere/key" }), {
        root: dir,
        trigger: "release",
        policy: undefined,
        suites: [suiteRun()],
      }),
    ).rejects.toMatchObject({ kind: "usage", code: "usage.option-value" });
  });
});
