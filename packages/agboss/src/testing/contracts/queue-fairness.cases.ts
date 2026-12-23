import { expect } from "vitest";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { hours } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";

/**
 * #1616: how a claim of a durable queue shares what waits between tenants. The same cases run on the child queue and on the root
 * queue (each gives a `FairnessSubject` over its own rows), in memory and on every store: the order of the three strategies
 * (the virtual time `GREATEST(virtual_time, now) + 1000 / weight` is exact here — weights 1, 2 and 4 divide 1000), the cap on what
 * one tenant has running, the tenants an instance excludes, and the rule that a row the claim does not take charges no one.
 * The clock is the suite's: it moves only by `clock.advance`.
 */

/** A row of the queue under test, as the cases name it: tenant `A`'s third row is `A-3`. */
export interface FairRow {
  readonly tenant: string;
  /** Its place in the queue's own order: a second after the suite's start, times `at`. */
  readonly at: number;
  readonly id: string;
  readonly weight?: number;
}

/** What the cases need of a queue: queue a row, claim with a fairness, end a claim. Every call is the queue's own API. */
export interface FairnessSubject<TStore> {
  /**
   * Whether `maxConcurrentPerTenant` stops this queue's claims: the root queue's does, a child's (depth 2 or more) never does —
   * the root that waits for it holds a place, so the cap would keep the tree from ever finishing (#1616).
   */
  readonly isCapped: boolean;
  save(store: TStore, row: FairRow): Promise<void>;
  /** Claims with `fairness`; the id of the row claimed. */
  claim(store: TStore, fairness?: QueueClaimFairness): Promise<string | undefined>;
  /** Ends the row `store` claimed. */
  end(store: TStore, tenant: string, id: string): Promise<boolean>;
}

const { TenantRoundRobin, TenantWeighted, TenantLeastInFlight, Fifo } = QueueBalancingStrategy;

/** `count` rows of `tenant`, queued a second apart from `from` seconds on: `A-1` … (numbered from `number`). */
const rowsOf = (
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

/** What the cases do with a queue: fill it, and claim from it in a row (the ids claimed, `-` for none). */
class Queue<TStore> {
  constructor(private readonly subject: FairnessSubject<TStore>) {}

  async fill(store: TStore, ...rows: readonly (readonly FairRow[])[]): Promise<void> {
    for (const row of rows.flat()) await this.subject.save(store, row);
  }

  async claims(store: TStore, count: number, fairness?: QueueClaimFairness): Promise<string> {
    const claimed: string[] = [];
    for (let index = 0; index < count; index += 1)
      claimed.push((await this.subject.claim(store, fairness)) ?? "-");
    return claimed.join(" ");
  }
}

const ROUND_ROBIN: QueueClaimFairness = { strategy: TenantRoundRobin };

/** The order of the strategies: who is served in turn, by weight, by what runs, or by arrival. */
function orderCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): a tenant with a backlog and a tenant that came later are served in turn",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 6, 0), rowsOf("B", 2, 10));

        expect(await queue.claims(first, 9, ROUND_ROBIN)).toBe("A-1 B-1 A-2 B-2 A-3 A-4 A-5 A-6 -");
      },
    },
    {
      name: "fair claim (#1616): round-robin charges one claim whatever a row's weight",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 8, 0, 4), rowsOf("B", 3, 20, 1));

        expect(await queue.claims(first, 4, ROUND_ROBIN)).toBe("A-1 B-1 A-2 B-2");
      },
    },
    {
      name: "fair claim (#1616): weighted claims follow the weights, one of each period to the tenant of weight 1",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 8, 0, 4), rowsOf("B", 3, 20, 1));

        expect(await queue.claims(first, 9, { strategy: TenantWeighted })).toBe(
          "A-1 B-1 A-2 A-3 A-4 A-5 B-2 A-6 A-7",
        );
      },
    },
    {
      name: "fair claim (#1616): least-in-flight serves the tenant with the fewest running rows first, then the virtual time",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 4, 0), rowsOf("B", 4, 10));
        // two of A's rows run, claimed in arrival order: that charged no virtual time
        expect(await queue.claims(first, 2)).toBe("A-1 A-2");

        expect(await queue.claims(first, 4, { strategy: TenantLeastInFlight })).toBe(
          "B-1 B-2 A-3 B-3",
        );
      },
    },
    {
      name: "fair claim (#1616): fifo is the order of 0.1.3 and keeps no virtual time",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 3, 0), rowsOf("B", 2, 10));

        expect(await queue.claims(first, 2, { strategy: Fifo })).toBe("A-1 A-2");
        // nothing was charged to A: the two tenants stand level, and the longest waiting goes first
        expect(await subject.claim(first, ROUND_ROBIN)).toBe("A-3");
      },
    },
  ];
}

