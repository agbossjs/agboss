import type { Class } from "../components/injection.js";
import { limitOf } from "./store-call-kind.js";
import type { CallFacts, StoreCallParts } from "./store-call-outcome.js";

/** The store inside the records (`ExecutionRecordRepository.builds`, #1465): an object of calls, each a store call like the records' own. */
const INNER_STORE = "builds";

/** Where a value was read: the property of a store of `contract`, under the bounds of `parts`. */
interface InnerSite {
  readonly contract: Class;
  readonly owner: object;
  readonly property: string | symbol;
  readonly parts: StoreCallParts;
}

const known = new WeakMap<object, WeakMap<StoreCallParts, object>>();

/**
 * `value` as it was read from a store, or, when it is the build store the records hold, that store with every call bounded by
 * `bound` (#1615): a stamp that gets no verdict under a lease hands the tree over like every other store call, and none is
 * waited for past its bound. The same object each time it is read.
 */
export function innerStoreOf(
  { contract, owner, property, parts }: InnerSite,
  value: unknown,
  bound: (facts: CallFacts, call: () => unknown) => unknown,
): unknown {
  if (property !== INNER_STORE || typeof value !== "object" || value === null) return value;
  const ofValue = known.get(value) ?? new WeakMap<StoreCallParts, object>();
  known.set(value, ofValue);
  const before = ofValue.get(parts);
  if (before !== undefined) return before;
  const proxy = new Proxy(value, {
    get(target, name) {
      const method: unknown = Reflect.get(target, name, target);
      if (typeof method !== "function" || typeof name !== "string") return method;
      return (...args: unknown[]): unknown => {
        const facts = {
          ...limitOf(contract, name),
          contract: contract.name,
          call: { contract, args },
          store: owner.constructor.name,
          operation: `${INNER_STORE}.${name}`,
        };
        return bound(facts, (): unknown => Reflect.apply(method, target, args));
      };
    },
  });
  ofValue.set(parts, proxy);
  return proxy;
}
