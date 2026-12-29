import { SequentialIdGenerator } from "../../testing/id-generator.js";
import type { Usd } from "../../units/index.js";
import type { BuiltApplication } from "../../application/create-app.js";
import type { ChaosOptions } from "../chaos/chaos-failure.js";
import { modelChaosOf } from "../chaos/model-chaos.js";
import { requireApplication } from "../../application/application.js";
import { startsOfApplication } from "../../application/application-starts.js";
import type { Class } from "../../components/injection.js";
import { workflowIdentityOf } from "../../flow/runtime/workflow-keys.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { checkEvalSuite } from "../suite/check-suite.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { AttemptBoundaries } from "./attempt-boundaries.js";
import { refuseStoresOfSuite } from "./attempt-isolation.js";
import { ranOnOf, type EvalModelUse } from "./ran-on.js";
import { criterionLoaderOf } from "../judge-gate/judge-world.js";
import { judgeUseOf } from "./judge-use.js";
import { budgetFieldOf, meterOfRun, type SpendMeter } from "./spend-meter.js";
import { onWorkers, type EvalWorkers } from "./eval-workers.js";
import { runPolicyOf } from "../suite/policy.js";
import type { EvalTier } from "../suite/tier.js";
import type { SuiteRunParts } from "./case-run.js";
import type { EvalReplay } from "../replay/session.js";
import { replayFieldOf } from "../replay/report.js";
import { runScopeOf, type RunScope } from "./run-scope.js";
import { spendOfCases, suiteCaseReport } from "./suite-case-report.js";
import {
  type EvalRunMode,
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  summaryOf,
  type EvalRunReport,
  type EvalRunResult,
} from "./report.js";

/**
 * `agboss eval run` (#396 PR 2): an `@EvalSuite` on a built application instance — checked first
 * (`checkEvalSuite`: its rules, its cases' values), then every case run `runs` times, one after the
 * other, each run on a thread of its own — into the run artifact (`EvalRunReport`).
 */

export { refuseLiveRepeats } from "./run-scope.js";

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
  /** Where the suite's file is: the model and tool cassettes are read from beside it; default the working directory. */
  readonly suiteDir?: string;
}

/** The parts every run of the suite shares. */
function partsOf(
  built: BuiltApplication,
  how: {
    readonly checked: EvalSuiteMeta;
    readonly isMetamorphic: boolean;
    readonly mode: EvalRunMode;
    readonly meter: SpendMeter;
    readonly isIsolated: boolean;
    readonly replay?: EvalReplay | undefined;
    readonly boundaries: AttemptBoundaries;
  },
): SuiteRunParts {
  const { application } = built.assembled;
  const { checked } = how;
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
    boundaries: how.boundaries,
    mode: how.mode,
    meter: how.meter,
    criterionLoader: criterionLoaderOf(built.assembled, workflow.deps.config.name, process.env),
    ...(how.isIsolated ? { isolation: { built, idGenerator: new SequentialIdGenerator() } } : {}),
    ...(how.replay === undefined ? {} : { replay: how.replay }),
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

/** The artifact of a run: what it was asked for, what every case did and what it ran on. */
function artifactOf(
  built: BuiltApplication,
  parts: SuiteRunParts,
  ran: {
    readonly scope: RunScope;
    readonly options: EvalRunOptions;
    readonly meter: SpendMeter;
    readonly startedAt: Date;
    readonly cases: EvalRunReport["cases"];
  },
): EvalRunReport {
  const { config } = parts.deps;
  const { scope, options, meter, cases } = ran;
  return {
    kind: EVAL_RUN_KIND,
    schemaVersion: EVAL_RUN_SCHEMA_VERSION,
    suite: parts.suite.name,
    application: { name: built.assembled.name, version: built.assembled.version },
    workflow: { name: config.name, version: config.version },
    configHash: workflowIdentityOf(parts.deps).configHash,
    start: parts.start.name,
    runs: scope.planned,
    mode: scope.mode,
    cascade: parts.suite.cascade,
    ...(options.tier === undefined ? {} : { tier: options.tier }),
    policy: runPolicyOf(parts.suite),
    startedAt: ran.startedAt,
    endedAt: built.infrastructure.clock.now(),
    cases,
    summary: summaryOf(cases),
    spend: spendOfCases(cases),
    ...ranOnOf(parts.bundle, options.profile),
    judges: judgesOf(parts),
    ...(options.chaos === undefined ? {} : { chaos: modelChaosOf(options.chaos).summary() }),
    ...(scope.isMetamorphic ? { metamorphic: true } : {}),
    ...budgetFieldOf(options, meter),
    ...replayFieldOf(options.replay, parts.suite.name),
  };
}

/** Runs a suite on an application instance already built: its artifact (the public `runEvalSuite` builds one). */
export async function runSuiteOn(
  built: BuiltApplication,
  suite: Class,
  options: EvalRunOptions,
): Promise<EvalRunReport> {
  const { application } = built.assembled;
  const checked = checkEvalSuite(application, suite);
  const scope = runScopeOf(application, checked, options);
  const { isMetamorphic, mode, planned } = scope;
  const meter = meterOfRun(options);
  const isIsolated = options.isolateAttempts !== false;
  if (isIsolated) refuseStoresOfSuite(built.assembled, checked);
  const { attemptBoundariesOf } = await lazyLoad(import("./attempt-boundaries.js"));
  const boundaries = attemptBoundariesOf({
    ...{ suite: checked, built, isIsolated },
    baseDir: options.suiteDir ?? process.cwd(),
  });
  const parts = partsOf(built, {
    ...{ checked, isMetamorphic, mode, meter, isIsolated, boundaries },
    replay: options.replay,
  });
  const startedAt = built.infrastructure.clock.now();
  const cases = await boundaries.around(() =>
    onWorkers(scope.workers, scope.covered, (written, workerId) =>
      suiteCaseReport({ ...parts, workerId }, written, { planned, onRun: options.onRun }),
    ),
  );
  return artifactOf(built, parts, { scope, options, meter, startedAt, cases });
}
