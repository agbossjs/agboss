import type { Class } from "../../components/injection.js";
import type { ExecutionInputOf, ExecutionOptionsOf, OutputOf } from "../../flow/generated-types.js";
import type { ExecutionStatus } from "../../app/types.js";
import type { EvalAttemptHook } from "./attempts.js";
import type { EvalPauseStep } from "./pause-steps.js";
import type { EvalToolExpectations } from "./tool-expectations.js";
import type { EvalGiven, EvalNodeExpected } from "./node-case.js";
import type { VariantRelation } from "./variant-relation.js";
import type { RetrievalExpectation } from "../../rag/retrieval-evaluation.js";
import type { EvalTier } from "./tier.js";

/**
 * The cases of an eval suite (#396): each one a thread of its own — `history` written into it
 * without running (past turns the memory and its compaction read), then `turns` run on it in order
 * through the suite's start; the output checks (`judges`, `expectedStatus`) judge the last turn, the
 * tool checks every turn (#886). `tenant` / `execution` are the
 * execution's context values, typed and validated like `app.execute`'s (`config.eval-case`).
 */

/** One turn a case runs: the input of the suite's start (`app.execute(Start, input)`). */
export interface EvalTurn<TInput = unknown> {
  readonly input: TInput;
  /** The pauses this turn meets, scripted in this order (`answerPause`, `replyToPause`, `passTime`, `reassignPause`). */
  readonly pauses?: readonly EvalPauseStep[];
  /**
   * What this turn's own tool calls must and must not be (#886), on top of the case's `tools`, which
   * judge the calls of every turn: `required` needs a call in this turn, `forbidden` and `invariants`
   * bind this turn's calls only.
   */
  readonly tools?: EvalToolExpectations;
}

/** One variant of a case: its last turn reworded or changed, and the relation its run must have to the case's (#862). */
export interface EvalVariant<TInput = unknown> extends Omit<EvalTurn<TInput>, "tools"> {
  /** What must hold between this variant's run and the case's own: written, never assumed. */
  readonly relation: VariantRelation;
}

/** One past turn written into the case's thread, not run: a start's input and a finish's output. */
export interface EvalPastTurn {
  readonly start: Class;
  readonly input: unknown;
  readonly finish: Class;
  readonly output: unknown;
}

/** One case of a suite, as `evalCase(…)` builds it. */
export interface EvalCase {
  /** Unique in the suite (`[eval.duplicate-case]`): the case's key in reports and baselines. */
  readonly name: string;
  /** The tenant's values (`app.execute(…, { tenant })`). */
  readonly tenant?: unknown;
  /** The execution's own context values (`app.execute(…, { execution })`). */
  readonly execution?: unknown;
  /** Past turns written into the thread before the first turn, oldest first. */
  readonly history?: readonly EvalPastTurn[];
  /**
   * The turns run on the thread, in order; at least one. The judges and `expectedStatus` judge the last,
   * `tools` all of them. Or, for one turn, `input` (and its `pauses`) instead.
   */
  readonly turns?: readonly EvalTurn[];
  /** A single turn's input: the shorthand of `turns: [turn(input, { pauses })]`. */
  readonly input?: unknown;
  /** The pauses of the single turn `input`; a multi-turn case puts them in `turn(input, { pauses })`. */
  readonly pauses?: readonly EvalPauseStep[];
  /** How the last turn must end; default `ExecutionStatus.Finished`. A mismatch fails the run. */
  readonly expectedStatus?: ExecutionStatus;
  /**
   * The last turn must fail with this error (#886): its `code` (`"step.pause-expired"`) or the class that carries
   * it (`StepError.PauseExpired`, `GuardrailError.Refused`, `LimitError.Budget`). The run passes when the last turn
   * ends in an error with exactly this code; ending any other way, or in another error, is
   * `execution.error-mismatch`. Never with `expectedStatus` (`[eval.expected-error-invalid]`); part of the case's
   * protected surface.
   */
  readonly expectedError?: string | { readonly code: string };
  /**
   * What the tool calls of every turn of the case must and must not be (#886), checked before the
   * judges: `required` is met by a call in any turn, `forbidden` and `invariants` hold in all of them.
   * A turn's own expectations are `turn(input, { tools })`.
   */
  readonly tools?: EvalToolExpectations;
  /** What the run's knowledge bases must and must not have found, checked at $0 after the tools (#887). */
  readonly retrieval?: RetrievalExpectation;
  /** `@Judge` classes of this case only, after the suite's. */
  readonly judges?: readonly Class<object>[];
  /** Variants of the last turn (`--metamorphic`), each with the relation its run must have to the case's. */
  readonly variants?: readonly EvalVariant[];
  /** The world a node case runs in (`@EvalSuite({ target })` only): what its tools, MCP servers, knowledge bases and A2A peers answer, and the time (#862). */
  readonly given?: EvalGiven;
  /** What a node case expects of its node besides its `tools` (`@EvalSuite({ target })` only): the route a router takes, the answer an agent gives (#862). */
  readonly expected?: EvalNodeExpected;
  /** Before each run of this case (after the suite's `beforeAttempt`): reset what the run reads. */
  readonly beforeAttempt?: EvalAttemptHook;
  /** After each run of this case, passed or not (before the suite's `afterAttempt`). */
  readonly afterAttempt?: EvalAttemptHook;
  /** `EvalTier.Core` (default) runs in every gate, `EvalTier.Full` only in the wider runs; part of the case's protected surface (#864, #1466). */
  readonly tier?: EvalTier;
  /** The cohorts the case is in: `region:eu` as written, a bare word as `tag:<word>` (#864, #1480). */
  readonly tags?: readonly string[];
  /** The case guards an invariant: its cohort's pass rate may not fall at all (#864). */
  readonly isInvariant?: boolean;
}

