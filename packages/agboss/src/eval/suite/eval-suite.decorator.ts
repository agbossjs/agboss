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
  /** What a run may cost, take or retry more than its baseline (`eval.pareto-regressed`, exit 5); gates the run, never moves the baseline. */
  readonly pareto?: EvalPareto;
  /** The noise a baseline saved without a signature may take on over its last signed anchor; default 3 % cost, 3 % tokens, 15 % latency. */
  readonly ratchetNoiseFloor?: EvalRatchetNoiseFloor;
}

/** A suite of a workflow: every case a thread of turns through one start. */
export interface EvalSuiteOptions<TStart extends Class = Class> extends EvalSuiteCommon {
  /** The `@WorkflowStart` every turn goes through: a start of the application (`[eval.unknown-start]`). */
  readonly start: TStart;
  readonly target?: never;
  /** The cases, each name unique (`[eval.duplicate-case]`); their turns typed by `start`'s input. */
  readonly cases: readonly EvalCaseOf<InstanceType<TStart>>[];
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
    readonly mode?: "record" | "replay" | "auto" | "record-stale";
  };
  /** The cases, each name unique; `input` is what the node reads (an agent's message or fields, a router's message). */
  readonly cases: readonly EvalCase[];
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
  readonly cases: readonly EvalCase[];
}

const suites = new WeakMap<Class, EvalSuiteMeta>();

/** The `@EvalSuite` options of a class; `undefined` when it is not a suite. */
export const evalSuiteOf = (cls: Class): EvalSuiteMeta | undefined => suites.get(cls);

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
    const cases: readonly EvalCase[] = options.cases;
    const cascade = options.cascade ?? EvalCascade.StopAtFirstFailure;
    const judges = Object.freeze([...(options.judges ?? [])]);
    suites.set(value, Object.freeze({ ...options, cascade, judges, cases: Object.freeze(cases) }));
    return value;
  };
}
