/** #867: what a run artifact shows of each node and branch, case by case. */
import { ChildExecutionStatus, ComponentKind, ExecutionStatus, ToolCallStatus } from "@agboss/core";
import {
  CheckStatus,
  EvalCheckKind,
  type EvalCaseReport,
  type EvalChildTrace,
  type EvalCheckResult,
  type EvalExecutionTrace,
  type EvalStepTrace,
  type EvalRunResult,
} from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import {
  caseNodesOf,
  evidenceOfReport,
  isReplayedStep,
  nodeNameOf,
} from "../../src/eval/node-coverage/evidence.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { artifactOf, caseOf as reportedCase, REFUNDS_ARTIFACT } from "../eval-html/artifacts.js";
import { stepOf } from "../eval-html/traced-artifacts.js";

const at = (second: number): Date => new Date(Date.UTC(2026, 0, 5, 9, 0, second));

const trace = (
  steps: EvalExecutionTrace["steps"],
  over: Partial<EvalExecutionTrace> = {},
): EvalExecutionTrace => ({
  executionId: "execution-1",
  status: ExecutionStatus.Finished,
  path: steps.map((one) => one.nodeId),
  steps,
  handledErrors: [],
  pauses: [],
  compensations: [],
  children: [],
  ...over,
});

const checkOf = (
  check: string,
  kind: EvalCheckKind,
  status: CheckStatus = CheckStatus.Passed,
): EvalCheckResult => ({ check, kind, status });

const runOf = (parts: Partial<EvalRunResult> = {}): EvalRunResult => ({
  run: 1,
  threadId: "thread-1",
  passed: true,
  checks: [],
  executionUsd: usd(0),
  judgeUsd: usd(0),
  totalUsd: usd(0),
  ...parts,
});

const caseOf = (
  runResults: readonly EvalRunResult[],
  parts: Partial<EvalCaseReport> = {},
): EvalCaseReport => ({
  name: "refund-case",
  caseHash: "hash",
  planned: runResults.length,
  executed: runResults.length,
  passed: runResults.length,
  failed: 0,
  skipped: 0,
  passAtK: true,
  passHatK: true,
  isUnstable: false,
  runResults,
  ...parts,
});

