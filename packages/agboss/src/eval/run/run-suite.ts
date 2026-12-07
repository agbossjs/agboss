import { runTokensOf } from "./case-result.js";
import { SequentialIdGenerator } from "../../testing/id-generator.js";
import { usd, type Usd } from "../../units/index.js";
import type { BuiltApplication } from "../../application/create-app.js";
import type { ChaosOptions } from "../chaos/chaos-failure.js";
import { modelChaosOf } from "../chaos/model-chaos.js";
import { requireApplication } from "../../application/application.js";
import { startsOfApplication } from "../../application/application-starts.js";
import type { Class } from "../../components/injection.js";
import { workflowIdentityOf } from "../../flow/runtime/workflow-keys.js";
import { checkEvalSuite } from "../suite/check-suite.js";
import type { EvalCase } from "../suite/cases.js";
import { caseHashOf } from "./case-hash.js";
import { caseExpectationOf } from "./expectation.js";
import { ranOnOf, type EvalModelUse } from "./ran-on.js";
import { criterionLoaderOf } from "../judge-gate/judge-world.js";
import { judgeUseOf } from "./judge-check.js";
import { budgetFieldOf, meterOfRun, type SpendMeter } from "./spend-meter.js";
import { EvalWorkers, onWorkers, workersOf } from "./eval-workers.js";
import { casesOfTier, labelsOf } from "./case-labels.js";
import { runPolicyOf } from "../suite/policy.js";
import type { EvalTier } from "../suite/tier.js";
import type { SuiteRunParts } from "./case-run.js";
import type { EvalReplay } from "../replay/session.js";
import { replayFieldOf } from "../replay/report.js";
import { runCaseOnce } from "./case-once.js";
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

/**
 * `agboss eval run` (#396 PR 2): an `@EvalSuite` on a built application instance — checked first
 * (`checkEvalSuite`: its rules, its cases' values), then every case run `runs` times, one after the
 * other, each run on a thread of its own — into the run artifact (`EvalRunReport`).
 */

/** How a suite is run. */
export interface EvalRunOptions {
  /**
   * How many times each case is planned to run: the k of pass@k / pass^k (n = k, S2 Q6). Default:
   * the suite's `runs`, else 1 in `FastGate` and 3 in `StabilityMeasurement` (#864).
   */
  readonly runs?: number;
  /** `FastGate` (default) stops a case at its first failure; `StabilityMeasurement` runs every planned run (#864). */
  readonly mode?: EvalRunMode;
  /** `EvalTier.Core` runs the core cases only, `EvalTier.Full` (default) every case (#864). */
  readonly tier?: EvalTier;
  /**
   * The chaos the application was built with (`builtApplicationOf`'s, the same object, #396 PR 6): what
   * it injected goes into the artifact's `chaos`.
   */
  readonly chaos?: ChaosOptions;
  /**
   * Whether every case's `variants` run too — the same tools, the same required calls — as the
   * check `metamorphic`, after the suite's checks (#396 PR 7). Default: no in `FastGate`, yes in
   * `StabilityMeasurement` (`--no-metamorphic` turns them off, #864).
   */
  readonly metamorphic?: boolean;
  /** Told after each run, in order (the CLI prints progress). */
  readonly onRun?: (name: string, result: EvalRunResult) => void;
  /** The profile the application was built on (`--profile`), for the artifact's header. */
  readonly profile?: string;
  /**
   * What the whole run may spend, in USD (`--max-spend`) and in tokens (`--max-tokens`): once one is
   * reached no attempt starts, the runs left are skipped (`EvalStopReason.BudgetExceeded`, their
   * pass@k / pass^k `"unknown"`) and the artifact's `budget` says which limit stopped it (#884).
   */
  readonly maxSpendUsd?: Usd;
  readonly maxTokens?: number;
  /**
   * The meter of a run of several suites (`--all`, #864): one for all of them, so the limits count
   * what they spend together. Without it the run has a meter of its own, made from the limits above.
   */
  readonly meter?: SpendMeter;
  /**
   * How many cases run at once (`--concurrency`, #864), each on a worker of its own (`worker-1` …):
   * its runs one after the other, every attempt on an instance of its own. Default 1; more needs
   * `isolateAttempts` (two attempts on one instance's stores would meet).
   */
  readonly concurrency?: number;
  /** The workers of a run of several suites (`--all`): one pool for all of them, so `--concurrency` counts the attempts at once. */
  readonly workers?: EvalWorkers;
  /**
   * Whether every attempt (each run of a case, each variant) runs on an instance of its own with
   * in-memory stores (default) or all of them on the instance the suite was given (#884).
   */
  readonly isolateAttempts?: boolean;
  /**
   * `--replay-unchanged` (#863): the session that satisfies a model judge's verdict from `.agboss/eval-cache/` when the
   * judge and everything it was shown are unchanged. Absent: nothing is replayed.
   */
  readonly replay?: EvalReplay;
}

