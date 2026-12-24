import type { QueueFairness } from "../../application/queue-fairness.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { countsRowsAtWork, type QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";

/** Which queue a claim is of, and whose cap skipped it: the labels of `agboss.instance.queue.quota_skips` (never a tenant). */
export interface QuotaSkip {
  readonly queue: "root" | "child";
  readonly scope: "cluster" | "instance";
}

/** What a look reads of either durable queue: whether rows wait, and whether one of them may run now. */
export interface CappedQueue extends Pick<RootExecutionQueueRepository, "hasQueuedUnderCap"> {
  countByStatus(): Promise<{ readonly queued: number }>;
}

/** A claimed row: its tenant and its execution. */
interface ClaimedRow {
  readonly tenantId: string;
  readonly executionId: string;
}

/**
 * What one instance's claimers share of the tenants' share of the durable queues (#1616): `@Application({ queueFairness })`
 * under the profiles, and which claims of each tenant run on this instance now — the roots' workers and the children's enter and
 * leave it together, so `maxConcurrentPerTenantOnInstance` counts both. A run that only waits for its remote children is not
 * counted (as in the cluster's cap): its child takes the place it leaves, at any cap.
 */
export class QueueFairnessWiring {
  /** The claims at work here: the tenant of each, by its tree's key. */
  readonly #running = new Map<string, string>();
  /** The tenant whose claim of each queue was just put back: passed over once, so its row does not take every turn (#923). */
  readonly #passedOver = new Map<QuotaSkip["queue"], string>();

  constructor(
    private readonly settings: QueueFairness,
    private readonly onSkip?: ((skip: QuotaSkip) => void) | undefined,
    /** Whether the leases are in another database than the queues (`leasesElsewhere`). */
    private readonly areLeasesElsewhere = false,
  ) {}

  /** Whether the claims count the rows at work, so that a run which only waits for its children marks its row. */
  get isWaitMarked(): boolean {
    return countsRowsAtWork(this.settings.balancing, this.settings.maxConcurrentPerTenant);
  }

  /** A claim began on this instance. */
  entered({ tenantId, executionId }: ClaimedRow): void {
    this.#running.set(treeKeyOf(tenantId, executionId), tenantId);
  }

  /** A claim ended on this instance: with a cap, the place it leaves may be another row's, a root's or a child's. */
  left({ tenantId, executionId }: ClaimedRow): void {
    this.#running.delete(treeKeyOf(tenantId, executionId));
    this.placeFreed();
  }

  /** The process of an isolated child is gone: with a cap, the place its claim had may be another row's. */
  placeFreed(): void {
    if (this.hasCaps) remoteChildSignals.placeFreed();
  }

  /** A claim of `tenantId` was put back (its lease is another worker's, or this instance cannot run it): the store took its charge back. */
  putBack(queue: QuotaSkip["queue"], tenantId: string): void {
    if (this.settings.balancing !== QueueBalancingStrategy.Fifo)
      this.#passedOver.set(queue, tenantId);
  }

  /** Whether a cap is set: only then can an empty claim while rows wait be a skip. */
  get hasCaps(): boolean {
    return (
      this.settings.maxConcurrentPerTenant !== undefined ||
      this.settings.maxConcurrentPerTenantOnInstance !== undefined
    );
  }

  /** `look` at every place freed in this process, while a cap is set; the function ends it. */
  whenPlaceFreed(look: () => void): () => void {
    return this.hasCaps ? remoteChildSignals.onPlaceFreed(look) : () => undefined;
  }

  /** What a claim is asked to keep to; `undefined` when that is the order of 0.1.3 (fifo, no cap). */
  claim(): QueueClaimFairness | undefined {
    const { balancing, maxConcurrentPerTenant } = this.settings;
    const excluded = this.#atInstanceCap();
    if (
      balancing === QueueBalancingStrategy.Fifo &&
      maxConcurrentPerTenant === undefined &&
      excluded.length === 0
    )
      return undefined;
    return {
      strategy: balancing,
      ...(maxConcurrentPerTenant === undefined ? {} : { maxConcurrentPerTenant }),
      ...(excluded.length === 0 ? {} : { excludeTenantIds: excluded }),
      ...(this.areLeasesElsewhere && this.isWaitMarked ? { areLeasesElsewhere: true } : {}),
    };
  }

  /**
   * One claim of `queue`: `claimWith` asks the store. After a claim was put back its tenant is passed over once — the charge went
   * back with it, so it would be the first again at every look — unless no other tenant's row can be claimed.
   */
  async claimed<T>(
    queue: QuotaSkip["queue"],
    claimWith: (fairness: QueueClaimFairness | undefined) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const passedOver = this.#passedOver.get(queue);
    this.#passedOver.delete(queue);
    const fairness = this.claim();
    if (passedOver !== undefined && fairness !== undefined) {
      const excludeTenantIds = [...(fairness.excludeTenantIds ?? []), passedOver];
      const other = await claimWith({ ...fairness, excludeTenantIds });
      if (other !== undefined) return other;
    }
    return claimWith(fairness);
  }

  /**
   * A claim found nothing while a slot is free: counted when rows wait and a cap holds every one of them — by the cluster's when
   * that alone does, else by the instance's. A row this build may not start, or cannot read, is no skip. One or two reads per empty
   * look, none without a cap; a store that cannot be read counts as none.
   */
  async skippedWhileWaiting(name: QuotaSkip["queue"], queue: CappedQueue): Promise<void> {
    if (!this.hasCaps) return;
    const scope = await this.#capHolding(queue).catch((): undefined => undefined);
    if (scope !== undefined) this.onSkip?.({ queue: name, scope });
  }

  async #capHolding(queue: CappedQueue): Promise<QuotaSkip["scope"] | undefined> {
    const asked = this.claim();
    if (asked === undefined || (await queue.countByStatus()).queued === 0) return undefined;
    const { excludeTenantIds, ...cluster } = asked;
    if (
      cluster.maxConcurrentPerTenant !== undefined &&
      (await queue.hasQueuedUnderCap?.(cluster)) === false
    )
      return "cluster";
    return excludeTenantIds !== undefined && (await queue.hasQueuedUnderCap?.(asked)) === false
      ? "instance"
      : undefined;
  }

  /** The tenants with as many claims at work here as the instance's cap allows. */
  #atInstanceCap(): string[] {
    const cap = this.settings.maxConcurrentPerTenantOnInstance;
    if (cap === undefined) return [];
    const atWork = new Map<string, number>();
    for (const [key, tenantId] of this.#running)
      if (!remoteChildSignals.isParentWaiting(key))
        atWork.set(tenantId, (atWork.get(tenantId) ?? 0) + 1);
    return [...atWork].filter(([, count]) => count >= cap).map(([tenantId]) => tenantId);
  }
}

/**
 * Whether a child waits that a worker may claim now (#1614, #1616): it goes before any root. With a cap the store says so — the
 * children a cap holds hold no root of another tenant back. A store that cannot be read counts as none.
 */
export async function childrenWait(
  childQueue: CappedQueue,
  fairness: QueueFairnessWiring | undefined,
): Promise<boolean> {
  const asked = fairness?.hasCaps === true ? fairness.claim() : undefined;
  try {
    if (asked !== undefined && childQueue.hasQueuedUnderCap !== undefined)
      return await childQueue.hasQueuedUnderCap(asked);
    return (await childQueue.countByStatus()).queued > 0;
  } catch {
    return false;
  }
}
