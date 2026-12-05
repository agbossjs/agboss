/**
 * #867: the coverage of a workflow graph by the union of its suites. A node is verified only by an approved case
 * that ran it live with a check attributed to it; drafts, stale items, retired cases and replayed visits are counted
 * apart and never lift a node.
 */
import { describe, expect, it } from "vitest";
import { coverageOf } from "../../src/eval/node-coverage/build.js";
import {
  BranchState,
  CaseCoverageState,
  NodeState,
  type CoverageInput,
  type EvalCoverageReport,
} from "../../src/eval/node-coverage/model.js";
import {
  approved,
  evidenceCase,
  evidenceOf,
  figures,
  GRAPH,
  nodeSuite,
  stateOf,
  workflowSuite,
} from "./fixtures.js";

const ALL = { mode: "all" } as const;

const report = (
  input: Partial<CoverageInput>,
  selection: EvalCoverageReport["selection"] = ALL,
): EvalCoverageReport =>
  coverageOf({ workflows: GRAPH, suites: [], evidence: [], ...input }, selection);

const nodeOf = (found: EvalCoverageReport, name: string) => {
  const one = found.nodes.find((each) => each.node === name);
  if (one === undefined) throw new Error(`no node ${name}`);
  return one;
};

describe("eval coverage: where a node stands", () => {
  it("a node no suite declares is undeclared and blind", () => {
    const found = report({});
    expect(found.nodes.map((one) => [one.node, one.state, one.isBlind])).toEqual([
      ["faq-agent", NodeState.Undeclared, true],
      ["notify-action", NodeState.Undeclared, true],
      ["refund-agent", NodeState.Undeclared, true],
      ["triage-router", NodeState.Undeclared, true],
    ]);
  });

  it("drafts, stale items and retired cases declare a node apart and never cover it", () => {
    const found = report({
      suites: [
        nodeSuite("refund-eval-suite", "refund-agent", [
          stateOf("a", CaseCoverageState.Draft),
          stateOf("b", CaseCoverageState.Stale),
          stateOf("c", CaseCoverageState.Retired),
          stateOf("d", CaseCoverageState.Held),
        ]),
      ],
      evidence: [
        evidenceOf("refund-eval-suite", {
          a: evidenceCase({ "refund-agent": figures({ assertions: { trajectory: 2 } }) }),
          b: evidenceCase({ "refund-agent": figures({ assertions: { trajectory: 2 } }) }),
          c: evidenceCase({ "refund-agent": figures({ assertions: { trajectory: 2 } }) }),
          d: evidenceCase({ "refund-agent": figures({ assertions: { trajectory: 2 } }) }),
        }),
      ],
    });
    const node = nodeOf(found, "refund-agent");
    expect(node.state).toBe(NodeState.Undeclared);
    expect(node.isBlind).toBe(true);
    expect(node.declared).toEqual({ approved: 0, unsigned: 0, draft: 1, stale: 1, retired: 1 });
    expect(node.live).toEqual({ cases: 0, visits: 0 });
    expect(node.assertions.cases).toBe(0);
    // what they cost is still told: a draft spends money
    expect(node.health.usd).toBeCloseTo(0.08);
  });

  it("an approved case with no evidence is declared and not run", () => {
    const found = report({
      suites: [nodeSuite("refund-eval-suite", "refund-agent", [approved("a")])],
    });
    const node = nodeOf(found, "refund-agent");
    expect(node.state).toBe(NodeState.NotRun);
    expect(node.declared.approved).toBe(1);
    expect(found.notes).toContain(
      "refund-eval-suite: no run artifact or baseline: its nodes show no visit",
    );
  });

  it("visits that were all replayed are replay only, whatever was asserted", () => {
    const found = report({
      suites: [workflowSuite([approved("a")])],
      evidence: [
        evidenceOf("support-eval-suite", {
          a: evidenceCase({
            "refund-agent": figures({ visits: 2, replayed: 2, assertions: { trajectory: 2 } }),
          }),
        }),
      ],
    });
    const node = nodeOf(found, "refund-agent");
    expect(node.state).toBe(NodeState.ReplayOnly);
    expect(node.isBlind).toBe(true);
    expect(node.replayed).toEqual({ cases: 1, visits: 2 });
    expect(node.live).toEqual({ cases: 0, visits: 0 });
    // the other nodes of the workflow are declared by the same suite and not run
    expect(nodeOf(found, "faq-agent").state).toBe(NodeState.NotRun);
  });

  it("live visits with no check attributed are unasserted", () => {
    const found = report({
      suites: [workflowSuite([approved("a")])],
      evidence: [
        evidenceOf("support-eval-suite", {
          a: evidenceCase({ "refund-agent": figures({ replayed: 1 }) }),
        }),
      ],
    });
    const node = nodeOf(found, "refund-agent");
    expect(node.state).toBe(NodeState.Unasserted);
    expect(node.live).toEqual({ cases: 1, visits: 1 });
    expect(node.replayed).toEqual({ cases: 1, visits: 1 });
  });

  it("a live visit with a check attributed is verified, and the checks are counted by kind", () => {
    const found = report({
      suites: [nodeSuite("refund-eval-suite", "refund-agent", [approved("a"), approved("b")])],
      evidence: [
        evidenceOf("refund-eval-suite", {
          a: evidenceCase({
            "refund-agent": figures({ assertions: { trajectory: 2, judge: 1, retrieval: 1 } }),
          }),
          b: evidenceCase({ "refund-agent": figures({ assertions: { judge: 2 } }) }),
        }),
      ],
    });
    const node = nodeOf(found, "refund-agent");
    expect(node.state).toBe(NodeState.Verified);
    expect(node.isBlind).toBe(false);
    expect(node.assertions).toEqual({ cases: 2, trajectory: 2, retrieval: 1, judge: 3 });
    expect(found.summary.blind).toBe(3);
    expect(found.summary.verified).toBe(1);
  });

  it("a check on a visit that was replayed is no assertion of a live one", () => {
    const found = report({
      suites: [workflowSuite([approved("a"), approved("b")])],
      evidence: [
        evidenceOf("support-eval-suite", {
          // a: live, nothing asserted; b: replayed, asserted
          a: evidenceCase({ "refund-agent": figures() }),
          b: evidenceCase({
            "refund-agent": figures({ replayed: 2, assertions: { trajectory: 1 } }),
          }),
        }),
      ],
    });
    expect(nodeOf(found, "refund-agent").state).toBe(NodeState.Unasserted);
  });

  it("an unsigned case counts on Day 0 and says so", () => {
    const found = report({
      suites: [
        nodeSuite("refund-eval-suite", "refund-agent", [approved("a", { isUnsigned: true })]),
      ],
      evidence: [
        evidenceOf("refund-eval-suite", {
          a: evidenceCase({ "refund-agent": figures({ assertions: { trajectory: 1 } }) }),
        }),
      ],
    });
    expect(nodeOf(found, "refund-agent").state).toBe(NodeState.Verified);
    expect(nodeOf(found, "refund-agent").declared.unsigned).toBe(1);
    expect(found.notes.some((one) => one.startsWith("1 unsigned cases count"))).toBe(true);
  });
});

