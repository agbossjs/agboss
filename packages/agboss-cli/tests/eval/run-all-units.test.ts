/**
 * #864, #866: `eval run --all` — the options it refuses, the suites it runs and in which order, what it does with their
 * runs, which failure it reports first and what it leaves behind; the collaborators are given, so each rule is read on its own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { JudgeGateTrigger } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const core = { loadEvalSuites: vi.fn(), runSuiteOn: vi.fn() };
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  loadEvalSuites: (...args: unknown[]) => core.loadEvalSuites(...args) as unknown,
  runSuiteOn: (...args: unknown[]) => core.runSuiteOn(...args) as unknown,
}));
const affectedOptionOf = vi.fn();
vi.mock("../../src/eval/affected-cli.js", () => ({
  affectedOptionOf: (...args: unknown[]) => affectedOptionOf(...args) as unknown,
}));
const affectedOf = vi.fn();
vi.mock("../../src/eval/run-affected.js", () => ({
  affectedOf: (...args: unknown[]) => affectedOf(...args) as unknown,
}));
const baselineOf = vi.fn();
vi.mock("../../src/eval/baseline.js", () => ({
  baselineOf: (...args: unknown[]) => baselineOf(...args) as unknown,
}));
const save = {
  askedSaveOf: vi.fn(),
  budgetFailure: vi.fn(),
  isCutShort: vi.fn(),
  savePlanOf: vi.fn(),
  writeSavedBaseline: vi.fn(),
};
vi.mock("../../src/eval/baseline-save.js", () => ({
  askedSaveOf: (...args: unknown[]) => save.askedSaveOf(...args) as unknown,
  budgetFailure: (...args: unknown[]) => save.budgetFailure(...args) as unknown,
  isCutShort: (...args: unknown[]) => save.isCutShort(...args) as unknown,
  savePlanOf: (...args: unknown[]) => save.savePlanOf(...args) as unknown,
  writeSavedBaseline: (...args: unknown[]) => save.writeSavedBaseline(...args) as unknown,
}));
const settledAllOf = vi.fn();
vi.mock("../../src/eval/run-all-settle.js", () => ({
  settledAllOf: (...args: unknown[]) => settledAllOf(...args) as unknown,
}));
const gateWarningsOf = vi.fn();
vi.mock("../../src/eval/judge-gate-cli.js", () => ({
  gateWarningsOf: (...args: unknown[]) => gateWarningsOf(...args) as unknown,
}));
const checkJudgesUnchanged = vi.fn();
vi.mock("../../src/eval/judge-changed.js", () => ({
  checkJudgesUnchanged: (...args: unknown[]) => checkJudgesUnchanged(...args) as unknown,
}));
const sharedOfRun = vi.fn();
vi.mock("../../src/eval/replay-cli.js", () => ({
  sharedOfRun: (...args: unknown[]) => sharedOfRun(...args) as unknown,
}));
const shared = {
  buildOf: vi.fn(),
  isNodeSuite: vi.fn(),
  nodeRanOf: vi.fn(),
  runningOf: vi.fn(),
};
vi.mock("../../src/eval/run-shared.js", () => ({
  buildOf: (...args: unknown[]) => shared.buildOf(...args) as unknown,
  isNodeSuite: (...args: unknown[]) => shared.isNodeSuite(...args) as unknown,
  nodeRanOf: (...args: unknown[]) => shared.nodeRanOf(...args) as unknown,
  runningOf: (...args: unknown[]) => shared.runningOf(...args) as unknown,
}));

const { checkAllOptions, runAllOf } = await import("../../src/eval/run-all.js");

const contextOf = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval run",
    values,
    positionals: [],
    io: { cwd: "/", env: {} },
    say: () => undefined,
    warn: () => undefined,
  });

const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  for (const mock of [
    ...Object.values(core),
    ...Object.values(save),
    ...Object.values(shared),
    affectedOptionOf,
    affectedOf,
    baselineOf,
    settledAllOf,
    gateWarningsOf,
    checkJudgesUnchanged,
    sharedOfRun,
  ])
    mock.mockReset();
});

describe("what --all cannot be given with", () => {
  it("is nothing wrong with none of them, with a --save-baseline that has no value, and with a flag", () => {
    expect(() => {
      checkAllOptions(contextOf());
      checkAllOptions(contextOf({ "save-baseline": "" }));
      checkAllOptions(contextOf({ "save-baseline": true }));
    }).not.toThrow();
  });

  it("is a suite: --all chooses among every suite, and --affected too, by the option that was given", () => {
    const withAll = refusal(() => {
      checkAllOptions(contextOf({ suite: "s" }));
    });
    affectedOptionOf.mockReturnValue("origin/main");
    const withAffected = refusal(() => {
      checkAllOptions(contextOf({ suite: "s" }));
    });

    expect([withAll.kind, withAll.code]).toEqual(["usage", "usage.option-value"]);
    expect(withAll.message).toBe(
      "option --all cannot be given with --suite: it chooses among every suite — see agboss help eval run",
    );
    expect(withAffected.message).toBe(
      "option --affected cannot be given with --suite: it chooses among every suite — see agboss help eval run",
    );
  });

  it("is a baseline file: every suite is gated against its own", () => {
    const error = refusal(() => {
      checkAllOptions(contextOf({ baseline: "b.json" }));
    });

    expect([error.kind, error.code]).toEqual(["usage", "usage.option-value"]);
    expect(error.message).toBe(
      "option --baseline names one suite's file: with --all every suite is gated against its own baseline in --baseline-dir — see agboss help eval run",
    );
  });

  it("is a --save-baseline with a value: every suite is saved in --baseline-dir", () => {
    const error = refusal(() => {
      checkAllOptions(contextOf({ "save-baseline": "one.json" }));
    });

    expect([error.kind, error.code]).toEqual(["usage", "usage.option-value"]);
    expect(error.message).toBe(
      "option --save-baseline names one suite's file: with --all every suite is saved in --baseline-dir, so give the option no value — see agboss help eval run",
    );
  });
});

describe("eval run --all", () => {
  const application = { name: "App" };
  const loaded = asFixture<Parameters<typeof runAllOf>[1]>({ application });
  const suiteOf = (name: string, isNode = false) => ({ name, suite: `class-${name}`, isNode });
  const closed = vi.fn();
  const report = (suite: string, parts: Record<string, unknown> = {}) => ({
    suite,
    spend: { totalUsd: 0 },
    cases: [],
    ...parts,
  });
  const settledOf = (suite: string, parts: Record<string, unknown> = {}) => ({
    report: report(suite),
    files: [],
    warnings: [],
    regression: undefined,
    ...parts,
  });

  beforeEach(() => {
    closed.mockReset();
    core.loadEvalSuites.mockResolvedValue([suiteOf("b"), suiteOf("a"), suiteOf("c")]);
    affectedOf.mockImplementation((_c: unknown, _l: unknown, every: unknown) =>
      Promise.resolve({ suites: every }),
    );
    sharedOfRun.mockResolvedValue({ token: "shared" });
    shared.isNodeSuite.mockImplementation((found: { isNode: boolean }) => found.isNode);
    shared.buildOf.mockResolvedValue({ app: { warnings: ["app warning"], close: closed } });
    shared.nodeRanOf.mockImplementation((_c: unknown, _a: unknown, found: { name: string }) =>
      Promise.resolve(report(found.name, { via: "node" })),
    );
    shared.runningOf.mockReturnValue({ running: true });
    core.runSuiteOn.mockImplementation((_b: unknown, suite: string) =>
      Promise.resolve(report(suite.replace("class-", ""), { via: "built" })),
    );
    gateWarningsOf.mockResolvedValue([]);
    settledAllOf.mockImplementation((_c: unknown, _s: unknown, ran: { suite: string }[]) =>
      Promise.resolve(ran.map((one) => settledOf(one.suite))),
    );
    save.askedSaveOf.mockReturnValue(undefined);
    save.isCutShort.mockReturnValue(false);
  });

  it("runs the suites of the application by name, loaded as the context loads them; none is an error", async () => {
    await runAllOf(contextOf(), loaded, undefined);

    expect(core.loadEvalSuites).toHaveBeenCalledWith(application, {});
    expect(affectedOf.mock.calls[0]?.[2]).toEqual([suiteOf("a"), suiteOf("b"), suiteOf("c")]);

    core.loadEvalSuites.mockResolvedValue([]);
    const error = await runAllOf(contextOf(), loaded, undefined).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect([error?.kind, error?.code]).toEqual(["usage", "eval.no-suites"]);
    expect(error?.message).toBe(
      "the application has no eval suites (eval-suites/*.eval-suite.ts): --all runs every one",
    );
  });

  it("runs only the suites the policy names; naming none that exists is the same error", async () => {
    await runAllOf(contextOf(), loaded, undefined, { only: ["c", "a"] });

    expect(affectedOf.mock.calls[0]?.[2]).toEqual([suiteOf("a"), suiteOf("c")]);
    await expect(runAllOf(contextOf(), loaded, undefined, { only: ["zzz"] })).rejects.toMatchObject(
      {
        code: "eval.no-suites",
      },
    );
  });

  it("hands the suites the selection left, with the trigger, on to everything that follows, and reads each suite's baseline first", async () => {
    affectedOf.mockResolvedValue({
      suites: [suiteOf("a")],
      skipped: [{ suite: "b", why: "unaffected" }],
    });

    const outcome = await runAllOf(contextOf({ tier: "core" }), loaded, undefined, {
      trigger: JudgeGateTrigger.Protected,
      driftMinSamples: 7,
    });

    expect(affectedOf.mock.calls[0]?.[3]).toBe("protected");
    expect(baselineOf.mock.calls).toEqual([[expect.anything(), "a", EvalTier.Core]]);
    expect(sharedOfRun.mock.calls[0]?.[2]).toEqual([suiteOf("a")]);
    expect(settledAllOf.mock.calls[0]?.[1]).toEqual([suiteOf("a")]);
    expect(settledAllOf.mock.calls[0]?.[3]).toBe(7);
    expect(outcome.result).toEqual({
      suites: [report("a")],
      spinDetected: false,
      findings: [],
      skipped: [{ suite: "b", why: "unaffected" }],
    });
  });

  it("asks whether a judge changed since a baseline, of the suites it is to run and at the tier, before anything is read, shared or built (decision 144.3)", async () => {
    affectedOf.mockResolvedValue({ suites: [suiteOf("a")] });
    const order: string[] = [];
    checkJudgesUnchanged.mockImplementation(() => {
      order.push("check");
      return Promise.resolve();
    });
    for (const [name, mock, value] of [
      ["baseline", baselineOf, undefined],
      ["shared", sharedOfRun, { token: "shared" }],
      ["built", shared.buildOf, { app: { warnings: [], close: closed } }],
      ["gate", gateWarningsOf, []],
    ] as const)
      mock.mockImplementation(() => {
        order.push(name);
        return Promise.resolve(value);
      });

    await runAllOf(contextOf({ tier: "core" }), loaded, undefined);

    expect(checkJudgesUnchanged).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      loaded,
      [suiteOf("a")],
      EvalTier.Core,
    );
    expect(order).toEqual(["check", "baseline", "shared", "built", "gate"]);
  });

  it("is ended by the changed judge before any of that: no baseline read, no session, no build, no run, no Judge Gate", async () => {
    const stop = new CliError("eval-blocked", "eval.judge-changed", "a judge changed");
    checkJudgesUnchanged.mockRejectedValue(stop);

    await expect(runAllOf(contextOf(), loaded, undefined)).rejects.toBe(stop);

    for (const mock of [
      baselineOf,
      sharedOfRun,
      shared.buildOf,
      gateWarningsOf,
      core.runSuiteOn,
      shared.nodeRanOf,
    ])
      expect(mock).not.toHaveBeenCalled();
  });

  it("builds the application once for suites that need it, and never for suites of nodes only", async () => {
    core.loadEvalSuites.mockResolvedValue([suiteOf("n1", true), suiteOf("n2", true)]);

    const nodes = await runAllOf(contextOf(), loaded, undefined);

    expect(shared.buildOf).not.toHaveBeenCalled();
    expect(core.runSuiteOn).not.toHaveBeenCalled();
    expect(shared.nodeRanOf).toHaveBeenCalledTimes(2);
    expect(nodes.warnings).toEqual([]);
    expect(closed).not.toHaveBeenCalled();

    core.loadEvalSuites.mockResolvedValue([suiteOf("n1", true), suiteOf("m1")]);
    await runAllOf(contextOf(), loaded, undefined);

    expect(shared.buildOf).toHaveBeenCalledTimes(1);
    expect(shared.buildOf.mock.calls[0]?.[1]).toBe(application);
    expect(shared.nodeRanOf.mock.calls.at(-1)?.[2]).toEqual(suiteOf("n1", true));
    expect(core.runSuiteOn).toHaveBeenCalledTimes(1);
    expect(core.runSuiteOn.mock.calls[0]?.[1]).toBe("class-m1");
    expect(core.runSuiteOn.mock.calls[0]?.[2]).toEqual({ running: true });
    expect(gateWarningsOf).toHaveBeenCalledTimes(1);
  });

  it("runs the suites one after the other at --concurrency 1, and at once otherwise", async () => {
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    core.runSuiteOn.mockImplementation(
      (_b: unknown, suite: string) =>
        new Promise((done) => {
          const name = suite.replace("class-", "");
          order.push(`start ${name}`);
          gates.set(name, () => {
            order.push(`end ${name}`);
            done(report(name));
          });
        }),
    );

    const serial = runAllOf(contextOf(), loaded, undefined);
    await vi.waitFor(() => {
      expect(order).toEqual(["start a"]);
    });
    gates.get("a")?.();
    await vi.waitFor(() => {
      expect(order).toEqual(["start a", "end a", "start b"]);
    });
    gates.get("b")?.();
    await vi.waitFor(() => {
      expect(order.at(-1)).toBe("start c");
    });
    gates.get("c")?.();
    await serial;

    order.length = 0;
    const parallel = runAllOf(contextOf({ concurrency: "2" }), loaded, undefined);
    await vi.waitFor(() => {
      expect(order).toEqual(["start a", "start b", "start c"]);
    });
    for (const done of gates.values()) done();
    await parallel;
    expect(settledAllOf.mock.calls.at(-1)?.[2]).toEqual([report("a"), report("b"), report("c")]);
  });

  it("returns what the runs settled: the reports, the files they wrote, the warnings in the order of their sources", async () => {
    gateWarningsOf.mockImplementation((_c: unknown, _b: unknown, found: { name: string }) =>
      Promise.resolve([`judge ${found.name}`]),
    );
    settledAllOf.mockResolvedValue([
      settledOf("a", { files: ["a.run.json"], warnings: ["a warns"] }),
      settledOf("b", { files: ["b.run.json"], warnings: ["b warns"] }),
    ]);
    core.loadEvalSuites.mockResolvedValue([suiteOf("a"), suiteOf("b")]);
    save.askedSaveOf.mockReturnValue("");
    save.savePlanOf.mockImplementation((_c: unknown, run: { report: { suite: string } }) =>
      Promise.resolve({
        notes: [`note ${run.report.suite}`],
        file: `${run.report.suite}.baseline.json`,
      }),
    );
    save.writeSavedBaseline.mockImplementation((_c: unknown, plan: { file: string }) => plan.file);

    const outcome = await runAllOf(contextOf(), loaded, undefined);

    expect(outcome).toEqual({
      result: { suites: [report("a"), report("b")], spinDetected: false, findings: [] },
      created: ["a.run.json", "b.run.json", "a.baseline.json", "b.baseline.json"],
      warnings: ["app warning", "judge a", "judge b", "a warns", "b warns", "note a", "note b"],
    });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("runs a suite as a node's where no application was built for it, whatever the suite says of itself later", async () => {
    let asked = 0;
    shared.isNodeSuite.mockImplementation(() => {
      asked += 1;
      return asked <= 3;
    });

    await runAllOf(contextOf(), loaded, undefined);

    expect(shared.buildOf).not.toHaveBeenCalled();
    expect(shared.nodeRanOf).toHaveBeenCalledTimes(3);
    expect(core.runSuiteOn).not.toHaveBeenCalled();
  });

  it("returns no created files and no skipped list when there are none", async () => {
    const outcome = await runAllOf(contextOf(), loaded, undefined);

    expect(Object.keys(outcome).sort()).toEqual(["result", "warnings"]);
    expect(outcome.result).toEqual({
      suites: [report("a"), report("b"), report("c")],
      spinDetected: false,
      findings: [],
    });
    expect(Object.keys(outcome.result as object)).toEqual(["suites", "spinDetected", "findings"]);
  });

  it("closes the built application when a run fails", async () => {
    core.runSuiteOn.mockRejectedValue(new Error("model down"));

    await expect(runAllOf(contextOf(), loaded, undefined)).rejects.toThrow("model down");
    expect(closed).toHaveBeenCalledTimes(1);
  });

  describe("the one failure of the runs", () => {
    it("is the regressions first: every message, in one failure of the quality layer", async () => {
      settledAllOf.mockResolvedValue([
        settledOf("a", { regression: { message: "a got worse" } }),
        settledOf("b"),
        settledOf("c", { regression: { message: "c got worse" } }),
      ]);
      save.isCutShort.mockReturnValue(true);
      save.askedSaveOf.mockReturnValue("");
      save.savePlanOf.mockResolvedValue({
        notes: [],
        failure: new CliError("gate", "x", "saving"),
      });

      const outcome = await runAllOf(contextOf(), loaded, undefined);

      expect(outcome.failure).toBeInstanceOf(CliError);
      expect([outcome.failure?.kind, outcome.failure?.code]).toEqual(["quality", "eval.regressed"]);
      expect(outcome.failure?.message).toBe("a got worse; c got worse");
    });

    it("is, with no regression, the first run a limit cut short, told whether a baseline was asked for", async () => {
      const cut = new CliError("eval-blocked", "eval.budget", "cut");
      settledAllOf.mockResolvedValue([settledOf("a"), settledOf("b"), settledOf("c")]);
      save.isCutShort.mockImplementation((one: { suite: string }) => one.suite !== "a");
      save.budgetFailure.mockReturnValue(cut);

      const without = await runAllOf(contextOf(), loaded, undefined);
      const asking = await runAllOf(contextOf({ "save-baseline": "" }), loaded, undefined);

      expect(without.failure).toBe(cut);
      expect(save.budgetFailure.mock.calls[0]).toEqual([report("b"), false]);
      expect(asking.failure).toBe(cut);
      expect(save.budgetFailure.mock.calls[1]).toEqual([report("b"), true]);
    });

    it("is, last, the failure of saving the baselines", async () => {
      const failure = new CliError("gate", "eval.baseline-refused", "not a baseline");
      save.askedSaveOf.mockReturnValue("");
      save.savePlanOf.mockResolvedValueOnce({ notes: ["n1"] });
      save.savePlanOf.mockResolvedValueOnce({ notes: ["n2"], failure });
      save.savePlanOf.mockResolvedValueOnce({ notes: ["n3"] });

      const outcome = await runAllOf(contextOf({ tier: "core" }), loaded, undefined);

      expect(outcome.failure).toBe(failure);
      expect("created" in outcome).toBe(false);
      expect(save.writeSavedBaseline).not.toHaveBeenCalled();
      expect(save.savePlanOf.mock.calls.map((call) => call[1] as unknown)).toEqual([
        { report: report("a"), tier: EvalTier.Core, asked: "" },
        { report: report("b"), tier: EvalTier.Core, asked: "" },
        { report: report("c"), tier: EvalTier.Core, asked: "" },
      ]);
      expect(outcome.warnings).toEqual(["app warning", "n1", "n2", "n3"]);
    });

    it("is none for runs that went well, and saves no baseline unless one was asked for", async () => {
      const outcome = await runAllOf(contextOf(), loaded, undefined);

      expect(outcome.failure).toBeUndefined();
      expect("failure" in outcome).toBe(false);
      expect(save.savePlanOf).not.toHaveBeenCalled();
    });

    it("writes the baselines of runs that all saved, and counts a plan that wrote no file as none", async () => {
      save.askedSaveOf.mockReturnValue("");
      save.savePlanOf.mockResolvedValue({ notes: [] });
      save.writeSavedBaseline.mockImplementation((_c: unknown, _plan: unknown) => undefined);

      const outcome = await runAllOf(contextOf(), loaded, undefined);

      expect(save.writeSavedBaseline).toHaveBeenCalledTimes(3);
      expect("created" in outcome).toBe(false);
    });
  });
});
