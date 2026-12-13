import { createHash } from "node:crypto";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../infrastructure/execution-history-types.js";
import type { ShadowSkipped } from "./shadow-kinds.js";

/**
 * Which kept executions a shadow replay takes (#1477): oldest start first, `(startedAt, executionId)`; a record whose
 * payloads were compacted (or whose checkpoint was unreadable), one still running, one an operator stopped or cancelled
 * and one whose start the candidate does not have are skipped and counted; of the rest a deterministic `--sample` (by the
 * execution id: the same records on every run), at most `--limit`.
 */

/** What is taken and what was skipped. */
export interface ShadowSelection {
  readonly selected: readonly ExecutionHistoryRecord[];
  readonly skipped: ShadowSkipped;
}

/** Where a record falls in `[0, 1)`: the first 32 bits of its id's digest. */
const positionOf = (executionId: string): number =>
  Number.parseInt(createHash("sha256").update(executionId).digest("hex").slice(0, 8), 16) / 2 ** 32;

type SkipReason = keyof ShadowSkipped;

function skipOf(
  record: ExecutionHistoryRecord,
  starts: ReadonlySet<string>,
): SkipReason | undefined {
  if (record.payloadCompacted === true || record.checkpointUnreadable === true) return "compacted";
  if (record.status === ExecutionHistoryStatus.Running) return "running";
  if (
    record.status === ExecutionHistoryStatus.Stopped ||
    record.status === ExecutionHistoryStatus.Cancelled
  )
    return "interrupted";
  return starts.has(record.start.name) ? undefined : "unknownStart";
}

export const byStart = (left: ExecutionHistoryRecord, right: ExecutionHistoryRecord): number =>
  left.startedAt === right.startedAt
    ? left.executionId.localeCompare(right.executionId)
    : left.startedAt.localeCompare(right.startedAt);

export function selectRecords(
  records: readonly ExecutionHistoryRecord[],
  options: {
    readonly starts: ReadonlySet<string>;
    readonly limit: number;
    readonly sample: number;
  },
): ShadowSelection {
  const skipped = { compacted: 0, running: 0, unknownStart: 0, interrupted: 0 };
  const selected: ExecutionHistoryRecord[] = [];
  for (const record of [...records].sort(byStart)) {
    const reason = skipOf(record, options.starts);
    // below the sample, strictly: a sample of 0 takes none, of 1 every record (positions are below 1)
    const isSampled = Math.sign(options.sample - positionOf(record.executionId)) === 1;
    if (reason !== undefined) skipped[reason] += 1;
    else if (selected.length < options.limit && isSampled) selected.push(record);
  }
  return { selected, skipped };
}
