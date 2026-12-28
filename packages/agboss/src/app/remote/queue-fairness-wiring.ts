import type { QueueFairness } from "../../application/queue-fairness.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { Infrastructure } from "../../infrastructure/contracts.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { leasesElsewhere } from "../../infrastructure/lease-place.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import {
  countsRowsAtWork,
  isLiveRow,
  type QueueClaimFairness,
} from "../../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import {
  assertCrossBackendFairness,
  holdingScopeOf,
  splitClaimFor,
  splitFairnessPartsOf,
} from "./cross-backend-fairness.js";
import { LookAgain } from "./look-pacing.js";
import { inNobodysCall } from "./nobodys-call.js";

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
  readonly isShadowDryRun?: boolean | undefined;
}

/** `lookAgainAfter` when the application does not say: a few cheap reads of an instance, and only while rows wait. */
const LOOK_AGAIN_AFTER: Milliseconds = seconds(5);

/** What the wiring tells and asks besides the settings. */
export interface FairnessParts {
  readonly onSkip?: ((skip: QuotaSkip) => void) | undefined;
  /** Whether the leases are in another database than the queues (`leasesElsewhere`). */
  readonly areLeasesElsewhere?: boolean;
  /** What `lookAgainAfter` is waited on; absent: no second look (a fork, which claims its one child). */
  readonly clock?: Clock;
  /** Present only when root and child queues declare different backends (#1616). */
  readonly rootQueue?: Pick<RootExecutionQueueRepository, "activeCountsByTenant"> | undefined;
  readonly childQueue?: Pick<ChildExecutionQueueRepository, "activeCountsByTenant"> | undefined;
  readonly rootLeasesElsewhere?: boolean | undefined;
  readonly childLeasesElsewhere?: boolean | undefined;
}

/**
 * What one instance's claimers share of the tenants' share of the durable queues (#1616): `@Application({ queueFairness })`
 * under the profiles, and which claims of each tenant run on this instance now — the roots' workers and the children's enter and
 * leave it together, so `maxConcurrentPerTenantOnInstance` counts both. A run that only waits for its remote children is not
 * counted (as in the cluster's cap): its child takes the place it leaves, at any cap. Nor is a shadow's claim (#1665).
 */
export class QueueFairnessWiring {
  /** The claims at work here: the tenant of each, by its tree's key. */
  readonly #running = new Map<string, string>();
  /** The tenant whose claim of each queue was just put back: passed over once, so its row does not take every turn (#923). */
  readonly #passedOver = new Map<QuotaSkip["queue"], string>();
  /** The next look while rows wait under the cluster's cap: a place another process freed is told to nobody here. */
  readonly #again: LookAgain | undefined;

  constructor(
    private readonly settings: QueueFairness,
    private readonly parts: FairnessParts = {},
  ) {
    const { clock } = parts;
    // only the cluster's cap: a place under the instance's is freed in this process, which hears of it
    if (clock !== undefined && settings.maxConcurrentPerTenant !== undefined)
      this.#again = new LookAgain(clock, settings.lookAgainAfter ?? LOOK_AGAIN_AFTER);
  }

  /** Whether the claims count the rows at work, so that a run which only waits for its children marks its row. */
  get isWaitMarked(): boolean {
    return countsRowsAtWork(this.settings.balancing, this.settings.maxConcurrentPerTenant);
  }

  /** A claim began on this instance. */
  entered(row: ClaimedRow): void {
    if (isLiveRow(row)) this.#running.set(treeKeyOf(row.tenantId, row.executionId), row.tenantId);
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

  /** The claim of `row` was put back (its lease is another worker's, or this instance cannot run it): the store took its charge back. */
  putBack(queue: QuotaSkip["queue"], row: ClaimedRow): void {
    if (this.settings.balancing !== QueueBalancingStrategy.Fifo && isLiveRow(row))
      this.#passedOver.set(queue, row.tenantId);
  }

  /** Whether a cap is set: only then can an empty claim while rows wait be a skip. */
  get hasCaps(): boolean {
    return (
      this.settings.maxConcurrentPerTenant !== undefined ||
      this.settings.maxConcurrentPerTenantOnInstance !== undefined
    );
  }

  /** `look` at every place freed in this process, and again while a cap holds rows back, once a cap is set; the function ends both. The look is made in nobody's call (#1865): the place is often another tenant's. */
  whenPlaceFreed(look: () => void): () => void {
    if (!this.hasCaps) return () => undefined;
    const looked = inNobodysCall(look);
    const offFreed = remoteChildSignals.onPlaceFreed(looked);
    const offAgain = this.#again?.add(looked);
    return () => {
      offFreed();
      offAgain?.();
    };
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
      ...(this.parts.areLeasesElsewhere === true && this.isWaitMarked
        ? { areLeasesElsewhere: true }
        : {}),
    };
  }

