import type { ExecutionHistoryRecord, ExecutionHistoryRepository } from "@agboss/core/stores";
import { TOOL_SPIN_CODE } from "./spin-detector.js";
import { recordSpinsOf, type ExecutionSpinFinding } from "./spin-findings.js";

/**
 * `eval score-traces` reads tool spins (#1525) on the way: each record the scoring takes — one that
 * is not compacted and whose workflow has a suite — is read for spins before it is scored, and with
 * `--mark-anomalies` on the live history an execution that spun gets the anomaly mark
 * `agent.tool-spin` once (a mark the record has is kept, never doubled). The core's scoring is left
 * as it is: the records it reads pass through here unchanged.
 */

/** What the spins of a scoring came to: every finding, the executions that spun and the ones marked. */
export class SpinTally {
  readonly findings: ExecutionSpinFinding[] = [];
  executions = 0;
  marked = 0;
}

/** How the records are read for spins: which workflows are scored, and the history to mark when asked. */
export interface SpinReading {
  readonly workflows: ReadonlySet<string>;
  readonly history: ExecutionHistoryRepository | undefined;
  readonly now: () => Date;
}

/** Whether the scoring takes the record: the same test the core's scoring makes before it scores. */
const isScored = (record: ExecutionHistoryRecord, reading: SpinReading): boolean =>
  record.payloadCompacted !== true && reading.workflows.has(record.workflow.name);

/** Reads one record for spins and marks it when it spun and a history is given. */
async function observe(
  record: ExecutionHistoryRecord,
  reading: SpinReading,
  tally: SpinTally,
): Promise<void> {
  if (!isScored(record, reading)) return;
  const found = recordSpinsOf(record);
  if (found.length === 0) return;
  tally.findings.push(...found);
  tally.executions += 1;
  if (reading.history === undefined) return;
  const mark = { code: TOOL_SPIN_CODE, markedAt: reading.now().toISOString() };
  if (await reading.history.markAnomaly(record.tenantId, record.executionId, mark))
    tally.marked += 1;
}

/** The records as they come, each read for spins before it is handed on. */
export async function* withSpins(
  records: AsyncIterable<ExecutionHistoryRecord>,
  reading: SpinReading,
  tally: SpinTally,
): AsyncGenerator<ExecutionHistoryRecord> {
  for await (const record of records) {
    await observe(record, reading, tally);
    yield record;
  }
}
