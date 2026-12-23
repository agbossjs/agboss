import type { QueueFairness } from "../../application/queue-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";

/** Which queue a claim is of, and whose cap skipped it: the labels of `agboss.instance.queue.quota_skips` (never a tenant). */
export interface QuotaSkip {
  readonly queue: "root" | "child";
  readonly scope: "cluster" | "instance";
}

/**
 * What one instance's claimers share of the tenants' share of the durable queues (#1616): `@Application({ queueFairness })`
 * under the profiles, and how many claims of each tenant run on this instance now — the roots' workers and the children's
 * enter and leave it together, so `maxConcurrentPerTenantOnInstance` counts both.
 */
export class QueueFairnessWiring {
  readonly #running = new Map<string, number>();

  constructor(
    private readonly settings: QueueFairness,
    private readonly onSkip?: ((skip: QuotaSkip) => void) | undefined,
  ) {}

  /** A claim of `tenantId` began on this instance. */
  entered(tenantId: string): void {
    this.#running.set(tenantId, (this.#running.get(tenantId) ?? 0) + 1);
  }

  /** A claim of `tenantId` ended on this instance. */
  left(tenantId: string): void {
    const left = (this.#running.get(tenantId) ?? 0) - 1;
    if (left > 0) this.#running.set(tenantId, left);
    else this.#running.delete(tenantId);
  }

  /** Whether a cap is set: only then does an empty claim while rows wait tell a skip. */
  get hasCaps(): boolean {
    return (
      this.settings.maxConcurrentPerTenant !== undefined ||
      this.settings.maxConcurrentPerTenantOnInstance !== undefined
    );
  }

  /**
   * What a claim of `queue` is asked to keep to; `undefined` when that is the order of 0.1.3 (fifo, no cap). The tenants at the
   * instance's cap are excluded from the roots' claims only: a child is never held by a cap (it has a root waiting for it).
   */
  claim(queue: QuotaSkip["queue"]): QueueClaimFairness | undefined {
    const {
      balancing,
      maxConcurrentPerTenant,
      maxConcurrentPerTenantOnInstance: own,
    } = this.settings;
    const excluded =
      own === undefined || queue === "child"
        ? []
        : [...this.#running].filter(([, count]) => count >= own).map(([tenantId]) => tenantId);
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
    };
  }

  /**
   * A claim found nothing while a slot is free: when a cap is set and rows wait (`waiting` reads their count; a store that cannot
   * be read counts as none), a cap held them back — counted by its scope. One read per empty look, none without a cap.
   */
  async skippedWhileWaiting(
    queue: QuotaSkip["queue"],
    asked: QueueClaimFairness | undefined,
    waiting: () => Promise<number>,
  ): Promise<void> {
    if (!this.hasCaps || (await waiting().catch(() => 0)) === 0) return;
    this.onSkip?.({ queue, scope: asked?.excludeTenantIds === undefined ? "cluster" : "instance" });
  }
}
