/**
 * #864, #866: what `eval run --all` does with every suite's run once they all ran — the floor a gate puts under a suite's own
 * drift minimum, the files each suite is written to, and the totals after the runs.
 */
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const settledOf = vi.fn();
vi.mock("../../src/eval/run-settle.js", () => ({
  settledOf: (...args: unknown[]) => settledOf(...args) as unknown,
}));
const drift = { correlationsOf: vi.fn(), regressedAmong: vi.fn() };
vi.mock("../../src/eval/drift-cli.js", () => ({
  correlationsOf: (...args: unknown[]) => drift.correlationsOf(...args) as unknown,
  regressedAmong: (...args: unknown[]) => drift.regressedAmong(...args) as unknown,
}));
const baselineOf = vi.fn();
vi.mock("../../src/eval/baseline.js", () => ({
  baselineOf: (...args: unknown[]) => baselineOf(...args) as unknown,
}));

const { flooredOf, settledAllOf } = await import("../../src/eval/run-all-settle.js");

type Report = Parameters<typeof flooredOf>[0];
const reportOf = (parts: Record<string, unknown> = {}): Report =>
  asFixture<Report>({ suite: "s", spend: { totalUsd: 0 }, ...parts });

describe("the run under the gate's driftMinSamples", () => {
  it("is the run itself where the gate sets no floor or the run has no policy", () => {
    const withPolicy = reportOf({ policy: { driftMinSamples: 5 } });
    const without = reportOf();

    expect(flooredOf(withPolicy, undefined)).toBe(withPolicy);
    expect(flooredOf(without, 30)).toBe(without);
  });

  it("is the higher of the suite's own minimum and the floor: a gate never accepts less than its policy", () => {
    const own = (driftMinSamples: number | undefined) =>
      reportOf({ policy: { driftMinSamples, other: "kept" }, extra: 1 });

    expect(flooredOf(own(5), 30)).toEqual(own(30));
    expect(flooredOf(own(50), 30)).toEqual(own(50));
    expect(flooredOf(own(30), 30)).toEqual(own(30));
    expect(flooredOf(own(undefined), 30)).toEqual(own(30));
    expect(flooredOf(own(undefined), 0)).toEqual(own(0));
    expect(flooredOf(own(5), 0)).toEqual(own(5));
  });

  it("leaves the run it was given as it was", () => {
    const given = reportOf({ policy: { driftMinSamples: 5 } });

    flooredOf(given, 30);

    expect(given.policy?.driftMinSamples).toBe(5);
  });
});

describe("what is done with every suite's run", () => {
  const said: string[] = [];
  const contextOf = (values: OptionValues = {}): CommandContext =>
    asFixture<CommandContext>({
      values,
      say: (line: string) => said.push(line),
    });
  const suiteOf = (name: string) => asFixture<Parameters<typeof settledAllOf>[1][number]>({ name });
  const settled = (report: Report) => ({ report, files: [], warnings: [] });

  beforeEach(() => {
    said.length = 0;
    for (const mock of [settledOf, drift.correlationsOf, drift.regressedAmong, baselineOf])
      mock.mockReset();
    drift.regressedAmong.mockReturnValue("regressed");
    drift.correlationsOf.mockImplementation(
      (_r: unknown, name: string) => `correlations of ${name}`,
    );
    settledOf.mockImplementation((_c: unknown, _f: unknown, report: Report) =>
      Promise.resolve(settled(report)),
    );
  });

  it("settles each suite on its own run, in order, with a blank line between them and one line of totals after", async () => {
    const ran = [
      reportOf({ suite: "a", spend: { totalUsd: 0.1 } }),
      reportOf({ suite: "b", spend: { totalUsd: 0.2 } }),
    ];

    const result = await settledAllOf(contextOf(), [suiteOf("a"), suiteOf("b")], ran);

    expect(result.map((one) => one.report.suite)).toEqual(["a", "b"]);
    expect(said).toEqual(["", "\n2 suites · spent $0.3000"]);
    expect(settledOf.mock.calls.map((call) => (call[1] as { name: string }).name)).toEqual([
      "a",
      "b",
    ]);
    expect(settledOf.mock.calls.map((call) => call[2] as unknown)).toEqual(ran);
  });

  it("says no blank line before the first suite, and counts one suite as it is", async () => {
    await settledAllOf(contextOf(), [suiteOf("a")], [reportOf({ spend: { totalUsd: 1.23456 } })]);

    expect(said).toEqual(["\n1 suites · spent $1.2346"]);
  });

  it("skips a run that has no suite beside it", async () => {
    const result = await settledAllOf(
      contextOf(),
      [suiteOf("a")],
      [reportOf({ suite: "a" }), reportOf({ suite: "orphan", spend: { totalUsd: 5 } })],
    );

    expect(result).toHaveLength(1);
    expect(said).toEqual(["\n1 suites · spent $0.0000"]);
  });

  it("holds each run to the floor, names the folders --report and --html give per suite, and the tier and correlations of the run", async () => {
    const ran = [reportOf({ suite: "a", policy: { driftMinSamples: 1 } })];

    await settledAllOf(
      contextOf({ report: "out", html: "pages", tier: "core" }),
      [suiteOf("a")],
      ran,
      9,
    );

    const [, found, report, targets, tier, correlations] = settledOf.mock.calls[0] as unknown[];
    expect(found).toEqual(suiteOf("a"));
    expect(report).toEqual(flooredOf(ran[0] ?? reportOf(), 9));
    expect(targets).toEqual({ report: join("out", "a.run.json"), html: join("pages", "a.html") });
    expect(tier).toBe(EvalTier.Core);
    expect(correlations).toBe("correlations of a");
    expect(drift.correlationsOf).toHaveBeenCalledWith("regressed", "a");
  });

  it("has no file to write for an option that was not given", async () => {
    await settledAllOf(contextOf({ report: "out" }), [suiteOf("a")], [reportOf()]);
    await settledAllOf(contextOf({ html: "pages" }), [suiteOf("a")], [reportOf()]);

    expect(settledOf.mock.calls[0]?.[3]).toEqual({
      report: join("out", "a.run.json"),
      html: undefined,
    });
    expect(settledOf.mock.calls[1]?.[3]).toEqual({
      report: undefined,
      html: join("pages", "a.html"),
    });
  });

  it("finds the suites that regressed together from each suite's baseline report at the tier of the run", async () => {
    const suites = [suiteOf("a"), suiteOf("b")];
    const ran = [reportOf({ suite: "a" }), reportOf({ suite: "b" })];
    baselineOf.mockImplementation((_c: unknown, name: string) =>
      name === "a" ? { report: { suite: "baseline of a" } } : undefined,
    );

    await settledAllOf(contextOf({ tier: "core" }), suites, ran);

    const [givenSuites, givenRan, baselineReportOf] = drift.regressedAmong.mock.calls[0] as [
      unknown,
      unknown,
      (name: string) => unknown,
    ];
    expect(givenSuites).toBe(suites);
    expect(givenRan).toBe(ran);
    expect(baselineReportOf("a")).toEqual({ suite: "baseline of a" });
    expect(baselineReportOf("b")).toBeUndefined();
    expect(baselineOf).toHaveBeenCalledWith(expect.anything(), "a", EvalTier.Core);
  });
});
