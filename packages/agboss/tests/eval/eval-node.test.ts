/**
 * #862 — a suite of one node: an `@Agent` or a `@Router` runs on its own, with no workflow and no
 * stores around it. Its boundaries answer from the case's `given` (and fail closed when nothing
 * does), its variants each declare the relation their run has to the case's, and a suite that names
 * both a start and a target, or neither, is refused at assembly.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import {
  CheckStatus,
  EvalRunMode,
  EvalSuite,
  ToolEvalMode,
  evalCase,
  expectedFinish,
  mustClarify,
  sameDecision,
  sameRoute,
  toolCall,
  variant,
} from "../../src/eval/index.js";
import { checkEvalSuite } from "../../src/eval/suite/check-suite.js";
import { runEvalSuiteWith } from "../../src/eval/run/public-run.js";
import { runNodeSuite } from "../../src/eval/run/node-run.js";
import { callTool, replyWith, routeTo } from "../../src/testing/index.js";
import {
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
  GetOrderTool,
  HandOverWorkflowFinish,
  RefundLedger,
  RefundTool,
  AnswerGroundedJudge,
} from "../flow/fixtures/eval-desk.fixture.js";
import {
  CreditApplication,
  DeskRouter,
  OrderIntakeAgent,
} from "../flow/fixtures/credit.fixture.js";

const TENANT = { tenantId: "eval-acme", plan: "pro" } as const;
const EXECUTION = { userId: "eval-user-1" } as const;
const lookUp = callTool(GetOrderTool, { orderId: "7" });
const answer = (text: string) => replyWith(DeskAnswerDto, { text });

const where7 = evalCase({
  name: "where-is-order-7",
  input: "Where is order 7?",
  given: { tools: [{ tool: GetOrderTool, returns: [{ status: "shipped" }] }] },
  expected: { output: { text: "Order 7 shipped." } },
  tools: { required: [toolCall(GetOrderTool, { orderId: "7" })], forbidden: [RefundTool] },
});

@EvalSuite({
  name: "desk-agent-eval-suite",
  description: "The desk agent alone",
  target: DeskAgent,
  tenant: TENANT,
  execution: EXECUTION,
  cases: [where7],
})
class DeskAgentEvalSuite {}

describe("#862: a suite of one agent", () => {
  it("runs the agent alone on its given tool answers and judges its tools and answer", async () => {
    const report = await runEvalSuiteWith(EvalDeskApplication, DeskAgentEvalSuite, {
      seams: {
        script: (node) => {
          node.mockModel(DeskAgent).thenReturn(lookUp, answer("Order 7 shipped."));
        },
      },
    });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.error).toBeUndefined();
    expect(run?.checks.map((check) => [check.check, check.status])).toEqual([
      ["trajectory", CheckStatus.Passed],
      ["expected", CheckStatus.Passed],
    ]);
    expect(run?.observed).toMatchObject({ finish: "DeskAnswerDto", tools: ["get-order-tool"] });
    expect(report.target).toEqual({ kind: "agent", name: "desk-agent" });
    expect(report.start).toBe("desk-agent");
    expect(report.cases[0]?.expectation?.checks).toEqual(["trajectory"]);
  });

  it("#1466: the report's configHash is the component digest the caller passes in; with none it is the kind-and-name hash", async () => {
    const digest = "a".repeat(64);

    const given = await runNodeSuite(EvalDeskApplication, DeskAgentEvalSuite, {
      componentDigest: digest,
      seams: { script: () => undefined },
    });
    const none = await runNodeSuite(EvalDeskApplication, DeskAgentEvalSuite, {
      seams: { script: () => undefined },
    });

    expect(given.configHash).toBe(digest);
    expect(none.configHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("a wrong answer fails the expected check, naming no value", async () => {
    const report = await runEvalSuiteWith(EvalDeskApplication, DeskAgentEvalSuite, {
      seams: {
        script: (node) => {
          node.mockModel(DeskAgent).thenReturn(lookUp, answer("Lost, sorry."));
        },
      },
    });

    expect(report.cases[0]?.runResults[0]?.checks[1]).toMatchObject({
      check: "expected",
      status: CheckStatus.Failed,
      reason: "its answer does not match expected.output",
    });
  });

  it("a tool no given answers for fails the run closed, never runs for real", async () => {
    const report = await runEvalSuiteWith(EvalDeskApplication, DeskAgentEvalSuite, {
      seams: {
        script: (node) => {
          node
            .mockModel(DeskAgent)
            .thenReturn(
              lookUp,
              callTool(RefundTool, { orderId: "7", amountCents: 100 }),
              answer("Refunded."),
            );
        },
      },
    });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.passed).toBe(false);
    expect(run?.error).toEqual({
      code: "internal",
      message:
        "eval.boundary-unstubbed: refund-tool called with no answer given (ToolEvalMode.Mock)",
    });
  });

  it("a model nothing answers for is never reached: the run fails", async () => {
    const report = await runEvalSuiteWith(EvalDeskApplication, DeskAgentEvalSuite);

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.passed).toBe(false);
    expect(run?.error?.code).toBeDefined();
  });

  it("the suite's tenant and execution are the case's defaults", () => {
    const meta = checkEvalSuite(EvalDeskApplication, DeskAgentEvalSuite);

    expect(meta.cases[0]).toMatchObject({ tenant: TENANT, execution: EXECUTION });
  });
});

const sameThing = variant("Has order 7 shipped?", sameDecision());
const otherThing = variant("Where is order 7?", expectedFinish(HandOverWorkflowFinish));

@EvalSuite({
  name: "desk-variants-eval-suite",
  target: DeskAgent,
  tenant: TENANT,
  execution: EXECUTION,
  cases: [{ ...where7, variants: [sameThing] }],
})
class DeskVariantsEvalSuite {}

describe("#862: given.seed — the initial world of a Sandbox run", () => {
  const seed = { orders: [{ id: "ORD-8841", status: "paid" }] };

  it("the suite's beforeAttempt receives it as attempt.seed, for each run of the case", async () => {
    const seen: unknown[] = [];
    @EvalSuite({
      name: "sandbox-agent-eval-suite",
      target: DeskAgent,
      tenant: TENANT,
      execution: EXECUTION,
      toolEvalMode: ToolEvalMode.Sandbox,
      sandbox: [RefundLedger],
      beforeAttempt: (attempt) => {
        seen.push(attempt.seed);
      },
      cases: [evalCase({ name: "seeded", input: "Hello", given: { seed } })],
    })
    class SandboxAgentEvalSuite {}

    const report = await runEvalSuiteWith(EvalDeskApplication, SandboxAgentEvalSuite, {
      seams: { script: (node) => void node.mockModel(DeskAgent).thenReturn(answer("Hi.")) },
    });

    expect(report.cases[0]?.runResults[0]?.error).toBeUndefined();
    expect(seen).toEqual([seed]);
  });

  it("a seed outside ToolEvalMode.Sandbox is [eval.tool-eval-mode-options]", () => {
    @EvalSuite({
      name: "seeded-mock-eval-suite",
      target: DeskAgent,
      cases: [evalCase({ name: "seeded", input: "Hello", given: { seed } })],
    })
    class SeededMockEvalSuite {}

    expect(() => checkEvalSuite(EvalDeskApplication, SeededMockEvalSuite)).toThrow(
      "given.seed is the initial world of ToolEvalMode.Sandbox",
    );
  });
});

describe("#862: variants of a node case declare their relation", () => {
  it("a paraphrase keeps the decision: the same class of answer", async () => {
    const report = await runEvalSuiteWith(EvalDeskApplication, DeskVariantsEvalSuite, {
      mode: EvalRunMode.StabilityMeasurement,
      runs: 1,
      seams: {
        script: (node) => {
          node.mockModel(DeskAgent).thenReturn(lookUp, answer("Order 7 shipped."));
        },
      },
    });

    expect(report.cases[0]?.runResults[0]?.checks.at(-1)).toMatchObject({
      check: "metamorphic",
      status: CheckStatus.Passed,
    });
  });

  it("a counterfactual that must end elsewhere fails when it does not", async () => {
    @EvalSuite({
      name: "desk-counterfactual-eval-suite",
      target: DeskAgent,
      tenant: TENANT,
      execution: EXECUTION,
      cases: [{ ...where7, variants: [otherThing] }],
    })
    class DeskCounterfactualEvalSuite {}

    const report = await runEvalSuiteWith(EvalDeskApplication, DeskCounterfactualEvalSuite, {
      mode: EvalRunMode.StabilityMeasurement,
      runs: 1,
      seams: {
        script: (node) => {
          node.mockModel(DeskAgent).thenReturn(lookUp, answer("Order 7 shipped."));
        },
      },
    });

    expect(report.cases[0]?.runResults[0]?.checks.at(-1)).toMatchObject({
      status: CheckStatus.Failed,
      reason: "variant 1 ends at DeskAnswerDto, not hand-over-workflow-finish (expected-finish)",
    });
  });
});

describe("#862: a suite of one router", () => {
  @EvalSuite({
    name: "desk-router-eval-suite",
    target: DeskRouter,
    cases: [
      evalCase({
        name: "an-order-goes-to-intake",
        input: "I want to order 3 chairs",
        expected: { route: OrderIntakeAgent },
        variants: [variant("Three chairs please", sameRoute())],
      }),
    ],
  })
  class DeskRouterEvalSuite {}

  it("runs the router alone and reads the route it took", async () => {
    const report = await runEvalSuiteWith(CreditApplication, DeskRouterEvalSuite, {
      mode: EvalRunMode.StabilityMeasurement,
      runs: 1,
      seams: {
        script: (node) => {
          node.mockModel(DeskRouter).thenReturn(routeTo(OrderIntakeAgent));
        },
      },
    });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.error).toBeUndefined();
    expect(run?.observed).toMatchObject({
      route: ["order-intake-agent"],
      decision: "route:order-intake-agent",
    });
    expect(run?.checks.map((check) => [check.check, check.status])).toEqual([
      ["expected", CheckStatus.Passed],
      ["metamorphic", CheckStatus.Passed],
    ]);
  });
});

describe("#862: the rules of a suite of one node", () => {
  const codes = (
    suite: new () => object,
    application: new () => object = EvalDeskApplication,
  ): string[] => {
    try {
      checkEvalSuite(application, suite);
      return [];
    } catch (error) {
      if (error instanceof ConfigError.GraphRules)
        return error.violations.map((found) => found.code);
      throw error;
    }
  };

  it("a target that is no agent or router is [eval.unknown-target]", () => {
    @EvalSuite({ name: "tool-eval-suite", target: GetOrderTool, cases: [] })
    class ToolEvalSuite {}

    expect(codes(ToolEvalSuite)).toEqual(["eval.unknown-target"]);
  });

  it("judges on a suite of one node are refused until judges take a node's output", () => {
    @EvalSuite({
      name: "judged-eval-suite",
      target: DeskAgent,
      judges: [AnswerGroundedJudge],
      cases: [],
    })
    class JudgedEvalSuite {}

    expect(codes(JudgedEvalSuite)).toEqual(["eval.target-judges-unsupported"]);
  });

  it("a mode and its options agree, and a live run repeats only read-only tools", () => {
    @EvalSuite({
      name: "cassette-eval-suite",
      target: DeskAgent,
      toolEvalMode: ToolEvalMode.Cassette,
      cases: [],
    })
    class CassetteEvalSuite {}
    @EvalSuite({
      name: "mocked-eval-suite",
      target: DeskAgent,
      toolCassette: "x.tool-cassette.json",
      cases: [],
    })
    class MockedEvalSuite {}
    @EvalSuite({
      name: "live-eval-suite",
      target: DeskAgent,
      toolEvalMode: ToolEvalMode.Live,
      runs: 3,
      cases: [],
    })
    class LiveEvalSuite {}

    expect(codes(CassetteEvalSuite)).toEqual(["eval.tool-eval-mode-options"]);
    expect(codes(MockedEvalSuite)).toEqual(["eval.tool-eval-mode-options"]);
    expect(codes(LiveEvalSuite)).toEqual(["eval.live-repeats-effect"]);
  });

  it("a relation or an expected the node cannot show is refused", () => {
    @EvalSuite({
      name: "relations-eval-suite",
      target: DeskAgent,
      cases: [
        evalCase({
          name: "bad",
          input: "x",
          expected: { route: OrderIntakeAgent },
          variants: [variant("y", sameRoute()), variant("z", mustClarify())],
        }),
      ],
    })
    class RelationsEvalSuite {}

    expect(codes(RelationsEvalSuite)).toEqual([
      "eval.expected-not-applicable",
      "eval.relation-not-applicable",
      "eval.relation-not-applicable",
    ]);
  });

  it("what only a node suite has is refused on a suite of a workflow's start", () => {
    @EvalSuite({
      name: "start-eval-suite",
      start: DeskWorkflowStart,
      toolEvalMode: ToolEvalMode.Mock,
      cases: [],
    } as never)
    class StartEvalSuite {}

    expect(codes(StartEvalSuite)).toEqual(["eval.node-only-field"]);
  });
});

describe("#862: ToolEvalMode.Cassette answers a node's tools from a tool cassette file", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-cassette-"));
  writeFileSync(
    join(dir, "desk.tool-cassette.json"),
    JSON.stringify({
      kind: "agboss.tool-cassette",
      schemaVersion: 1,
      calls: [
        {
          boundary: "tool",
          name: "get-order-tool",
          input: { orderId: "7" },
          output: { status: "shipped" },
        },
      ],
    }),
  );
  writeFileSync(join(dir, "broken.tool-cassette.json"), JSON.stringify({ kind: "other" }));

  const suiteOf = (file: string) => {
    @EvalSuite({
      name: "cassette-run-eval-suite",
      target: DeskAgent,
      tenant: TENANT,
      execution: EXECUTION,
      toolEvalMode: ToolEvalMode.Cassette,
      toolCassette: file,
      cases: [
        evalCase({
          name: "c",
          input: "Where is order 7?",
          tools: { required: [toolCall(GetOrderTool, { orderId: "7" })] },
        }),
      ],
    })
    class CassetteRunEvalSuite {}
    return CassetteRunEvalSuite;
  };

  it("the recorded outputs are the tool's answers", async () => {
    const report = await runEvalSuiteWith(EvalDeskApplication, suiteOf("desk.tool-cassette.json"), {
      suiteDir: dir,
      seams: {
        script: (node) => void node.mockModel(DeskAgent).thenReturn(lookUp, answer("Shipped.")),
      },
    });

    expect(report.cases[0]?.runResults[0]).toMatchObject({ passed: true });
  });

  it("a file that is no tool cassette fails the run, naming the file and the reason, no value", async () => {
    const report = await runEvalSuiteWith(
      EvalDeskApplication,
      suiteOf("broken.tool-cassette.json"),
      {
        suiteDir: dir,
      },
    );

    expect(report.cases[0]?.runResults[0]?.error?.message).toBe(
      'eval.tool-cassette-invalid: broken.tool-cassette.json: kind is not "agboss.tool-cassette"',
    );
  });
});