describe("eval coverage: the union of suites", () => {
  const suites = [
    workflowSuite([approved("e2e")]),
    nodeSuite("refund-eval-suite", "refund-agent", [approved("isolated")]),
  ];
  const evidence = [
    evidenceOf("support-eval-suite", {
      e2e: evidenceCase({
        "triage-router": figures(),
        "refund-agent": figures(),
        "notify-action": figures(),
      }),
    }),
    evidenceOf("refund-eval-suite", {
      isolated: evidenceCase({ "refund-agent": figures({ visits: 2, assertions: { judge: 2 } }) }),
    }),
  ];

  it("an approved isolated suite covers a node the workflow suite only passes through", () => {
    const found = report({ suites, evidence });
    expect(nodeOf(found, "refund-agent").state).toBe(NodeState.Verified);
    expect(nodeOf(found, "refund-agent").suites).toEqual([
      "refund-eval-suite",
      "support-eval-suite",
    ]);
    expect(nodeOf(found, "triage-router").state).toBe(NodeState.Unasserted);
    expect(nodeOf(found, "faq-agent").state).toBe(NodeState.NotRun);
  });

  it("one suite alone sees only its own evidence", () => {
    const found = report({ suites, evidence }, { mode: "suite", name: "support-eval-suite" });
    expect(nodeOf(found, "refund-agent").state).toBe(NodeState.Unasserted);
    expect(found.suites.map((one) => one.suite)).toEqual(["support-eval-suite"]);
  });

  it("a suite of one node, alone, covers only its node", () => {
    const found = report({ suites, evidence }, { mode: "suite", name: "refund-eval-suite" });
    expect(found.nodes.map((one) => [one.node, one.state])).toEqual([
      ["refund-agent", NodeState.Verified],
    ]);
  });

  it("a workflow selection holds its nodes and every suite that covers them", () => {
    const found = report({ suites, evidence }, { mode: "workflow", name: "support-workflow" });
    expect(found.nodes).toHaveLength(4);
    expect(found.suites.map((one) => one.suite)).toEqual([
      "refund-eval-suite",
      "support-eval-suite",
    ]);
    const other = report({ suites, evidence }, { mode: "workflow", name: "another-workflow" });
    expect(other.nodes).toEqual([]);
    expect(other.suites).toEqual([]);
  });

  it("a node a suite targets that no workflow holds declares nothing", () => {
    const found = report({
      suites: [{ name: "lost-eval-suite", kind: "node", cases: [approved("a")] }],
    });
    expect(found.summary.undeclared).toBe(4);
    expect(found.suites[0]?.target).toBeUndefined();
  });

  it("a node several workflows share is one node of both", () => {
    const found = coverageOf(
      {
        workflows: [
          {
            name: "one-workflow",
            children: [],
            nodes: [{ name: "shared-agent", kind: "agent", routes: [] }],
          },
          {
            name: "two-workflow",
            children: [],
            nodes: [{ name: "shared-agent", kind: "agent", routes: [] }],
          },
        ],
        suites: [],
        evidence: [],
      },
      ALL,
    );
    expect(found.nodes).toHaveLength(1);
    expect(found.nodes[0]?.workflows).toEqual(["one-workflow", "two-workflow"]);
  });
});

