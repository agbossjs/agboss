import type { Class } from "../../components/injection.js";
import { heardApart } from "./heard-apart.js";
import { HoldPhase, processHoldPoints, type HoldPoints } from "./hold-points.js";
import {
  monotonicNow,
  OperationPhase,
  type OperationEvent,
  type OperationRecorder,
} from "./operation-history.js";
import type { StoreMethod } from "./store-points.js";
import { StoreOutage } from "./store-outage.js";

/**
 * One held store operation (#484, #1623): the outage, the hold before, the store, the record, the hold
 * after — what `withHoldPoints` (`@agboss/core/testing/faults`) puts around every operation of a
 * store, and `verifyCrashRecovery` around the operations of the one store it holds. Apart from the
 * fault suite's entry, so that `@agboss/core/testing` loads none of it.
 */

/**
 * Where this process's held stores send their holds, history and outage (internal): the process's
 * hold points, the recorders of its history, its name and instance in the history, its outage.
 */
export interface HeldStoreState {
  points: HoldPoints;
  readonly recorders: Set<OperationRecorder>;
  /** The process's name in the history (a pod's), and its application instance once known. */
  process: string;
  instanceId: string;
  readonly outage: StoreOutage;
}

/** The state of this process's held stores (the fault pod adds its recorder and names it). */
export const heldStoreState: HeldStoreState = {
  points: processHoldPoints,
  recorders: new Set(),
  process: `process-${String(process.pid)}`,
  instanceId: "",
  outage: new StoreOutage(),
};

let operations = 0;

/** Records one event of the operation `id` on every recorder of the state. */
function recorded(
  state: HeldStoreState,
  event: Omit<OperationEvent, "process" | "instanceId" | "at">,
): void {
  const { process, instanceId } = state;
  const full = { ...event, process, instanceId, at: monotonicNow() };
  for (const recorder of [...state.recorders])
    heardApart(() => {
      recorder.record(full);
    });
}

/** What the history keeps of an error. */
const errorFacts = (error: unknown) => ({
  name: error instanceof Error ? error.name : typeof error,
  message: error instanceof Error ? error.message : String(error),
});

/** One held operation: the outage, the hold before, the store, the record, the hold after. */
export async function heldCall(
  state: HeldStoreState,
  method: StoreMethod,
  args: readonly unknown[],
  call: () => Promise<unknown>,
): Promise<unknown> {
  const key = method.keyOf(args);
  await state.outage.passed(method.point);
  await state.points.reach({ point: method.point, phase: HoldPhase.Before, key });
  operations += 1;
  const id = `${state.process}#${String(operations)}`;
  const base = { id, operation: method.point, key };
  recorded(state, { ...base, phase: OperationPhase.Invoke, input: method.inputOf(args) });
  let result: unknown;
  try {
    result = await call();
  } catch (error) {
    recorded(state, { ...base, phase: OperationPhase.Complete, error: errorFacts(error) });
    throw error;
  }
  recorded(state, { ...base, phase: OperationPhase.Complete, output: method.outputOf(result) });
  // a poll that found nothing is no arrival at an After hold (#1126)
  if (method.isHoldable?.(result) === false) return result;
  const resultKey = method.resultKeyOf?.(result) ?? key;
  await state.points.reach({ point: method.point, phase: HoldPhase.After, key: resultKey });
  return result;
}

/** The method `name` of `store`'s prototype chain. */
export function originalOf(store: Class, name: string): (...args: unknown[]) => Promise<unknown> {
  const original: unknown = Reflect.get(store.prototype, name);
  if (typeof original !== "function")
    throw new TypeError(`${store.name} has no method ${name}: it is not a complete store`);
  return original as (...args: unknown[]) => Promise<unknown>;
}

/**
 * `methods` of one store instance already built, held under `state`: its own methods wrap its
 * class's, as `withHoldPoints` does for a class.
 */
export function holdMethods(
  instance: object,
  methods: Readonly<Record<string, StoreMethod>>,
  state: HeldStoreState,
): void {
  const store = instance.constructor as Class;
  for (const [name, method] of Object.entries(methods)) {
    const original = originalOf(store, name);
    Object.defineProperty(instance, name, {
      configurable: true,
      writable: true,
      value: (...args: unknown[]): Promise<unknown> =>
        heldCall(state, method, args, () => original.apply(instance, args)),
    });
  }
}