describe("eval coverage: the visits of a workflow run", () => {
  const agent = (over: Parameters<typeof stepOf>[2] = {}) =>
    stepOf("refund-agent", ComponentKind.Agent, {
      spentUsd: usd(0.0125),
      startedAt: at(0),
      endedAt: at(1),
      modelCalls: [
        {
          caller: "refund-agent",
          model: "m",
          provider: "p",
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          costUsd: usd(0.0125),
        },
        {
          caller: "refund-agent",
          model: "m",
          provider: "p",
          inputTokens: 50,
          outputTokens: 5,
          cacheReadTokens: 0,
          costUsd: usd(0),
        },
      ],
      ...over,
    });

  it("tallies visits, spend, tokens and the mean time of a visit by node, over the executed runs", () => {
    const found = caseNodesOf(
      caseOf([
        runOf({ trace: trace([agent(), agent({ startedAt: at(0), endedAt: at(3) })]) }),
        runOf({ run: 2, trace: trace([agent()]) }),
      ]),
      undefined,
    );
    expect(found.nodes).toEqual({
      "refund-agent": {
        visits: 3,
        replayed: 0,
        usd: 0.0375,
        tokens: 525,
        inputTokens: 450,
        outputTokens: 75,
        latencyMs: 1667,
        retries: 0,
        judgeRetries: 0,
        assertions: {},
      },
    });
  });

  it("counts a copy of a node and the steps of a child as the node they are", () => {
    const child = trace([stepOf("faq-agent", ComponentKind.Agent)]);
    const found = caseNodesOf(
      caseOf([
        runOf({
          trace: trace(
            [
              stepOf("refund-agent#2", ComponentKind.Agent),
              stepOf("refund-agent", ComponentKind.Agent),
            ],
            {
              children: [
                asFixture<EvalChildTrace>({
                  ...child,
                  workflow: "faq-workflow",
                  status: ChildExecutionStatus.Finished,
                  launchedBy: "launch",
                }),
              ],
            },
          ),
        }),
      ]),
      undefined,
    );
    expect(Object.keys(found.nodes)).toEqual(["faq-agent", "refund-agent"]);
    expect(found.nodes["refund-agent"]?.visits).toBe(2);
  });

  it("counts a visit a replay satisfied apart, by its marker", () => {
    const replayed = asFixture<EvalStepTrace>({ ...agent(), isReplayed: true });
    expect(isReplayedStep(replayed)).toBe(true);
    expect(isReplayedStep(agent())).toBe(false);
    expect(isReplayedStep(asFixture<EvalStepTrace>({ ...agent(), isReplayed: "yes" }))).toBe(false);
    const found = caseNodesOf(caseOf([runOf({ trace: trace([replayed, agent()]) })]), undefined);
    expect(found.nodes["refund-agent"]?.visits).toBe(2);
    expect(found.nodes["refund-agent"]?.replayed).toBe(1);
  });

  it("counts a visit asked again for a DTO, a tool's arguments or a judge", () => {
    const toolCall = {
      tool: "t",
      status: ToolCallStatus.Succeeded,
      input: {},
      isResultTruncated: false,
      validationAttempts: 1,
      startedAt: at(0),
      endedAt: at(0),
    };
    const found = caseNodesOf(
      caseOf([
        runOf({
          trace: trace([
            agent({ validationAttempts: 1 }),
            agent({ toolCalls: [toolCall] }),
            agent({ judgeVerdicts: [{ judge: "j", attempt: 1, passed: true }] }),
            agent({ judgeVerdicts: [{ judge: "j", attempt: 0, passed: true }] }),
          ]),
        }),
      ]),
      undefined,
    );
    expect(found.nodes["refund-agent"]?.retries).toBe(2);
    expect(found.nodes["refund-agent"]?.judgeRetries).toBe(1);
  });

  it("a run without a trace shows no visit, and a run that did not execute shows nothing", () => {
    expect(caseNodesOf(caseOf([runOf()]), undefined)).toEqual({ nodes: {}, branches: [] });
    expect(caseNodesOf(caseOf([], { planned: 2, executed: 0, skipped: 2 }), undefined)).toEqual({
      nodes: {},
      branches: [],
    });
  });
});

