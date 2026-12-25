import { type Usd, usd } from "../../units/index.js";
import { executeWithoutInputCheck } from "../../app/execute-without-input-check.js";
import { ExecutionStatus, type ExecutionOutput } from "../../app/types.js";
import { AGBossError } from "../../core/errors.js";
import { turnsOfCase, type EvalCase } from "../suite/cases.js";
import { answerOpenPause } from "../suite/answer-open-pause.js";
import { isPassTime, isReassign, type EvalPauseStep } from "../suite/pause-steps.js";
import { afterReassigned, afterTimePassed, EvalScriptError } from "./pause-steps-run.js";
import type { CaseContextValues } from "./case-frame.js";
import type { SuiteRunParts } from "./case-run.js";
import type { EvalRunError } from "./report.js";
import { stepReplayConfigurableOf } from "../replay/step-replay.js";
import { readOnlyToolsOf } from "../replay/step-tools.js";

/**
 * The turns of one run of a case (#396 PR 2), in order on its thread through the application
 * (`app.execute`, the case's `tenant` / `execution` as validated) — the case's own, or a variant's
 * (`--metamorphic`, #396 PR 7): the same turns with the last one reworded. A turn that pauses is
 * answered by the pauses its script lists (`answerPause`, `replyToPause`, #1328d); the last turn
 * must end as the case's `expectedStatus` says (default `Finished`).
 */

/** How the turns of a run went: the last turn's output, or why one could not end. */
export type TurnsOutcome =
  | {
      readonly kind: "ended";
      readonly last: ExecutionOutput;
      /** How each turn before the last one ended, in order. */
      readonly earlier: readonly ExecutionOutput[];
      readonly spentUsd: Usd;
      readonly spentTokens: number;
    }
  | {
      readonly kind: "failed";
      readonly error: EvalRunError;
      readonly spentUsd: Usd;
      readonly spentTokens: number;
      /** The last turn itself threw: what `expectedError` of the case is matched against (#886). */
      readonly isLastTurn?: boolean;
    };

const errorOf = (error: unknown): EvalRunError =>
  error instanceof AGBossError || error instanceof EvalScriptError
    ? { code: error.code, message: error.message }
    : { code: "internal", message: error instanceof Error ? error.message : String(error) };

/** Where a case's turns run, and who is asking. */
interface TurnsOf {
  readonly threadId: string;
  readonly values: CaseContextValues;
  /** Which run of the case this is, from 1, and which variant of it (`--metamorphic`): what a step's replay is keyed by. */
  readonly run: number;
  readonly variantIndex?: number;
}

/** Runs one turn, then its scripted pauses in order; the output of the last resume, or of the turn. */
async function runTurn(
  parts: SuiteRunParts,
  options: {
    readonly input: unknown;
    readonly isLast: boolean;
    readonly script: readonly EvalPauseStep[];
    readonly turn: number;
  },
  context: { readonly thread: TurnsOf; readonly contexts: object; readonly caseName: string },
): Promise<{ readonly outputs: readonly ExecutionOutput[]; readonly error?: EvalRunError }> {
  const { thread, contexts } = context;
  const outputs: ExecutionOutput[] = [];
  let last = await executeWithoutInputCheck(parts.app, parts.start.component, options.input, {
    threadId: thread.threadId,
    ...contexts,
    includeRecord: options.isLast, // the last turn's trajectory (#397 PR 2)
    // `--replay-unchanged` (#863): the execution's agents and model routers may be answered from the replay cache
    ...(parts.replay === undefined
      ? {}
      : {
          configurable: stepReplayConfigurableOf({
            replay: parts.replay,
            suite: parts.suite.name,
            caseName: context.caseName,
            run: thread.run,
            variantIndex: thread.variantIndex,
            turn: options.turn,
            toolEvalMode: parts.suite.toolEvalMode,
            readOnlyTools: readOnlyToolsOf(parts.bundle.graph),
            attempt: parts.world,
          }),
        }),
  });
  outputs.push(last);
  for (const script of options.script) {
    if (last.status !== ExecutionStatus.Paused) break;
    if (isPassTime(script)) {
      const passed = await afterTimePassed(parts, last, script);
      // the run's own end by a passed deadline is the turn's failure, told like any other
      if (passed.output === undefined) throw passed.error;
      last = passed.output;
    } else if (isReassign(script)) last = await afterReassigned(parts, last, script);
    else last = await answerOpenPause(parts.app, last, script, { includeRecord: options.isLast });
    outputs.push(last);
  }
  return { outputs };
}

/** The values as validated; `execution` only where the case gives it (the built-in class has none). */
const contextsOf = (written: EvalCase, values: CaseContextValues) => ({
  tenant: values.tenant,
  ...(written.execution === undefined ? {} : { execution: values.execution }),
});

/**
 * A cancel or a stop of a turn (#1341) fails the case, unless it is the last turn and what the
 * case expects.
 */
function endFailureOf(
  last: ExecutionOutput,
  turn: { readonly index: number; readonly isLast: boolean; readonly expected: ExecutionStatus },
): EvalRunError | undefined {
  const isEnd =
    last.status === ExecutionStatus.Cancelled || last.status === ExecutionStatus.Stopped;
  if (!isEnd || (turn.isLast && turn.expected === last.status)) return undefined;
  return {
    code: `execution.${last.status}`,
    message: `turn ${String(turn.index)} was ${last.status}`,
  };
}

/** The turns in order on one thread; an earlier turn that pauses and is not answered stops the run. */
export async function runTurns(
  parts: SuiteRunParts,
  written: EvalCase,
  thread: TurnsOf,
): Promise<TurnsOutcome> {
  const contexts = contextsOf(written, thread.values);
  const turns = turnsOfCase(written);
  const expected = written.expectedStatus ?? ExecutionStatus.Finished;
  // a turn's cumulative spend is read once, after all its pauses resolved: never added twice
  let spentUsd: Usd = usd(0);
  let spentTokens = 0;
  let last: ExecutionOutput | undefined;
  const outputs: ExecutionOutput[] = [];
  for (const [index, turn] of turns.entries()) {
    if (last?.status === ExecutionStatus.Paused) {
      const message = `turn ${String(index)} paused: the turns after it cannot run`;
      return {
        kind: "failed",
        error: { code: "execution.paused", message },
        spentUsd,
        spentTokens,
      };
    }
    const isLast = index === turns.length - 1;
    try {
      const ran = await runTurn(
        parts,
        { input: turn.input, isLast, script: turn.pauses ?? [], turn: index },
        { thread, contexts, caseName: written.name },
      );
      last = ran.outputs.at(-1);
    } catch (error) {
      return { kind: "failed", error: errorOf(error), spentUsd, spentTokens, isLastTurn: isLast };
    }
    if (last === undefined) throw new Error(`case "${written.name}" ran a turn with no output`);
    outputs.push(last);
    spentUsd = usd(spentUsd + last.spend.totalUsd);
    spentTokens += last.spend.totalTokens;
    const failure = endFailureOf(last, { index, isLast: index === turns.length - 1, expected });
    if (failure !== undefined) return { kind: "failed", error: failure, spentUsd, spentTokens };
  }
  if (last === undefined) throw new Error(`case "${written.name}" has no turns`);
  return { kind: "ended", last, earlier: outputs.slice(0, -1), spentUsd, spentTokens };
}
