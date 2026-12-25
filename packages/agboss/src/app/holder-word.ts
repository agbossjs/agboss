import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { isOfSlowWork } from "../infrastructure/fenced-work-time.js";
import type { StoreWithoutVerdict } from "../infrastructure/store-call-timeout.js";
import type { Milliseconds } from "../units/index.js";
import type { LeaseTake, LeaseTaking } from "./execution-leases.js";
import { GivenUpWhy } from "./lease-abandon.js";
import { LoopWatch } from "./loop-watch.js";
import { isUnreached } from "./store-outages.js";

/** What the word of a holder is made of. */
export interface HolderWordParts {
  readonly taking: LeaseTaking;
  /** Aborted when the lease is lost. */
  readonly lost: AbortSignal;
  /** Aborted when the lease is lost or released. */
  readonly working: AbortSignal;
  /** The tree the lease is of. */
  readonly tree: ExecutionTree;
  /** Why it was taken: a child's own lease names its root here. */
  readonly take: LeaseTake | undefined;
  /** Its token now; `undefined` once it was released. */
  readonly token: () => number | undefined;
}

/**
 * The word of a holder that it lives though it loses its lease (#1878), so that the next take does not count a death. It is given only when a
 * store that could not be reached is what ends the lease: a call under the lease without an answer, or renewals without one until the lease
 * ran out. It is never given by a process that stood still itself (`LoopWatch`): there the step is what ended the lease, and it counts.
 */
export class HolderWord {
  readonly #watch: LoopWatch;

  constructor(private readonly parts: HolderWordParts) {
    this.#watch = new LoopWatch(parts.taking.clock, parts.working);
    parts.lost.addEventListener("abort", () => {
      if (this.#watch.isUnansweredAwake) void this.#give(GivenUpWhy.Unreached);
    });
  }

  /** Sends a renewal of the lease, watched from now until the store confirms one; `undefined`: there was none to send. */
  async renewal<T extends { readonly renewed: Milliseconds | false | undefined } | undefined>(
    send: () => Promise<T>,
  ): Promise<T> {
    this.#watch.due();
    const renewal = await send();
    if (renewal !== undefined) this.#watch.answered(renewal.renewed);
    return renewal;
  }

  /** The word for a lease abandoned because of `cause`, once it is written; nothing for a store that was reached and answered no. */
  async forAbandoned(cause: StoreWithoutVerdict): Promise<void> {
    // no excuse: such a takeover counts, and the word tells whoever reads the hold why
    if (isOfSlowWork(cause)) await this.#give(GivenUpWhy.SlowWork);
    else if (isUnreached(cause) && this.#watch.hasRun) await this.#give(GivenUpWhy.Unreached);
  }

  /** The word for a lease left to run out as its instance stops: nobody died. */
  forStopped(): Promise<void> {
    return this.#give(GivenUpWhy.Stopped);
  }

  async #give(why: GivenUpWhy): Promise<void> {
    const token = this.parts.token();
    if (token === undefined) return;
    const { taking, take } = this.parts;
    const { tenantId, rootExecutionId: executionId } = this.parts.tree;
    // with the keys of the root's tree, which end with it
    const tree = { tenantId, rootExecutionId: take?.rootExecutionId ?? executionId };
    await taking.keepGivenUp?.({ tree, executionId, token }, why);
  }
}
