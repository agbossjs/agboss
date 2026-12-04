import type { CaseEvidence } from "./evidence.js";

/** What `agboss eval coverage --json` is (#867). */
export const EVAL_COVERAGE_KIND = "agboss.eval-coverage";
export const EVAL_COVERAGE_SCHEMA_VERSION = 1;

/** What a case is for coverage: only an approved one (or, on Day 0, an unsigned hand-written one) counts. */
export enum CaseCoverageState {
  /** A valid approval over its current surface; on Day 0 an unsigned case counts as this and is told apart by `isUnsigned`. */
  Approved = "approved",
  Draft = "draft",
  Stale = "stale",
  Retired = "retired",
  /** Forked or orphaned: it satisfies nothing. */
  Held = "held",
}

/** A case of a suite as coverage reads it. */
export interface CoverageCase {
  readonly name: string;
  readonly state: CaseCoverageState;
  /** Counted without a signature, on Day 0 (the project has no baseline yet). */
  readonly isUnsigned?: boolean;
  /** The branches its `expected.route` specifies, `<router>><target>`: the router of a suite of one node, every router of the workflow that routes there for a workflow suite (#867, decision 130). */
  readonly specifiesBranches?: readonly string[];
}

/** A suite as coverage reads it. */
export interface CoverageSuite {
  readonly name: string;
  readonly kind: "workflow" | "node";
  /** The workflow a workflow suite's start opens. */
  readonly workflow?: string;
  /** The node a suite of one node targets. */
  readonly target?: string;
  readonly cases: readonly CoverageCase[];
  /** Drafts of its `<suite>.eval-drafts.json` and the routes it lists as unresolved: not cases. */
  readonly draftFile?: { readonly drafts: number; readonly unresolved: number };
}

/** A node of the application's workflow graph. */
export interface GraphNode {
  readonly name: string;
  readonly kind: string;
  /** The nodes a router routes to; empty for every other node. */
  readonly routes: readonly string[];
}

export interface GraphWorkflow {
  readonly name: string;
  /** The child workflows its nodes launch, by name. */
  readonly children: readonly string[];
  readonly nodes: readonly GraphNode[];
}

/** Where a suite's evidence came from. */
export type EvidenceSource = "run-artifact" | "baseline";

/** What one suite's run (or baseline) showed. */
export interface SuiteEvidence {
  readonly suite: string;
  readonly source: EvidenceSource;
  readonly file: string;
  /** A baseline only: which section it was read as (`full` holds every case). */
  readonly tier?: string;
  readonly cases: Readonly<Record<string, CaseEvidence>>;
}

/** What coverage is computed from. */
export interface CoverageInput {
  readonly workflows: readonly GraphWorkflow[];
  readonly suites: readonly CoverageSuite[];
  readonly evidence: readonly SuiteEvidence[];
  /** What the evidence is compared with: the baselines, when the evidence is run artifacts. */
  readonly previous?: readonly SuiteEvidence[];
}

/**
 * Where a node stands (#867), most to least covered. Only `Verified` is coverage: the rest are why a node is blind.
 * Drafts, stale items, retired cases and replayed visits never lift a node above what they are.
 */
export enum NodeState {
  /** An approved case ran it live and a check that ran was attributed to it. */
  Verified = "verified",
  /** Approved cases ran it live; no check that ran was attributed to it. */
  Unasserted = "unasserted",
  /** Every visit of approved cases was a replay: nothing ran it live. */
  ReplayOnly = "replay-only",
  /** Approved cases declare it; no evidence shows a visit. */
  NotRun = "not-run",
  /** No approved case declares it (a draft, a stale or a retired one does not). */
  Undeclared = "undeclared",
}

/** Cases by what they are, over the cases that declare a node. */
export interface DeclaredCounts {
  readonly approved: number;
  /** Of the approved: counted on Day 0 without a signature. */
  readonly unsigned: number;
  readonly draft: number;
  readonly stale: number;
  readonly retired: number;
}

/** Live execution of approved cases. */
export interface LiveCounts {
  /** Approved cases with at least one live visit. */
  readonly cases: number;
  readonly visits: number;
}

export interface AssertionCounts {
  /** Approved cases whose live visit has at least one check attributed to the node. */
  readonly cases: number;
  readonly trajectory: number;
  readonly retrieval: number;
  readonly judge: number;
}

export interface ReplayedCounts {
  readonly cases: number;
  readonly visits: number;
}