describe("eval coverage: child workflows", () => {
  const graph: CoverageInput["workflows"] = [
    {
      name: "parent-workflow",
      children: ["child-workflow"],
      nodes: [{ name: "parent-agent", kind: "agent", routes: [] }],
    },
    {
      name: "child-workflow",
      children: ["parent-workflow"],
      nodes: [{ name: "child-agent", kind: "agent", routes: [] }],
    },
    {
      name: "other-workflow",
      children: [],
      nodes: [{ name: "other-agent", kind: "agent", routes: [] }],
    },
  ];
  const suite = workflowSuite([approved("a")], {
    name: "parent-eval-suite",
    workflow: "parent-workflow",
  });

  it("a workflow suite declares the nodes of the child workflows it reaches, a cycle walked once, and no other", () => {
    const found = coverageOf({ workflows: graph, suites: [suite], evidence: [] }, ALL);
    expect(found.nodes.map((one) => [one.node, one.state])).toEqual([
      ["child-agent", NodeState.NotRun],
      ["other-agent", NodeState.Undeclared],
      ["parent-agent", NodeState.NotRun],
    ]);
  });

  it("a workflow selection holds the nodes of its child workflows too", () => {
    const found = coverageOf(
      { workflows: graph, suites: [suite], evidence: [] },
      { mode: "workflow", name: "parent-workflow" },
    );
    expect(found.nodes.map((one) => one.node)).toEqual(["child-agent", "parent-agent"]);
  });
});

