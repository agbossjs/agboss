/**
 * #1464, #1485: `agboss gate run <trigger>` — the stages in their order, where it stops, the exit code each stage keeps, what
 * it says on the way and what the outcome carries; the stages' own work is given, so the order and the verdicts are read on their own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LanguageCheck } from "../../src/cli/check-language.js";
import type { StageReport } from "../../src/cli/gate-stage.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { GatesPolicy, Trigger } from "../../src/cli/gates-policy.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const mocks = {
  languageCheck: vi.fn(),
  compatibilityFindings: vi.fn(),
  buildStages: vi.fn(),
  gateCheckAsData: vi.fn(),
  gateCheck: vi.fn(),
  evalStage: vi.fn(),
  withEval: vi.fn(),
  asksEval: vi.fn(),
  asksTests: vi.fn(),
  testsStop: vi.fn(),
  supplyChainStage: vi.fn(),
};
const lazy =
  (name: keyof typeof mocks) =>
  (...args: unknown[]) =>
    mocks[name](...args) as unknown;
vi.mock("../../src/cli/check-language.js", () => ({ languageCheck: lazy("languageCheck") }));
vi.mock("../../src/cli/check-compatibility.js", () => ({
  compatibilityFindings: lazy("compatibilityFindings"),
}));
vi.mock("../../src/cli/gate-build.js", () => ({ buildStages: lazy("buildStages") }));
vi.mock("../../src/cli/gate-check-data.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/gate-check-data.js")>()),
  gateCheckAsData: lazy("gateCheckAsData"),
}));
vi.mock("../../src/cli/gate-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/gate-check.js")>()),
  gateCheck: lazy("gateCheck"),
}));
vi.mock("../../src/cli/gate-eval-stage.js", () => ({
  evalStage: lazy("evalStage"),
  withEval: lazy("withEval"),
}));
vi.mock("../../src/cli/gate-eval-plan.js", () => ({ asksEval: lazy("asksEval") }));
vi.mock("../../src/cli/gate-tests-stage.js", () => ({
  asksTests: lazy("asksTests"),
  testsStop: lazy("testsStop"),
}));
vi.mock("../../src/cli/gate-supply-chain.js", () => ({
  supplyChainStage: lazy("supplyChainStage"),
}));

const { gateRun } = await import("../../src/cli/gate-run.js");
const { gateStop, outcomeOf } = await import("../../src/cli/gate-stage.js");
const { gateRunAsData } = await import("../../src/cli/gate-run-data.js");

const said: string[] = [];
const context = asFixture<CommandContext>({
  command: "gate",
  values: {},
  positionals: ["run", "pull-request"],
  io: { cwd: "/p", env: {} },
  say: (line: string) => said.push(line),
  warn: () => undefined,
});
const policyOf = (parts: Record<string, unknown> = {}): GatesPolicy =>
  asFixture<GatesPolicy>(parts);
const holdout = asFixture<Parameters<typeof gateRun>[3]>({ stage: "holdout" });
const problem = (code: string) => ({ file: "f.ts", code, message: `${code} said` });
const languageOf = (parts: Partial<LanguageCheck> = {}): LanguageCheck =>
  asFixture<LanguageCheck>({
    file: "src/app.ts",
    assembly: { kind: "ok", assembled: { name: "assembled" } },
    problems: [],
    warnings: [],
    ...parts,
  });
const checked = (parts: Record<string, unknown> = {}) => ({
  kind: "checked",
  file: "src/app.ts",
  checks: ["environment", "approvals"],
  deferred: [],
  deferredItems: [],
  problems: [],
  ...parts,
});
const stageOf = (
  stage: string,
  status: "passed" | "failed" = "passed",
  exitCode = 0,
): StageReport => ({
  stage,
  status,
  exitCode,
});
const stagesOf = (outcome: { result?: unknown }): unknown =>
  (outcome.result as { stages: unknown }).stages;

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.languageCheck.mockResolvedValue(languageOf());
  mocks.gateCheck.mockResolvedValue(checked());
  mocks.asksTests.mockReturnValue(false);
  mocks.asksEval.mockReturnValue(false);
  mocks.buildStages.mockResolvedValue({ stages: [] });
  mocks.withEval.mockImplementation((outcome: object, evaluated: unknown) => ({
    ...outcome,
    withEval: evaluated,
  }));
});

describe("what gate run says it did", () => {
  it("is the trigger, the stages, and the stages not run by this version, as warnings", () => {
    const stages = [stageOf("language")];

    expect(outcomeOf("release", stages, [], undefined)).toEqual({
      result: { trigger: "release", stages, pending: [] },
      warnings: [],
    });
    expect(outcomeOf("release", stages, ["attest", "other"])).toEqual({
      result: { trigger: "release", stages, pending: ["attest", "other"] },
      warnings: [
        "[gate.stage-pending] attest is not run by this version",
        "[gate.stage-pending] other is not run by this version",
      ],
    });
  });

  it("carries where it stopped and why, and that the stop was a promoted warning only when it was", () => {
    const failure = new CliError("gate", "gate.failed", "stopped");
    const stages = [stageOf("gate", "failed", 7)];

    const plain = outcomeOf("release", stages, [], { failure, failedStage: "gate" });
    const promoted = outcomeOf("release", stages, [], {
      failure,
      failedStage: "gate",
      promoted: true,
    });
    const notPromoted = outcomeOf("release", stages, [], {
      failure,
      failedStage: "gate",
      promoted: false,
    });

    expect(plain).toEqual({
      result: { trigger: "release", stages, pending: [], failedStage: "gate" },
      warnings: [],
      failure,
    });
    expect(promoted.result).toEqual({
      trigger: "release",
      stages,
      pending: [],
      failedStage: "gate",
      promoted: true,
    });
    expect("promoted" in (notPromoted.result as object)).toBe(false);
  });
});

describe("the gate stage", () => {
  const run = (check: unknown) =>
    gateStop(context, "pull-request", policyOf(), [stageOf("language")], check as never);

  it("is the language's failure, exit 3, when the application did not assemble", async () => {
    const result = await run(() =>
      Promise.resolve({
        kind: "unassembled",
        file: "src/app.ts",
        problems: [problem("a"), problem("b")],
      }),
    );

    expect(result.stages).toEqual([stageOf("language"), stageOf("gate", "failed", 3)]);
    expect(result.stop?.failedStage).toBe("language");
    expect(result.stop?.failure).toMatchObject({
      kind: "language",
      code: "check.failed",
      message: "2 problem(s) in src/app.ts",
    });
    expect(result.ok).toBeUndefined();
  });

  it("passes with what it checked, in one line, and what it deferred", async () => {
    const item = { itemId: "judge:j", code: "eval.item-deferred" as const, reason: "r" };
    const result = await run(() =>
      Promise.resolve(checked({ checks: ["a", "b", "c"], deferred: ["x"], deferredItems: [item] })),
    );

    expect(result).toEqual({
      stages: [stageOf("language"), stageOf("gate")],
      ok: "a, b, c",
      deferred: ["x"],
      deferredItems: [item],
    });
  });

  it("fails with the gate's exit on problems, printing each, naming the stage that failed or the gate", async () => {
    const problems = [problem("p.1"), problem("p.2")];

    const named = await run(() =>
      Promise.resolve(checked({ problems, failedStage: "models", deferred: ["x"] })),
    );
    const bare = await run(() => Promise.resolve(checked({ problems })));

    expect(said).toEqual([
      "f.ts p.1 p.1 said",
      "f.ts p.2 p.2 said",
      "f.ts p.1 p.1 said",
      "f.ts p.2 p.2 said",
    ]);
    expect(named.stages).toEqual([stageOf("language"), stageOf("models", "failed", 7)]);
    expect(named.stop?.failedStage).toBe("models");
    expect(named.stop?.failure).toMatchObject({
      kind: "gate",
      code: "gate.failed",
      message:
        "2 problem(s) in the project gate (models) — see gates.yaml and agboss explain <code>",
    });
    expect(named.deferred).toEqual(["x"]);
    expect(bare.stages.at(-1)).toEqual(stageOf("gate", "failed", 7));
    expect(bare.stop?.failedStage).toBe("gate");
  });
});

describe("agboss gate run", () => {
  const run = (trigger: Trigger = "pull-request", policy: GatesPolicy = policyOf()) =>
    gateRun(context, trigger, policy, holdout);

  it("stops at the language, exit 3, with a failed stage of its own", async () => {
    mocks.languageCheck.mockResolvedValue(languageOf({ problems: [problem("graph.x")] }));

    const outcome = await run();

    expect(stagesOf(outcome)).toEqual([stageOf("language", "failed", 3)]);
    expect(outcome.result).toMatchObject({ failedStage: "language" });
    expect(outcome.failure).toMatchObject({ kind: "language", code: "check.failed" });
    expect(said).toEqual(["f.ts graph.x graph.x said"]);
    expect(mocks.gateCheck).not.toHaveBeenCalled();
  });

  it("stops at a warning of the language the policy promotes, exit 7", async () => {
    mocks.languageCheck.mockResolvedValue(languageOf({ warnings: [problem("w.x")] }));

    const outcome = await run("pull-request", policyOf({ language: { warnings: "error" } }));

    expect(stagesOf(outcome)).toEqual([stageOf("language", "failed", 7)]);
    expect(outcome.result).toMatchObject({ failedStage: "language", promoted: true });
  });

  it("stops at the compatibility stage, exit 6, after the language passed", async () => {
    mocks.compatibilityFindings.mockReturnValue({ problems: [problem("compat.x")], warnings: [] });

    const outcome = await run("pull-request", policyOf({ compatibility: { against: ["s.json"] } }));

    expect(stagesOf(outcome)).toEqual([stageOf("language"), stageOf("compatibility", "failed", 6)]);
    expect(outcome.result).toMatchObject({ failedStage: "compatibility" });
    expect(mocks.gateCheck).not.toHaveBeenCalled();
  });

  it("counts the compatibility stage as passed where it ran and found nothing, and not where it did not run", async () => {
    mocks.compatibilityFindings.mockReturnValue({ problems: [], warnings: [] });

    const ran = await run("pull-request", policyOf({ compatibility: { against: ["s.json"] } }));
    const skipped = await run();

    expect(stagesOf(ran)).toEqual([stageOf("language"), stageOf("compatibility"), stageOf("gate")]);
    expect(said.at(0)).toBe(
      "ok: gate run pull-request — language, compatibility, environment, approvals",
    );
    expect(stagesOf(skipped)).toEqual([stageOf("language"), stageOf("gate")]);
    expect(said.at(-1)).toBe("ok: gate run pull-request — language, environment, approvals");
  });

  it("stops at the gate with its stage and its exit code, naming what failed", async () => {
    mocks.gateCheck.mockResolvedValue(
      checked({ problems: [problem("g.x")], failedStage: "models" }),
    );

    const outcome = await run();

    expect(stagesOf(outcome)).toEqual([stageOf("language"), stageOf("models", "failed", 7)]);
    expect(outcome.result).toMatchObject({ failedStage: "models" });
    expect(outcome.failure).toMatchObject({ kind: "gate", code: "gate.failed" });
    expect(mocks.buildStages).not.toHaveBeenCalled();
  });

  it("stops at the gate with the language's exit where the application did not assemble", async () => {
    mocks.gateCheck.mockResolvedValue({
      kind: "unassembled",
      file: "src/app.ts",
      problems: [problem("a")],
    });

    const outcome = await run();

    expect(stagesOf(outcome)).toEqual([stageOf("language"), stageOf("gate", "failed", 3)]);
    expect(outcome.result).toMatchObject({ failedStage: "language" });
  });

  it("runs the tests after the gate when the policy and the trigger ask for them, and stops on their failure, exit 7", async () => {
    mocks.asksTests.mockReturnValue(true);
    const failure = new CliError("gate", "tests.command-failed", "exit 3");
    mocks.testsStop.mockReturnValue({ failure, failedStage: "tests" });
    const policy = policyOf({ tests: { command: "x" } });

    const failed = await run("pull-request", policy);

    expect(stagesOf(failed)).toEqual([
      stageOf("language"),
      stageOf("gate"),
      stageOf("tests", "failed", 7),
    ]);
    expect(failed.failure).toBe(failure);
    expect(mocks.testsStop).toHaveBeenCalledWith(context, policy);
    expect(mocks.buildStages).not.toHaveBeenCalled();

    mocks.testsStop.mockReturnValue(undefined);
    const passed = await run("pull-request", policy);

    expect(stagesOf(passed)).toEqual([stageOf("language"), stageOf("gate"), stageOf("tests")]);
    expect(said.at(-1)).toBe("ok: gate run pull-request — language, environment, approvals, tests");
  });

  it("asks the tests nothing where nothing asks for them", async () => {
    await run();

    expect(mocks.testsStop).not.toHaveBeenCalled();
  });

  it("runs the eval stage where the policy asks for it, with the holdout; a stop is the outcome, with the eval's own findings", async () => {
    mocks.asksEval.mockReturnValue(true);
    const failure = new CliError("quality", "eval.regressed", "worse");
    const evaluated = {
      report: stageOf("eval", "failed", 5),
      stop: { failure, failedStage: "eval" },
    };
    mocks.evalStage.mockResolvedValue(evaluated);
    const policy = policyOf({ eval: {} });

    const outcome = await run("pull-request", policy);

    expect(mocks.evalStage).toHaveBeenCalledWith(context, "pull-request", policy, holdout);
    expect(stagesOf(outcome)).toEqual([
      stageOf("language"),
      stageOf("gate"),
      stageOf("eval", "failed", 5),
    ]);
    expect(outcome).toMatchObject({ withEval: evaluated, failure });
    expect(mocks.buildStages).not.toHaveBeenCalled();
  });

  it("goes on past an eval stage that passed: its report is among the stages, and the outcome carries its findings", async () => {
    mocks.asksEval.mockReturnValue(true);
    const evaluated = { report: stageOf("eval") };
    mocks.evalStage.mockResolvedValue(evaluated);
    mocks.buildStages.mockResolvedValue({ stages: [stageOf("build")], said: "2 profiles" });

    const outcome = await run("pull-request", policyOf({ eval: {} }));

    expect(stagesOf(outcome)).toEqual([
      stageOf("language"),
      stageOf("gate"),
      stageOf("eval"),
      stageOf("build"),
    ]);
    expect(outcome).toMatchObject({ withEval: evaluated });
    expect(said.at(-1)).toBe(
      "ok: gate run pull-request — language, environment, approvals, eval, build (2 profiles)",
    );
  });

  it("builds and attests last, and its stop ends the run with its own exit code; no eval stage, no eval findings", async () => {
    const failure = new CliError("gate", "build.failed", "no");
    mocks.buildStages.mockResolvedValue({
      stages: [stageOf("build", "failed", 7)],
      stop: { failure, failedStage: "build" },
    });
    const policy = policyOf({ build: {} });

    const outcome = await run("pull-request", policy);

    expect(mocks.buildStages).toHaveBeenCalledWith(context, "pull-request", policy, undefined);
    expect(stagesOf(outcome)).toEqual([
      stageOf("language"),
      stageOf("gate"),
      stageOf("build", "failed", 7),
    ]);
    expect(outcome.failure).toBe(failure);
    expect("withEval" in outcome).toBe(false);
    expect(mocks.evalStage).not.toHaveBeenCalled();
  });

  it("names the stages that this version does not run, as pending and in the warnings", async () => {
    const outcome = await run(
      "pull-request",
      policyOf({ gates: { "pull-request": { attest: true } } }),
    );

    expect(outcome.warnings).toEqual(["[gate.stage-pending] attest is not run by this version"]);
    expect(outcome.result).toMatchObject({ pending: ["attest"] });
  });

  describe("on a protected ref or a release", () => {
    const supplied = (extra: Record<string, unknown> = {}) => ({
      report: stageOf("supply-chain"),
      provenance: { provenance: true },
      ...extra,
    });

    it("starts with the supply chain, whose provenance is what the build is given", async () => {
      mocks.supplyChainStage.mockResolvedValue(supplied());
      const policy = policyOf();

      for (const trigger of ["protected", "release"] as const) {
        mocks.buildStages.mockClear();
        const outcome = await run(trigger, policy);

        expect(stagesOf(outcome)).toEqual([
          stageOf("supply-chain"),
          stageOf("language"),
          stageOf("gate"),
        ]);
        expect(mocks.supplyChainStage).toHaveBeenCalledWith(context, policy);
        expect(mocks.buildStages).toHaveBeenCalledWith(context, trigger, policy, {
          provenance: true,
        });
        expect(said.at(-1)).toBe(
          `ok: gate run ${trigger} — supply-chain, language, environment, approvals`,
        );
      }
      expect(mocks.gateCheckAsData).not.toHaveBeenCalled();
    });

    it("stops there when the supply chain does: nothing after it loads anything", async () => {
      const failure = new CliError("gate", "supply-chain.failed", "bad package");
      mocks.supplyChainStage.mockResolvedValue(
        supplied({
          report: stageOf("supply-chain", "failed", 7),
          stop: { failure, failedStage: "supply-chain" },
        }),
      );

      const outcome = await run("protected");

      expect(stagesOf(outcome)).toEqual([stageOf("supply-chain", "failed", 7)]);
      expect(outcome.failure).toBe(failure);
      expect(mocks.languageCheck).not.toHaveBeenCalled();
    });

    it("runs the trust checks of the tree as data first where the policy names a signed exception, and stops on them", async () => {
      mocks.gateCheckAsData.mockResolvedValue(checked({ problems: [problem("trust.x")] }));
      mocks.supplyChainStage.mockResolvedValue(supplied());
      const policy = policyOf({ supplyChain: { allowUnverifiedPackages: ["left-pad"] } });

      const outcome = await run("release", policy);

      expect(mocks.gateCheckAsData).toHaveBeenCalledTimes(1);
      expect(stagesOf(outcome)).toEqual([stageOf("gate", "failed", 7)]);
      expect(outcome.failure).toMatchObject({ kind: "gate", code: "gate.failed" });
      expect(mocks.supplyChainStage).not.toHaveBeenCalled();
      expect(mocks.gateCheck).not.toHaveBeenCalled();
    });

    it("goes on to the supply chain when those trust checks pass; a policy with no exception, or an empty one, asks nothing of them", async () => {
      mocks.supplyChainStage.mockResolvedValue(supplied());
      mocks.gateCheckAsData.mockResolvedValue(checked());

      await run("release", policyOf({ supplyChain: { allowUnverifiedPackages: ["left-pad"] } }));
      expect(mocks.gateCheckAsData).toHaveBeenCalledTimes(1);
      expect(mocks.supplyChainStage).toHaveBeenCalledTimes(1);

      mocks.gateCheckAsData.mockClear();
      await run("release", policyOf({ supplyChain: { allowUnverifiedPackages: [] } }));
      await run("release", policyOf({ supplyChain: {} }));
      await run("release", policyOf({}));
      expect(mocks.gateCheckAsData).not.toHaveBeenCalled();
    });
  });

  it("asks no supply chain of a pull request or a schedule", async () => {
    await run("pull-request");
    await run("schedule");

    expect(mocks.supplyChainStage).not.toHaveBeenCalled();
  });
});

describe("agboss gate run --pr", () => {
  it("runs the trust checks of the tree as data and names every stage it leaves to the pull request's own checkout", async () => {
    mocks.gateCheckAsData.mockResolvedValue(checked({ deferred: ["models"] }));
    const policy = policyOf({
      compatibility: { against: ["s.json"] },
      build: {},
      gates: { release: { attest: true } },
    });
    mocks.asksTests.mockReturnValue(true);
    mocks.asksEval.mockReturnValue(true);

    const outcome = await gateRunAsData(context, "release", policy);

    const deferred = [
      "language",
      "compatibility",
      "tests",
      "supply-chain",
      "eval",
      "build",
      "attest",
      "models",
    ];
    expect(stagesOf(outcome)).toEqual([stageOf("gate")]);
    expect(outcome.result).toMatchObject({
      trigger: "release",
      pending: [],
      deferred,
      deferredItems: [],
    });
    expect(said).toEqual([
      `ok: gate run release --pr — environment, approvals (deferred: ${deferred.join(", ")})`,
    ]);
    expect(outcome.warnings).toEqual(
      deferred.map(
        (name) =>
          `[gate.stage-deferred] ${name} needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks`,
      ),
    );
  });

  it("names only what the policy and the trigger ask for, and carries the items the gate did not vouch for", async () => {
    const item = {
      itemId: "judge:j",
      code: "eval.item-deferred" as const,
      reason: "calls a function",
    };
    mocks.gateCheckAsData.mockResolvedValue(checked({ deferredItems: [item] }));

    const outcome = await gateRunAsData(context, "pull-request", policyOf());

    expect(outcome.result).toMatchObject({ deferred: ["language"], deferredItems: [item] });
    expect(outcome.warnings).toEqual([
      "[gate.stage-deferred] language needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks",
      "[eval.item-deferred] judge:j: calls a function: not vouched for under --pr (outside the declarative subset); the protected gate verifies it after human review",
    ]);
  });

  it("tells first the stages this version does not run, then the stages it left, then the items", async () => {
    mocks.gateCheckAsData.mockResolvedValue(checked());

    const outcome = await gateRunAsData(
      context,
      "pull-request",
      policyOf({ gates: { "pull-request": { attest: ["prod"] } } }),
    );

    expect(outcome.result).toMatchObject({ pending: ["attest"] });
    expect(outcome.warnings?.[0]).toBe("[gate.stage-pending] attest is not run by this version");
    expect(outcome.warnings).toHaveLength(2);
  });

  it("is final: a problem of the trust checks fails the gate, and says nothing of success", async () => {
    mocks.gateCheckAsData.mockResolvedValue(
      checked({ problems: [problem("trust.x")], deferred: ["models"] }),
    );

    const outcome = await gateRunAsData(context, "pull-request", policyOf());

    expect(said).toEqual(["f.ts trust.x trust.x said"]);
    expect(stagesOf(outcome)).toEqual([stageOf("gate", "failed", 7)]);
    expect(outcome.failure).toMatchObject({ kind: "gate", code: "gate.failed" });
    expect(outcome.result).toMatchObject({ failedStage: "gate", deferred: ["language", "models"] });
  });

  it("fails with the language's exit where the tree does not assemble, with the stages it leaves and nothing else deferred", async () => {
    mocks.gateCheckAsData.mockResolvedValue({
      kind: "unassembled",
      file: "src/app.ts",
      problems: [problem("a")],
    });

    const outcome = await gateRunAsData(context, "pull-request", policyOf());

    expect(stagesOf(outcome)).toEqual([stageOf("gate", "failed", 3)]);
    expect(outcome.result).toMatchObject({ deferred: ["language"], deferredItems: [] });
    expect(outcome.failure).toMatchObject({ kind: "language" });
  });
});