  get isSplitCounted(): boolean {
    return (
      this.isWaitMarked && this.parts.rootQueue !== undefined && this.parts.childQueue !== undefined
    );
  }
  async claimFor(queue: QuotaSkip["queue"]): Promise<QueueClaimFairness | undefined> {
    const base = this.claim();
    if (base === undefined || !this.isSplitCounted) return base;
    return splitClaimFor(queue, base, this.parts);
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
    const fairness = this.isSplitCounted ? await this.claimFor(queue) : this.claim();
    if (
      passedOver !== undefined &&
      // Stryker disable next-line ConditionalExpression: passedOver is only recorded when fairness is active
      fairness !== undefined
    ) {
      const excludeTenantIds = [...(fairness.excludeTenantIds ?? []), passedOver];
      const other = await claimWith({ ...fairness, excludeTenantIds });
      if (other !== undefined) return other;
    }
    return claimWith(fairness);
  }

  /**
   * A claim found nothing while a slot is free: counted when rows wait and a cap holds every one of them — by the cluster's when
   * that alone does, else by the instance's. A row this build may not start, or cannot read, is no skip. One or two reads per empty
   * look, none without a cap; a store that cannot be read counts as none. While rows wait under the cluster's cap the instance looks
   * again after `lookAgainAfter`. Whether it was a skip.
   */
  async skippedWhileWaiting(name: QuotaSkip["queue"], queue: CappedQueue): Promise<boolean> {
    if (!this.hasCaps) return false;
    const scope = await this.#capHolding(name, queue).catch((): undefined => undefined);
    if (scope !== undefined) this.parts.onSkip?.({ queue: name, scope });
    return scope !== undefined;
  }

  /** After a look that may have left rows waiting under the cluster's cap: one more look after `lookAgainAfter`. A failed read waits for the sweep. */
  async lookAgainWhileWaiting(queue: CappedQueue): Promise<void> {
    if (this.#again === undefined) return;
    // Stryker disable next-line ObjectLiteral: equivalent: undefined > 0 is false, matching 0 > 0
    const { queued } = await queue.countByStatus().catch(() => ({ queued: 0 }));
    if (queued > 0) this.#again.soon();
  }

  async #capHolding(
    name: QuotaSkip["queue"],
    queue: CappedQueue,
  ): Promise<QuotaSkip["scope"] | undefined> {
    if (this.claim() === undefined || (await queue.countByStatus()).queued === 0) return undefined;
    const asked = await this.askedFor(name);
    if (asked === undefined) return undefined;
    this.#again?.soon();
    return holdingScopeOf(queue, asked);
  }

  /** The wiring's fairness for `queue`, reading the other backend only when split. */
  askedFor(
    queue: QuotaSkip["queue"],
  ): Promise<QueueClaimFairness | undefined> | QueueClaimFairness | undefined {
    return this.isSplitCounted ? this.claimFor(queue) : this.claim();
  }
  #atInstanceCap(): string[] {
    const cap = this.settings.maxConcurrentPerTenantOnInstance;
    if (cap === undefined) return [];
    const atWork = new Map<string, number>();
    for (const [k, t] of this.#running)
      if (!remoteChildSignals.isParentWaiting(k)) atWork.set(t, (atWork.get(t) ?? 0) + 1);
    return [...atWork].filter(([, c]) => c >= cap).map(([t]) => t);
  }
}

/**
 * Whether a child waits that a worker may claim now (#1614, #1616): it goes before any root. With a cap the store says so.
 */
export async function childrenWait(
  childQueue: CappedQueue,
  fairness: QueueFairnessWiring | undefined,
): Promise<boolean> {
  try {
    if ((await childQueue.countByStatus()).queued === 0) return false;
    if (fairness?.hasCaps === true && childQueue.hasQueuedUnderCap !== undefined) {
      const asked = await fairness.askedFor("child");
      if (asked !== undefined) return await childQueue.hasQueuedUnderCap(asked);
    }
    return true;
  } catch {
    return false;
  }
}

/** The wiring of an instance on its stores and its clock. */
export function fairnessWiringOf(
  settings: QueueFairness,
  infrastructure: Pick<Infrastructure, "executionLeases" | "rootQueue" | "childQueue" | "clock">,
  onSkip?: (skip: QuotaSkip) => void,
): QueueFairnessWiring {
  assertCrossBackendFairness(settings, infrastructure);
  return new QueueFairnessWiring(settings, {
    onSkip,
    areLeasesElsewhere: leasesElsewhere(infrastructure),
    clock: infrastructure.clock,
    ...splitFairnessPartsOf(infrastructure),
  });
}