describe("eval coverage: branches", () => {
  const router = [
    nodeSuite("triage-eval-suite", "triage-router", [
      approved("to-refund", { specifiesBranches: ["triage-router>refund-agent"] }),
      stateOf("to-faq", CaseCoverageState.Draft),
    ]),
  ];

  it("a branch is resolved when an approved case expects it and an approved run took it", () => {
    const found = report({
      suites: router,
      evidence: [
        evidenceOf("triage-eval-suite", {
          "to-refund": evidenceCase({}, { branches: ["triage-router>refund-agent"] }),
        }),
      ],
    });
    expect(found.branches).toEqual([
      {
        router: "triage-router",
        target: "faq-agent",
        state: BranchState.Unresolved,
        isSpecified: false,
        isReached: false,
        reasons: ["no approved case expects this route", "no approved run took it"],
      },
      {
        router: "triage-router",
        target: "refund-agent",
        state: BranchState.Resolved,
        isSpecified: true,
        isReached: true,
        reasons: [],
      },
    ]);
    expect(found.summary.unresolvedBranches).toBe(1);
  });

  it("a branch only a draft reaches or expects stays unresolved", () => {
    const found = report({
      suites: [
        nodeSuite("triage-eval-suite", "triage-router", [
          {
            name: "d",
            state: CaseCoverageState.Draft,
            specifiesBranches: ["triage-router>faq-agent"],
          },
        ]),
      ],
      evidence: [
        evidenceOf("triage-eval-suite", {
          d: evidenceCase({}, { branches: ["triage-router>faq-agent"] }),
        }),
      ],
    });
    expect(found.branches.every((one) => one.state === BranchState.Unresolved)).toBe(true);
  });

  it("a branch of a workflow's path counts as reached through a copy of its node", () => {
    const found = report({
      suites: [workflowSuite([approved("a")])],
      evidence: [
        evidenceOf("support-eval-suite", {
          a: evidenceCase({}, { branches: ["triage-router>faq-agent"] }),
        }),
      ],
    });
    expect(found.branches.find((one) => one.target === "faq-agent")?.isReached).toBe(true);
    expect(found.branches.find((one) => one.target === "faq-agent")?.isSpecified).toBe(false);
  });
});

