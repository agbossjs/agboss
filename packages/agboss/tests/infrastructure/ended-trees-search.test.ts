/**
 * #1689 (re-review): the random interleaving search of `fixtures/ended-trees-search.ts`, a few seconds of it at every run, on
 * both built-in stores — and once over a store whose collected trees start again at token 1, which it must find.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type { ErasureContractTarget } from "../../src/testing/contracts/erasure-data.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { instanceContextOf } from "../../src/testing/contracts/instance-context.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";
import { newCounts, searched, type Counts } from "./fixtures/ended-trees-search.js";

/** More seeds for a search by hand: `SEARCH_SEEDS=5000 npx vitest run <this file>`. */
const MORE_SEEDS = Number(process.env.SEARCH_SEEDS ?? 0);
/** How long a search takes says how busy the machine is, nothing of the stores: a slow runner needs more than the default. */
const SEARCH_TIMEOUT = MORE_SEEDS > 0 ? 900_000 : 300_000;

/** The rows an in-memory store keeps; `undefined` for a store on a file. */
function databaseOf(leases: ExecutionLeaseRepository): InMemoryDatabase | undefined {
  const database: unknown = Reflect.get(leases, "database");
  return database instanceof InMemoryDatabase ? database : undefined;
}

/** The second instance's lease store: the same rows, a clock of its own. */
async function secondOf(
  target: ErasureContractTarget,
  { clock, world }: Case,
  skew: number,
): Promise<ExecutionLeaseRepository> {
  const own = new VirtualClock(clock.now());
  own.now = () => new Date(clock.now().getTime() + skew);
  own.sleep = clock.sleep.bind(clock);
  const context = instanceContextOf(own, "instance-2");
  const database = databaseOf(world.stores.leases);
  if (database === undefined) return (await target.world(context)).stores.leases;
  return new InMemoryExecutionLeaseRepository(context.storeClock, context.application, database);
}

/** Runs the seeds from 1 on; the failures, each with its seed. */
async function search(
  target: ErasureContractTarget,
  seeds: number,
  forget?: (leases: ExecutionLeaseRepository) => void,
): Promise<{ readonly failures: readonly string[]; readonly counts: Counts }> {
  const counts = newCounts();
  const failures: string[] = [];
  for (let seed = 1; seed <= seeds; seed += 1)
    await inWorld(target, (world) =>
      searched(world, seed, { counts, forget, second: (skew) => secondOf(target, world, skew) }),
    ).catch((error: unknown) => failures.push(String(error)));
  return { failures, counts };
}

describe.each([
  { target: inMemoryProbeTarget(), seeds: 250 },
  { target: sqliteErasureTarget(), seeds: 60 },
])("#1689: ended trees under a random schedule ($target.name)", ({ target, seeds }) => {
  it(
    "no token twice, no write after the end, nothing collected that a store holds, no live tree barred",
    async () => {
      const { failures, counts } = await search(target, MORE_SEEDS || seeds);

      expect(failures).toEqual([]);
      // it did what it is about; a collection called off is too rare in it to ask for (the contract has its own case)
      const { calledOff: _rare, ...usual } = counts;
      for (const [what, count] of Object.entries(usual)) expect(count, what).toBeGreaterThan(0);
    },
    SEARCH_TIMEOUT,
  );
});

it(
  "the search finds a store that forgets the ends of its trees",
  async () => {
    const { failures } = await search(inMemoryProbeTarget(), 60, (leases) =>
      databaseOf(leases)?.treeEnds.clear(),
    );

    expect(failures.join("\n")).toMatch(/token of/u);
  },
  SEARCH_TIMEOUT,
);
