import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { isParkedRoot } from "../../infrastructure/root-queue-results.js";
import type { Turn } from "../../turns/index.js";
import { usd } from "../../units/index.js";
import { cancelledRecordOutcome } from "../cancelled-run.js";

/** How many `queued` records one look reads: the next look goes on after them. */
const PAGE = 100;

/** What the look at the records left `queued` reads and writes. */
export interface LeftoverParts {
  readonly queue: Pick<RootExecutionQueueRepository, "findByTenantIdAndExecutionId">;
  readonly records: Pick<ExecutionRecordRepository, "findByStatus" | "completeIfStatus">;
  readonly log: FrameworkLog;
}

/** The rows that still have a claim or an end to come, beside a parked one (#1890); any other row, or none, leaves its record to nobody. */
const OPEN: readonly string[] = [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running];

/** What a record left behind ends as. */
type LeftAs = "failed" | "cancelled";

/** Why the record ended, in the thread's status history. */
const REASON = "its root left the queue and the call that took it out did not end it";

/**
 * The `queued` records nobody ends (#1609): a cancel, a stop or an erasure withdraws the row, then ends the record, and one that
 * died in between left a record that says `queued` for ever. A root's row is saved before its record, so a `queued` record with
 * no open row never runs. It is ended as its row says (`failed`), else `cancelled`,
 * when two looks in a row found it so: the first may have come between the two
 * writes of a call that is alive. One page a look, each look after the last one's page.
 */
export class QueuedLeftovers {
  #cursor: string | undefined;
  #suspects: ReadonlyMap<string, Turn> = new Map();

  constructor(
    private readonly parts: LeftoverParts,
    /** Whether a workflow is this instance's: another application's record on a shared store is not looked at. */
    private readonly isOwn: (workflow: string) => boolean,
  ) {}

  /** One look; a store that fails is told and asked again at the next one. */
  async look(): Promise<void> {
    try {
      const seenBefore = this.#suspects;
      this.#suspects = new Map();
      for (const record of seenBefore.values()) await this.#endIfLeft(record);
      const { items, nextCursor } = await this.parts.records.findByStatus({
        status: ExecutionRecordStatus.Queued,
        limit: PAGE,
        ...(this.#cursor === undefined ? {} : { cursor: this.#cursor }),
      });
      this.#cursor = nextCursor;
      const suspects = new Map<string, Turn>();
      for (const record of items)
        if (this.isOwn(record.workflow) && (await this.#leftAs(record)) !== undefined)
          suspects.set(record.id, record);
      this.#suspects = suspects;
    } catch (error) {
      this.parts.log.warn(
        "root-queue.failed",
        `the queued records could not be looked at: ${String(error)}`,
        {},
      );
    }
  }

  /** What the record ends as when it is left behind; `undefined` while its row is open. */
  async #leftAs({ tenantId, runId }: Turn): Promise<LeftAs | undefined> {
    if (runId === null) return undefined;
    const row = await this.parts.queue.findByTenantIdAndExecutionId(tenantId, runId);
    if (row !== undefined && (OPEN.includes(row.status) || isParkedRoot(row))) return undefined;
    return row?.status === ExecutionRecordStatus.Failed ? "failed" : "cancelled";
  }

  async #endIfLeft(record: Turn): Promise<void> {
    const status = await this.#leftAs(record);
    if (status === undefined) return;
    const cancelled = cancelledRecordOutcome([], usd(0));
    const outcome = status === "failed" ? { ...cancelled, status, stopReason: REASON } : cancelled;
    const { records, log } = this.parts;
    const { Queued } = ExecutionRecordStatus;
    if (!(await records.completeIfStatus(record.id, Queued, outcome, { reason: REASON }))) return;
    const { runId, tenantId } = record;
    log.warn("root-queue.leftover-ended", `root ${String(runId)}: ${REASON}`, {
      executionId: String(runId),
      tenantId,
    });
  }
}
