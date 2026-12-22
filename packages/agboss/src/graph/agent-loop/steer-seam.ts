import type { PayloadCodec } from "../../storage/payload-codec.js";
import type { SealKeys } from "../../app/sealed-checkpointer.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";

/**
 * What a tree reads and settles an operator's directive with (#1529): its fence row's directive, the keys it
 * is sealed with, the execution history its outcome is written to, the clock and the log. A tree of an
 * application has it; a unit runner's agent does not, and reads none.
 */
export interface SteerSeam {
  readonly leases: Pick<
    ExecutionLeaseRepository,
    "recordSteer" | "pendingSteerOf" | "claimSteer" | "clearSteer"
  >;
  /** The checkpoints' keys (#1401) when the application seals; none: the directive's masked text is read. */
  readonly seal?: SealKeys | undefined;
  /** The application's payload codec (#1689): what the root queue's payloads are compressed and expanded with; none: not compressed, only plain rows read. */
  readonly codec?: PayloadCodec | undefined;
  readonly history: Pick<ExecutionHistoryRepository, "recordSteer">;
  readonly clock: Pick<Clock, "now">;
  readonly log: FrameworkLog;
}
