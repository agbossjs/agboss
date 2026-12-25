/**
 * Walks an error's `cause` chain (and, when asked, `errors` of an `AggregateError` or plain object)
 * once per object, reporting whether the walk finished, hit a throwing getter, or saw non-objects (#1930).
 */

/** Default safety limit on values yielded by one walk (marker callers may pass `Infinity`). */
export const MAX_ERROR_WALK = 4096;

/** Readable fields on an error or error-like object whose getters may throw. */
export type SafeErrorKey = "cause" | "errors" | "name" | "message" | "details" | "code";

/** Options controlling which values `walkErrors` / `errorCausesOf` visits and yields. */
export interface ErrorWalkOptions {
  /** Maximum number of values yielded, including the start value. Default: `MAX_ERROR_WALK`. */
  readonly limit?: number;
  /** Also follow `.errors` arrays (`AggregateError` or, with `anyObject`, any object). */
  readonly includeErrors?: boolean;
  /** Follow `.cause` (and `.errors`) on any non-null object, not only `Error` instances. */
  readonly anyObject?: boolean;
  /** Yield non-object or non-`Error` values without following their properties. */
  readonly includeNonErrors?: boolean;
  /** Follow `.cause` on walked nodes. Default: `true`. */
  readonly followCause?: boolean;
  /** Yield a matching node, then do not enqueue its children. */
  readonly stopAt?: (value: unknown) => boolean;
}

/** Result of a full walk, including whether it finished cleanly. */
export interface ErrorWalkResult {
  readonly entries: readonly unknown[];
  /** `true` when every reachable node was visited without stopping at `limit`. */
  readonly complete: boolean;
  /** `true` when any `.cause`, `.errors`, `Array.isArray`, `.length`, or index read threw. */
  readonly threw: boolean;
  /** `true` when a non-object value was encountered in `.errors` or rejected as non-object. */
  readonly sawNonObject: boolean;
}

interface WalkState {
  readonly seen: Set<object>;
  readonly queue: unknown[];
  readonly limit: number;
  readonly includeErrors: boolean;
  readonly anyObject: boolean;
  readonly includeNonErrors: boolean;
  readonly followCause: boolean;
  readonly stopAt: ((value: unknown) => boolean) | undefined;
  yielded: number;
  truncated: boolean;
  threw: boolean;
  sawNonObject: boolean;
}

/** Reads a property from an object without letting a throwing getter stop the caller. */
export function safeErrorProperty(value: object, key: SafeErrorKey): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

/** Converts a value to text without letting a throwing `toString` or null-prototype object throw. */
export function safeErrorText(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}

const isNonNullObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

const isWalkable = (value: unknown, anyObject: boolean): value is object =>
  anyObject ? isNonNullObject(value) : value instanceof Error;

function readProp(node: object, key: SafeErrorKey, state: WalkState): unknown {
  try {
    return Reflect.get(node, key);
  } catch {
    state.threw = true;
    return undefined;
  }
}

function readErrorsArray(node: object, state: WalkState): { items: unknown; length: number } {
  const list = readProp(node, "errors", state);
  try {
    if (!Array.isArray(list)) return { items: undefined, length: 0 };
    const length: unknown = list.length;
    if (typeof length !== "number" || length < 0) return { items: undefined, length: 0 };
    return { items: list, length };
  } catch {
    state.threw = true;
    return { items: undefined, length: 0 };
  }
}

function readErrorItem(list: readonly unknown[], index: number, state: WalkState): unknown {
  try {
    return list[index];
  } catch {
    state.threw = true;
    return undefined;
  }
}

function wantsEntry(item: unknown, state: WalkState): boolean {
  if (isNonNullObject(item)) return !state.seen.has(item);
  state.sawNonObject = true;
  return state.includeNonErrors;
}

/** Reads up to `room` candidate entries from `.errors` without counting skipped non-objects. */
function pushErrors(node: object, state: WalkState, room: number): void {
  const { items, length } = readErrorsArray(node, state);
  if (!Array.isArray(items)) return;
  let added = 0;
  for (let index = 0; index < length; index += 1) {
    if (added >= room) {
      state.truncated = true;
      return;
    }
    const item = readErrorItem(items, index, state);
    if (!wantsEntry(item, state)) continue;
    if (!state.anyObject && !state.includeNonErrors && !(item instanceof Error)) continue;
    state.queue.push(item);
    added += 1;
  }
}

function enqueueChildren(node: object, state: WalkState, room: number): void {
  const readsErrors = state.includeErrors && (state.anyObject || node instanceof AggregateError);
  if (readsErrors) pushErrors(node, state, room);
  if (!state.followCause) return;
  const cause = readProp(node, "cause", state);
  if (cause !== undefined) state.queue.push(cause);
}

const makeState = (start: unknown, options: ErrorWalkOptions): WalkState => ({
  seen: new Set<object>(),
  queue: [start],
  limit: options.limit ?? MAX_ERROR_WALK,
  includeErrors: options.includeErrors ?? false,
  anyObject: options.anyObject ?? false,
  includeNonErrors: options.includeNonErrors ?? false,
  followCause: options.followCause ?? true,
  stopAt: options.stopAt,
  yielded: 0,
  truncated: false,
  threw: false,
  sawNonObject: false,
});

const admitItem = (current: unknown, state: WalkState): boolean => {
  if (isNonNullObject(current)) {
    if (state.seen.has(current)) return false;
    state.seen.add(current);
  } else {
    state.sawNonObject = true;
  }
  return isWalkable(current, state.anyObject) || state.includeNonErrors;
};

const stepChildren = (current: unknown, state: WalkState): void => {
  if (!isWalkable(current, state.anyObject) || state.stopAt?.(current) === true) return;
  const room = state.limit - state.yielded;
  if (room > 0) enqueueChildren(current, state, room);
  else state.truncated = true;
};

function takeNext(state: WalkState): { ok: true; value: unknown } | { ok: false } {
  while (state.queue.length > 0 && state.yielded < state.limit) {
    const current = state.queue.shift();
    if (!admitItem(current, state)) continue;
    state.yielded += 1;
    stepChildren(current, state);
    return { ok: true, value: current };
  }
  if (state.queue.length > 0) state.truncated = true;
  return { ok: false };
}

/** Walks `start` and returns all visited entries plus completion, throw, and non-object flags. */
export function walkErrors(start: unknown, options: ErrorWalkOptions = {}): ErrorWalkResult {
  const state = makeState(start, options);
  const entries: unknown[] = [];
  for (;;) {
    const next = takeNext(state);
    if (!next.ok) break;
    entries.push(next.value);
  }
  return {
    entries,
    complete: !state.truncated,
    threw: state.threw,
    sawNonObject: state.sawNonObject,
  };
}

/**
 * Yields `start` and the values reachable through `cause` (and `errors` when `includeErrors` is
 * set), breadth-first, stopping at the first repeat of any object, at `limit` yielded values, and
 * ignoring getters that throw. Use `walkErrors` when truncation or throwing getters must fail closed.
 */
export function* errorCausesOf(start: unknown, options: ErrorWalkOptions = {}): Generator {
  const state = makeState(start, options);
  for (;;) {
    const next = takeNext(state);
    if (!next.ok) return;
    yield next.value;
  }
}

/** Yields only `Error` instances reachable from `start` through `cause` (and `errors` when asked). */
export function* errorChainOf(
  start: unknown,
  options: Omit<ErrorWalkOptions, "anyObject" | "includeNonErrors"> = {},
): Generator<Error> {
  for (const entry of errorCausesOf(start, options)) {
    if (entry instanceof Error) yield entry;
  }
}
