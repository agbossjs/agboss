import { LIFECYCLE_HOOKS } from "../components/container/lifecycle-hooks.js";
import type { Class } from "../components/injection.js";
import { STORE_CONTRACTS } from "../infrastructure/contracts.js";
import { isStoreWithoutVerdict } from "../infrastructure/store-call-timeout.js";
import {
  errorOf,
  failure,
  lostOf,
  remembered,
  timedOut,
  type CallFacts,
  type StoreCallParts,
} from "./store-call-outcome.js";
import { limitOf, StoreCallKind } from "./store-call-kind.js";
import { innerStoreOf, proxyTargetOf } from "./store-call-inner.js";
import { outsideComponent } from "./component-scope.js";
import { currentDryRunScope } from "./dry-run-scope.js";
import { withTimedWork } from "./timed-effect-work.js";

export type { StoreCallCounter, StoreCallGuard, StoreCallParts } from "./store-call-outcome.js";
export { LONG_CONTRACTS, MAINTENANCE_METHODS } from "./store-call-kind.js";

/**
 * Every store call the framework awaits is bounded (#928): a Proxy over the store the container
 * creates races each call against its bound, on the application's `Clock`. A call that does not
 * answer is of unknown outcome: under a lease the holder hands the tree over (`abandon`), anywhere
 * else the caller gets `StoreError.CallTimeout`. The late answer is dropped.
 */

const targets = new WeakMap<object, object>();

/** The store behind a bounded one; the value itself when it is not. */
export const targetOf = (store: object): object => targets.get(store) ?? store;

/** Says `front` stands before `store`, itself bounded or not (#1763): `targetOf` finds the store behind both, and `front` is never bounded again. */
export const fronts = (front: object, store: object): void => {
  targets.set(front, targetOf(store));
};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "then") === "function";

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, Symbol.asyncIterator) === "function";

/** `source` with each of its steps outside the component that reads it: a store may write on any of them. */
const eachOutside = (source: AsyncIterable<unknown>): AsyncIterable<unknown> => ({
  [Symbol.asyncIterator]: () => {
    const iterator = outsideComponent(() => source[Symbol.asyncIterator]());
    const close = iterator.return?.bind(iterator);
    return {
      next: () => outsideComponent(() => iterator.next()),
      ...(close === undefined ? {} : { return: () => outsideComponent(() => close()) }),
    };
  },
});

/** Whether a call on a store of `contract` is the framework's work; a file transcriber or redactor is the project's code. */
const isFrameworkWork = (contract: Class): boolean => STORE_CONTRACTS.includes(contract);

/**
 * A store's work for a component is the framework's: the component's rule does not judge it (#1759, ADR-0041). It leaves
 * the rule here, at the store's handle, whoever calls: a model call of a judge as `Idempotency` of an action.
 */
function calledOutside(call: () => unknown): unknown {
  const result = outsideComponent(call);
  return isAsyncIterable(result) ? eachOutside(result) : result;
}

const outsides = new WeakMap<object, object>();

/**
 * `store`, an instance of a class of `contract`, with its calls outside the component and without bounds: what a unit
 * runner hands out, whose clock does not move by itself. A method stays the store's own to a test that spies on it.
 */
export function storeOutsideComponent<T extends object>(contract: Class, store: T): T {
  if (!isFrameworkWork(contract)) return store;
  const known = outsides.get(store);
  if (known !== undefined) return known as T;
  const proxy = new Proxy(store, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      return new Proxy(value, {
        apply: (method, _self, args: unknown[]) =>
          calledOutside((): unknown => Reflect.apply(method, target, args)),
      });
    },
  });
  outsides.set(store, proxy);
  return proxy;
}

/** `pending` raced against the call's bound and, for a leased call, against its lease's loss. */
function bounded<T>(parts: StoreCallParts, facts: CallFacts, pending: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const over = new AbortController();
    const lost = facts.lease?.signal;
    const waiting = AbortSignal.any(lost === undefined ? [over.signal] : [over.signal, lost]);
    let isOver = false;
    const end = (): boolean => {
      if (isOver) return false;
      isOver = true;
      over.abort();
      return true;
    };
    pending.then(
      (value) => {
        if (end()) resolve(value);
      },
      (error: unknown) => {
        if (end()) void settleWith(parts, facts, error, reject);
      },
    );
    // a clock that fails its sleep cannot time the call: the bound counts as reached
    const reached = async (): Promise<void> => {
      if (!end()) return;
      if (lost?.aborted === true) reject(lostOf(facts, lost.reason));
      else await settleWith(parts, facts, timedOut(parts, facts), reject);
    };
    parts.clock.sleep(facts.bound, waiting).then(reached, reached);
  });
}

/**
 * Rejects the call with what `failure` makes of `error`: every path of a bounded call settles, so a
 * failure that itself throws (the lease's `abandon`, the log, the counter) still ends the call, with
 * the error it was reporting — the original is never lost and nothing is left unhandled.
 */
