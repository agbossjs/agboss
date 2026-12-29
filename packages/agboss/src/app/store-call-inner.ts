import type { Class } from "../components/injection.js";
import { limitOf } from "./store-call-kind.js";
import type { CallFacts, StoreCallParts } from "./store-call-outcome.js";

/** The store inside the records (`ExecutionRecordRepository.builds`, #1465): an object of calls, each a store call like the records' own. */
const INNER_STORE = "builds";

/**
 * What a proxy of `store` stands on: `store`, or, when a property of it can never change (a frozen object), a copy whose
 * properties can — a proxy must answer such a property of its target as it is, so its calls could not be bounded.
 */
export function proxyTargetOf<T extends object>(store: T): T {
  const own = Object.getOwnPropertyDescriptors(store);
  const names = Reflect.ownKeys(own) as (keyof typeof own)[];
  if (names.every((name) => own[name].configurable === true)) return store;
  for (const name of names) own[name].configurable = true;
  return Object.create(Reflect.getPrototypeOf(store), own) as T;
}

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
  const proxy = new Proxy(proxyTargetOf(value), {
    get(_front, name) {
      const method: unknown = Reflect.get(value, name, value);
      if (typeof method !== "function" || typeof name !== "string") return method;
      return (...args: unknown[]): unknown => {
        const facts = {
          ...limitOf(contract, name),
          contract: contract.name,
          call: { contract, args },
          store: owner.constructor.name,
          operation: `${INNER_STORE}.${name}`,
        };
        return bound(facts, (): unknown => Reflect.apply(method, value, args));
      };
    },
  });
  ofValue.set(parts, proxy);
  return proxy;
}
