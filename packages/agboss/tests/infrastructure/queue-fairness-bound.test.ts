/**
 * #1616 (second review, F1): whatever arrives, a waiting tenant is served. A permanent search over seeded histories with newcomers: while
 * a tenant of weight `w` waits, the sum of `w / W` over the claims stays within `N + 1` and two claims' shares — `W` the weights of the
 * tenants that wait at each claim, which change all the time, `N` the tenants whose rows were older when it began to wait.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { inMemoryStore, sqliteStore, type QueuePair } from "./fixtures/queue-pairs.js";

const T0 = Date.parse("2026-01-05T08:00:00Z");
const WEIGHTS = [1, 1, 2, 7, 30, 1000];
const CLAIMS = 150;
/** What rounding `V`'s steps to whole numbers can add. */
const ROUNDING = 0.01;

/** Whole numbers below a bound, the same for the same seed (mulberry32). */
function drawsOf(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

/** A tenant that waits: its rows' places in the order, and what it was due since it began to wait. */
interface Waiting {
  readonly weight: number;
  readonly places: number[];
  /** Since its last turn, or since it came: the tenants ahead of it then, and the sum of its shares. */
  since: { readonly older: number; due: number; most: number } | undefined;
}

/** The history of one seed on one store: what the most overdue tenant was due beyond its bound (0 or less: none was). */
class Search {
  readonly #draw: (below: number) => number;
  readonly #waiting = new Map<string, Waiting>();
  readonly #weights = new Map<string, number>();
  #place = 0;
  worst = -Infinity;

  constructor(
    seed: number,
    private readonly pair: QueuePair,
    private readonly strategy: QueueBalancingStrategy,
  ) {
    this.#draw = drawsOf(seed);
  }

  async run(): Promise<number> {
    const [regulars, newcomers] = [1 + this.#draw(8), this.#draw(4)];
    for (let tenant = 0; tenant < regulars; tenant += 1)
      await this.#arrive(`t-${String(tenant)}`, 1 + this.#draw(30));
    for (let claim = 0; claim < CLAIMS; claim += 1) {
      // none, one or two never seen before, and now and then more of one that is known
      const come = newcomers === 3 ? this.#draw(3) : Math.min(newcomers, 1);
      for (let one = 0; one < come; one += 1)
        await this.#arrive(`new-${String(claim)}-${String(one)}`, 1 + this.#draw(2));
      if (this.#draw(3) === 0) await this.#arrive(`t-${String(this.#draw(regulars))}`, 1);
      await this.#claim();
    }
    return this.worst;
  }

  async #arrive(tenantId: string, count: number): Promise<void> {
    const tenantWeight = this.#weights.get(tenantId) ?? WEIGHTS[this.#draw(WEIGHTS.length)] ?? 1;
    this.#weights.set(tenantId, tenantWeight);
    const known = this.#waiting.get(tenantId) ?? {
      weight: this.strategy === QueueBalancingStrategy.TenantWeighted ? tenantWeight : 1,
      places: [],
      since: undefined,
    };
    this.#waiting.set(tenantId, known);
    for (let row = 0; row < count; row += 1) {
      const place = (this.#place += 1);
      const id = `e-${String(place).padStart(5, "0")}`;
      known.places.push(place);
      await this.pair.roots.enqueue(
        queuedRoot(id, { tenantId, threadId: id, tenantWeight, queuedAt: new Date(T0 + place) }),
      );
    }
  }

  async #claim(): Promise<void> {
    const waiting = [...this.#waiting.values()].filter(({ places }) => places.length > 0);
    const all = waiting.reduce((sum, { weight }) => sum + weight, 0);
    for (const one of waiting) {
      const [first = 0] = one.places;
      one.since ??= {
        older: waiting.filter(({ places: [other = 0] }) => other < first).length,
        due: 0,
        most: 0,
      };
      const share = one.weight / all;
      one.since.due += share;
      one.since.most = Math.max(one.since.most, share);
    }
    const row = await this.pair.roots.claimNextQueued(undefined, undefined, {
      strategy: this.strategy,
    });
    if (row === undefined) {
      expect(waiting).toEqual([]);
      return;
    }
    const served = this.#waiting.get(row.tenantId);
    if (served?.since === undefined) throw new Error(`${row.tenantId} does not wait`);
    const { older, due, most } = served.since;
    this.worst = Math.max(this.worst, due - (older + 1) - 2 * most);
    served.places.shift();
    served.since = undefined;
    await this.pair.roots.completeByTenantIdAndExecutionId(
      row.tenantId,
      row.executionId,
      ExecutionRecordStatus.Answered,
    );
  }
}

describe.each([
  ["in-memory", inMemoryStore, 60],
  ["SQLite", sqliteStore, 12],
] as const)("#1616 F1: a waiting tenant's bound beside newcomers, on %s", (_name, open, seeds) => {
  it.each([QueueBalancingStrategy.TenantRoundRobin, QueueBalancingStrategy.TenantWeighted])(
    "%s",
    async (strategy) => {
      for (let seed = 1; seed <= seeds; seed += 1)
        expect(
          await new Search(seed, open()(), strategy).run(),
          `seed ${String(seed)}`,
        ).toBeLessThanOrEqual(ROUNDING);
    },
  );
});
