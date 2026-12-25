import { recordOptionKeys } from "../../components/option-keys.js";
import { EVAL_SUITE_KEYS } from "../../components/decorator-options.js";
import type { Class } from "../../components/injection.js";
import type { EvalAttemptHook } from "./attempts.js";
import type { ServiceEntry } from "../../components/injection.js";
import type { EvalCase, EvalCaseOf } from "./cases.js";
import type { ToolEvalMode } from "./node-case.js";
import { EvalCascade } from "./checks.js";
import type { EvalToolExpectations } from "./tool-expectations.js";
import type { EvalPareto, EvalRatchetNoiseFloor, EvalSlicePath } from "./policy.js";

/**
 * `@EvalSuite` (#396, `@agboss/core/eval`): a named set of cases run through one start of an
 * application, judged by its tool expectations and its judges — `eval-suites/<name>.eval-suite.ts`, one class
 * per file, its `name` ending with `-eval-suite`. The decorator only records it: nothing runs at
 * import (the runner is the CLI's, loaded on demand).
 */

/** What every suite declares, whether it runs a workflow's start or one node. */
export interface EvalSuiteCommon {
  /** Kebab-case, ending with `-eval-suite` (`[name.kind-suffix]`): `--suite <name>`. */
  readonly name: string;
  /** What the suite checks, for a reader of the report. */
  readonly description?: string;
  /** The `@Judge` classes of every run, after the tools check, in order. */
  readonly judges?: readonly Class<object>[];
  /** Tool expectations of every case, together with each case's own `tools`. */
  readonly tools?: EvalToolExpectations;
  /**
   * The model provider the suite's model judges (and a comparison's pairwise arbiter) run on: a
   * `@ModelProvider` class, pinned and isolated from the candidate's — a judge's own
   * `modelProvider` wins, else this, else the application's (`[eval.judge-missing-provider]` when
   * none of the three is set for a model judge).
   */
  readonly modelProvider?: Class;
  /** Before every run of every case, ahead of the case's own `beforeAttempt`. */
  readonly beforeAttempt?: EvalAttemptHook;
  /** After every run of every case, after the case's own `afterAttempt`, whether the run passed or not. */
  readonly afterAttempt?: EvalAttemptHook;
  /** How many times each case is planned to run by default (`--runs` overrides it); else 1, 3 in the stability measurement (#864). */
  readonly runs?: number;
  /** What a failed check does to the ones after it; default `EvalCascade.StopAtFirstFailure`. */
  readonly cascade?: EvalCascade;
  /** The tenant's values of every case that gives none of its own: a case's own `tenant` wins as a whole (#862). */
  readonly tenant?: unknown;
  /** The execution's values of every case that gives none of its own (#862). */
  readonly execution?: unknown;
  /**
   * Cohorts the report slices its pass rate by, besides the cases' `tags` (#864): a dimension and where it is
   * read — `{ region: "input.region", plan: "tenant.plan" }`; a case with no such value is in `region:_unset`.
   */
  readonly slices?: Readonly<Record<string, EvalSlicePath>>;
  /** How far a cohort's pass rate may fall against the baseline, from 0 (default) to 1; an invariant's is 0 (`eval.slice-regressed`, exit 5). */
  readonly sliceTolerance?: number;
  /**
   * The executed runs, on both sides, a regression needs before it may be read as a suspected provider drift (#866):
   * a whole number from 5, the default. Below it a regression with an unchanged manifest is `inconclusive`. A lower value
   * is a looser bar, so it is part of the suite's protected policy.
   */
  readonly driftMinSamples?: number;
  /** What a run may cost, take or retry more than its baseline (`eval.pareto-regressed`, exit 5); gates the run, never moves the baseline. */
  readonly pareto?: EvalPareto;
  /** The noise a baseline saved without a signature may take on over its last signed anchor; default 3 % cost, 3 % tokens, 15 % latency. */
  readonly ratchetNoiseFloor?: EvalRatchetNoiseFloor;
  /**
   * Cases read from datasets (#888): a path, or a list of paths, of JSONL or YAML files relative to the suite's file, written as
   * string literals (the gate reads them without running your code). Each record is a case written as data; its `name` is
   * unique together with the names of `cases` (`[eval.duplicate-case]`). The path and the order of the records are not part of
   * any approval; every record is (#1466, #1467). The loader reads them when it loads the suite, never the decorator.
   */
  readonly casesFrom?: string | readonly string[];
  /**
   * The hidden set of this suite (#1468): an immutable, digest-pinned reference — `holdout:sha256:<hex>` for the built-in store
   * (`AGBOSS_HOLDOUT_STORE`), or `<scheme>://<uri>@sha256:<hex>` for an adapter — pinned in git, its cases in the holdout store and
   * never in the working tree. Run only by the `release` and `schedule` gates of a protected ref; part of the suite's protected policy.
   */
  readonly holdoutReference?: string;
  /** How far the visible pass rate may exceed the hidden one, from 0 to 1 (`eval.holdoutMaxGap` of `gates.yaml`, else 0.10): over it is `eval.holdout-gap`, exit 5. */
  readonly holdoutMaxGap?: number;
  /** Holdout runs of this suite per UTC month, a whole number from 1 (`eval.holdoutBudget` of `gates.yaml`, else 10). */
  readonly holdoutBudget?: number;
}

