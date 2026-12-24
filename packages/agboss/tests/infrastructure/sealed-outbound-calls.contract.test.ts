/**
 * #1763: the application's sealing outbound-call store is a store like any other — the published contract runs on
 * it over the core's in-memory and SQLite stores, with keys and with none.
 */
import { describe, expect, it } from "vitest";
import { SealingOutboundCallsRepository } from "../../src/app/sealed-outbound-calls.js";
import { targetOf } from "../../src/app/store-call-bound.js";
import { InMemoryOutboundCallRepository } from "../../src/index.js";
import { isErasable, type ErasureTarget } from "../../src/infrastructure/execution-erasure.js";
import type { SealKeys } from "../../src/app/sealed-checkpointer.js";
import {
  outboundCallContract,
  type OutboundCallTarget,
} from "../../src/testing/contracts/index.js";
import { inMemoryOutboundCalls, sqliteOutboundCalls } from "./contracts/outbound-call-stores.js";
import { inMemoryTarget, sqliteTarget, type StoreFactory } from "./contracts/store-kinds.js";

const sealing =
  (stores: StoreFactory<OutboundCallTarget>, keys: SealKeys | undefined) =>
  (seam: Parameters<typeof stores>[0]): OutboundCallTarget => {
    const { calls, leases } = stores(seam);
    const sealed = new SealingOutboundCallsRepository(calls, keys);
    // an erasure goes to the store behind the sealing one, found as the application finds it
    const store = targetOf(sealed);
    if (!isErasable(store)) throw new Error("the sealing store hides the eraseData of its store");
    const eraseData = (target: ErasureTarget) => store.eraseData(target);
    return { calls: Object.assign(sealed, { eraseData }), leases };
  };

describe.each([
  { named: "with keys", keys: { key: "contract-key", previousKey: "contract-previous-key" } },
  { named: "with no keys", keys: undefined },
])("#1763: SealingOutboundCallsRepository $named passes outboundCallContract", ({ keys }) => {
  outboundCallContract({
    ...inMemoryTarget(sealing(inMemoryOutboundCalls, keys)),
    name: "sealing store over the in-memory store",
  });

  outboundCallContract({
    ...sqliteTarget(sealing(sqliteOutboundCalls, keys)),
    name: "sealing store over the SQLite store",
  });
});

it("#1763: every method of a store is the sealing store's too: a new one is answered there, sealed or passed on, or named here", () => {
  const methodsOf = (store: { readonly prototype: object }): string[] =>
    Object.getOwnPropertyNames(store.prototype).sort();

  // the in-memory store has the contract's methods and no other, optional ones included
  const methods = methodsOf(InMemoryOutboundCallRepository);
  expect(methods).toContain("saveIfAbsent");
  // #1843: all but the two of an actor's anonymisation, which is asked of the store behind it (`targetOf`), as an erasure is
  const own = methodsOf(SealingOutboundCallsRepository);
  expect(methods.filter((name) => !own.includes(name))).toEqual([
    "anonymiseActor",
    "bindActorKeyring",
  ]);
});
