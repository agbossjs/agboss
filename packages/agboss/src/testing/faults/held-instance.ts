import type { Class } from "../../components/injection.js";
import { holdMethods, type HeldStoreState } from "../holds/held-call.js";
import { heldMethodsOf } from "./held-stores.js";

/**
 * One store instance already built — a test's in-memory default, which no provider list names —
 * with the hold points of its contract under `state` (#1623): its own methods wrap its class's, as
 * `withHoldPoints` does for a class. `false` for an object of no held contract.
 */
export function holdInstance(instance: object, state: HeldStoreState): boolean {
  const methods = heldMethodsOf(instance.constructor as Class);
  if (methods === undefined) return false;
  holdMethods(instance, methods, state);
  return true;
}
