import { waitOf, type Clock } from "../../infrastructure/clock.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { seconds } from "../../units/index.js";
import type { HeldLeases } from "../execution-leases.js";

/** The pause after the first try of a root no store answered for; each further try doubles it. */
const FIRST_PAUSE = seconds(1);
/** The longest pause: with the try itself it stays about the lease, after which another instance's sweep puts the row back. */
const MAX_PAUSE = seconds(16);
/**
 * How many roots are held back at once before the claims themselves pause: a store that answers for none of them. The
 * roots that run at that moment may still be added to it.
 */
const MAX_HELD = 100;

export interface HoldBackParts {
  readonly queue: Pick<RootExecutionQueueRepository, "requeueIfClaimed">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  /** Counts what is held back (`agboss.instance.roots.held_back`); absent: no metrics. */
  readonly heldRoots?: Pick<HeldLeases, "hold"> | undefined;
}

/**
 * The roots a store did not answer for before they began (#1609). A row put back at once is the longest-waiting one, so the
 * next claim takes it again, and the roots behind it wait: instead the claim is kept, without a slot, for a pause that grows
 * with each try, and the row goes back to the queue after it. A root is tried for as long as it is queued, never dropped or
 * failed for this: its record says `queued`, each try is a warning, and a gauge counts the roots held back here. A cancel
 * meanwhile is written on the tree and read at the next try; a crash leaves a claimed row, which another instance's sweep puts
 * back after the lease.
 */
export class RootHoldBack {
  readonly #tries = new Map<string, number>();
  readonly #held = new Map<string, Promise<void>>();

  constructor(
    private readonly parts: HoldBackParts,
    private readonly stopped: AbortSignal,
    private readonly released: () => void,
  ) {}

  /** The tree keys of the roots held back now, and `keys`: what a look at the claimed rows leaves alone. */
  and(keys: Iterable<string>): ReadonlySet<string> {
    return new Set([...keys, ...this.#held.keys()]);
  }

  /** Whether so many are held back that no more should be claimed. */
  get isFull(): boolean {
    return this.#held.size >= MAX_HELD;
  }

  /** The root got past its start here: the next failure starts at the first pause again. */
  forget(key: string): void {
    this.#tries.delete(key);
  }

  /** Keeps the claim for the pause of this try, then puts the row back. */
  hold(row: QueuedRootExecution): void {
    const { tenantId, executionId } = row;
    const key = treeKeyOf(tenantId, executionId);
    const tries = (this.#tries.get(key) ?? 0) + 1;
    this.#tries.set(key, tries);
    const pause = waitOf(Math.min(MAX_PAUSE, FIRST_PAUSE * 2 ** (tries - 1)));
    this.parts.log.warn(
      "root-queue.unstarted",
      `a store did not answer before root ${executionId} began (try ${String(tries)}): it is tried again in ${String(pause / 1000)} s`,
      { executionId, tenantId, attributes: { tries, pauseMs: pause } },
    );
    const over = new AbortController();
    this.parts.heldRoots?.hold(over.signal);
    const held = this.#requeuedAfter(row, pause).finally(() => {
      over.abort();
      this.#held.delete(key);
      this.released();
    });
    this.#held.set(key, held);
  }

  /** Every row put back: the worker stopped, and the pauses with it. */
  async settled(): Promise<void> {
    await Promise.all(this.#held.values());
  }

  async #requeuedAfter(row: QueuedRootExecution, pause: number): Promise<void> {
    const { tenantId, executionId, claimedAt } = row;
    try {
      await this.parts.clock.sleep(waitOf(pause), this.stopped);
      if (claimedAt !== undefined)
        await this.parts.queue.requeueIfClaimed(tenantId, executionId, claimedAt);
    } catch (error) {
      // the row stays claimed: a sweep puts it back after the lease
      this.parts.log.warn(
        "root-queue.run-failed",
        `root ${executionId} could not be put back: ${String(error)}`,
        { executionId, tenantId },
      );
    }
  }
}
