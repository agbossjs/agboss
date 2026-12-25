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
  /** A shadow execution (#1665): the root queue alone has them. */
  readonly isShadow?: true;
}

/** One way a claimed row stops running. */
export interface LeavingRunning<TStore> {
  /** Shown in the case's name: "requeueIfClaimed". */
  readonly how: string;
  readonly leave: (store: TStore, tenant: string, id: string) => Promise<boolean>;
}

/** Puts one claim back, whichever instance asks: `false` once it is not the row's claim any more. */
export type PutBack<TStore> = (store: TStore) => Promise<boolean>;

/** What the cases need of a queue: queue a row, claim with a fairness, end a claim. Every call is the queue's own API. */
export interface FairnessSubject<TStore> {
  save(store: TStore, row: FairRow): Promise<void>;
  /** Claims with `fairness`; the id of the row claimed. */
  claim(store: TStore, fairness?: QueueClaimFairness): Promise<string | undefined>;
  /** Ends the row `store` claimed. */
  end(store: TStore, tenant: string, id: string): Promise<boolean>;
  /** Queues again the row `store` claimed, as a worker that got no lease does. */
  readonly putBack: (store: TStore, tenant: string, id: string) => Promise<boolean>;
  /** The same for callers who all read the claim before any of them put it back. */
  readonly putBackOf: (store: TStore, tenant: string, id: string) => Promise<PutBack<TStore>>;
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

const WEIGHTED: QueueClaimFairness = { strategy: QueueBalancingStrategy.TenantWeighted };

/**
 * A claim whose give-back shows how often it was made. Under equal charges none does: a tenant is at most one turn ahead of `V`, so one
 * give-back brings it there and a second changes nothing. Here A's claim put back was cheap (weight 4) and its next one dear (weight 1).
 */
export const GIVE_BACK = {
  /** A claims `A-1` and `A-2` while B is passed over; `A-1` is to be put back. */
  claimed: async <TStore>(queue: Queue<TStore>, store: TStore): Promise<string> => {
    await queue.fill(store, rowsOf("A", 1, 0, 4), rowsOf("A", 1, 1, 1, 2), rowsOf("B", 4, 10, 4));
    return queue.claims(store, 2, { ...WEIGHTED, excludeTenantIds: ["B"] });
  },
  /** The claims after it. */
  next: <TStore>(queue: Queue<TStore>, store: TStore): Promise<string> =>
    queue.claims(store, 4, WEIGHTED),
  /** What they are when it was given back once: never, and `A-1` comes after `B-4`; twice, and it comes before `B-3`. */
  once: "B-1 B-2 B-3 A-1",
} as const;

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