/** A suite of a workflow: every case a thread of turns through one start. */
export interface EvalSuiteOptions<TStart extends Class = Class> extends EvalSuiteCommon {
  /** The `@WorkflowStart` every turn goes through: a start of the application (`[eval.unknown-start]`). */
  readonly start: TStart;
  readonly target?: never;
  /**
   * How every attempt meets what lies outside the process (#884); default `ToolEvalMode.Cassette` when
   * `toolCassette` is given, else `ToolEvalMode.Sandbox` — the real tools and actions, with no network but a
   * `@ModelProvider`'s. Only `ToolEvalMode.Live` runs them against the real world.
   */
  readonly toolEvalMode?: ToolEvalMode;
  /** `ToolEvalMode.Cassette`: the tool cassette file, relative to the suite's file (`*.tool-cassette.json`). */
  readonly toolCassette?: string;
  /** `ToolEvalMode.Sandbox`: the services (fakes) every attempt runs over in place of the real ones; may be none. */
  readonly sandbox?: readonly ServiceEntry[];
  /** The cases, each name unique (`[eval.duplicate-case]`); their turns typed by `start`'s input. With `casesFrom`, they may be none. */
  readonly cases?: readonly EvalCaseOf<InstanceType<TStart>>[];
}

/**
 * A suite of one node (#862): an `@Agent` or `@Router` runs on its own, wired in a workflow or not,
 * its model, prompt and tools its own declaration and nothing of the workflow around it run.
 */
export interface EvalNodeSuiteOptions<TTarget extends Class = Class> extends EvalSuiteCommon {
  /** The `@Agent` or `@Router` the cases run (`[eval.unknown-target]`). */
  readonly target: TTarget;
  readonly start?: never;
  /**
   * How the node meets what lies outside the process; default `ToolEvalMode.Mock`: a boundary no
   * `given` answers for fails the run — a repeated run never repeats a real side effect silently.
   */
  readonly toolEvalMode?: ToolEvalMode;
  /** `ToolEvalMode.Cassette`: the tool cassette file, relative to the suite's file (`*.tool-cassette.json`). */
  readonly toolCassette?: string;
  /** `ToolEvalMode.Sandbox`: the services (fakes) the node's tools run over in place of the real ones. */
  readonly sandbox?: readonly ServiceEntry[];
  /**
   * The model cassette (VCR) the node's model calls answer from: recorded once with the real model,
   * replayed after; default name the suite's, in `__snapshots__` next to the suite's file. Without
   * it the node's model is never reached: a node with a model call fails the run.
   */
  readonly modelCassette?: {
    readonly name?: string;
    readonly dir?: string;
    readonly mode?: "record" | "replay" | "auto" | "record-stale" | "update-missing";
  };
  /** The cases, each name unique; `input` is what the node reads (an agent's message or fields, a router's message). With `casesFrom`, they may be none. */
  readonly cases?: readonly EvalCase[];
}

