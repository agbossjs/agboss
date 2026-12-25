import { ForkError } from "../core/error-families/fork-errors.js";
import type { ChildExecutionRecord } from "../flow/runtime/child-records.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";
import { OutboundCallStatus } from "../infrastructure/outbound-call-status.js";
import type { TurnStatus } from "../turns/index.js";
import type { OutboundCallsReader } from "./app-deps-parts.js";
import type { BuiltApp } from "./create-app.js";
import { undoableBefore, undoneBefore } from "./fork-skipped.js";
import { targetText } from "./fork-visits.js";

/**
 * What a live fork's source, and each execution that one took steps over from, may still have open (#1621): work that was undone or
 * yet can be, a call nobody knows the outcome of. Asked of the stores, for a record is as old as its last save.
 */

/** The execution a fork goes on from, and what tells how it stands now. */
export interface ForkLine {
  readonly history: ExecutionHistoryRepository;
  readonly outboundCalls: OutboundCallsReader;
  readonly deps: BuiltApp["deps"];
  readonly record: ExecutionHistoryRecord;
  /** How many of its steps the fork does not run again. */
  readonly index: number;
}

/** One execution of the line, with how many of its steps the fork stands on. */
type Ancestor = Pick<ForkLine, "record" | "index">;

/** How many forks of forks are followed: a longer line is one nobody made by hand. */
const MAX_LINEAGE = 100;

/**
 * The source and the executions it took steps over from, nearest first. One of them may be undone after it was forked, so its
 * own record has to say so; one that is gone proves nothing.
 */
async function lineageOf({
  history,
  deps,
  record: source,
  index,
}: ForkLine): Promise<readonly Ancestor[]> {
  const line: Ancestor[] = [];
  let at = { record: source, index };
  for (let generation = 0; generation <= MAX_LINEAGE; generation += 1) {
    line.push(at);
    const { tenantId, executionId, steps } = at.record;
    const taken = steps.slice(0, at.index).filter((one) => one.isReplayed === true).length;
    if (taken === 0) return line;
    const turn = await deps.turns.findByTenantIdAndRunId(tenantId, executionId);
    const origin = turn?.replayOf ?? undefined;
    const record =
      origin === undefined
        ? undefined
        : await history.findByTenantIdAndExecutionId(tenantId, origin);
    if (record === undefined || record.payloadCompacted === true)
      throw new ForkError.UntrustedSource({ executionId: origin ?? executionId });
    at = { record, index: taken };
  }
  throw new ForkError.UntrustedSource({ executionId: at.record.executionId });
}

/** The statuses of a turn that can go on, and so undo what it did. */
export const OPEN_TURNS: ReadonlySet<TurnStatus> = new Set(["running", "paused", "queued"]);
const OPEN_RECORDS: ReadonlySet<ExecutionHistoryStatus> = new Set([
  ExecutionHistoryStatus.Running,
  ExecutionHistoryStatus.Paused,
]);

const idsBelow = (children: readonly ChildExecutionRecord[]): readonly string[] =>
  children.flatMap((child) => [child.executionId, ...idsBelow(child.children)]);

/** Whether an execution and every child below it has ended, as its record says and no turn contradicts. */
async function hasEnded(
  { turns }: ForkLine["deps"],
  { tenantId, executionId, status, children }: ExecutionHistoryRecord,
): Promise<boolean> {
  if (OPEN_RECORDS.has(status)) return false;
  for (const id of [executionId, ...idsBelow(children)]) {
    const turn = await turns.findByTenantIdAndRunId(tenantId, id);
    if (turn !== undefined && OPEN_TURNS.has(turn.status)) return false;
  }
  return true;
}

/** Refuses a fork that stands on work that was undone, or that an execution of the line can still undo. */
export async function assertNotUndone(line: ForkLine): Promise<void> {
  for (const { record, index } of await lineageOf(line)) {
    const undone = undoneBefore(record, line.deps, index);
    if (undone.length > 0) throw new ForkError.CompensatedSource({ steps: undone });
    const steps = undoableBefore(record, line.deps, index);
    if (steps.length > 0 && !(await hasEnded(line.deps, record)))
      throw new ForkError.UnendedSource({ executionId: record.executionId, steps });
  }
}

/** Refuses a fork while any call an execution of the line sent, wherever, has no known outcome: the store says, not the record. */
export async function assertSettled(line: ForkLine): Promise<void> {
  for (const { record } of await lineageOf(line)) {
    const { tenantId, executionId } = record;
    const sent = await line.outboundCalls.findAllByTenantIdAndRootExecutionId(
      tenantId,
      executionId,
    );
    const pending = sent.filter((call) => call.status === OutboundCallStatus.Pending);
    const calls = [...new Set(pending.map(({ step }) => targetText(step)))];
    if (calls.length > 0) throw new ForkError.UnsettledCall({ executionId, calls });
  }
}
