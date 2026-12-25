import { LeaseCheck, type StoreDescriptor } from "./execution-lease.repository.js";

/** A store class's `static store`, as declared — `{ backend: undefined }` for a class without one. */
export function storeDescriptorOf(store: object): StoreDescriptor {
  // what is no descriptor reads as undeclared here: `[application.store-descriptor-invalid]` names it
  try {
    return descriptorIn(Reflect.get(store, "store"));
  } catch {
    return { backend: undefined };
  }
}

/** A declared `static store`, read once: a text backend and a known `leaseCheck`, else undeclared. */
function descriptorIn(declared: unknown): StoreDescriptor {
  // a declaration that is no object (none at all, `null`, a number) throws here: undeclared
  const backend: unknown = Reflect.get(declared as object, "backend");
  const leaseCheck: unknown = Reflect.get(declared as object, "leaseCheck");
  const reason: unknown = Reflect.get(declared as object, "leaseCheckReason");
  // a read descriptor is what the class says: the pairing of an opt-out and its reason is `leaseCheckReasonOf`'s and the rule's
  return {
    backend: typeof backend === "string" ? backend : undefined,
    ...(isLeaseCheck(leaseCheck) ? { leaseCheck } : {}),
    ...(typeof reason === "string" ? { leaseCheckReason: reason } : {}),
    ...(Reflect.get(declared as object, "sweepsByWorkflow") === true
      ? { sweepsByWorkflow: true }
      : {}),
  } as StoreDescriptor;
}

const isLeaseCheck = (value: unknown): value is LeaseCheck =>
  (Object.values(LeaseCheck) as unknown[]).includes(value);

/** Whether a store class opts out of the atomic lease check (#526: `leaseCheck` of its `store`). */
export const optsOutOfLeaseCheck = (store: object): boolean =>
  storeDescriptorOf(store).leaseCheck === LeaseCheck.WithoutDoubleChargeProtection;

/** The reason a store gives for opting out of the atomic lease check (Decision 104): its trimmed text, `undefined` when none or blank. */
export function leaseCheckReasonOf(store: object): string | undefined {
  const reason = storeDescriptorOf(store).leaseCheckReason?.trim();
  return reason === "" ? undefined : reason;
}