describe("eval coverage: runs, health, cohorts", () => {
  const suites = [workflowSuite([approved("a"), approved("b"), approved("c")])];
  const evidence = [
    evidenceOf("support-eval-suite", {
      a: evidenceCase(
        {
          "refund-agent": figures({
            usd: 0.1,
            tokens: 1000,
            latencyMs: 100,
            retries: 1,
            judgeRetries: 0,
            visits: 4,
          }),
        },
        {
          cohorts: ["*", "region:eu"],
          planned: 3,
          executed: 1,
          skipped: 2,
          passed: 0,
          failed: 1,
          passAtK: "unknown",
          passHatK: false,
        },
      ),
      b: evidenceCase(
        {
          "refund-agent": figures({
            usd: 0.2,
            tokens: 2000,
            latencyMs: 300,
            retries: 3,
            judgeRetries: 2,
            visits: 4,
          }),
        },
        { cohorts: ["*", "region:eu"], planned: 2, executed: 2, passed: 2 },
      ),
      c: evidenceCase(
        {
          "refund-agent": figures({
            usd: 0.3,
            tokens: 3000,
            latencyMs: 500,
            retries: 0,
            judgeRetries: 0,
            visits: 4,
          }),
        },
        { cohorts: ["*", "region:us"], planned: 2, executed: 2, passed: 1, failed: 1 },
      ),
    }),
  ];

  it("counts planned, executed and skipped runs and tells where pass@k is unknown", () => {
    const node = nodeOf(report({ suites, evidence }), "refund-agent");
    expect(node.runs).toEqual({
      planned: 7,
      executed: 5,
      skipped: 2,
      passAtKUnknown: 1,
      isStabilityIncomplete: true,
    });
    const suite = report({ suites, evidence }).suites[0];
    expect(suite?.runs).toEqual({ planned: 7, executed: 5, skipped: 2 });
    expect(suite?.passAtKUnknown).toBe(1);
  });

  it("a run set without a skipped run or an unknown pass^k is complete", () => {
    const node = nodeOf(
      report({
        suites: [workflowSuite([approved("a")])],
        evidence: [
          evidenceOf("support-eval-suite", { a: evidenceCase({ "refund-agent": figures() }) }),
        ],
      }),
      "refund-agent",
    );
    expect(node.runs.isStabilityIncomplete).toBe(false);
    const unknownHat = nodeOf(
      report({
        suites: [workflowSuite([approved("a")])],
        evidence: [
          evidenceOf("support-eval-suite", {
            a: evidenceCase({ "refund-agent": figures() }, { passHatK: "unknown" }),
          }),
        ],
      }),
      "refund-agent",
    );
    expect(unknownHat.runs.isStabilityIncomplete).toBe(true);
  });

  it("sums spend and tokens, takes the percentiles of the cases' mean visit time and the retry shares", () => {
    const { health } = nodeOf(report({ suites, evidence }), "refund-agent");
    expect(health.usd).toBeCloseTo(0.6);
    expect(health.tokens).toBe(6000);
    expect(health.inputTokens).toBeNull();
    expect(health.visits).toBe(12);
    expect(health.latencyP50Ms).toBe(300);
    expect(health.latencyP95Ms).toBe(500);
    expect(health.retryRate).toBeCloseTo(4 / 12, 4);
    expect(health.judgeRetryRate).toBeCloseTo(2 / 12, 4);
  });

  it("splits the tokens into in and out over the cases whose traces kept the split", () => {
    const { health } = nodeOf(
      report({
        suites: [workflowSuite([approved("a"), approved("b")])],
        evidence: [
          evidenceOf("support-eval-suite", {
            a: evidenceCase({
              "refund-agent": figures({ tokens: 300, inputTokens: 200, outputTokens: 100 }),
            }),
            b: evidenceCase({ "refund-agent": figures({ tokens: 50 }) }),
          }),
        ],
      }),
      "refund-agent",
    );
    expect(health.tokens).toBe(350);
    expect(health.inputTokens).toBe(200);
    expect(health.outputTokens).toBe(100);
  });

  it("says nothing of latency and retries where no trace measured them", () => {
    const bare = { visits: 2, replayed: 0, usd: 0.5, tokens: 10, assertions: { judge: 2 } };
    const { health } = nodeOf(
      report({
        suites: [nodeSuite("refund-eval-suite", "refund-agent", [approved("a")])],
        evidence: [evidenceOf("refund-eval-suite", { a: evidenceCase({ "refund-agent": bare }) })],
      }),
      "refund-agent",
    );
    expect(health.latencyP50Ms).toBeNull();
    expect(health.latencyP95Ms).toBeNull();
    expect(health.inputTokens).toBeNull();
    expect(health.outputTokens).toBeNull();
    expect(health.retryRate).toBeNull();
    expect(health.judgeRetryRate).toBeNull();
    expect(health.usd).toBe(0.5);
  });

  it("slices the pass rate of the executed runs of approved cases by cohort", () => {
    const { slices } = nodeOf(report({ suites, evidence }), "refund-agent");
    expect(slices).toEqual([
      { cohort: "*", cases: 3, executed: 5, passed: 3, passRate: 0.6, passRateDelta: null },
      {
        cohort: "region:eu",
        cases: 2,
        executed: 3,
        passed: 2,
        passRate: 0.6667,
        passRateDelta: null,
      },
      { cohort: "region:us", cases: 1, executed: 2, passed: 1, passRate: 0.5, passRateDelta: null },
    ]);
  });

  it("a cohort with no executed run has no rate", () => {
    const { slices } = nodeOf(
      report({
        suites: [workflowSuite([approved("a")])],
        evidence: [
          evidenceOf("support-eval-suite", {
            a: evidenceCase({ "refund-agent": figures() }, { executed: 0, passed: 0, skipped: 2 }),
          }),
        ],
      }),
      "refund-agent",
    );
    expect(slices[0]?.passRate).toBeNull();
  });

  it("compares the figures and the pass rates with the baseline's", () => {
    const before = [
      evidenceOf(
        "support-eval-suite",
        {
          a: evidenceCase(
            { "refund-agent": figures({ usd: 0.1, tokens: 1000, latencyMs: 100, visits: 4 }) },
            { cohorts: ["*", "region:eu"], executed: 2, passed: 2 },
          ),
          b: evidenceCase(
            { "refund-agent": figures({ usd: 0.1, tokens: 1000, latencyMs: 200, visits: 4 }) },
            { cohorts: ["*", "region:eu"], executed: 2, passed: 2 },
          ),
          c: evidenceCase(
            { "refund-agent": figures({ usd: 0.1, tokens: 1000, latencyMs: 400, visits: 4 }) },
            { cohorts: ["*", "region:us"], executed: 2, passed: 2 },
          ),
        },
        { source: "baseline", file: "eval-suites/baselines/support-eval-suite.baseline.json" },
      ),
    ];
    const found = report({ suites, evidence, previous: before });
    const node = nodeOf(found, "refund-agent");
    expect(node.delta).toEqual({ usd: 0.3, tokens: 3000, latencyP95Ms: 100 });
    expect(node.slices.find((one) => one.cohort === "region:us")?.passRateDelta).toBe(-0.5);
    expect(node.slices.find((one) => one.cohort === "region:eu")?.passRateDelta).toBe(-0.3333);
    // a node the baseline never saw has no delta
    const none = report({ suites, evidence, previous: [] });
    expect(nodeOf(none, "refund-agent").delta).toBeNull();
    expect(nodeOf(report({ suites, evidence, previous: before }), "faq-agent").delta).toBeNull();
  });
});

