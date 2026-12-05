/**
 * #1468 — the seam the eval stage of `gate run` asks the holdout through: `admit` before any model is called, `run` after the
 * visible suites passed, on a project whose suite pins a hidden set. Real `ssh-keygen` keys made for the test.
 */
import type { EvalRunReport } from "@agboss/core/eval";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { HIDDEN_CASES } from "../fixtures/cli/holdout/holdout-set.js";
import { holdoutSeamOf, passRateOf, type HoldoutSeamAsk } from "../../src/eval/holdout-seam.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { BUDGET_APPLICATION, PAIR_APPLICATION } from "./holdout-world.js";
import { hasOpenSsh, released, SUITE } from "./holdout-released.js";
import { agboss } from "./agboss.js";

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
    const { context, store } = await released();
    const refusal = "[eval.holdout-unavailable] the holdout is not available here (run-failed)";
    const records = () => readdirSync(join(store, "chain")).length;
    const before = records();
    const bare = await holdoutSeamOf().run(context(), ask(), visible(10));
    // refused before a query is opened: nothing is signed
    expect(records()).toBe(before);
    expect(bare).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
    expect(bare?.message).toBe(refusal);
    const seam = holdoutSeamOf(async (_c, _s, cases) => ({
      passed: cases.length,
      total: cases.length,
    }));
    const missing = await seam.run(context(), ask(), []);
    expect(missing).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
    expect(missing?.message).toBe(refusal);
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

describe.skipIf(!hasOpenSsh)("the seam reads the limits a suite pins", () => {
  const BUDGETED = "budgeted-eval-suite";
  const reports = (passHatK: number, judges?: { provider: string; model: string }[]) =>
    asFixture<readonly EvalRunReport[]>([
      {
        suite: BUDGETED,
        summary: { cases: 10, passHatK },
        ...(judges === undefined ? {} : { judges }),
      },
    ]);
  const hidden = (passed: number) => async () => ({ passed, total: 3 });

  /** The world of a release, with the set the budgeted suite pins published under its name. */
  async function budgeted() {
    const w = await released();
    const cases = join(w.dir, "budgeted-cases.jsonl");
    writeFileSync(cases, `${HIDDEN_CASES.map((one) => JSON.stringify(one)).join("\n")}\n`);
    const call = await agboss(
      [
        "holdout",
        "rotate",
        "--suite",
        BUDGETED,
        "--cases",
        cases,
        "--key",
        w.bob,
        "--holdout-store",
        w.store,
        "--json",
      ],
      w.dir,
      {},
      true,
    );
    expect(call.code, call.stderr).toBe(0);
    return { ...w, context: () => w.context({ application: BUDGET_APPLICATION }) };
  }

  it("takes the suite's budget of three: the fourth run of a month is refused", async () => {
    const w = await budgeted();
    const seam = holdoutSeamOf(hidden(3));
    for (let run = 0; run < 3; run += 1)
      expect(await seam.run(w.context(), ask(), reports(10))).toBeUndefined();
    const refused = await seam.run(w.context(), ask(), reports(10));
    expect(refused?.message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (budget-exhausted)",
    );
  });

  it("takes the suite's threshold of 0.4: a gap of a third passes and a gap of two thirds fails", async () => {
    const w = await budgeted();
    expect(await holdoutSeamOf(hidden(2)).run(w.context(), ask(), reports(10))).toBeUndefined();
    const failure = await holdoutSeamOf(hidden(1)).run(w.context(), ask(), reports(10));
    expect(failure).toMatchObject({ kind: "quality", code: "eval.holdout-gap" });
    expect(failure?.advice.details).toMatchObject({ suite: BUDGETED, holdoutMaxGap: 0.4 });
  });

  it("signs the hash of the judges the visible run used, sorted, and none when it used none", async () => {
    const w = await budgeted();
    const judgeHashes = (): string[] =>
      readdirSync(join(w.store, "chain"))
        .map(
          (name) =>
            JSON.parse(readFileSync(join(w.store, "chain", name), "utf8")) as {
              kind: string;
              phase?: string;
              holdoutJudgeHash?: string;
            },
        )
        .filter((one) => one.phase === "open")
        .map((one) => String(one.holdoutJudgeHash));
    const seam = holdoutSeamOf(hidden(3));
    await seam.run(
      w.context(),
      ask(),
      reports(10, [
        { provider: "b", model: "y" },
        { provider: "a", model: "z" },
      ]),
    );
    await seam.run(w.context(), ask(), reports(10, []));
    await seam.run(w.context(), ask(), reports(10));
    expect(judgeHashes()).toEqual(["a/z,b/y", "none", "none"]);
  });
});

describe.skipIf(!hasOpenSsh)("the seam over two suites that pin the same set", () => {
  const reports = (...suites: string[]) =>
    asFixture<readonly EvalRunReport[]>(
      suites.map((suite) => ({ suite, summary: { cases: 10, passHatK: 10 } })),
    );

  it("is stale when one of the suites has no passing hidden run, though the other has", async () => {
    const w = await released();
    const cases = join(w.dir, "pair-cases.jsonl");
    writeFileSync(cases, `${HIDDEN_CASES.map((one) => JSON.stringify(one)).join("\n")}\n`);
    for (const suite of ["left-eval-suite", "right-eval-suite"]) {
      const call = await agboss(
        [
          "holdout",
          "rotate",
          "--suite",
          suite,
          "--cases",
          cases,
          "--key",
          w.bob,
          "--holdout-store",
          w.store,
          "--json",
        ],
        w.dir,
        {},
        true,
      );
      expect(call.code, call.stderr).toBe(0);
    }
    const context = () => w.context({ application: PAIR_APPLICATION });
    // the left suite's hidden run passes, the right one's fails: the stage stops there
    const seam = holdoutSeamOf(async (_context, suite, hiddenCases) => ({
      passed: suite === "left-eval-suite" ? hiddenCases.length : 0,
      total: hiddenCases.length,
    }));
    const failure = await seam.run(
      context(),
      ask(),
      reports("left-eval-suite", "right-eval-suite"),
    );
    expect(failure).toMatchObject({ code: "eval.holdout-gap" });
    const stale = await holdoutSeamOf().admit(
      context(),
      ask({ trigger: "protected", isRun: false, maxAgeMs: 24 * 3600_000 }),
    );
    expect(stale?.message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (stale)",
    );
  });
});

describe("what the seam does not turn into a refusal", () => {
  const stub = asFixture<CommandContext>({});

  it("lets an error that is not the holdout's through, from admit and from run", async () => {
    const seam = holdoutSeamOf(async () => ({ passed: 1, total: 1 }));
    await expect(Promise.resolve(seam.admit(stub, ask({ isRun: false })))).rejects.toBeInstanceOf(
      TypeError,
    );
    await expect(Promise.resolve(seam.run(stub, ask(), visible(10)))).rejects.toBeInstanceOf(
      TypeError,
    );
  });
});
