import { waitOf, type Clock } from "../../infrastructure/clock.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { seconds } from "../../units/index.js";
import type { HeldLeases } from "../execution-leases.js";

/** The pause after the first try of a root this instance could not start; each further try doubles it. */
const FIRST_PAUSE = seconds(1);
/** The longest pause: with the try itself it stays about the lease, after which another instance's sweep puts the row back. */
const MAX_PAUSE = seconds(16);
/**
 * How many roots are held back at once before the claims themselves pause: a store that answers for none of them. The
 * roots that run at that moment may still be added to it.
 */
const MAX_HELD = 100;
/** How long a refused root that went back is there for the other instances, before a wake-up makes this one look again. */
const LEFT_TO_OTHERS = seconds(1);

export interface HoldBackParts {
  readonly queue: Pick<RootExecutionQueueRepository, "requeueIfClaimed">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  /** Counts what is held back (`agboss.instance.roots.held_back`); absent: no metrics. */
  readonly heldRoots?: Pick<HeldLeases, "hold"> | undefined;
}

/** Why a root is held back. */
export type HeldBecause =
  /** A store did not answer before it began: told at each try. */
  | { readonly kind: "unstarted" }
  /** This instance cannot run it, another may: `text` is told once, `onLeft` is called once the row waits again. */
  | {
      readonly kind: "refused";
      readonly text: string;
      readonly onLeft?: (() => Promise<void>) | undefined;
    };

/**
 * The roots this instance claimed and could not start (#1609): a store did not answer, or they are another
 * instance's to run. A row put back at once is the longest-waiting one, so the next claim takes it again, and the roots
 * behind it wait: instead the claim is kept, without a slot, for a pause that grows with each try, and the row goes back to the
 * queue after it. No root is dropped or failed here: its record says `queued`, and a gauge counts the roots held back here. A cancel
 * meanwhile is written on the tree and read at the next try; a crash leaves a claimed row, which another instance's sweep puts
 * back after the lease.
 */
export class RootHoldBack {
  readonly #tries = new Map<string, number>();
  readonly #held = new Map<string, Promise<void>>();
  /** The roots refused here and told of. */
  readonly #told = new Set<string>();
  /** The time such a root is left to the others in, while it runs. */
  #leaving: Promise<void> | undefined;
  #isWoken = false;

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
    this.#told.delete(key);
  }

  /** Keeps the claim for the pause of this try, then puts the row back. */
  hold(row: QueuedRootExecution, because: HeldBecause): void {
    const key = treeKeyOf(row.tenantId, row.executionId);
    const tries = (this.#tries.get(key) ?? 0) + 1;
    this.#tries.set(key, tries);
    const pause = waitOf(Math.min(MAX_PAUSE, FIRST_PAUSE * 2 ** (tries - 1)));
    this.#tell(row, because, { key, tries, pause });
    const over = new AbortController();
    this.parts.heldRoots?.hold(over.signal);
    const held = this.#requeuedAfter(row, because, pause).finally(() => {
      over.abort();
      const wasFull = this.isFull;
      this.#held.delete(key);
      // a refused root is left to the instance that can run it: a look asked for here would take it again first. This one meets it at a
      // later look, a wake-up's or the sweep's — unless a full hold-back stopped the claims: the roots behind it wait for a look
      if (because.kind === "unstarted" || wasFull) this.released();
    });
    this.#held.set(key, held);
  }

  /**
   * `look`, for a wake-up of the queue: at once, or after the time a root is left to the others in, one for all the wake-ups of it. The
   * row that goes back wakes this instance like the others, and it would be the first to take it. The time is not made longer by
   * further such roots, so a new root waits a second at most.
   */
  woken(look: () => void): void {
    if (this.#leaving === undefined) {
      look();
      return;
    }
    if (this.#isWoken) return;
    this.#isWoken = true;
    void this.#leaving.then(() => {
      this.#isWoken = false;
      look();
    });
  }

  /** Every row put back: the worker stopped, and the pauses with it. */
  async settled(): Promise<void> {
    await Promise.all(this.#held.values());
  }

  #tell(
    { tenantId, executionId }: QueuedRootExecution,
    because: HeldBecause,
    { key, tries, pause }: { readonly key: string; readonly tries: number; readonly pause: number },
  ): void {
    if (because.kind === "unstarted")
      this.parts.log.warn(
        "root-queue.unstarted",
        `a store did not answer before root ${executionId} began (try ${String(tries)}): it is tried again in ${String(pause / 1000)} s`,
        { executionId, tenantId, attributes: { tries, pauseMs: pause } },
      );
    if (because.kind !== "refused" || this.#told.has(key)) return;
    this.#told.add(key);
    this.parts.log.warn("root-queue.refused", because.text, { executionId, tenantId });
  }

  #leave(): void {
    this.#leaving ??= this.parts.clock.sleep(LEFT_TO_OTHERS, this.stopped).finally(() => {
      this.#leaving = undefined;
    });
  }

  async #requeuedAfter(
    row: QueuedRootExecution,
    because: HeldBecause,
    pause: number,
  ): Promise<void> {
    const { tenantId, executionId, claimedAt } = row;
    try {
      await this.parts.clock.sleep(waitOf(pause), this.stopped);
      // before the row is back: a store may wake the watches inside the call
      if (because.kind === "refused") this.#leave();
      if (claimedAt !== undefined)
        await this.parts.queue.requeueIfClaimed(tenantId, executionId, claimedAt);
      if (because.kind === "refused") await because.onLeft?.();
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
