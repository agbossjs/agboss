/**
 * #1464, AC2: the static checks of `agboss gate check` — which of them a project is told of, in which order, which stage a failing
 * one reports, and what the gate says besides; the checks themselves are given, so each rule is read on its own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeferredItem } from "../../src/cli/check-approvals-source.js";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const mocks = {
  isApprovalGated: vi.fn(),
  approvalProblems: vi.fn(),
  approvalDataProblems: vi.fn(),
  cassetteProblems: vi.fn(),
  environmentProblems: vi.fn(),
  modelProblemsOf: vi.fn(),
  coverageProblems: vi.fn(),
  noBlindNodesRequired: vi.fn(),
  evalCacheTrackedProblems: vi.fn(),
  hasTrackedEvalCache: vi.fn(),
  testPresenceProblems: vi.fn(),
  testsRequired: vi.fn(),
  loadCliApplication: vi.fn(),
  assembleApplication: vi.fn(),
  assemble: vi.fn(),
  gatesOf: vi.fn(),
  runnerBoundaryWarningOf: vi.fn(),
  rootOf: vi.fn(),
  applicationPathOf: vi.fn(),
  arePinsEnforced: vi.fn(),
  modelPinProblems: vi.fn(),
  pinWarningsOf: vi.fn(),
};
const lazy =
  (name: keyof typeof mocks) =>
  (...args: unknown[]) =>
    mocks[name](...args) as unknown;
vi.mock("../../src/cli/check-approvals.js", () => ({
  isApprovalGated: lazy("isApprovalGated"),
  approvalProblems: lazy("approvalProblems"),
  approvalDataProblems: lazy("approvalDataProblems"),
}));
vi.mock("../../src/cli/check-cassettes.js", () => ({ cassetteProblems: lazy("cassetteProblems") }));
vi.mock("../../src/cli/check-environment.js", () => ({
  environmentProblems: lazy("environmentProblems"),
}));
vi.mock("../../src/cli/check-models.js", () => ({ modelProblemsOf: lazy("modelProblemsOf") }));
vi.mock("../../src/cli/check-model-pins.js", () => ({
  MODEL_PINS_CHECK: {
    name: "model-pins",
    stage: "models",
    isActive: lazy("arePinsEnforced"),
    run: lazy("modelPinProblems"),
  },
  pinWarningsOf: lazy("pinWarningsOf"),
}));
vi.mock("../../src/cli/check-coverage.js", () => ({
  coverageProblems: lazy("coverageProblems"),
  noBlindNodesRequired: lazy("noBlindNodesRequired"),
}));
vi.mock("../../src/cli/check-eval-cache.js", () => ({
  evalCacheTrackedProblems: lazy("evalCacheTrackedProblems"),
  hasTrackedEvalCache: lazy("hasTrackedEvalCache"),
}));
vi.mock("../../src/cli/gate-tests.js", () => ({
  testPresenceProblems: lazy("testPresenceProblems"),
  testsRequired: lazy("testsRequired"),
}));
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: lazy("loadCliApplication"),
  assembleApplication: lazy("assembleApplication"),
}));
vi.mock("../../src/cli/check-problems.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/check-problems.js")>()),
  assemble: lazy("assemble"),
}));
vi.mock("../../src/eval/project-policy.js", () => ({
  gatesOf: lazy("gatesOf"),
  runnerBoundaryWarningOf: lazy("runnerBoundaryWarningOf"),
}));
vi.mock("../../src/cli/application-path.js", () => ({
  applicationPathOf: lazy("applicationPathOf"),
}));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ rootOf: lazy("rootOf") }));

const { dataTargetOf, GATE_CHECKS, gateCheck, gateFailure, isSelected, printGateProblems } =
  await import("../../src/cli/gate-check.js");
const { deferredItemWarning, deferredWarning, gateCheckAsData } =
  await import("../../src/cli/gate-check-data.js");

const said: string[] = [];
const contextOf = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "gate",
    values,
    positionals: ["check", "pull-request"],
    io: { cwd: "/p", env: { SECRET: "1" } },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });
const policyOf = (parts: Record<string, unknown>): GatesPolicy => asFixture<GatesPolicy>(parts);
const checkOf = (name: string) => {
  const found = GATE_CHECKS.find((one) => one.name === name);
  if (found === undefined) throw new Error(`no check ${name}`);
  return found;
};
const problem = (code: string) => ({ file: "f.ts", code, message: code });

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.loadCliApplication.mockResolvedValue({
    path: { shown: "src/app.ts", file: "/p/src/app.ts" },
  });
  mocks.assemble.mockResolvedValue({ kind: "ok", assembled: { name: "assembled" } });
  mocks.rootOf.mockReturnValue("/p");
  mocks.applicationPathOf.mockReturnValue({ shown: "set/app.ts", file: "/p/set/app.ts" });
  mocks.gatesOf.mockReturnValue({ gates: true });
  for (const run of [
    "environmentProblems",
    "approvalProblems",
    "cassetteProblems",
    "testPresenceProblems",
    "coverageProblems",
    "evalCacheTrackedProblems",
    "modelProblemsOf",
    "modelPinProblems",
  ] as const)
    mocks[run].mockResolvedValue([]);
  mocks.arePinsEnforced.mockReturnValue(false);
  mocks.pinWarningsOf.mockReturnValue([]);
});

describe("the checks of the gate", () => {
  it("are, in order: the environment, the approvals, the cassettes, the tests, the coverage, the eval cache, the period budget, the pinned names of the models, the models", () => {
    expect(
      GATE_CHECKS.map((one) => ({
        name: one.name,
        stage: one.stage,
        flag: one.flag,
        declared: one.declaredBy !== undefined,
        active: one.isActive !== undefined,
        data: one.runAsData !== undefined,
        leaves: one.leaves,
      })),
    ).toEqual([
      { name: "environment", stage: "gate", declared: false, active: false, data: false },
      {
        name: "approvals",
        stage: "gate",
        declared: false,
        active: true,
        data: true,
        leaves:
          "approvals: the surfaces of cases, suites and judges (hashing them loads the suites)",
      },
      {
        name: "cassettes",
        stage: "gate",
        flag: "cassettes",
        declared: true,
        active: false,
        data: false,
      },
      { name: "tests", stage: "gate", declared: true, active: false, data: true },
      { name: "coverage", stage: "gate", declared: true, active: true, data: false },
      { name: "eval-cache", stage: "gate", declared: false, active: true, data: true },
      { name: "period-budget", stage: "gate", declared: true, active: false, data: true },
      { name: "model-pins", stage: "models", declared: false, active: true, data: false },
      {
        name: "models",
        stage: "models",
        flag: "models",
        declared: false,
        active: false,
        data: false,
      },
    ]);
  });

  it("run what each check names: the same function for the data of a check that loads nothing", () => {
    expect(checkOf("approvals").isActive).toBeDefined();
    mocks.isApprovalGated.mockReturnValue(true);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    const target = asFixture<Parameters<NonNullable<ReturnType<typeof checkOf>["isActive"]>>[0]>(
      {},
    );

    expect(checkOf("approvals").isActive?.(target)).toBe(true);
    expect(checkOf("eval-cache").isActive?.(target)).toBe(false);
    expect(mocks.isApprovalGated).toHaveBeenCalledWith(target);
    expect(mocks.hasTrackedEvalCache).toHaveBeenCalledWith(target);
    expect(checkOf("tests").run).toBe(checkOf("tests").runAsData);
    expect(checkOf("eval-cache").run).toBe(checkOf("eval-cache").runAsData);
  });

  it("leave the blind-node coverage to the end of the eval stage where `gate run` has one, and run it otherwise", () => {
    const isActive = checkOf("coverage").isActive;
    const asked = policyOf({ gates: { release: { eval: {} } } });
    const target = (verb: string, policy: GatesPolicy | undefined) =>
      asFixture<Parameters<NonNullable<typeof isActive>>[0]>({
        context: { command: "gate", positionals: [verb, "release"] },
        policy,
        trigger: "release",
      });

    expect(isActive?.(target("run", asked))).toBe(false);
    expect(isActive?.(target("check", asked))).toBe(true);
    expect(isActive?.(target("run", policyOf({})))).toBe(true);
    expect(isActive?.(target("run", undefined))).toBe(true);
  });

  it("declare themselves by the policy: cassettes by a cassettes line, tests and coverage by their own rules", () => {
    const cassettes = checkOf("cassettes").declaredBy;
    mocks.testsRequired.mockReturnValue(true);
    mocks.noBlindNodesRequired.mockReturnValue(false);

    expect(cassettes?.(policyOf({ cassettes: {} }), "release")).toBe(true);
    expect(cassettes?.(policyOf({}), "release")).toBe(false);
    expect(checkOf("tests").declaredBy?.(policyOf({}), "release")).toBe(true);
    expect(mocks.testsRequired).toHaveBeenCalledWith({}, "release");
    expect(checkOf("coverage").declaredBy?.(policyOf({}), "schedule")).toBe(false);
    expect(mocks.noBlindNodesRequired).toHaveBeenCalledWith({}, "schedule");
  });
});

describe("which check runs", () => {
  const trigger = "pull-request" as const;

  it("is every check that has no flag and is not declared, always", () => {
    expect(isSelected(checkOf("environment"), contextOf(), undefined, trigger)).toBe(true);
    expect(isSelected(checkOf("approvals"), contextOf(), policyOf({}), trigger)).toBe(true);
    expect(isSelected(checkOf("eval-cache"), contextOf(), undefined, trigger)).toBe(true);
  });

  it("is a declared check only where the project's policy declares it, and the flag asks for it anyway", () => {
    mocks.testsRequired.mockReturnValue(true);

    expect(isSelected(checkOf("tests"), contextOf(), undefined, trigger)).toBe(false);
    expect(isSelected(checkOf("tests"), contextOf(), policyOf({}), trigger)).toBe(true);
    mocks.testsRequired.mockReturnValue(false);
    expect(isSelected(checkOf("tests"), contextOf(), policyOf({}), trigger)).toBe(false);
    expect(isSelected(checkOf("cassettes"), contextOf(), policyOf({}), trigger)).toBe(false);
    expect(
      isSelected(checkOf("cassettes"), contextOf({ cassettes: true }), undefined, trigger),
    ).toBe(true);
    expect(
      isSelected(checkOf("cassettes"), contextOf({ cassettes: false }), undefined, trigger),
    ).toBe(false);
  });

  it("is a check that only its flag asks for (the models) only with the flag", () => {
    expect(isSelected(checkOf("models"), contextOf(), policyOf({}), trigger)).toBe(false);
    expect(isSelected(checkOf("models"), contextOf({ models: true }), undefined, trigger)).toBe(
      true,
    );
    expect(isSelected(checkOf("models"), contextOf({ models: "yes" }), undefined, trigger)).toBe(
      false,
    );
  });
});

describe("a check that has no flag", () => {
  it("is not asked for by a flag that happens to be called undefined: it has no flag to read", () => {
    mocks.testsRequired.mockReturnValue(true);
    const asked = contextOf({ undefined: true });

    expect(isSelected(checkOf("tests"), asked, undefined, "pull-request")).toBe(false);
    expect(isSelected(checkOf("cassettes"), asked, undefined, "pull-request")).toBe(false);
  });
});

describe("the project the data checks read", () => {
  it("is the application's path as set and as found, the variables of the process, the trigger and the policy, with nothing deferred", () => {
    const policy = policyOf({ tests: {} });
    const context = contextOf({ application: "set/app.ts" });

    const target = dataTargetOf(context, "release", policy);

    expect(mocks.applicationPathOf).toHaveBeenCalledWith(context);
    expect(target).toEqual({
      context,
      file: "set/app.ts",
      applicationFile: "/p/set/app.ts",
      env: { SECRET: "1" },
      needsSecrets: false,
      trigger: "release",
      policy,
      deferrals: [],
    });
  });
});

describe("agboss gate check on the application", () => {
  it("names the application when it does not assemble: the language's verdict, nothing else is checked", async () => {
    const problems = [problem("assembly.x")];
    mocks.assemble.mockResolvedValue({ kind: "failed", problems });

    expect(await gateCheck(contextOf(), "pull-request", undefined)).toEqual({
      kind: "unassembled",
      file: "src/app.ts",
      problems,
    });
    expect(mocks.environmentProblems).not.toHaveBeenCalled();
    expect(mocks.assemble.mock.calls[0]?.[0]).toBe("src/app.ts");
  });

  it("assembles with the profile the command line names", async () => {
    mocks.assembleApplication.mockResolvedValue({ name: "assembled" });
    mocks.assemble.mockImplementation(async (_file: string, build: () => Promise<unknown>) => ({
      kind: "ok",
      assembled: await build(),
    }));

    await gateCheck(contextOf({ profile: "prod" }), "pull-request", undefined);

    expect(mocks.assembleApplication.mock.calls[0]?.[2]).toBe("prod");
    expect(mocks.assembleApplication.mock.calls[0]?.[1]).toEqual({
      path: { shown: "src/app.ts", file: "/p/src/app.ts" },
    });
  });

  it("runs the checks that apply in order, each on the target, and names them", async () => {
    mocks.isApprovalGated.mockReturnValue(true);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    mocks.testsRequired.mockReturnValue(false);

    const outcome = await gateCheck(contextOf(), "pull-request", policyOf({ tests: {} }));

    expect(outcome).toEqual({
      kind: "checked",
      file: "src/app.ts",
      checks: ["environment", "approvals"],
      deferred: [],
      deferredItems: [],
      problems: [],
    });
    const target = mocks.environmentProblems.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(target).toMatchObject({
      file: "src/app.ts",
      applicationFile: "/p/src/app.ts",
      assembled: { name: "assembled" },
      needsSecrets: false,
      trigger: "pull-request",
      deferrals: [],
    });
    expect(mocks.approvalProblems.mock.calls[0]?.[0]).toBe(target);
    expect(mocks.isApprovalGated.mock.calls[0]?.[0]).toBe(target);
    expect(mocks.cassetteProblems).not.toHaveBeenCalled();
    expect(mocks.evalCacheTrackedProblems).not.toHaveBeenCalled();
  });

  it("asks for the secrets of the environment only when the models are checked, over the network", async () => {
    mocks.modelProblemsOf.mockResolvedValue([]);

    await gateCheck(contextOf({ models: true }), "pull-request", undefined);

    expect(
      (mocks.environmentProblems.mock.calls[0]?.[0] as { needsSecrets: boolean }).needsSecrets,
    ).toBe(true);
  });

  it("reports the stage of the first check that found something, and all the problems in the order of the checks", async () => {
    mocks.isApprovalGated.mockReturnValue(false);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    mocks.environmentProblems.mockResolvedValue([problem("env.a")]);
    mocks.modelProblemsOf.mockResolvedValue([
      { code: "model.x", key: "k", value: "v", model: "m", supported: "s" },
    ]);

    const outcome = await gateCheck(contextOf({ models: true }), "pull-request", undefined);

    expect(outcome).toMatchObject({
      kind: "checked",
      checks: ["environment", "models"],
      failedStage: "gate",
    });
    expect(asFixture<{ problems: unknown[] }>(outcome).problems).toEqual([
      problem("env.a"),
      { file: "src/app.ts", code: "model.x", message: "k = v — model m: s" },
    ]);

    mocks.environmentProblems.mockResolvedValue([]);
    const modelsOnly = await gateCheck(contextOf({ models: true }), "pull-request", undefined);
    expect(modelsOnly).toMatchObject({ failedStage: "models" });
    expect(mocks.modelProblemsOf.mock.calls[0]?.[0]).toEqual({ name: "assembled" });
    expect(mocks.modelProblemsOf.mock.calls[0]?.[1]).toEqual({ SECRET: "1" });
  });

  it("has no failed stage when nothing was found", async () => {
    mocks.isApprovalGated.mockReturnValue(false);
    mocks.hasTrackedEvalCache.mockReturnValue(false);

    const outcome = await gateCheck(contextOf(), "pull-request", undefined);

    expect("failedStage" in outcome).toBe(false);
  });

  it("warns first of a runner that crosses the boundary of the gate, naming it, where the project's gates say so", async () => {
    mocks.isApprovalGated.mockReturnValue(false);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    mocks.runnerBoundaryWarningOf.mockReturnValue("the runner may reach out");

    await gateCheck(contextOf(), "pull-request", undefined);

    expect(said).toEqual(["warning: the runner may reach out"]);
    expect(mocks.rootOf).toHaveBeenCalledWith(expect.anything(), "/p/src/app.ts");
    expect(mocks.gatesOf).toHaveBeenCalledWith("/p");
    expect(mocks.runnerBoundaryWarningOf).toHaveBeenCalledWith("/p", { gates: true });

    said.length = 0;
    mocks.runnerBoundaryWarningOf.mockReturnValue(undefined);
    await gateCheck(contextOf(), "pull-request", undefined);
    expect(said).toEqual([]);
  });

  it("#865 AC1: warns [retention.compaction-shorter-than-schedule] and records outcome.warnings when fullPayloadGraceWindow is shorter than gates.schedule.eval.every", async () => {
    mocks.isApprovalGated.mockReturnValue(false);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    mocks.assemble.mockResolvedValue({
      kind: "ok",
      assembled: { name: "assembled", fullPayloadGraceWindow: 3_600_000 },
    });
    const policy = policyOf({ gates: { schedule: { eval: { every: "24h" } } } });

    const warned = await gateCheck(contextOf(), "schedule", policy);

    const expected =
      "[retention.compaction-shorter-than-schedule] retention.fullPayloadGraceWindow (3600000 ms) is shorter than gates.schedule.eval.every (24h): unflagged execution payloads will be compacted before the scheduled eval can score or mine them";
    expect(said).toEqual([`warning: ${expected}`]);
    expect(warned).toStrictEqual({
      kind: "checked",
      file: "src/app.ts",
      checks: ["environment"],
      deferred: [],
      deferredItems: [],
      problems: [],
      warnings: [expected],
    });

    said.length = 0;
    mocks.assemble.mockResolvedValue({
      kind: "ok",
      assembled: { name: "assembled", fullPayloadGraceWindow: 86_400_000 },
    });
    const enough = await gateCheck(contextOf(), "schedule", policy);
    expect(said).toEqual([]);
    expect("warnings" in enough).toBe(false);
  });
});

describe("#1461: a model named by an alias", () => {
  it("is a problem of the models stage where the trigger refuses it", async () => {
    mocks.isApprovalGated.mockReturnValue(false);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    mocks.arePinsEnforced.mockReturnValue(true);
    mocks.modelPinProblems.mockResolvedValue([problem("model.unpinned-alias")]);

    const outcome = await gateCheck(contextOf(), "release", undefined);

    expect(outcome).toMatchObject({
      checks: ["environment", "model-pins"],
      failedStage: "models",
      problems: [problem("model.unpinned-alias")],
    });
    expect("warnings" in outcome).toBe(false);
  });

  it("is a warning elsewhere, said and kept in the outcome after the compaction's", async () => {
    mocks.isApprovalGated.mockReturnValue(false);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    mocks.pinWarningsOf.mockReturnValue(["[model.unpinned-alias] a", "[model.unpinned-alias] b"]);

    const outcome = await gateCheck(contextOf(), "pull-request", undefined);

    expect(outcome).toMatchObject({
      checks: ["environment"],
      problems: [],
      warnings: ["[model.unpinned-alias] a", "[model.unpinned-alias] b"],
    });
    expect(said).toEqual([
      "warning: [model.unpinned-alias] a",
      "warning: [model.unpinned-alias] b",
    ]);
    expect(mocks.modelPinProblems).not.toHaveBeenCalled();
    expect(mocks.pinWarningsOf.mock.calls[0]?.[0]).toMatchObject({
      trigger: "pull-request",
      assembled: { name: "assembled" },
    });
  });
});

describe("what the gate prints and fails with", () => {
  it("prints each problem as the check prints it", () => {
    printGateProblems(contextOf(), [problem("a.b"), problem("c.d")]);

    expect(said).toEqual(["f.ts a.b a.b", "f.ts c.d c.d"]);
    said.length = 0;
    printGateProblems(contextOf(), []);
    expect(said).toEqual([]);
  });

  it("is a failure of the gate, exit 7, counting the problems and naming the stage", () => {
    const failure = gateFailure(3, "models");

    expect([failure.kind, failure.code]).toEqual(["gate", "gate.failed"]);
    expect(failure.message).toBe(
      "3 problem(s) in the project gate (models) — see gates.yaml and agboss explain <code>",
    );
  });
});

describe("agboss gate check --pr", () => {
  const item: DeferredItem = {
    itemId: "judge:j",
    code: "eval.item-deferred",
    reason: "calls a function",
  };

  beforeEach(() => {
    mocks.isApprovalGated.mockReturnValue(false);
    mocks.hasTrackedEvalCache.mockReturnValue(false);
    mocks.testsRequired.mockReturnValue(false);
    mocks.noBlindNodesRequired.mockReturnValue(false);
    mocks.approvalDataProblems.mockResolvedValue([]);
  });

  it("says what a stage that is not run here, or a part of one, needs: the pull request's code or the network", () => {
    expect(deferredWarning("models")).toBe(
      "[gate.stage-deferred] models needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks",
    );
    expect(deferredItemWarning(item)).toBe(
      "[eval.item-deferred] judge:j: calls a function: not vouched for under --pr (outside the declarative subset); the protected gate verifies it after human review",
    );
  });

  it("loads nothing: it runs the data of the checks that have one, and names the others, and the part of one that needs the code, as deferred", async () => {
    mocks.isApprovalGated.mockReturnValue(true);
    mocks.hasTrackedEvalCache.mockReturnValue(true);
    mocks.testsRequired.mockReturnValue(true);
    mocks.noBlindNodesRequired.mockReturnValue(true);
    mocks.evalCacheTrackedProblems.mockResolvedValue([]);
    mocks.testPresenceProblems.mockResolvedValue([]);

    const outcome = await gateCheckAsData(
      contextOf({ cassettes: true, models: true }),
      "pull-request",
      policyOf({ cassettes: {} }),
    );

    expect(outcome).toEqual({
      kind: "checked",
      file: "set/app.ts",
      checks: ["approvals", "tests", "eval-cache"],
      deferred: [
        "environment",
        "approvals: the surfaces of cases, suites and judges (hashing them loads the suites)",
        "cassettes",
        "coverage",
        "models",
      ],
      deferredItems: [],
      problems: [],
    });
    expect(mocks.loadCliApplication).not.toHaveBeenCalled();
    expect(mocks.environmentProblems).not.toHaveBeenCalled();
    expect(mocks.approvalProblems).not.toHaveBeenCalled();
    expect(mocks.approvalDataProblems).toHaveBeenCalledTimes(1);
  });

  it("passes the checks what they leave deferred: the items the data check says it did not vouch for are in the outcome", async () => {
    mocks.approvalDataProblems.mockImplementation((target: { deferrals: unknown[] }) => {
      target.deferrals.push(item);
      return Promise.resolve([]);
    });
    mocks.isApprovalGated.mockReturnValue(true);

    const outcome = await gateCheckAsData(contextOf(), "pull-request", undefined);

    expect(outcome).toMatchObject({ deferredItems: [item] });
  });

  it("reports the stage of the first check that found something, all the problems in order", async () => {
    mocks.isApprovalGated.mockReturnValue(true);
    mocks.hasTrackedEvalCache.mockReturnValue(true);
    mocks.approvalDataProblems.mockResolvedValue([]);
    mocks.evalCacheTrackedProblems.mockResolvedValue([problem("cache.a")]);

    const outcome = await gateCheckAsData(contextOf(), "pull-request", undefined);

    expect(outcome).toMatchObject({
      checks: ["approvals", "eval-cache"],
      failedStage: "gate",
      problems: [problem("cache.a")],
    });
    mocks.approvalDataProblems.mockResolvedValue([problem("a.1"), problem("a.2")]);
    mocks.evalCacheTrackedProblems.mockResolvedValue([problem("cache.b")]);
    const both = await gateCheckAsData(contextOf(), "pull-request", undefined);
    expect(asFixture<{ problems: unknown[] }>(both).problems).toEqual([
      problem("a.1"),
      problem("a.2"),
      problem("cache.b"),
    ]);
  });

  it("has no failed stage when nothing was found, and warns of the runner's boundary before anything is checked", async () => {
    mocks.runnerBoundaryWarningOf.mockReturnValue("the runner may reach out");

    const outcome = await gateCheckAsData(contextOf(), "pull-request", undefined);

    expect("failedStage" in outcome).toBe(false);
    expect(said).toEqual(["warning: the runner may reach out"]);
    expect(mocks.gatesOf).toHaveBeenCalledWith("/p");
    expect(mocks.runnerBoundaryWarningOf).toHaveBeenCalledWith("/p", { gates: true });
    said.length = 0;
    mocks.runnerBoundaryWarningOf.mockReturnValue(undefined);
    await gateCheckAsData(contextOf(), "pull-request", undefined);
    expect(said).toEqual([]);
  });
});
