/**
 * #871 AC3, decisions 107.8 and 144.3: the judge-changed gate — a run that would compare a baseline measured under one judge with
 * a scoring by another ends at $0, exit 8 (`eval.judge-changed`), before the Judge Gate and any agent call. Each condition of its
 * trigger is pinned alone: a compact baseline of the tier (and not `--no-baseline`), no `--save-baseline`, a judge whose surface is
 * not the recorded one or a section waiting for a rescore.
 */
import { EvalTier } from "@agboss/core/eval";
import { BoundMismatch } from "@agboss/core/internal";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CliApplication } from "../../src/cli/cli-application.js";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { AffectedReason, BaselineStanding } from "../../src/eval/affected.js";

const mocks = vi.hoisted(() => ({
  baselineStandingAt: vi.fn(),
  standingsOf: vi.fn(),
  defaultBaselinePathOf: vi.fn(),
  isNodeSuite: vi.fn(),
}));
vi.mock("../../src/eval/affected-baseline.js", () => ({
  baselineStandingAt: mocks.baselineStandingAt,
}));
vi.mock("../../src/eval/affected-cli.js", () => ({ standingsOf: mocks.standingsOf }));
vi.mock("../../src/eval/baseline.js", () => ({
  defaultBaselinePathOf: mocks.defaultBaselinePathOf,
}));
vi.mock("../../src/eval/run-shared.js", () => ({ isNodeSuite: mocks.isNodeSuite }));

const { checkJudgesUnchanged } = await import("../../src/eval/judge-changed.js");

const contextWith = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({ values });
class App {
  readonly kind = "app";
}
const loaded = asFixture<CliApplication>({ application: App });
type Suite = Parameters<typeof checkJudgesUnchanged>[2][number];
const suite = (name: string): Suite => asFixture<Suite>({ name });

const section = (surfaces: Record<string, string>, over: object = {}) => ({
  kind: "found" as const,
  section: { surfaces, ...over },
});
const judgeChange = (name: string, change = BoundMismatch.Changed): AffectedReason => ({
  code: "surface-changed",
  itemId: `judge:${name}`,
  change,
});
const reasonsOf = vi.hoisted(() => vi.fn());
vi.mock("../../src/eval/affected.js", () => ({ affectedReasonsOf: reasonsOf }));

const refusal = async (run: Promise<unknown>): Promise<CliError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("not refused");
};

beforeEach(() => {
  for (const mock of [...Object.values(mocks), reasonsOf]) mock.mockReset();
  mocks.defaultBaselinePathOf.mockImplementation(
    (_c: unknown, name: string) => `${name}.baseline.json`,
  );
  mocks.baselineStandingAt.mockReturnValue(section({ "judge:tone": "old" }));
  mocks.standingsOf.mockImplementation((_c: unknown, _l: unknown, found: Suite[]) =>
    Promise.resolve(new Map(found.map((one) => [one.name, { standing: one.name }]))),
  );
  mocks.isNodeSuite.mockReturnValue(false);
  reasonsOf.mockReturnValue([judgeChange("tone")]);
});

