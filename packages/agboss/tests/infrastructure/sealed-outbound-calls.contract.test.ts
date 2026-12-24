/**
 * #1763: the application's sealing outbound-call store is a store like any other — the published contract runs on
 * it over the core's in-memory and SQLite stores, with keys and with none.
 */
import { describe } from "vitest";
import { SealingOutboundCallsRepository } from "../../src/app/sealed-outbound-calls.js";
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
    return { calls: new SealingOutboundCallsRepository(calls, keys), leases };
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
