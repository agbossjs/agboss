import type { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionLease } from "../infrastructure/execution-lease.repository.js";
import { treeKeyOf } from "../infrastructure/in-memory-database.js";
import { remoteChildSignals } from "../flow/runtime/remote/remote-child-signals.js";
import { seconds } from "../units/index.js";
import type { LeaseTaking } from "./execution-leases.js";
import { outsideLease } from "./lease-scope.js";

/** The durable queue whose row a lease's run was claimed from: the root queue for a root, the child queue for a remote child. */
export type WaitingRows = Pick<ChildExecutionQueueRepository, "markWaitingForChildren">;

/** How soon a write the store did not take is tried again. */
const RETRY_EVERY = seconds(1);

/**
 * The mark on a run's queue row that says it only waits for its remote children (#1616): such a row leaves its tenant's place in
 * `maxConcurrentPerTenant` to its child, so a cap of 1 never deadlocks a tree. Written when the run's lease is yielded and taken
 * back, one write after another, the latest state last, each with the token of the lease it was made under: the queue refuses one that
 * comes late (`markWaitingForChildren`). The run waits under the token it yields and goes on under the next, which its reclaim gives, so
 * `true` and then `false` are never written under one token but at the holder's end, just before its release. A write the store did not take is tried again, or a child would wait for a
 * place its own parent holds. It never delays the run and never fails it. A run nobody queued has no row: the write finds none.
 */
export class WaitingMark {
  readonly #key: string;
  readonly #closed = new AbortController();
  #wanted = false;
  /** The token of the lease the wanted state is of. */
  #token: number;
  /** What the row says; `undefined` when that is not known: a write failed, or a dead holder left it. */
  #written: boolean | undefined = false;
  #isWriting = false;
  #writes: Promise<void> = Promise.resolve();

  private readonly rows: WaitingRows | undefined;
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
    lost.addEventListener("abort", () => void this.close(), { once: true });
    if (lease.takenOverFrom === undefined) return;
    this.#written = undefined;
    this.#write();
  }

  /** The run waits for its remote children under the lease `token`, or goes on under it. */
  set(isWaiting: boolean, token: number): void {
    if (this.#closed.signal.aborted) return;
    this.#token = token;
    this.#wanted = isWaiting;
    remoteChildSignals.parentWaits(this.#key, this, isWaiting);
    this.#write();
  }

  /** The holder stops: nothing is tried again. With `isOurs` (the lease is still this holder's) a row left as waiting is set back, once. */
  async close(isOurs = false): Promise<void> {
    this.#closed.abort();
    remoteChildSignals.parentWaits(this.#key, this, false);
    await this.#writes;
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
      else if (isWaiting) remoteChildSignals.placeFreed();
    }
    this.#isWriting = false;
  }

  /** One write, never a hand-over of the lease when it is not answered (#928); whether the store took it. */
  async #put(isWaiting: boolean): Promise<boolean> {
    const { tenantId, rootExecutionId } = this.lease;
    try {
      await outsideLease(async () =>
        this.rows?.markWaitingForChildren?.(tenantId, rootExecutionId, isWaiting, this.#token),
      );
      this.#written = isWaiting;
      return true;
    } catch {
      this.#written = undefined;
      return false;
    }
  }
}