/**
 * A value as a case writes it: read-only all the way down — `evalCase(…)` keeps its literals
 * (`plan: "pro"`), so its lists are read-only tuples.
 */
export type EvalValueOf<TValue> = TValue extends readonly (infer TItem)[]
  ? readonly EvalValueOf<TItem>[]
  : TValue extends object
    ? { readonly [TKey in keyof TValue]: EvalValueOf<TValue[TKey]> }
    : TValue;

/** The turns of a case for a start: its input, typed by the generated `.agboss/types.d.ts`. */
export type EvalTurnsOf<TStart> =
  | {
      readonly turns: readonly EvalTurn<EvalValueOf<ExecutionInputOf<TStart>>>[];
      readonly input?: never;
      readonly pauses?: never;
      readonly variants?: readonly EvalVariant<EvalValueOf<ExecutionInputOf<TStart>>>[];
    }
  | {
      readonly input: EvalValueOf<ExecutionInputOf<TStart>>;
      readonly pauses?: readonly EvalPauseStep[];
      readonly turns?: never;
      readonly variants?: readonly EvalVariant<EvalValueOf<ExecutionInputOf<TStart>>>[];
    };

/** `tenant` / `execution` of a case for a start: required where its application declares them. */
export type EvalContextsOf<TStart> = {
  readonly [TKey in keyof Pick<ExecutionOptionsOf<TStart>, "tenant" | "execution">]: EvalValueOf<
    ExecutionOptionsOf<TStart>[TKey]
  >;
};

/**
 * A case as a suite of `TStart` (an instance of its start) takes it: its turns are the start's
 * input, `tenant` / `execution` its application's context values — required where the application
 * declares its own context classes, as at `app.execute`.
 */
export type EvalCaseOf<TStart> = Omit<
  EvalCase,
  "tenant" | "execution" | "turns" | "input" | "pauses" | "variants" | "given" | "expected"
> & {
  /** The business time the case starts at (#886): its pauses' deadlines, reminders and calendars count from it. */
  readonly given?: { readonly now?: Date | string };
} & EvalContextsOf<TStart> &
  EvalTurnsOf<TStart>;

/** One turn of a case: the input of the suite's start, checked against it by the suite. */
export const turn = <const TInput>(
  input: TInput,
  options: {
    readonly pauses?: readonly EvalPauseStep[];
    readonly tools?: EvalToolExpectations;
  } = {},
): EvalTurn<TInput> => Object.freeze({ input, ...options });

/** One variant of a case: the last turn's input and the relation its run must have to the case's own (#862). */
export const variant = <const TInput>(
  input: TInput,
  relation: VariantRelation,
  options: { readonly pauses?: readonly EvalPauseStep[] } = {},
): EvalVariant<TInput> => Object.freeze({ input, relation, ...options });

/** The turns a case runs: its own, or the one turn its `input` and `pauses` say. */
export function turnsOfCase(written: EvalCase): readonly EvalTurn[] {
  if (written.turns !== undefined) return written.turns;
  if (!("input" in written)) return [];
  return [
    { input: written.input, ...(written.pauses === undefined ? {} : { pauses: written.pauses }) },
  ];
}

/** What `pastTurn` takes (#1328): the start and its input, the finish and its output. */
export interface PastTurnOptions<TStart extends Class, TFinish extends Class> {
  readonly start: TStart;
  readonly input: ExecutionInputOf<InstanceType<TStart>>;
  readonly finish: TFinish;
  readonly output: OutputOf<InstanceType<TFinish>>;
}

/**
 * One past turn of a case's thread, written and not run: `pastTurn({ start, input, finish, output })` —
 * `start` with its `input`, answered by `finish` with its `output`; the thread's memory reads it as
 * `start <name>` / `finish <name>`.
 */
export function pastTurn<TStart extends Class, TFinish extends Class>(
  options: PastTurnOptions<TStart, TFinish>,
): EvalPastTurn {
  const { start, input, finish, output } = options;
  return Object.freeze({ start, input, finish, output });
}

/** One case of a suite: its name, contexts, history, turns and expectations, as written. */
export const evalCase = <const TCase extends EvalCase>(options: TCase): TCase =>
  Object.freeze(options);
