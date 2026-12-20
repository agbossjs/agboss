import type { Class } from "../../components/injection.js";
import { heldCall, heldMethodsOf, originalOf, type HeldStoreState } from "./held-stores.js";

/**
 * One store instance already built — a test's in-memory default, which no provider list names —
 * with the hold points of its contract under `state` (#1623): its own methods wrap its class's, as
 * `withHoldPoints` does for a class. `false` for an object of no held contract.
 */
export function holdInstance(instance: object, state: HeldStoreState): boolean {
  const store = instance.constructor as Class;
  const methods = heldMethodsOf(store);
  if (methods === undefined) return false;
  for (const [name, method] of Object.entries(methods)) {
    const original = originalOf(store, name);
    Object.defineProperty(instance, name, {
      configurable: true,
      writable: true,
      value: (...args: unknown[]): Promise<unknown> =>
        heldCall(state, method, args, () => original.apply(instance, args)),
    });
  }
  return true;
}
