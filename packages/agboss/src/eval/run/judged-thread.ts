import type { CaseContextValues } from "./case-frame.js";
import type { JudgedTurn } from "./judge-check.js";
import type { AppDeps } from "../../app/app-deps.js";
import type { ExecutionOutput } from "../../app/types.js";
import { nameOf } from "../../components/name-of.js";
import { finishLine, type HistoryTurn } from "../../flow/runtime/history.js";
import { retrievalsOfTree, type RagCallRecord } from "../../flow/runtime/rag-calls.js";
import {
  storedJudgedOutput,
  storedOutputOf,
  storedStartLine,
} from "../../pii/final-output-mask.js";
import { turnsOfCase, type EvalCase, type EvalPastTurn } from "../suite/cases.js";
import type { TurnsOutcome } from "./case-turns.js";

/**
 * What a case's judge reads of the thread besides the last turn's output (#887): the turns before it
 * as the thread's memory would hold them — the case's written `history`, then each earlier turn of the
 * case — and what the knowledge bases gave every turn, the last one's included, each search with the
 * place of its turn on the thread. Stored values, like the task line: the judge's model reads a token
 * or a mask, never a raw sensitive value.
 */

/** The thread before the last turn, and the retrievals of every turn in order. */
interface JudgedThread {
  readonly history: readonly HistoryTurn[];
  readonly retrievals: readonly RagCallRecord[];
}

/** A turn that ended, with the input it ran on. */
interface EndedTurn {
  readonly input: unknown;
  readonly output: ExecutionOutput;
}

/** The turn's retrievals, its children's too, placed at the turn's index on the thread. */
const retrievalsAt = (output: ExecutionOutput, turnIndex: number): readonly RagCallRecord[] =>
  retrievalsOfTree(output).map((search) => ({ ...search, turnIndex }));

async function earlierTurnOf(
  deps: AppDeps,
  start: string,
  turn: EndedTurn,
): Promise<HistoryTurn | undefined> {
  const { finish, output } = turn.output;
  // a turn that did not reach a finish has no turn in the thread's memory
  if (finish === undefined) return undefined;
  return {
    start: await storedStartLine(deps, start, turn.input),
    finish: finishLine(finish.name, storedOutputOf(deps, finish.name, output)),
  };
}

async function pastTurnOf(deps: AppDeps, past: EvalPastTurn): Promise<HistoryTurn> {
  return {
    start: await storedStartLine(deps, nameOf(past.start), past.input),
    finish: finishLine(nameOf(past.finish), storedOutputOf(deps, nameOf(past.finish), past.output)),
  };
}

/** The thread a case's last turn was judged on. */
async function judgedThreadOf(
  deps: AppDeps,
  start: string,
  turns: {
    readonly past: readonly EvalPastTurn[];
    readonly earlier: readonly EndedTurn[];
    readonly last: ExecutionOutput;
  },
): Promise<JudgedThread> {
  const past = await Promise.all(turns.past.map((turn) => pastTurnOf(deps, turn)));
  const earlier = await Promise.all(turns.earlier.map((turn) => earlierTurnOf(deps, start, turn)));
  const history = [...past, ...earlier.filter((turn) => turn !== undefined)];
  const retrievals = [
    ...turns.earlier.flatMap((turn, index) => retrievalsAt(turn.output, past.length + index)),
    ...retrievalsAt(turns.last, history.length),
  ];
  return { history, retrievals };
}

/**
 * The last turn of a case as its judges read it: the task line and the output are the stored ones, so
 * a judge's model sees a token or a mask, never a raw sensitive value (#1301, #1328).
 */
export async function judgedTurnOf(
  deps: AppDeps,
  start: string,
  judged: {
    readonly written: EvalCase;
    readonly turns: Extract<TurnsOutcome, { kind: "ended" }>;
    readonly values: CaseContextValues;
  },
): Promise<JudgedTurn> {
  const { written, turns, values } = judged;
  const { last } = turns;
  const caseTurns = turnsOfCase(written);
  const earlier = turns.earlier.map((output, index) => ({
    input: caseTurns[index]?.input,
    output,
  }));
  const thread = await judgedThreadOf(deps, start, { past: written.history ?? [], earlier, last });
  return {
    executionId: last.executionId,
    threadId: last.threadId,
    values,
    finish: last.finish,
    output: await storedJudgedOutput(deps, last.finish?.name, last.output),
    task: await storedStartLine(deps, start, caseTurns.at(-1)?.input),
    toolCalls: last.toolCalls,
    toolCallsByTurn: [...turns.earlier, last].map((output, turn) => ({
      turn,
      calls: output.toolCalls,
    })),
    ...thread,
  };
}
