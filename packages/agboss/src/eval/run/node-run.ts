import { runTokensOf } from "./case-result.js";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { requireApplication } from "../../application/application.js";
import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { SystemClock } from "../../infrastructure/clock.js";
import { usd, type Usd } from "../../units/index.js";
import { checkEvalSuite } from "../suite/check-suite.js";
import type { EvalCase } from "../suite/cases.js";
import { nodeKindOf } from "../suite/node-suite-rules.js";
import { caseExpectationOf } from "./expectation.js";
import { caseHashOf } from "./case-hash.js";
import { budgetReportOf, meterOfRun, type EvalBudgetReport } from "./spend-meter.js";
import { onWorkers, workersOf } from "./eval-workers.js";
import { casesOfTier, labelsOf } from "./case-labels.js";
import { runPolicyOf } from "../suite/policy.js";
import type { EvalTier } from "../suite/tier.js";
import { runNodeCaseOnce, type NodeRunPlan } from "./node-case-run.js";
import type { EvalReplayReport } from "./report-replay.js";
import { replayFieldOf } from "../replay/report.js";
import type { NodeContext, NodeRunOptions } from "./node-types.js";
import { plannedRunsOf } from "./plan.js";
import {
  caseReportOf,
  EvalRunMode,
  EvalStopReason,
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  summaryOf,
  type EvalCaseReport,
  type EvalRunReport,
  type EvalRunResult,
} from "./report.js";

export type { NodeRunOptions, NodeRunSeams, NodeScripts } from "./node-types.js";

/**
 * `agboss eval run` on a suite of one node (#862): an `@Agent` or a `@Router` runs on its own —
 * through `testAgent` / `testModule`, the isolation `#995` / `#996` give — with no workflow around
 * it and no stores of the application, each run of each case in a module of its own, closed after.
 * Its model answers from the model cassette; what lies outside the process answers as the suite's
 * `ToolEvalMode` says. TODO #884: isolation across attempts is a module per run for now. The report's `configHash` is the node's component digest (#1466) the caller passes in.
 */

/** One case over its planned runs; the fast gate stops at the first failed run. */
async function caseReportFor(
  ctx: NodeContext,
  written: EvalCase,
  run: {
    readonly planned: number;
    readonly plan: Omit<NodeRunPlan, "number">;
    readonly onRun: NodeRunOptions["onRun"];
  },
): Promise<EvalCaseReport> {
  const results: EvalRunResult[] = [];
  let stopReason: EvalStopReason | undefined;
  for (let number = 1; number <= run.planned; number += 1) {
    if (ctx.meter?.isExceeded() === true) {
      stopReason = EvalStopReason.BudgetExceeded;
      break;
    }
    const result = await runNodeCaseOnce(ctx, written, { ...run.plan, number });
    run.onRun?.(written.name, result);
    results.push(result);
    ctx.meter?.charge({ usd: result.totalUsd, tokens: runTokensOf(result) });
    if (!result.passed && run.plan.mode === EvalRunMode.FastGate) {
      stopReason = EvalStopReason.FastGateFailed;
      break;
    }
  }
  const { meta } = ctx;
  const caseHash = caseHashOf(written, meta, meta.cascade, run.plan.isMetamorphic);
  const expectation = await caseExpectationOf(written, meta, undefined, run.plan.isMetamorphic);
  return {
    ...caseReportOf(
      { name: written.name, caseHash, planned: run.planned, labels: labelsOf(meta, written) },
      results,
      stopReason,
    ),
    expectation,
  };
}

/** The suite's spend over every run. */
function spendOf(cases: readonly EvalCaseReport[]) {
  const results = cases.flatMap((found) => found.runResults);
  const sumOf = (pick: (result: EvalRunResult) => number): Usd =>
    usd(results.reduce((sum, result) => sum + pick(result), 0));
  return {
    executionUsd: sumOf((r) => r.executionUsd),
    judgeUsd: sumOf((r) => r.judgeUsd),
    totalUsd: sumOf((r) => r.totalUsd),
  };
}

