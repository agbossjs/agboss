import { expect } from "vitest";
import { eraseDataIn } from "../../app/erase-data.js";
import type { EraseSurface } from "../../app/erase-surface.js";
import type { EraseSelection } from "../../app/erase-types.js";
import { VirtualClock, TEST_START } from "../clock.js";
import { ActorKeyring } from "../../infrastructure/actor-keys.js";
import { isActorKeyBound } from "../../infrastructure/execution-erasure.js";
import {
  CanaryLedger,
  type Canary,
  type ErasureStores,
  type ErasureContractTarget,
  type ErasureWorld,
} from "./erasure-data.js";
import type { Hit } from "./erasure-sweep.js";
import { instanceContextOf } from "./instance-context.js";
import { trackedStore } from "./tracked-store.js";

/** The world of one erasure case (#1472): stores of one backing store, the engine's surface over them, and the plan's ledger. */

/** The actor keys of the contract's applications. */
const KEYRING = new ActorKeyring({ key: "erasure-contract-anonymisation-key" });

/** A world of one case: stores on one backing store, planted, with the engine's surface over them. */
export interface Case {
  readonly world: ErasureWorld;
  readonly ledger: CanaryLedger;
  readonly clock: VirtualClock;
  readonly surface: () => EraseSurface;
}

/** The stores an erasure reaches besides the leases, each of them optional in a target. */
export const ERASED_STORES: readonly (keyof ErasureStores)[] = [
  "records",
  "pausedExecutions",
  "executionTrees",
  "checkpointer",
  "meshRequests",
  "a2aTasks",
  "a2aFiles",
  "a2aDirectMessages",
  "executionHistory",
  "childQueue",
  "rootQueue",
  "reflectionRollups",
  "executionStreams",
  "experiments",
  "schedules",
  "fencedEffects",
  "outboundCalls",
];

/** Each store the world has, its calls tracked on the case's clock (a networked store's round trip, #511). */
const trackedStores = (stores: ErasureStores, clock: VirtualClock): ErasureStores => {
  const tracked: ErasureStores = { leases: trackedStore(stores.leases, clock) };
  for (const name of ERASED_STORES) {
    const store = stores[name];
    if (store !== undefined) Object.assign(tracked, { [name]: trackedStore(store, clock) });
  }
  return tracked;
};

let jobs = 0;

/** The case's clock as the engine waits on it: a wait moves it, so a request that waits for its trees' holders takes no real time. */
const movedByWaits = (clock: VirtualClock): EraseSurface["clock"] => ({
  now: () => clock.now(),
  monotonicNow: () => clock.monotonicNow(),
  sleep: (delay) => clock.advance(delay),
});

/** Runs `body` on a new world of `target`, planted unless `isPlanted` is false, and closes it. */
export async function inWorld(
  target: ErasureContractTarget,
  body: (world: Case) => Promise<void>,
): Promise<void> {
  const clock = new VirtualClock(new Date(TEST_START));
  await target.reset?.();
  const built = await target.world(instanceContextOf(clock, "instance-1"));
  const world: ErasureWorld = { ...built, stores: trackedStores(built.stores, clock) };
  try {
    for (const store of Object.values(world.stores))
      if (isActorKeyBound(store)) store.bindActorKeyring(KEYRING);
    const ledger = new CanaryLedger();
    await body({
      world,
      ledger,
      clock,
      surface: () => ({
        leases: world.stores.leases,
        stores: Object.fromEntries(
          Object.entries(world.stores).filter(([name]) => name !== "leases"),
        ),
        control: undefined,
        clock: movedByWaits(clock),
        newJobId: () => `erasure-contract-job-${String((jobs += 1))}`,
        keyring: KEYRING,
      }),
    });
  } finally {
    await world.close?.();
  }
}

/** The canaries of `ledger` that are not an actor's, by whose they are. */
export const treeCanaries = (ledger: CanaryLedger, subject: (who: string) => boolean): Canary[] =>
  ledger.all().filter((one) => one.subject !== "actor" && subject(one.subject));

/** Where each of `canaries` sits in the rows, as `field @ collection.column` lines (a failure names them). */
export const where = (hits: readonly Hit[]): string[] =>
  hits
    .map((hit) => `${hit.canary.field} of ${hit.canary.subject} @ ${hit.collection}.${hit.column}`)
    .sort();

/**
 * Erases `selection`; the collections the report says its keys cannot select (`notSelected`, said aloud, never silent): a
 * canary may stay only in those. A failed job is a failed case.
 */
export async function erased(world: Case, selection: EraseSelection): Promise<ReadonlySet<string>> {
  const report = await eraseDataIn(world.surface(), selection);
  expect(report.status).toBe("completed");
  return new Set(Object.values(report.stores).flatMap((store) => store.notSelected));
}

/** Fails with every line in the message, so a failing store is named by the field and the column, not counted. */
export const expectNone = (lines: readonly string[], label: string): void => {
  expect(lines, `${label}: ${lines.join(" | ")}`).toStrictEqual([]);
};

/** Fails naming each line `before` had and `after` lost, or gained (a multiset difference of two sorted lists). */
export function expectSame(
  before: readonly string[],
  after: readonly string[],
  label: string,
): void {
  const left = [...after];
  const lost = before.filter((line) => {
    const at = left.indexOf(line);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
  expectNone(
    [...lost.map((line) => `lost ${line}`), ...left.map((line) => `gained ${line}`)],
    label,
  );
}
