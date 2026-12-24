import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";
import { hours, type Milliseconds } from "../units/index.js";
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
  readonly history: Pick<ExecutionHistoryRepository, "query">;
  readonly recorder: Pick<ReflectionRecorder, "recordEnded" | "written">;
  readonly now: Date;
  /** The thread's owner of a record, read in the background. */
  readonly lateOf: (record: ExecutionHistoryRecord) => LateFactsRead;
  /** Aborts when the instance closes: the next one goes on. */
  readonly signal: AbortSignal;
}

/** Hands the kept runs that ended within `REPEATED_FOR` to the recorder; the number handed over. */
export async function repeatEndedRuns(parts: RepeatParts): Promise<number> {
  const { history, recorder, now, lateOf, signal } = parts;
  const from = new Date(now.getTime() - REPEATED_FOR);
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
    if (signal.aborted) return repeated;
    for (const record of page.items) {
      // a compacted record has no steps left: a run counted from it would show no node
      if (record.payloadCompacted === true) continue;
      recorder.recordEnded(
        factsOfRecord(record, { buildId: "unknown", profile: "base" }),
        lateOf(record),
      );
      repeated += 1;
    }
    await recorder.written(signal);
    cursor = page.nextCursor;
  } while (cursor !== undefined && !signal.aborted);
  return repeated;
}
