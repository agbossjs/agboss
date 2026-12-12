import { usd } from "../../units/index.js";
import type { AppDeps } from "../../app/app-deps.js";
import { ExecutionHistoryStatus } from "../../infrastructure/execution-history-types.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { finishLine } from "../../flow/runtime/history.js";
import { storedOutputOf, storedStartLine } from "../../pii/final-output-mask.js";
import { executionVersions } from "../../run/versions.js";

/**
 * The thread a replayed execution continues (#1477, #865 decision 114): the kept turns of its thread that finished
 * before it — ordered by `(startedAt, executionId)`, each through the replay's surrogates — written into the replay's
 * own turn store as written turns (no model, no cost), so its memory reads the thread production read, and the candidate
 * answers the turn production answered. A turn of the thread the export does not hold is not there to be written.
 */

/** One earlier turn of the thread: its start and finish by name, with what they held. */
export interface ShadowPastTurn {
  readonly start: string;
  readonly input: unknown;
  readonly finish: string;
  readonly output: unknown;
}

const isBefore = (left: ExecutionHistoryRecord, right: ExecutionHistoryRecord): boolean =>
  left.startedAt === right.startedAt
    ? left.executionId < right.executionId
    : left.startedAt < right.startedAt;

/** The finished turns of `record`'s thread before it, oldest first, as the kept records hold them. */
export function pastTurnsOf(
  record: ExecutionHistoryRecord,
  all: readonly ExecutionHistoryRecord[],
): readonly ExecutionHistoryRecord[] {
  return all
    .filter(
      (other) =>
        other.tenantId === record.tenantId &&
        other.threadId === record.threadId &&
        other.status === ExecutionHistoryStatus.Finished &&
        other.finish !== undefined &&
        other.payloadCompacted !== true &&
        isBefore(other, record),
    )
    .sort((left, right) => (isBefore(left, right) ? -1 : 1));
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
      runId: null,
      tenantId,
      threadId,
      workflow,
      task: await storedStartLine(deps, turn.start, turn.input),
      replyWith: finishLine(turn.finish, storedOutputOf(deps, turn.finish, turn.output)),
      status: ExecutionRecordStatus.Written,
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
      ...versions,
      replayOf: null,
    });
}