describe("eval coverage: what a check asserts", () => {
  const expectation = {
    requiredTools: [{ tool: "get-order-tool" }],
    forbiddenTools: ["delete-order-tool"],
    invariantTools: ["refund-tool"],
    checks: ["trajectory"],
  };
  const calling = (node: string, tool: string) =>
    stepOf(node, ComponentKind.Agent, {
      toolCalls: [
        {
          tool,
          status: ToolCallStatus.Succeeded,
          input: {},
          isResultTruncated: false,
          validationAttempts: 0,
          startedAt: at(0),
          endedAt: at(0),
        },
      ],
    });

  const required = { ...expectation, forbiddenTools: [] };

  it("a tool check is attributed to the live nodes that called a tool it names", () => {
    const found = caseNodesOf(
      caseOf(
        [
          runOf({
            checks: [checkOf("trajectory", EvalCheckKind.Tools)],
            trace: trace([
              calling("order-agent", "get-order-tool"),
              calling("refund-agent", "refund-tool"),
              calling("other-agent", "unrelated-tool"),
            ]),
          }),
        ],
        { expectation: required },
      ),
      undefined,
    );
    expect(found.nodes["order-agent"]?.assertions).toEqual({ trajectory: 1 });
    expect(found.nodes["refund-agent"]?.assertions).toEqual({ trajectory: 1 });
    expect(found.nodes["other-agent"]?.assertions).toEqual({});
  });

  it("a case that forbids a tool asserts it on every live agent: an obedient one did not call it", () => {
    const found = caseNodesOf(
      caseOf(
        [
          runOf({
            checks: [checkOf("trajectory", EvalCheckKind.Tools)],
            trace: trace([
              calling("order-agent", "get-order-tool"),
              stepOf("route-it", ComponentKind.Router),
              stepOf("notify", ComponentKind.Action),
            ]),
          }),
        ],
        { expectation },
      ),
      undefined,
    );
    expect(found.nodes["order-agent"]?.assertions).toEqual({ trajectory: 1 });
    expect(found.nodes["route-it"]?.assertions).toEqual({});
    expect(found.nodes.notify?.assertions).toEqual({});
  });

  it("retrieval is asserted on every live agent, a judge on every live step: an end-to-end check of the live path", () => {
    const found = caseNodesOf(
      caseOf([
        runOf({
          checks: [
            checkOf("retrieval", EvalCheckKind.Retrieval),
            checkOf("polite-judge", EvalCheckKind.Judge),
            checkOf("grounded-judge", EvalCheckKind.Judge),
          ],
          trace: trace([
            stepOf("order-agent", ComponentKind.Agent),
            stepOf("notify", ComponentKind.Action),
          ]),
        }),
      ]),
      undefined,
    );
    expect(found.nodes["order-agent"]?.assertions).toEqual({ judge: 2, retrieval: 1 });
    expect(found.nodes.notify?.assertions).toEqual({ judge: 2 });
  });

  it("a replayed step is never asserted, and a node no run visited has nothing", () => {
    const replayed = asFixture<EvalStepTrace>({
      ...stepOf("order-agent", ComponentKind.Agent),
      isReplayed: true,
    });
    const found = caseNodesOf(
      caseOf([
        runOf({
          checks: [checkOf("polite-judge", EvalCheckKind.Judge)],
          trace: trace([replayed, stepOf("notify", ComponentKind.Action)]),
        }),
      ]),
      undefined,
    );
    expect(found.nodes["order-agent"]?.assertions).toEqual({});
    expect(found.nodes["order-agent"]?.replayed).toBe(1);
    expect(found.nodes.notify?.assertions).toEqual({ judge: 1 });
    expect(found.nodes.missing).toBeUndefined();
  });

  it("a check the cascade skipped asserts nothing, nor does a variants check", () => {
    const found = caseNodesOf(
      caseOf(
        [
          runOf({
            checks: [
              checkOf("trajectory", EvalCheckKind.Tools, CheckStatus.Skipped),
              checkOf("polite-judge", EvalCheckKind.Judge, CheckStatus.Skipped),
              checkOf("metamorphic", EvalCheckKind.Metamorphic),
            ],
            trace: trace([calling("order-agent", "get-order-tool")]),
          }),
        ],
        { expectation },
      ),
      undefined,
    );
    expect(found.nodes["order-agent"]?.assertions).toEqual({});
  });

  it("a case with no expectation asserts no tool", () => {
    const found = caseNodesOf(
      caseOf([
        runOf({
          checks: [checkOf("trajectory", EvalCheckKind.Tools)],
          trace: trace([calling("order-agent", "get-order-tool")]),
        }),
      ]),
      undefined,
    );
    expect(found.nodes["order-agent"]?.assertions).toEqual({});
  });
});