/** The artifact of a suite of one node. */
function reportOf(
  ctx: NodeContext,
  ran: {
    readonly kind: ComponentKind.Agent | ComponentKind.Router;
    readonly planned: number;
    readonly mode: EvalRunMode;
    readonly isMetamorphic: boolean;
    readonly startedAt: Date;
    readonly endedAt: Date;
    readonly cases: readonly EvalCaseReport[];
    readonly budget: EvalBudgetReport | undefined;
    readonly tier: EvalTier | undefined;
    readonly replay: EvalReplayReport | undefined;
  },
): EvalRunReport {
  const { meta } = ctx;
  const { name, version } = requireApplication(ctx.application, "runNodeSuite").options;
  const nodeName = nameOf(meta.target ?? ctx.application);
  const { kind, cases } = ran;
  return {
    kind: EVAL_RUN_KIND,
    schemaVersion: EVAL_RUN_SCHEMA_VERSION,
    suite: meta.name,
    application: { name, version },
    workflow: { name: nodeName, version },
    configHash:
      ctx.componentDigest ??
      createHash("sha256").update(`${kind}:${nodeName}`).digest("hex").slice(0, 16),
    start: nodeName,
    target: { kind, name: nodeName },
    runs: ran.planned,
    mode: ran.mode,
    cascade: meta.cascade,
    ...(ran.tier === undefined ? {} : { tier: ran.tier }),
    policy: runPolicyOf(meta),
    startedAt: ran.startedAt,
    endedAt: ran.endedAt,
    cases,
    summary: summaryOf(cases),
    spend: spendOf(cases),
    judges: [],
    ...(ran.isMetamorphic ? { metamorphic: true } : {}),
    ...(ran.budget === undefined ? {} : { budget: ran.budget }),
    ...(ran.replay === undefined ? {} : { replay: ran.replay }),
  };
}

/** A suite of one node, run: its artifact (the public `runEvalSuite` calls this for a suite with a `target`). */
export async function runNodeSuite(
  application: Class,
  suite: Class,
  options: NodeRunOptions = {},
): Promise<EvalRunReport> {
  const meta = checkEvalSuite(application, suite);
  const { target } = meta;
  const kind = nodeKindOf(meta);
  if (target === undefined || (kind !== ComponentKind.Agent && kind !== ComponentKind.Router))
    throw new Error(`${meta.name}: not a suite of one node`);
  const mode = options.mode ?? EvalRunMode.FastGate;
  const isMetamorphic = options.metamorphic ?? mode === EvalRunMode.StabilityMeasurement;
  const planned = plannedRunsOf({ ...options, mode }, meta);
  const meter = meterOfRun(options);
  const ctx: NodeContext = {
    application,
    meta,
    baseDir: options.suiteDir ?? process.cwd(),
    seams: options.seams,
    meter,
    componentDigest: options.componentDigest,
    ...(options.replay === undefined ? {} : { replay: options.replay }),
  };
  const clock = new SystemClock();
  const startedAt = clock.now();
  const cases = await onWorkers(
    workersOf(options),
    casesOfTier(meta.cases, options.tier),
    (written, workerId) =>
      caseReportFor({ ...ctx, workerId }, written, {
        planned,
        plan: { isMetamorphic, mode },
        onRun: options.onRun,
      }),
  );
  return reportOf(ctx, {
    kind,
    planned,
    mode,
    isMetamorphic,
    startedAt,
    endedAt: clock.now(),
    cases,
    budget: budgetReportOf(options, meter),
    tier: options.tier,
    replay: replayFieldOf(options.replay, meta.name).replay,
  });
}

/** The directory of a suite's file: where its cassettes are. */
export const suiteDirOf = (file: string): string => dirname(file);
