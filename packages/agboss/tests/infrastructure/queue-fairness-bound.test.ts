/**
 * #1616 (second review, F1): whatever arrives, a waiting tenant is served. A permanent search over seeded histories with newcomers: while
 * a tenant of weight `w` waits, the sum of `w / W` over the claims stays within `N + 1` and two claims' shares — `W` the weights of the
 * tenants that wait at each claim, which change all the time, `N` the tenants whose rows were older when it began to wait. The bound is
 * a level's own: it holds at the root queue and at each depth of the child queue whatever is claimed at the others in between (r3, R1).
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { inMemoryStore, sqliteStore, type QueuePair } from "./fixtures/queue-pairs.js";

const T0 = Date.parse("2026-01-05T08:00:00Z");
const WEIGHTS = [1, 1, 2, 7, 30, 1000];
const CLAIMS = 150;
/** The levels: 1 the root queue, 2 and 3 the depths of the child queue. */
const ROOTS = 1;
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

/** A tenant that waits at a level: its rows' places in the order, and what it was due since it began to wait. */
interface Waiting {
  readonly weight: number;
  readonly places: number[];
  /** Since its last turn, or since it came: the tenants ahead of it then, and the sum of its shares. */
  since: { readonly older: number; due: number; most: number } | undefined;
}

/** What waits at one level, and what its most overdue tenant was due beyond its bound (0 or less: none was). */
class Level {
  readonly #tenants = new Map<string, Waiting>();
  worst = -Infinity;

  get waiting(): Waiting[] {
    return [...this.#tenants.values()].filter(({ places }) => places.length > 0);
  }

  arrived(tenantId: string, place: number, weight: number): void {
    const known = this.#tenants.get(tenantId) ?? { weight, places: [], since: undefined };
    this.#tenants.set(tenantId, known);
    known.places.push(place);
  }

  /** One claim of this level is about to be made: each tenant that waits is due its share of it. */
  due(): void {
    const waiting = this.waiting;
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
  }

  served(tenantId: string): void {
    const served = this.#tenants.get(tenantId);
    if (served?.since === undefined) throw new Error(`${tenantId} does not wait`);
    const { older, due, most } = served.since;
    this.worst = Math.max(this.worst, due - (older + 1) - 2 * most);
    served.places.shift();
    served.since = undefined;
  }
}

/** The history of one seed on one store, over the levels up to `depths`. */
class Search {
  readonly #draw: (below: number) => number;
  readonly #levels = new Map<number, Level>();
  readonly #weights = new Map<string, number>();
  #place = 0;

  constructor(
    seed: number,
    private readonly pair: QueuePair,
    private readonly strategy: QueueBalancingStrategy,
    private readonly depths: number,
  ) {
    this.#draw = drawsOf(seed);
  }

  /** The most a tenant was due beyond its bound, at any level. */
  async run(): Promise<number> {
    const [regulars, newcomers] = [1 + this.#draw(8), this.#draw(4)];
    for (let depth = ROOTS; depth <= this.depths; depth += 1)
      for (let tenant = 0; tenant < regulars; tenant += 1)
        await this.#arrive(depth, `t-${String(tenant)}`, 1 + this.#draw(30));
    for (let claim = 0; claim < CLAIMS * this.depths; claim += 1) {
      const depth = this.#depth();
      // none, one or two never seen before, and now and then more of one that is known
      const come = newcomers === 3 ? this.#draw(3) : Math.min(newcomers, 1);
      for (let one = 0; one < come; one += 1)
        await this.#arrive(depth, `new-${String(claim)}-${String(one)}`, 1 + this.#draw(2));
      if (this.#draw(3) === 0)
        await this.#arrive(this.#depth(), `t-${String(this.#draw(regulars))}`, 1);
      await (this.#depth() === ROOTS ? this.#claimRoot() : this.#claimChild());
    }
    return Math.max(...[...this.#levels.values()].map(({ worst }) => worst));
  }

  #depth(): number {
    return ROOTS + this.#draw(this.depths);
  }

  #level(depth: number): Level {
    const level = this.#levels.get(depth) ?? new Level();
    this.#levels.set(depth, level);
    return level;
  }

  async #arrive(depth: number, tenantId: string, count: number): Promise<void> {
    const tenantWeight = this.#weights.get(tenantId) ?? WEIGHTS[this.#draw(WEIGHTS.length)] ?? 1;
    this.#weights.set(tenantId, tenantWeight);
    const isWeighted = this.strategy === QueueBalancingStrategy.TenantWeighted;
    for (let row = 0; row < count; row += 1) {
      const place = (this.#place += 1);
      const id = `e-${String(place).padStart(5, "0")}`;
      this.#level(depth).arrived(tenantId, place, isWeighted ? tenantWeight : 1);
      const queued = { tenantId, tenantWeight, queuedAt: new Date(T0 + place) };
      if (depth === ROOTS)
        await this.pair.roots.enqueue(queuedRoot(id, { ...queued, threadId: id }));
      else await this.pair.children.saveIfAbsent(queuedChild(id, { ...queued, depth }));
    }
  }

  async #claimRoot(): Promise<void> {
    const level = this.#level(ROOTS);
    level.due();
    const row = await this.pair.roots.claimNextQueued(undefined, undefined, {
      strategy: this.strategy,
    });
    if (row === undefined) {
      expect(level.waiting).toEqual([]);
      return;
    }
    level.served(row.tenantId);
    await this.pair.roots.completeByTenantIdAndExecutionId(
      row.tenantId,
      row.executionId,
      ExecutionRecordStatus.Answered,
    );
  }

  /** The deepest child goes first: a claim is one of the deepest level with a row, and no other level is due anything. */
  async #claimChild(): Promise<void> {
    const deepest = Math.max(
      ROOTS,
      ...[...this.#levels].filter(([, { waiting }]) => waiting.length > 0).map(([depth]) => depth),
    );
    if (deepest > ROOTS) this.#level(deepest).due();
    const row = await this.pair.children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, {
      strategy: this.strategy,
    });
    expect(row?.depth ?? ROOTS).toBe(deepest);
    if (row === undefined) return;
    this.#level(deepest).served(row.tenantId);
    await this.pair.children.completeByTenantIdAndExecutionId(row.tenantId, row.executionId, {
      status: ExecutionRecordStatus.Answered,
    });
  }
}

/** The first seeds of the tests of a store that share its seeds: one test over all of them takes longer than a test may on a slow machine. */
const firstsOf = (seeds: number, perTest: number): number[] =>
  Array.from({ length: seeds / perTest }, (_, part) => 1 + part * perTest);

describe.each([
  ["in-memory", inMemoryStore, 60, 20],
  ["SQLite", sqliteStore, 12, 3],
] as const)(
  "#1616 F1, R1: a waiting tenant's bound beside newcomers, on %s",
  (_name, open, seeds, perTest) => {
    const { TenantRoundRobin, TenantWeighted } = QueueBalancingStrategy;
    const searches = [TenantRoundRobin, TenantWeighted].flatMap((strategy) =>
      [1, 3].flatMap((depths) =>
        firstsOf(seeds, perTest).map((first) => [strategy, depths, first] as const),
      ),
    );
    it.each(searches)("%s over %i level(s), seeds from %i", async (strategy, depths, first) => {
      for (let seed = first; seed < first + perTest; seed += 1) {
        expect(
          await new Search(seed, open()(), strategy, depths).run(),
          `seed ${String(seed)}`,
        ).toBeLessThanOrEqual(ROUNDING);
        // the stores answer without leaving the thread: a worker held for 60 s loses its report to vitest
        await nextTurn();
      }
    });
  },
);