describe("eval coverage: a suite of one node", () => {
  const results = [
    runOf({
      executionUsd: usd(0.2),
      executionTokens: 300,
      checks: [
        checkOf("trajectory", EvalCheckKind.Tools),
        checkOf("polite-judge", EvalCheckKind.Judge),
        checkOf("retrieval", EvalCheckKind.Retrieval, CheckStatus.Failed),
        checkOf("skipped-judge", EvalCheckKind.Judge, CheckStatus.Skipped),
        checkOf("metamorphic", EvalCheckKind.Metamorphic),
      ],
      observed: { status: ExecutionStatus.Finished, route: ["refund-agent"], tools: [] },
    }),
    runOf({
      run: 2,
      executionUsd: usd(0.1),
      executionTokens: 100,
      checks: [checkOf("trajectory", EvalCheckKind.Tools)],
    }),
  ];

  it("one visit of the target per run, what the run cost, every check that ran, no latency and no retries", () => {
    const found = caseNodesOf(caseOf(results), "triage-router");
    expect(found.nodes).toEqual({
      "triage-router": {
        visits: 2,
        replayed: 0,
        usd: 0.3,
        tokens: 400,
        assertions: { judge: 1, retrieval: 1, trajectory: 2 },
      },
    });
    expect("latencyMs" in (found.nodes["triage-router"] ?? {})).toBe(false);
    expect("retries" in (found.nodes["triage-router"] ?? {})).toBe(false);
  });

  it("a run the eval cache satisfied is a replayed visit and asserts nothing", () => {
    const found = caseNodesOf(
      caseOf([
        runOf({ isReplayed: true, checks: [checkOf("trajectory", EvalCheckKind.Tools)] }),
        runOf({ run: 2, checks: [checkOf("trajectory", EvalCheckKind.Tools)] }),
      ]),
      "triage-router",
    );
    expect(found.nodes["triage-router"]).toMatchObject({
      visits: 2,
      replayed: 1,
      assertions: { trajectory: 1 },
    });
  });

  it("a router's branch is the target and what it chose, sorted and once", () => {
    const routed = (run: number, chose: string): EvalRunResult =>
      runOf({ run, observed: { status: ExecutionStatus.Finished, route: [chose], tools: [] } });
    const found = caseNodesOf(
      caseOf([
        routed(1, "refund-agent"),
        routed(2, "faq-agent#2"),
        routed(3, "refund-agent"),
        runOf({ run: 4 }),
      ]),
      "triage-router",
    );
    expect(found.branches).toEqual(["triage-router>faq-agent", "triage-router>refund-agent"]);
  });
});

describe("eval coverage: the branches of a workflow run", () => {
  it("are the consecutive pairs of its path, a copy as its node", () => {
    const observed = {
      status: ExecutionStatus.Finished,
      route: ["start", "triage-router", "faq-agent#2", "finish"],
      tools: [],
    };
    const found = caseNodesOf(caseOf([runOf({ observed })]), undefined);
    expect(found.branches).toEqual([
      "faq-agent>finish",
      "start>triage-router",
      "triage-router>faq-agent",
    ]);
  });
});

describe("eval coverage: the evidence of a run artifact", () => {
  it("keeps each case's runs, cohorts and what its nodes showed", () => {
    const found = evidenceOfReport(REFUNDS_ARTIFACT);
    expect(Object.keys(found)).toEqual(REFUNDS_ARTIFACT.cases.map((one) => one.name));
    for (const one of REFUNDS_ARTIFACT.cases)
      expect(found[one.name]).toMatchObject({
        planned: one.planned,
        executed: one.executed,
        skipped: one.skipped,
        passed: one.passed,
        failed: one.failed,
        passAtK: one.passAtK,
        passHatK: one.passHatK,
        cohorts: ["*"],
      });
  });

  it("reads a suite of one node by its target", () => {
    const base = artifactOf([reportedCase("route-it", [runOf({ executionTokens: 10 })])]);
    const report = {
      ...base,
      target: { kind: ComponentKind.Router as const, name: "triage-router" },
    };
    const found = evidenceOfReport(report);
    const nodes = Object.values(found).flatMap((one) => Object.keys(one.nodes));
    expect(new Set(nodes)).toEqual(new Set(["triage-router"]));
  });
});

describe("nodeNameOf", () => {
  it("drops the number of a copy and nothing else", () => {
    expect(nodeNameOf("critic-agent#2")).toBe("critic-agent");
    expect(nodeNameOf("critic-agent#12")).toBe("critic-agent");
    expect(nodeNameOf("critic-agent")).toBe("critic-agent");
    expect(nodeNameOf("a#2-b")).toBe("a#2-b");
    expect(nodeNameOf("a#x")).toBe("a#x");
  });
});
