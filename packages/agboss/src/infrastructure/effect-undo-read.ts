import type { EffectKey } from "./effect-key.js";
import type { EffectUndoState, ReliedBy } from "./effect-undo.js";

/**
 * Live read-only inspection of a business-keyed effect's undo state and reliers (#1621, #1850)
 * when a lost step fails on retry with `IdempotencyError.EffectUndone`. Kept outside the public
 * abstract store classes so store contracts stay unchanged.
 */

/** Identifies the business-keyed row that refused a caller with `IdempotencyError.EffectUndone`. */
export interface EffectUndoTarget {
  readonly kind: "outbound" | "fenced";
  readonly key: EffectKey;
}

/** The undo mark and relier facts read fresh from the store for a business-keyed row. */
export interface FoundUndoState {
  readonly undoState: EffectUndoState | undefined;
  readonly makerId: string | undefined;
  readonly reliedBy: ReliedBy | undefined;
}

const errorTargets = new WeakMap<object, EffectUndoTarget>();
const FENCED_UNDO_READER = Symbol("agboss.fencedUndoReader");
type FencedUndoReader = (key: EffectKey) => Promise<FoundUndoState | undefined>;

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Associates a thrown `IdempotencyError.EffectUndone` with the store row that refused it. */
export function noteEffectUndoTarget(error: unknown, target: EffectUndoTarget): void {
  if (isObject(error)) errorTargets.set(error, target);
}

/** Returns the store row recorded for `error`, if any. */
export const effectUndoTargetOf = (error: unknown): EffectUndoTarget | undefined =>
  isObject(error) ? errorTargets.get(error) : undefined;

/** Registers a read-only undo-state lookup for a `FencedEffectRepository` instance. */
export function registerFencedUndoReader(store: object, read: FencedUndoReader): void {
  Object.defineProperty(store, FENCED_UNDO_READER, {
    value: read,
    configurable: true,
    enumerable: false,
  });
}

/** Reads the live undo state and reliers of `key` from a registered `FencedEffectRepository`. */
export async function readFencedUndoState(
  store: object | undefined,
  key: EffectKey,
): Promise<FoundUndoState | undefined> {
  if (store === undefined) return undefined;
  const read: unknown = Reflect.get(store, FENCED_UNDO_READER, store);
  if (typeof read !== "function") return undefined;
  return (read as FencedUndoReader)(key);
}

/**
 * Whether `state` proves that `executionId` cannot have stood on another execution's effect:
 * - marked for undo (`Begun` or `Refused`),
 * - made by another execution (`makerId` known and `!== executionId`),
 * - and `executionId` is not listed as a relier (and no reliance was evicted as unlisted).
 */
export const isUndoneForOther = (executionId: string, state: FoundUndoState | undefined): boolean =>
  state?.undoState !== undefined &&
  state.makerId !== undefined &&
  state.makerId !== executionId &&
  (state.reliedBy?.unlistedReliances ?? 0) === 0 &&
  state.reliedBy?.executions.some((one) => one.executionId === executionId) !== true;