describe("eval coverage: the report", () => {
  it("names its kind, its schema and what each figure counts", () => {
    const found = report({});
    expect(found.kind).toBe("agboss.eval-coverage");
    expect(found.schemaVersion).toBe(1);
    expect(Object.keys(found.denominators)).toEqual([
      "declared",
      "live",
      "assertions",
      "replayed",
      "runs",
      "health",
      "slices",
      "no-blind-nodes",
    ]);
  });

  it("tells a baseline with no per-node figures to be saved again", () => {
    const found = report({
      suites: [workflowSuite([approved("a")])],
      evidence: [
        evidenceOf(
          "support-eval-suite",
          { a: evidenceCase({}) },
          {
            source: "baseline",
            file: "eval-suites/baselines/support-eval-suite.baseline.json",
            tier: "full",
          },
        ),
      ],
    });
    expect(found.notes).toEqual([
      "support-eval-suite: eval-suites/baselines/support-eval-suite.baseline.json keeps no per-node figures (saved before eval coverage, or its runs reached no node): run the suite again with --save-baseline or --report",
    ]);
    expect(found.suites[0]?.evidence).toEqual({
      source: "baseline",
      file: "eval-suites/baselines/support-eval-suite.baseline.json",
      tier: "full",
    });
  });

  it("lists a drafts file beside its suite", () => {
    const found = report({
      suites: [workflowSuite([], { draftFile: { drafts: 3, unresolved: 1 } })],
    });
    expect(found.suites[0]?.draftFile).toEqual({ drafts: 3, unresolved: 1 });
  });
});
