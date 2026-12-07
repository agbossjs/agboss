import { describe, expectTypeOf, it } from "vitest";
import type {
  ActorSelection,
  EraseOptions,
  EraseSelection,
  ProvenanceEntry,
  ProvenanceSink,
  StoreReport,
} from "../../src/index.js";
import type { SecretRef } from "../../src/index.js";
import type { DatabaseStorageOptions } from "../../src/storage/storage-decorators.js";

/** #1471: the actor selector, its options and the key it works under. */
describe("#1471: the actor selector's types", () => {
  it("an actor is a selector beside the tenant's, the owner's and the thread's", () => {
    expectTypeOf<{ tenantId: string; actorId: string }>().toExtend<EraseSelection>();
    expectTypeOf<ActorSelection>().toExtend<EraseSelection>();
    expectTypeOf<{ ownerId: string }>().toExtend<EraseSelection>();
    expectTypeOf<ActorSelection["actorId"]>().toEqualTypeOf<string>();
  });

  it("an actor and an owner or a thread are two selectors, never one", () => {
    // @ts-expect-error an actor and an owner are two selectors
    const withOwner: EraseSelection = { actorId: "emp-7", ownerId: "u-1" };
    // @ts-expect-error an actor and a thread are two selectors
    const withThread: EraseSelection = { actorId: "emp-7", threadId: "t-1" };
    // @ts-expect-error the actor id is a text
    const notText: EraseSelection = { actorId: 7 };
    expectTypeOf([withOwner, withThread, notText]).not.toBeAny();
  });

  it("its options are an organisation flag, the assignee open pauses move to, and a manifest sink", () => {
    expectTypeOf<EraseOptions["anonymiseOrgId"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<EraseOptions["reassignOpenPausesTo"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<EraseOptions["provenanceManifest"]>().toEqualTypeOf<ProvenanceSink | undefined>();
    expectTypeOf<ProvenanceEntry["kind"]>().toEqualTypeOf<"execution" | "thread">();
    expectTypeOf<StoreReport["anonymised"]>().toEqualTypeOf<
      Readonly<Record<string, number>> | undefined
    >();
  });

  it("the storage names the key as a secret reference, not a text", () => {
    expectTypeOf<DatabaseStorageOptions["anonymisationSecret"]>().toEqualTypeOf<
      SecretRef | undefined
    >();
  });
});