/** The parts every run of the suite shares. */
function partsOf(
  built: BuiltApplication,
  suite: Class,
  how: {
    readonly isMetamorphic: boolean;
    readonly mode: EvalRunMode;
    readonly meter: SpendMeter;
    readonly isIsolated: boolean;
    readonly replay?: EvalReplay | undefined;
  },
): SuiteRunParts {
  const { application } = built.assembled;
  const checked = checkEvalSuite(application, suite);
  // a judge's model provider: its own, else the suite's, else the application's — never the candidate's
  const { modelProvider } = requireApplication(application, "runEvalSuite").options;
  const pinned = checked.modelProvider ?? modelProvider;
  const meta = pinned === undefined ? checked : { ...checked, modelProvider: pinned };
  const start = startsOfApplication(application).find((found) => found.component === meta.start);
  const workflow = built.workflows.find((found) => found.deps.config.name === start?.workflow);
  // checkEvalSuite refuses a start the application does not have ([eval.unknown-start])
  if (start === undefined || workflow === undefined)
    throw new Error(`${meta.name}: its start is not built in ${built.assembled.name}`);
  const { idGenerator } = built.infrastructure;
  const newThreadId = (): string => idGenerator.newThreadId();
  return {
    app: built.app,
    deps: workflow.deps,
    bundle: workflow.bundle,
    start,
    suite: meta,
    newThreadId,
    isMetamorphic: how.isMetamorphic,
    mode: how.mode,
    meter: how.meter,
    criterionLoader: criterionLoaderOf(built.assembled, workflow.deps.config.name, process.env),
    ...(how.isIsolated ? { isolation: { built, idGenerator: new SequentialIdGenerator() } } : {}),
    ...(how.replay === undefined ? {} : { replay: how.replay }),
  };
}

async function caseReport(
  parts: SuiteRunParts,
  written: EvalCase,
  run: { readonly planned: number; readonly onRun?: EvalRunOptions["onRun"] },
): Promise<EvalCaseReport> {
  const results: EvalRunResult[] = [];
  let stopReason: EvalStopReason | undefined;
  for (let number = 1; number <= run.planned; number += 1) {
    if (parts.meter?.isExceeded() === true) {
      stopReason = EvalStopReason.BudgetExceeded;
      break;
    }
    const result = await runCaseOnce(parts, written, number);
    run.onRun?.(written.name, result);
    results.push(result);
    parts.meter?.charge({ usd: result.totalUsd, tokens: runTokensOf(result) });
    // FastGate: a failed run decides pass^k, the runs left would only spend; the stability measurement runs them
    if (!result.passed && parts.mode === EvalRunMode.FastGate) {
      stopReason = EvalStopReason.FastGateFailed;
      break;
    }
  }
  const isMetamorphic = parts.isMetamorphic === true;
  const hash = caseHashOf(written, parts.suite, parts.suite.cascade, isMetamorphic);
  const mask = parts.deps.pii?.observability;
  const expectation = await caseExpectationOf(written, parts.suite, mask, isMetamorphic);
  const reported = caseReportOf(
    {
      name: written.name,
      caseHash: hash,
      planned: run.planned,
      labels: labelsOf(parts.suite, written),
    },
    results,
    stopReason,
  );
  return { ...reported, expectation };
}

/** What the suite's runs spent: the candidate's executions, the judges, both. */
function spendOfCases(cases: readonly EvalCaseReport[]): EvalRunReport["spend"] {
  const results = cases.flatMap((found) => found.runResults);
  const sumOf = (pick: (result: EvalRunResult) => number): Usd =>
    usd(results.reduce((sum, result) => sum + pick(result), 0));
  return {
    executionUsd: sumOf((result) => result.executionUsd),
    judgeUsd: sumOf((result) => result.judgeUsd),
    totalUsd: sumOf((result) => result.totalUsd),
  };
}

/** Every model judge the suite runs, once, with the provider it is pinned to. */
function judgesOf(parts: SuiteRunParts): readonly EvalModelUse[] {
  const judges = new Set([
    ...parts.suite.judges,
    ...parts.suite.cases.flatMap((written) => written.judges ?? []),
  ]);
  return [...judges].flatMap((judge) => {
    const used = judgeUseOf(parts.deps, judge, parts.suite.modelProvider);
    return used === undefined ? [] : [used];
  });
}

/** Runs a suite on an application instance already built: its artifact (the public `runEvalSuite` builds one). */
export async function runSuiteOn(
  built: BuiltApplication,
  suite: Class,
  options: EvalRunOptions,
): Promise<EvalRunReport> {
  const mode = options.mode ?? EvalRunMode.FastGate;
  const isMetamorphic = options.metamorphic ?? mode === EvalRunMode.StabilityMeasurement;
  const meter = meterOfRun(options);
  const parts = partsOf(built, suite, {
    isMetamorphic,
    mode,
    meter,
    isIsolated: options.isolateAttempts !== false,
    replay: options.replay,
  });
  const planned = plannedRunsOf(options, parts.suite);
  const { clock } = built.infrastructure;
  const startedAt = clock.now();
  const covered = casesOfTier(parts.suite.cases, options.tier);
  const cases = await onWorkers(workersOf(options), covered, (written, workerId) =>
    caseReport({ ...parts, workerId }, written, { planned, onRun: options.onRun }),
  );
  const { config } = parts.deps;
  const spend = spendOfCases(cases);
  return {
    kind: EVAL_RUN_KIND,
    schemaVersion: EVAL_RUN_SCHEMA_VERSION,
    suite: parts.suite.name,
    application: { name: built.assembled.name, version: built.assembled.version },
    workflow: { name: config.name, version: config.version },
    configHash: workflowIdentityOf(parts.deps).configHash,
    start: parts.start.name,
    runs: planned,
    mode,
    cascade: parts.suite.cascade,
    ...(options.tier === undefined ? {} : { tier: options.tier }),
    policy: runPolicyOf(parts.suite),
    startedAt,
    endedAt: clock.now(),
    cases,
    summary: summaryOf(cases),
    spend,
    ...ranOnOf(parts.bundle, options.profile),
    judges: judgesOf(parts),
    ...(options.chaos === undefined ? {} : { chaos: modelChaosOf(options.chaos).summary() }),
    ...(isMetamorphic ? { metamorphic: true } : {}),
    ...budgetFieldOf(options, meter),
    ...replayFieldOf(options.replay, parts.suite.name),
  };
}
