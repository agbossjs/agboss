import { usd } from "../../units/index.js";
import type { AppDeps } from "../../app/app-deps.js";
import { ExecutionHistoryStatus } from "../../infrastructure/execution-history-types.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { finishLine } from "../../flow/runtime/history.js";
import { storedOutputOf, storedStartLine } from "../../pii/final-output-mask.js";
import { executionVersions } from "../../run/versions.js";
import type { ComponentRecord } from "../../flow/runtime/records.js";
import { byStart } from "./shadow-select.js";

/**
 * The thread a replayed execution continues (#1477, #865 decision 114): the kept turns of its thread that finished
 * before it — ordered by `(startedAt, executionId)`, each through the replay's surrogates — written into the replay's
 * own turn store as written turns (no model, no cost), so its memory reads the thread production read, and the candidate
 * answers the turn production answered. A turn of the thread the export does not hold is not there to be written.
 */

/** One earlier turn of the thread: its start and finish by name, with what they held. */
export interface ShadowPastTurn {
  /** The turn's execution: the owner of its stored files, and the run its turn line names (none: no file to own). */
  readonly ownerId?: string;
  readonly start: string;
  readonly input: unknown;
  readonly finish: string;
  readonly output: unknown;
}

/** A kept turn that finished: it has its finish. */
export type FinishedTurn = ExecutionHistoryRecord & { readonly finish: ComponentRecord };

const isFinished = (record: ExecutionHistoryRecord): record is FinishedTurn =>
  record.status === ExecutionHistoryStatus.Finished && record.finish !== undefined;

/** The finished turns of `record`'s thread before it, oldest first, as the kept records hold them. */
export function pastTurnsOf(
  record: ExecutionHistoryRecord,
  all: readonly ExecutionHistoryRecord[],
): readonly FinishedTurn[] {
  return all
    .filter(isFinished)
    .filter(
      (other) =>
        other.tenantId === record.tenantId &&
        other.threadId === record.threadId &&
        other.payloadCompacted !== true &&
        byStart(other, record) < 0,
    )
    .sort(byStart);
}

/** Creates the thread with its past turns, oldest first; nothing for a thread without any. */
export async function writePastTurns(
  deps: AppDeps,
  thread: { readonly tenantId: string; readonly threadId: string },
  turns: readonly ShadowPastTurn[],
): Promise<void> {
  if (turns.length === 0) return;
  const versions = executionVersions(deps);
  const workflow = deps.config.name;
  const { tenantId, threadId } = thread;
  await deps.turns.createThread({ workflow, tenantId, threadId });
  for (const turn of turns)
    await deps.turns.append({
      runId: turn.ownerId ?? null,
      tenantId,
      threadId,
      workflow,
      task: await storedStartLine(deps, turn.start, turn.input),
      replyWith: finishLine(turn.finish, storedOutputOf(deps, turn.finish, turn.output)),
      status: ExecutionRecordStatus.Written,
      // Stryker disable next-line StringLiteral: a written turn never stopped; no reader of a thread's turns reads it
      stopReason: "",
      // Stryker disable next-line ArrayDeclaration: a written turn ran no step; its route is read by no memory
      route: [],
      steps: [],
      costUsd: usd(0),
      ...versions,
      replayOf: null,
    });
}
