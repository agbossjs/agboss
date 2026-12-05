import { describe, expectTypeOf, it } from "vitest";
import { LeaseCheck, type StoreDescriptor } from "../../src/index.js";

/** #1455 (Decision 104): an opt-out of the atomic lease check carries a text reason; an atomic store takes none. */
describe("StoreDescriptor: leaseCheck and leaseCheckReason", () => {
  it("an opt-out needs a text reason, an atomic store takes none", () => {
    expectTypeOf<{
      backend: "x";
      leaseCheck: LeaseCheck.WithoutDoubleChargeProtection;
      leaseCheckReason: string;
    }>().toExtend<StoreDescriptor>();
    expectTypeOf<{ backend: "x"; leaseCheck: LeaseCheck.Atomic }>().toExtend<StoreDescriptor>();
    expectTypeOf<{ backend: "x" }>().toExtend<StoreDescriptor>();
    expectTypeOf<{
      backend: "x";
      leaseCheck: LeaseCheck.WithoutDoubleChargeProtection;
    }>().not.toExtend<StoreDescriptor>();
    expectTypeOf<{
      backend: "x";
      leaseCheck: LeaseCheck.Atomic;
      leaseCheckReason: string;
    }>().not.toExtend<StoreDescriptor>();
  });
});
