import type { Class } from "../components/injection.js";
import { limitOf } from "./store-call-kind.js";
import type { CallFacts, StoreCallParts } from "./store-call-outcome.js";

/** The store inside the records (`ExecutionRecordRepository.builds`, #1465): an object of calls, each a store call like the records' own. */
const INNER_STORE = "builds";

type Read = (front: object, property: string | symbol) => unknown;

/**
 * A proxy of `store` that answers a property as `read` says; everything else is the store's own. A proxy must answer a property of
 * its target that can never change (a frozen object's) as it is, so its calls could not be bounded: before such a store it stands on
 * an empty object, and what is asked, assigned, defined or deleted goes to the store.
 */
export function proxyOf<T extends object>(store: T, read: Read): T {
  const own = Object.values(Object.getOwnPropertyDescriptors(store));
  if (own.every(({ configurable }) => configurable === true))
    return new Proxy<T>(store, { get: read });
  return new Proxy<T>(Object.create(Reflect.getPrototypeOf(store)) as T, {
    get: read,
    has: (_front, name) => Reflect.has(store, name),
    ownKeys: () => Reflect.ownKeys(store),
    getOwnPropertyDescriptor: (_front, name) => {
      const found = Reflect.getOwnPropertyDescriptor(store, name);
      // a proxy may not call a property locked that its target does not have
      return found === undefined ? undefined : { ...found, configurable: true };
    },
    set: (_front, name, value) => Reflect.set(store, name, value, store),
    deleteProperty: (_front, name) => Reflect.deleteProperty(store, name),
    defineProperty: (_front, name, asked) => {
      // nor lock one: refused before the store is touched
      if (asked.configurable === false) return false;
      const isLocked = Reflect.getOwnPropertyDescriptor(store, name)?.configurable === false;
      // the descriptor shown above says `configurable`; the store's own never can again
      return Reflect.defineProperty(
        store,
        name,
        isLocked ? { ...asked, configurable: false } : asked,
      );
    },
    preventExtensions: () => false,
  });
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
  const proxy = proxyOf(value, (_front, name) => {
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
  });
  ofValue.set(parts, proxy);
  return proxy;
}
