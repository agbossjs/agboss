import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RootClaimEligibility } from "../../infrastructure/root-claim.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import type { WakeRefusalReason } from "../../infrastructure/wake-refusals.js";
import type { PayloadCodec } from "../../storage/payload-codec.js";
import type { RunQueuedRoot } from "../run-queued-root.js";
import type { StepCapacity } from "../step-slots.js";
import type { QueueFairnessWiring } from "./queue-fairness-wiring.js";
import type { HoldBackParts } from "./root-hold-back.js";
import type { LeftoverParts } from "./root-leftovers.js";
import type { PinParts } from "./root-pins.js";
import type { StuckRootParts } from "./root-stuck.js";

/** What the root workers of one instance claim with, run and tell (`root-workers.ts`). */
export interface RootWorkerParts
  extends Pick<HoldBackParts, "heldRoots">, Pick<StuckRootParts, "leases"> {
  readonly queue: RootExecutionQueueRepository;
  /** Where the children wait: a root is claimed only while none waits that may run now (#1616: a cap holds the others). */
  readonly childQueue: Pick<ChildExecutionQueueRepository, "countByStatus" | "hasQueuedUnderCap">;
  /** Where a root's record is: the look at a stuck `Running` row reads it, the look at the leftovers ends it. */
  readonly records: StuckRootParts["records"] & LeftoverParts["records"];
  /** The leases of the roots' trees: a claimed shadow no one holds is over. */
  readonly leases: StuckRootParts["leases"];
  readonly clock: Clock;
  readonly log: FrameworkLog;
  readonly capacity?: StepCapacity | undefined;
  readonly interruption: AbortSignal;
  /** The runner of each workflow of the instance, by its name. */
  readonly runners: ReadonlyMap<string, RunQueuedRoot>;
  /**
   * What this instance's build may claim (#1465 R11, ADR-0043), read at each claim: the allowlist of `(snapshotHash,
   * "${workflow}:${start}")` and its rank, which the store's atomic claim keeps to. Absent: no filter.
   */
  readonly eligibility?: (() => Promise<RootClaimEligibility>) | undefined;
  /**
   * What this instance reads of a queued payload (#1689): the claim skips a row whose compression codec it has no decoder for,
   * and the later rows of that row's thread, until the codec's `unknownWait` has passed; every look logs what it skipped.
   */
  readonly codec?: PayloadCodec | undefined;
  /** Called of a root this instance claimed and could not run (#786), once it waits again. */
  readonly onLeft?:
    ((root: QueuedRootExecution, reason: WakeRefusalReason) => Promise<void>) | undefined;
  /** Releases the roots queued for a variant after its abort (#1665): the look at the pinned roots. */
  readonly releaseAborted?: PinParts["releaseAborted"];
  /** The tenants' share of the queue (#1616): the claim's fairness and caps, and what is counted when a cap holds rows back. */
  readonly fairness?: QueueFairnessWiring | undefined;
}
