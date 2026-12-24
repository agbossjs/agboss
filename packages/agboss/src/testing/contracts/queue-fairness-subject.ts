import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { ContractTarget } from "./instance-context.js";

/** What the fair claim's cases (#1616) need of a queue, and how they fill one and claim from it. */

/** A row of the queue under test, as the cases name it: tenant `A`'s third row is `A-3`. */
export interface FairRow {
  readonly tenant: string;
  /** Its place in the queue's own order: a second after the suite's start, times `at`. */
  readonly at: number;
  readonly id: string;
  readonly weight?: number;
}

/** One way a claimed row stops running. */
export interface LeavingRunning<TStore> {
  /** Shown in the case's name: "requeueIfClaimed". */
  readonly how: string;
  readonly leave: (store: TStore, tenant: string, id: string) => Promise<boolean>;
}

/** What the cases need of a queue: queue a row, claim with a fairness, end a claim. Every call is the queue's own API. */
export interface FairnessSubject<TStore> {
  save(store: TStore, row: FairRow): Promise<void>;
  /** Claims with `fairness`; the id of the row claimed. */
  claim(store: TStore, fairness?: QueueClaimFairness): Promise<string | undefined>;
  /** Ends the row `store` claimed. */
  end(store: TStore, tenant: string, id: string): Promise<boolean>;
  /** Queues again the row `store` claimed, as a worker that got no lease does. */
  readonly putBack: (store: TStore, tenant: string, id: string) => Promise<boolean>;
  /** Marks a claimed row as waiting for its remote children, or at work again, under the lease token `token`. */
  markWaiting(
    store: TStore,
    row: { readonly tenant: string; readonly id: string; readonly token: number },
    isWaiting: boolean,
  ): Promise<boolean>;
  hasQueuedUnderCap(store: TStore, fairness: QueueClaimFairness): Promise<boolean>;
  /** Every way this queue has for a row to leave `Running`: each gives the tenant its place back. */
  readonly leaving: readonly LeavingRunning<TStore>[];
}

/** The answer of a method a store that claims fairly must have (`static readonly claimsFairly = true`). */
export function neededOf<T>(method: string, answer: Promise<T> | undefined): Promise<T> {
  if (answer === undefined)
    throw new Error(`the queue has no ${method}: a store that claims fairly needs it (#1616)`);
  return answer;
}

/** `count` rows of `tenant`, queued a second apart from `from` seconds on: `A-1` … (numbered from `number`). */
export const rowsOf = (
  tenant: string,
  count: number,
  from: number,
  weight?: number,
  number = 1,
): FairRow[] =>
  Array.from({ length: count }, (_, index) => ({
    tenant,
    id: `${tenant}-${String(number + index)}`,
    at: from + index,
    ...(weight === undefined ? {} : { weight }),
  }));

/** What the cases do with a queue: fill it, claim from it in a row, or all at once. */
export class Queue<TStore> {
  constructor(private readonly subject: FairnessSubject<TStore>) {}

  async fill(store: TStore, ...rows: readonly (readonly FairRow[])[]): Promise<void> {
    for (const row of rows.flat()) await this.subject.save(store, row);
  }

  /** The ids of `count` claims one after another, `-` for none. */
  async claims(store: TStore, count: number, fairness?: QueueClaimFairness): Promise<string> {
    const claimed: string[] = [];
    for (let index = 0; index < count; index += 1)
      claimed.push((await this.subject.claim(store, fairness)) ?? "-");
    return claimed.join(" ");
  }

  /** The ids of `count` claims made at once, the stores in turn, sorted; the ones that found nothing left out. */
  async atOnce(
    stores: readonly TStore[],
    count: number,
    fairness: QueueClaimFairness,
  ): Promise<string[]> {
    const claims = Array.from({ length: Math.ceil(count / stores.length) }, () => stores)
      .flat()
      .slice(0, count);
    const claimed = await Promise.all(claims.map((store) => this.subject.claim(store, fairness)));
    return claimed.filter((id) => id !== undefined).sort();
  }
}

export const ROUND_ROBIN: QueueClaimFairness = {
  strategy: QueueBalancingStrategy.TenantRoundRobin,
};

/** Round-robin with `maxConcurrentPerTenant` at `cap`. */
export const cappedAt = (cap: number): QueueClaimFairness => ({
  ...ROUND_ROBIN,
  maxConcurrentPerTenant: cap,
});

/** The target of a queue's own contract without the capabilities it declares there: the fair claim's cases check none. */
export function withoutCapabilities<TStore>(
  target: ContractTarget<TStore>,
): ContractTarget<TStore> {
  return {
    name: target.name,
    instance: (context) => target.instance(context),
    ...(target.reset === undefined ? {} : { reset: target.reset.bind(target) }),
    ...(target.close === undefined ? {} : { close: target.close.bind(target) }),
  };
}