/** A suite as recorded: its options with the cases as written. */
export interface EvalSuiteMeta
  extends
    Omit<EvalSuiteCommon, "cascade" | "judges">,
    Pick<EvalNodeSuiteOptions, "toolEvalMode" | "toolCassette" | "sandbox" | "modelCassette"> {
  /** The start of a workflow suite; none for a node suite. */
  readonly start?: Class;
  /** The node of a node suite; none for a workflow suite. */
  readonly target?: Class;
  readonly cascade: EvalCascade;
  readonly judges: readonly Class<object>[];
  /** The cases written in the source plus, once the loader has read them, the records of the datasets. */
  readonly cases: readonly EvalCase[];
  /** The dataset paths as written, in order; none for a suite with no `casesFrom`. */
  readonly casesFrom?: readonly string[];
  /** Why the loader could not read the datasets (a message with no value of the file); `checkEvalSuite` refuses the suite with it. */
  readonly datasetProblem?: string;
}

const suites = new WeakMap<Class, EvalSuiteMeta>();
/** The cases written in the source, by suite: the records of the datasets are added to them each time the loader reads. */
const written = new WeakMap<Class, readonly EvalCase[]>();

/** The `@EvalSuite` options of a class; `undefined` when it is not a suite. */
export const evalSuiteOf = (cls: Class): EvalSuiteMeta | undefined => suites.get(cls);

/** The cases of a suite as written in its source, without the records of its datasets; none for a class that is not a suite. */
export const writtenCasesOf = (cls: Class): readonly EvalCase[] | undefined => written.get(cls);

/**
 * Sets the cases of a suite to the ones written in its source and `fromDatasets` (the loader's, #888); reading again replaces
 * what an earlier read added. `undefined` for a class that is not a suite.
 */
export function withDatasetCases(
  cls: Class,
  fromDatasets: readonly EvalCase[],
  datasetProblem?: string,
): EvalSuiteMeta | undefined {
  const meta = suites.get(cls);
  if (meta === undefined) return undefined;
  const complete = Object.freeze({
    ...meta,
    datasetProblem,
    cases: Object.freeze([...(written.get(cls) ?? []), ...fromDatasets]),
  });
  suites.set(cls, complete);
  return complete;
}

/** Declares an eval suite: its start, judges, tools, cascade and cases (`agboss eval run --suite <name>`). */
export function EvalSuite<const TStart extends Class>(
  options: EvalSuiteOptions<TStart>,
): <C extends Class>(value: C) => C;
export function EvalSuite<const TTarget extends Class>(
  options: EvalNodeSuiteOptions<TTarget>,
): <C extends Class>(value: C) => C;
export function EvalSuite(
  options: EvalSuiteOptions | EvalNodeSuiteOptions,
): <C extends Class>(value: C) => C {
  return (value) => {
    recordOptionKeys(value, "EvalSuite", options, EVAL_SUITE_KEYS);
    const cases: readonly EvalCase[] = options.cases ?? [];
    const { casesFrom: from, ...rest } = options;
    const casesFrom =
      from === undefined ? undefined : Object.freeze(typeof from === "string" ? [from] : [...from]);
    written.set(value, cases);
    const cascade = options.cascade ?? EvalCascade.StopAtFirstFailure;
    const judges = Object.freeze([...(options.judges ?? [])]);
    suites.set(
      value,
      Object.freeze({
        ...rest,
        cascade,
        judges,
        cases: Object.freeze(cases),
        ...(casesFrom === undefined ? {} : { casesFrom }),
      }),
    );
    return value;
  };
}
