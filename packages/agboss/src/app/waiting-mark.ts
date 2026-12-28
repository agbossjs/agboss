import type { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionLease } from "../infrastructure/execution-lease.repository.js";
import { treeKeyOf } from "../infrastructure/in-memory-database.js";
import { leasesElsewhere } from "../infrastructure/lease-place.js";
import { remoteChildSignals } from "../flow/runtime/remote/remote-child-signals.js";
import { seconds } from "../units/index.js";
import type { LeaseTaking } from "./execution-leases.js";
import { outsideLease } from "./lease-scope.js";

/** The durable queue whose row a lease's run was claimed from: the root queue for a root, the child queue for a remote child. */
export type WaitingRows = Pick<ChildExecutionQueueRepository, "markWaitingForChildren">;

/** The queue a holder marks its run's row in, and whether that queue cannot see the leases (`leasesElsewhere`). */
export interface MarkedRows {
  readonly queue: WaitingRows;
  readonly areLeasesElsewhere: boolean;
}

/** The rows of `name` for the leases to mark; none when the claims do not count what a tenant runs. */
export const markedRowsOf = (
  isWaitMarked: boolean,
  infrastructure: Infrastructure,
  name: "rootQueue" | "childQueue",
): MarkedRows | undefined =>
  isWaitMarked
    ? { queue: infrastructure[name], areLeasesElsewhere: leasesElsewhere(infrastructure) }
    : undefined;

/** How soon a write the store did not take is tried again. */
const RETRY_EVERY = seconds(1);

/**
 * The mark on a run's queue row that says it only waits for its remote children (#1616): such a row leaves its tenant's place in
 * `maxConcurrentPerTenant` to its child, so a cap of 1 never deadlocks a tree. Written when the run's lease is yielded and taken
 * back, one write after another, the latest state last, each with the token of the lease it was made under: the queue refuses one that
 * comes late (`markWaitingForChildren`). The run waits under the token it yields and goes on under the next, which its reclaim gives, so
 * `true` and then `false` are never written under one token but at the holder's end, just before its release. A write the store did not take is tried again, or a child would wait for a
 * place its own parent holds. It never delays the run and never fails it. A run nobody queued has no row: the write finds none.
 *
 * A write the holder gave up on may still land after a newer one. Two of those the token does not refuse: a `false` and then a `true` are
 * written under one token, and a queue that cannot see the leases takes a former holder's `true` until this one has marked. So each renewal
 * of the lease writes the state again (`renewed`), and a wrong mark lasts one renewal at most.
 */
export class WaitingMark {
  readonly #key: string;
  readonly #closed = new AbortController();
  #wanted = false;
  /** The wait began and its place was not told of yet: once per wait, never at a renewal, or a thousand waiting runs wake every claimer all the time. */
  // Stryker disable next-line BooleanLiteral: equivalent: #isPlaceNews is only read when isWaiting is true, after set() overwrites it
  #isPlaceNews = false;
  /** The token of the lease the wanted state is of. */
  #token: number;
  /** What the row says; `undefined` when that is not known: a write failed, or a dead holder left it. */
  #written: boolean | undefined = false;
  /** How many times the row was to be told again: a write begun before the last one does not settle it. */
  #retold = 0;
  #isWriting = false;
  #writes: Promise<void> = Promise.resolve();

  private readonly rows: MarkedRows | undefined;
  private readonly clock: Clock;

  /** The mark of the run `lease` moves, until `lost` aborts: taken over from a dead holder, which may have died waiting, the run is at work again. */
  constructor(
    { waitingRows, clock }: Pick<LeaseTaking, "waitingRows" | "clock">,
    private readonly lease: ExecutionLease,
    lost: AbortSignal,
  ) {
    this.rows = waitingRows;
    this.clock = clock;
    this.#token = lease.token;
    this.#key = treeKeyOf(lease.tenantId, lease.rootExecutionId);
    // Stryker disable next-line ObjectLiteral: AbortSignal aborts at most once
    lost.addEventListener("abort", () => void this.close(), {
      // Stryker disable next-line BooleanLiteral: AbortSignal aborts at most once
      once: true,
    });
    if (lease.takenOverFrom === undefined) return;
    this.#written = undefined;
    this.#write();
  }

  /** The run waits for its remote children under the lease `token`, or goes on under it. */
  set(isWaiting: boolean, token: number): void {
    if (this.#closed.signal.aborted) return;
    this.#token = token;
    this.#wanted = isWaiting;
    this.#isPlaceNews = isWaiting;
    remoteChildSignals.parentWaits(this.#key, this, isWaiting);
    this.#write();
  }

  /**
   * The lease was renewed: a run that waits tells its row again. One at work does so only where the queue cannot see the leases: any other
   * queue refuses the mark of a former holder by itself. Not awaited: a renewal never waits for the queue.
   */
  renewed(): Promise<void> {
    if (this.rows !== undefined && (this.#wanted || this.rows.areLeasesElsewhere)) {
      // Stryker disable next-line AssignmentOperator: equivalent: #retold is only compared by equality across calls, so decrementing distinguishes calls identically
      this.#retold += 1;
      this.#written = undefined;
      this.#write();
    }
    return Promise.resolve();
  }

  /** The holder stops: nothing is tried again. With `isOurs` (the lease is still this holder's) a row left as waiting is set back, once. */
  async close(isOurs = false): Promise<void> {
    this.#closed.abort();
    remoteChildSignals.parentWaits(this.#key, this, false);
    await this.#writes;
    // Stryker disable next-line BooleanLiteral: equivalent: #closed is already aborted before this line, so #settle() never enters its loop
    this.#wanted = false;
    if (isOurs && this.#written !== false) await this.#put(false);
  }

  #write(): void {
    if (this.#isWriting) return;
    this.#isWriting = true;
    this.#writes = this.#settle();
  }

  /** Writes until the row says what is wanted; the flag falls in the same turn as the last check, so no later `set` is missed. */
  async #settle(): Promise<void> {
    while (this.#written !== this.#wanted && !this.#closed.signal.aborted) {
      const isWaiting = this.#wanted;
      if (!(await this.#put(isWaiting)))
        await this.clock.sleep(RETRY_EVERY, this.#closed.signal).catch((): undefined => undefined);
      else if (isWaiting && this.#isPlaceNews) {
        this.#isPlaceNews = false;
        remoteChildSignals.placeFreed();
      }
    }
    this.#isWriting = false;
  }

  /** One write, never a hand-over of the lease when it is not answered (#928); whether the store took it. */
  async #put(isWaiting: boolean): Promise<boolean> {
    const { tenantId, rootExecutionId } = this.lease;
    const retold = this.#retold;
    try {
      await outsideLease(async () =>
        this.rows?.queue.markWaitingForChildren?.(
          tenantId,
          rootExecutionId,
          isWaiting,
          this.#token,
        ),
      );
      this.#written = retold === this.#retold ? isWaiting : undefined;
      return true;
    } catch {
      this.#written = undefined;
      return false;
    }
  }
}
