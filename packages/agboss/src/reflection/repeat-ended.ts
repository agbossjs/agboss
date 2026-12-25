import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";
import type { Clock } from "../infrastructure/clock.js";
import { hours, ms, type Milliseconds } from "../units/index.js";
import { factsOfRecord } from "./record-facts.js";
import type { LateFactsRead, ReflectionRecorder } from "./recorder.js";
import { COUNTED_FOR } from "./run-delta.js";

/**
 * The runs a process that died left out of the rollups (#1664): it had saved a run's history record and ended its tree, and its
 * queue still held the rollup. An instance that starts hands every kept run that ended lately to its recorder again; the store
 * counts a run once however often it is told of it, so the runs that were counted add nothing. What it cannot repeat: a run
 * without a history record, one that began before `REPEATED_FOR` (the history is read by its start), and a feedback.
 */

/** How far back a run is repeated: less than the store remembers that it counted it, clocks apart included. */
export const REPEATED_FOR: Milliseconds = hours(COUNTED_FOR / hours(1) - 1);

/** The records one page reads: the queue takes them all, and is written before the next. */
const PAGE = 200;

const ENDED: readonly ExecutionHistoryStatus[] = [
  ExecutionHistoryStatus.Finished,
  ExecutionHistoryStatus.Failed,
  ExecutionHistoryStatus.Cancelled,
  ExecutionHistoryStatus.Stopped,
];

/** Where the kept runs are read, and who records them. */
export interface RepeatParts {
  readonly history: Pick<ExecutionHistoryRepository, "query" | "findByTenantIdAndExecutionId">;
  readonly recorder: Pick<ReflectionRecorder, "recordEnded" | "written">;
  /** The application's name: a store may keep the runs of others too, whose reflection may be off. */
  readonly application: string;
  readonly now: Date;
  /** A run that ended less than this before `now` is left: the instance it ended on may still write it, and knows more of it. */
  readonly repeatAfterMs: number;
  /** The thread's owner and the pauses of a record, read in the background. */
  readonly lateOf: (record: ExecutionHistoryRecord) => LateFactsRead;
  /** Aborts when the instance closes: the next one goes on. */
  readonly signal: AbortSignal;
}

/** A kept run, by its key. */
export type KeptRun = Pick<ExecutionHistoryRecord, "tenantId" | "executionId">;

/** What a repeat handed over, and the runs that ended too lately for it. */
export interface Repeated {
  readonly repeated: number;
  readonly tooRecent: readonly KeptRun[];
}

/** Hands one kept run to the recorder; `false` for a compacted record: it has no steps left, a run counted from it would show no node. */
function handOver({ recorder, lateOf }: RepeatParts, record: ExecutionHistoryRecord): boolean {
  if (record.payloadCompacted === true) return false;
  recorder.recordEnded(
    factsOfRecord(record, { buildId: "unknown", profile: "base" }),
    lateOf(record),
  );
  return true;
}

/** Whether the run ended within the window its own instance has for it. */
const isTooRecent = ({ endedAt }: ExecutionHistoryRecord, parts: RepeatParts): boolean =>
  endedAt !== undefined && Date.parse(endedAt) > parts.now.getTime() - parts.repeatAfterMs;

/** Hands the kept runs that ended within `REPEATED_FOR` to the recorder, but the ones that ended just now. */
export async function repeatEndedRuns(parts: RepeatParts): Promise<Repeated> {
  const { history, recorder, application, now, signal } = parts;
  const from = new Date(now.getTime() - REPEATED_FOR);
  const tooRecent: KeptRun[] = [];
  let repeated = 0;
  let cursor: string | undefined;
  do {
    const page = await history.query({
      from,
      to: now,
      status: ENDED,
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    // the instance closes: its last flush is for the runs that ended here
    if (signal.aborted) break;
    for (const record of page.items) {
      if (record.application.name !== application) continue;
      const { tenantId, executionId } = record;
      if (isTooRecent(record, parts)) tooRecent.push({ tenantId, executionId });
      else if (handOver(parts, record)) repeated += 1;
    }
    await recorder.written(signal);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return { repeated, tooRecent };
}

/** Hands `runs`, which ended too lately for `repeatEndedRuns`, to the recorder now; how many are still kept. */
export async function repeatRuns(parts: RepeatParts, runs: readonly KeptRun[]): Promise<number> {
  const { history, recorder, signal } = parts;
  let repeated = 0;
  for (const { tenantId, executionId } of runs) {
    const record = await history.findByTenantIdAndExecutionId(tenantId, executionId);
    if (signal.aborted) break;
    if (record !== undefined && handOver(parts, record)) repeated += 1;
    // one at a time: the queue is the live runs' too
    await recorder.written(signal);
  }
  return repeated;
}

/** Repeats the runs that ended too lately once the instances they ended on had their time for them; not when this one closes first. */
export async function repeatLater(
  parts: RepeatParts,
  runs: readonly KeptRun[],
  clock: Clock,
): Promise<void> {
  if (runs.length === 0) return;
  await clock.sleep(ms(parts.repeatAfterMs), parts.signal);
  if (!parts.signal.aborted) await repeatRuns(parts, runs);
}
