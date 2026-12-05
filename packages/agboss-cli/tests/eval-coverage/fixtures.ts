import type { CaseEvidence, CaseNodeFigures } from "../../src/eval/node-coverage/evidence.js";
import {
  CaseCoverageState,
  type CoverageCase,
  type CoverageInput,
  type CoverageSuite,
  type SuiteEvidence,
} from "../../src/eval/node-coverage/model.js";

/** The graph and the suites the coverage tests read (#867): a router, two agents and an action in one workflow. */

export const GRAPH: CoverageInput["workflows"] = [
  {
    name: "support-workflow",
    children: [],
    nodes: [
      { name: "triage-router", kind: "router", routes: ["refund-agent", "faq-agent"] },
      { name: "refund-agent", kind: "agent", routes: [] },
      { name: "faq-agent", kind: "agent", routes: [] },
      { name: "notify-action", kind: "action", routes: [] },
    ],
  },
];

export const approved = (name: string, over: Partial<CoverageCase> = {}): CoverageCase => ({
  name,
  state: CaseCoverageState.Approved,
  ...over,
});

export const stateOf = (name: string, state: CaseCoverageState): CoverageCase => ({ name, state });

export const workflowSuite = (
  cases: readonly CoverageCase[],
  over: Partial<CoverageSuite> = {},
): CoverageSuite => ({
  name: "support-eval-suite",
  kind: "workflow",
  workflow: "support-workflow",
  cases,
  ...over,
});

export const nodeSuite = (
  name: string,
  target: string,
  cases: readonly CoverageCase[],
  over: Partial<CoverageSuite> = {},
): CoverageSuite => ({ name, kind: "node", target, cases, ...over });

export const figures = (over: Partial<CaseNodeFigures> = {}): CaseNodeFigures => ({
  visits: 2,
  replayed: 0,
  usd: 0.02,
  tokens: 200,
  latencyMs: 100,
  retries: 0,
  judgeRetries: 0,
  assertions: {},
  ...over,
});

export const evidenceCase = (
  nodes: Readonly<Record<string, CaseNodeFigures>>,
  over: Partial<CaseEvidence> = {},
): CaseEvidence => ({
  planned: 2,
  executed: 2,
  skipped: 0,
  passed: 2,
  failed: 0,
  passAtK: true,
  passHatK: true,
  cohorts: ["*"],
  nodes,
  branches: [],
  ...over,
});

export const evidenceOf = (
  suite: string,
  cases: Readonly<Record<string, CaseEvidence>>,
  over: Partial<SuiteEvidence> = {},
): SuiteEvidence => ({ suite, source: "run-artifact", file: `runs/${suite}.json`, cases, ...over });