/** The cap on what a tenant has running, and what a row the cap skips charges. */
function capCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): maxConcurrentPerTenant counts the running rows of the whole cluster, and an ended row frees its place",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 4, 0), rowsOf("B", 1, 10));
        const capped: QueueClaimFairness = {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 2,
        };

        expect(await subject.claim(first, capped)).toBe("A-1");
        expect(await subject.claim(second, capped)).toBe("B-1");
        expect(await subject.claim(second, capped)).toBe("A-2");
        // A has two running, one on each instance: neither takes a third
        expect(await subject.claim(first, capped)).toBeUndefined();
        expect(await subject.claim(second, capped)).toBeUndefined();

        expect(await subject.end(first, "A", "A-1")).toBe(true);
        expect(await subject.claim(second, capped)).toBe("A-3");
        expect(await subject.claim(first, capped)).toBeUndefined();
      },
    },
    {
      name: "fair claim (#1616): a row the cap skips charges no one — its tenant is level again when a place frees",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 4, 0), rowsOf("B", 6, 10));
        const capped: QueueClaimFairness = {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 1,
        };
        expect(await subject.claim(first, capped)).toBe("A-1");

        // A is at its cap: B is claimed in its place, up to its own
        expect(await subject.claim(first, capped)).toBe("B-1");
        expect(await subject.claim(first, capped)).toBeUndefined();
        expect(await subject.end(first, "A", "A-1")).toBe(true);
        expect(await subject.end(first, "B", "B-1")).toBe(true);

        // A's virtual time is one claim old, B's one claim old: A, the longer waiting, goes first, then B
        expect(await queue.claims(first, 2, ROUND_ROBIN)).toBe("A-2 B-2");
      },
    },
  ];
}

/** The tenants an instance excludes. */
function excludeCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): the tenants an instance excludes are not claimed by it, and a claim of nothing else leaves every row queued",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 2, 0), rowsOf("B", 1, 10));

        expect(await subject.claim(first, { strategy: Fifo, excludeTenantIds: ["A"] })).toBe("B-1");
        expect(
          await subject.claim(first, { strategy: TenantRoundRobin, excludeTenantIds: ["A", "B"] }),
        ).toBeUndefined();
        // another instance, with no tenant excluded, still takes A's rows
        expect(await subject.claim(second, ROUND_ROBIN)).toBe("A-1");
        expect(await subject.claim(second)).toBe("A-2");
      },
    },
  ];
}

/** The cases of a tenant that comes back after it was idle. */
function idleCases<TStore>(queue: Queue<TStore>): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): a tenant back after an hour has no credit — it is served in turn with the tenant that never left",
      run: async ({ clock, first }) => {
        await queue.fill(first, rowsOf("A", 8, 0), rowsOf("B", 1, 0.5));
        // B was served once, then nothing for an hour while A went on being served
        expect(await queue.claims(first, 2, ROUND_ROBIN)).toBe("A-1 B-1");
        expect(await queue.claims(first, 3, ROUND_ROBIN)).toBe("A-2 A-3 A-4");
        await clock.advance(hours(1));
        await queue.fill(first, rowsOf("B", 3, 100, undefined, 2));

        expect(await queue.claims(first, 4, ROUND_ROBIN)).toBe("A-5 B-2 A-6 B-3");
      },
    },
  ];
}

/** Every case of the fair claim, over the queue `subject` gives. */
export function queueFairnessCases<TStore>(
  subject: FairnessSubject<TStore>,
): readonly ContractCase<TStore>[] {
  const queue = new Queue(subject);
  return [
    ...orderCases(subject, queue),
    ...(subject.isCapped ? capCases(subject, queue) : []),
    ...excludeCases(subject, queue),
    ...idleCases(queue),
  ];
}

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