async function settleWith(
  parts: StoreCallParts,
  facts: CallFacts,
  error: unknown,
  reject: (reason: unknown) => void,
): Promise<void> {
  try {
    reject(await failure(parts, facts, error));
  } catch {
    reject(errorOf(error));
  }
}

/**
 * `source`'s `next()` calls, each bounded as the call that made it. When a step gave up, the
 * source is still running it, and an async generator queues `return()` behind a running `next()`:
 * the close is then started without being awaited (a late rejection of it is logged), so the
 * consumer's `for await` ends with the step's error instead of waiting for a step that never answers.
 */
async function* boundedEach<T>(
  parts: StoreCallParts,
  facts: CallFacts,
  source: AsyncIterable<T>,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  // Stryker disable next-line ObjectLiteral: equivalent: `isTrue` is only read as a truth value, and `{}` reads undefined, as false
  const gaveUp = { isTrue: false };
  try {
    for (;;) {
      let step: IteratorResult<T>;
      try {
        step = await bounded(parts, facts, iterator.next());
      } catch (error) {
        gaveUp.isTrue = true;
        throw error;
      }
      if (step.done === true) return;
      yield step.value;
    }
  } finally {
    if (gaveUp.isTrue) closeDetached(parts, facts, iterator);
    else if (iterator.return !== undefined) await bounded(parts, facts, iterator.return());
  }
}

/** `iterator.return()` started and not awaited; the rejection it may end with later is only logged. */
function closeDetached(parts: StoreCallParts, facts: CallFacts, iterator: AsyncIterator<unknown>) {
  try {
    // Stryker disable next-line OptionalChaining: equivalent: without a `return` method `iterator.return()` throws a TypeError, which the catch below swallows as the missing method does
    void Promise.resolve(iterator.return?.()).catch((error: unknown) => {
      const text = errorOf(error).message;
      parts.log?.warn(
        "store.call-close-failed",
        `closing the ${facts.store}.${facts.operation} iterator after its bound failed: ${text}`,
        { executionId: facts.lease?.leaseExecutionId, tenantId: facts.lease?.tenantId },
      );
    });
  } catch {
    // a close that throws at once has nothing left to wait for
  }
}

/** The result of one call: a promise or an async iterable bounded, anything else as it is. */
function boundedResult(parts: StoreCallParts, facts: CallFacts, result: unknown): unknown {
  if (isThenable(result)) return bounded(parts, facts, result);
  if (isAsyncIterable(result)) return boundedEach(parts, facts, result);
  return result;
}

/**
 * One call of the store: its result bounded; a synchronous throw with no verdict — a method that
 * is not `async` — is a hand-over as a rejection is (a leased call), any other is thrown as it is.
 */
function boundedCall(parts: StoreCallParts, facts: CallFacts, apply: () => unknown): unknown {
  try {
    return boundedResult(parts, facts, apply());
  } catch (error) {
    if (facts.lease === undefined || !isStoreWithoutVerdict(error)) {
      remembered(parts, facts, error);
      throw error;
    }
    return failure(parts, facts, error).then((handedOver) => Promise.reject(handedOver));
  }
}

/** Lifecycle hooks the container calls: never a store call. */
const HOOKS: ReadonlySet<string> = new Set(LIFECYCLE_HOOKS);

/**
 * `store`, an instance of a class of `contract`, with every call bounded. The store's own `this`
 * (its `#private` fields, its `WeakMap`s) is the real instance; the bounded one is never wrapped twice.
 */
export function boundedStoreOf<T extends object>(
  contract: Class,
  store: T,
  parts: StoreCallParts,
): T {
  if (targets.has(store)) return store;
  const isOutside = isFrameworkWork(contract);
  const proxy = new Proxy(proxyTargetOf(store), {
    get(_front, property) {
      // a dry run (#1620, ADR-0046) of this very application is answered by its own overlay of the store
      const run = parts.routesDryRun === true ? currentDryRunScope() : undefined;
      const target = (run?.owner === parts ? run.overlay(contract, store) : undefined) ?? store;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || typeof property !== "string")
        return innerStoreOf({ contract, owner: target, property, parts }, value, (facts, call) =>
          boundedCall(parts, facts, () => (isOutside ? calledOutside(call) : call())),
        );
      if (property === "constructor" || HOOKS.has(property)) return value;
      return (...given: unknown[]): unknown => {
        const args = withTimedWork(contract, property, given, parts);
        const limit = limitOf(contract, property);
        const facts = {
          ...limit,
          contract: contract.name,
          call: { contract, args },
          store: target.constructor.name,
          operation: property,
        };
        const call = (): unknown => Reflect.apply(value, target, args);
        // inside the bound: a call that is given up on is still looked after when it lands (#1689)
        const guarded = target === store ? parts.guardOf?.(contract, property) : undefined;
        const whole = (): unknown => guarded?.(target, args, call) ?? call();
        return boundedCall(parts, facts, () => (isOutside ? calledOutside(whole) : whole()));
      };
    },
  });
  targets.set(proxy, store);
  return proxy;
}

export { StoreCallKind };