/** The runs of the cases that visited a node, as planned, executed and skipped. */
export interface RunCounts {
  readonly planned: number;
  readonly executed: number;
  readonly skipped: number;
  /** Cases whose pass@k is `"unknown"`: the runs left could still have decided it. */
  readonly passAtKUnknown: number;
  /** Skipped runs leave stability (pass^k, flakiness) incomplete. */
  readonly isStabilityIncomplete: boolean;
}

/** Spend, tokens and the time of a visit, over every case that visited. */
export interface NodeHealth {
  readonly usd: number;
  /** Tokens in and out together, over every case that visited. */
  readonly tokens: number;
  /** The split into what the node read and wrote, over the cases whose traces kept it; none where none did. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly visits: number;
  /** The percentiles of the cases' mean visit time, nearest rank; none where no trace measured it. */
  readonly latencyP50Ms: number | null;
  readonly latencyP95Ms: number | null;
  /** The share of measured visits in which an answer or a tool's arguments failed validation and were asked again; none where nothing measured it. */
  readonly retryRate: number | null;
  /** The share of measured visits in which a judge sent the reply back for another attempt; none where nothing measured it. */
  readonly judgeRetryRate: number | null;
}

/** One cohort's pass rate over the approved cases that visited the node. */
export interface CohortSlice {
  readonly cohort: string;
  readonly cases: number;
  readonly executed: number;
  readonly passed: number;
  /** `passed / executed`; none for no executed run. */
  readonly passRate: number | null;
  /** Against the baseline: this rate less its; none without one. */
  readonly passRateDelta: number | null;
}

/** What a node's figures were against the baseline's. */
export interface HealthDelta {
  readonly usd: number;
  readonly tokens: number;
  readonly latencyP95Ms: number | null;
}

export interface NodeCoverage {
  readonly node: string;
  readonly kind: string;
  readonly workflows: readonly string[];
  readonly state: NodeState;
  /** Not `Verified`: what `--no-blind-nodes` refuses. */
  readonly isBlind: boolean;
  /** The suites that declare it (an approved case of theirs does). */
  readonly suites: readonly string[];
  readonly declared: DeclaredCounts;
  readonly live: LiveCounts;
  readonly assertions: AssertionCounts;
  readonly replayed: ReplayedCounts;
  readonly runs: RunCounts;
  readonly health: NodeHealth;
  readonly slices: readonly CohortSlice[];
  readonly delta: HealthDelta | null;
}

/** A way out of a router. */
export enum BranchState {
  /** An approved case expects it, and an approved run took it. */
  Resolved = "resolved",
  /** Nothing approved expects it, or no approved run took it: shown as unresolved, never given a passing case. */
  Unresolved = "unresolved",
}

export interface BranchCoverage {
  readonly router: string;
  readonly target: string;
  readonly state: BranchState;
  /** An approved case's `expected.route` names it. */
  readonly isSpecified: boolean;
  /** An approved case's run took it. */
  readonly isReached: boolean;
  readonly reasons: readonly string[];
}

/** One suite's part of the report. */
export interface SuiteCoverage {
  readonly suite: string;
  readonly kind: "workflow" | "node";
  readonly workflow?: string;
  readonly target?: string;
  readonly cases: DeclaredCounts;
  /** What its evidence was: none when no run artifact or baseline covers it. */
  readonly evidence: {
    readonly source: EvidenceSource;
    readonly file: string;
    readonly tier?: string;
  } | null;
  readonly runs: { readonly planned: number; readonly executed: number; readonly skipped: number };
  readonly passAtKUnknown: number;
  readonly passHatKUnknown: number;
  readonly draftFile: { readonly drafts: number; readonly unresolved: number } | null;
}

export interface CoverageSummary {
  readonly nodes: number;
  readonly verified: number;
  readonly unasserted: number;
  readonly replayOnly: number;
  readonly notRun: number;
  readonly undeclared: number;
  /** Nodes that are not `Verified`. */
  readonly blind: number;
  readonly branches: number;
  readonly unresolvedBranches: number;
}

export interface EvalCoverageReport {
  readonly kind: typeof EVAL_COVERAGE_KIND;
  readonly schemaVersion: typeof EVAL_COVERAGE_SCHEMA_VERSION;
  readonly selection: { readonly mode: "all" | "suite" | "workflow"; readonly name?: string };
  /** What each figure counts, in words: a reader never has to guess a denominator. */
  readonly denominators: Readonly<Record<string, string>>;
  readonly nodes: readonly NodeCoverage[];
  readonly branches: readonly BranchCoverage[];
  readonly suites: readonly SuiteCoverage[];
  readonly summary: CoverageSummary;
  /** What the report could not say, by suite: no evidence, an older baseline without per-node figures. */
  readonly notes: readonly string[];
}