describe("checkJudgesUnchanged", () => {
  it("ends the run, exit 8 eval.judge-changed, naming the suite and the judge, with the rescore as the next command", async () => {
    const error = await refusal(
      checkJudgesUnchanged(contextWith(), loaded, [suite("desk-eval-suite")], EvalTier.Core),
    );

    expect(error).toMatchObject({
      kind: "eval-blocked",
      code: "eval.judge-changed",
      advice: {
        nextCommand: "agboss eval rescore-baseline --from-run <run.json> --save-baseline",
        details: { suites: [{ suite: "desk-eval-suite", judges: ["tone"] }] },
      },
    });
    expect(error.message).toContain("desk-eval-suite (tone)");
    expect(error.message).toContain("the agents were not run");
    expect(error.advice.hint).toContain("eval run --save-baseline");
    expect(mocks.baselineStandingAt).toHaveBeenCalledWith(
      expect.anything(),
      "desk-eval-suite.baseline.json",
      EvalTier.Core,
    );
    expect(mocks.standingsOf).toHaveBeenCalledWith(
      expect.anything(),
      loaded,
      [expect.objectContaining({ name: "desk-eval-suite" })],
      EvalTier.Core,
    );
  });

  it("lists every suite that changed and every judge of it, sorted, and the suites that did not are left out", async () => {
    mocks.baselineStandingAt.mockImplementation((_c: unknown, file: string) =>
      file.startsWith("calm") ? section({ "judge:a": "same" }) : section({ "judge:a": "old" }),
    );
    reasonsOf.mockImplementation((now: { standing: string }) =>
      now.standing === "calm"
        ? []
        : [judgeChange("zeta"), judgeChange("alpha", BoundMismatch.Unbound)],
    );

    const error = await refusal(
      checkJudgesUnchanged(
        contextWith(),
        loaded,
        [suite("one"), suite("calm"), suite("two")],
        EvalTier.Full,
      ),
    );

    expect(error.advice.details).toEqual({
      suites: [
        { suite: "one", judges: ["alpha", "zeta"] },
        { suite: "two", judges: ["alpha", "zeta"] },
      ],
    });
    expect(error.message).toContain("one (alpha, zeta); two (alpha, zeta)");
  });

  it("passes with no model asked about anything: a suite whose judges are as the baseline recorded them", async () => {
    reasonsOf.mockReturnValue([]);

    await expect(
      checkJudgesUnchanged(contextWith(), loaded, [suite("s")], EvalTier.Core),
    ).resolves.toBeUndefined();
  });

  it("is not a change of a judge that a case or the policy moved: only judge surfaces count", async () => {
    reasonsOf.mockReturnValue([
      { code: "surface-changed", itemId: "case:s/a", change: BoundMismatch.Changed },
      { code: "surface-changed", itemId: "suite-policy:s", change: BoundMismatch.Changed },
      { code: "runtime-changed", part: "coreVersion", recorded: "1", current: "2" },
    ]);

    await expect(
      checkJudgesUnchanged(contextWith(), loaded, [suite("s")], EvalTier.Core),
    ).resolves.toBeUndefined();
  });

  it("does nothing under --no-baseline: the run is gated by its absolute limits alone, no baseline is read", async () => {
    await checkJudgesUnchanged(
      contextWith({ "no-baseline": true }),
      loaded,
      [suite("s")],
      EvalTier.Core,
    );

    expect(mocks.baselineStandingAt).not.toHaveBeenCalled();
    expect(mocks.standingsOf).not.toHaveBeenCalled();
  });

  it("does nothing under --save-baseline, with a file or without: that stays the way to measure everything again", async () => {
    for (const values of [{ "save-baseline": "" }, { "save-baseline": "base.json" }]) {
      await checkJudgesUnchanged(contextWith(values), loaded, [suite("s")], EvalTier.Core);
      expect(mocks.baselineStandingAt).not.toHaveBeenCalled();
    }
  });

  it("does nothing for a suite with no baseline of the tier: nothing was measured under another judge", async () => {
    for (const standing of [
      { kind: "none", tier: EvalTier.Core },
      { kind: "unreadable", message: "not JSON" },
    ] satisfies BaselineStanding[]) {
      mocks.baselineStandingAt.mockReturnValue(standing);

      await checkJudgesUnchanged(contextWith(), loaded, [suite("s")], EvalTier.Core);
    }

    expect(mocks.standingsOf).not.toHaveBeenCalled();
  });

  it("reads the baseline file --baseline names, else the suite's own", async () => {
    reasonsOf.mockReturnValue([]);

    await checkJudgesUnchanged(
      contextWith({ baseline: "mine.json" }),
      loaded,
      [suite("s")],
      EvalTier.Core,
    );

    expect(mocks.baselineStandingAt).toHaveBeenCalledWith(
      expect.anything(),
      "mine.json",
      EvalTier.Core,
    );
    expect(mocks.defaultBaselinePathOf).not.toHaveBeenCalled();
  });

  it("leaves a suite of one node alone: it takes no judges, and its baseline is not read for them", async () => {
    mocks.isNodeSuite.mockReturnValue(true);

    await checkJudgesUnchanged(contextWith(), loaded, [suite("node")], EvalTier.Core);

    expect(mocks.baselineStandingAt).not.toHaveBeenCalled();
  });

  it("is a section that waits for a rescore: all the judges it was measured with, whether or not one of them moved", async () => {
    mocks.baselineStandingAt.mockReturnValue(
      section(
        { "judge:tone": "same", "judge:facts": "same", "case:s/a": "c" },
        { pendingRescore: true },
      ),
    );
    reasonsOf.mockReturnValue([judgeChange("tone")]);

    const error = await refusal(
      checkJudgesUnchanged(contextWith(), loaded, [suite("s")], EvalTier.Core),
    );

    expect(error.advice.details).toEqual({ suites: [{ suite: "s", judges: ["facts", "tone"] }] });
  });

  it("says nothing when the surfaces cannot be read: another error says it, and no standing is a standing that holds", async () => {
    mocks.standingsOf.mockResolvedValue(new Map());

    await expect(
      checkJudgesUnchanged(contextWith(), loaded, [suite("s")], EvalTier.Core),
    ).resolves.toBeUndefined();
    expect(reasonsOf).not.toHaveBeenCalled();
  });

  it("does nothing for no suites", async () => {
    await checkJudgesUnchanged(contextWith(), loaded, [], EvalTier.Core);

    expect(mocks.baselineStandingAt).not.toHaveBeenCalled();
  });
});
