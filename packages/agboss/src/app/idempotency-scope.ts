import { AsyncLocalStorage } from "node:async_hooks";
import { IdempotencyError } from "../core/error-families/effect-errors.js";

/**
 * Where an `Idempotency.runOnce` is running (#1317c): its `execute` holds the store's transaction —
 * a lock on the database — so nothing in it may reach another system, count a spend or start another
 * effect: the transaction would be held across network I/O, and a store may run `execute` again
 * (MongoDB's driver retries a transient transaction error, #730), repeating a side effect. The scope
 * lives in the async context `execute` runs in and is closed once it ends, so a promise `execute`
 * left running finds it closed — it is no longer in the transaction.
 */

/** One running `runOnce`. */
interface RunOnceScope {
  readonly name: string;
  isClosed: boolean;
}

const scopes = new AsyncLocalStorage<RunOnceScope>();

/** The name of the `runOnce` the caller is inside of, or `undefined` outside any (a closed one is none). */
export const runOnceNameOf = (): string | undefined => {
  const scope = scopes.getStore();
  return scope === undefined || scope.isClosed ? undefined : scope.name;
};

/** `work` as the body of the `runOnce` `name`: the scope is open while it runs, closed once it settled. */
export function inRunOnce<TWork extends () => unknown>(
  name: string,
  work: TWork,
): ReturnType<TWork> {
  const scope: RunOnceScope = { name, isClosed: false };
  const close = (): void => {
    scope.isClosed = true;
  };
  let result: unknown;
  try {
    result = scopes.run(scope, work);
  } catch (error) {
    close();
    throw error;
  }
  // a synchronous work (SQLite's) is returned as it is: a store refuses a promise from it
  if (!(result instanceof Promise)) {
    close();
    return result as ReturnType<TWork>;
  }
  return result.finally(close) as ReturnType<TWork>;
}

/** `IdempotencyError.NestedRunOnce` when called inside a `runOnce`: one transaction at a time. */
export function assertNotNested(name: string): void {
  const outer = runOnceNameOf();
  if (outer !== undefined)
    throw new IdempotencyError.NestedRunOnce({
      message: `Idempotency.runOnce "${name}" was called inside runOnce "${outer}": an effect's write is one transaction, and a second one inside it would wait for the first, or exhaust a single-connection pool — nothing ran`,
    });
}

const EXTERNAL_CALL =
  "the effect's transaction is open — never hold a database lock across a call to another system, and a store may run the effect again (MongoDB retries a transient transaction error) and repeat what it did: do it before or after runOnce";

/** Why a call of the application that starts or moves an execution is refused there (#1894). */
const APPLICATION_CALL =
  "the effect's transaction covers none of what another execution does — nothing was started or changed: make the call after runOnce, or in a step of its own";

/** `IdempotencyError.ExternalCallInTransaction` when `app.<name>` is called inside a `runOnce` (#1894). */
export const assertAppCallOutsideRunOnce = (name: string): void => {
  assertOutsideRunOnce(`app.${name}`, APPLICATION_CALL);
};

/**
 * `IdempotencyError.ExternalCallInTransaction` when `what` (a call to another system, a spend, a
 * `sendOnce`) is made inside a `runOnce`: do it before or after it, `sendOnce` for a call that must
 * happen once.
 *
 * The rule is the service's, never what stands behind it in this application (#1317): `Files.save` and
 * `Files.read`, `RagSource.search`, `McpServerClient.call`, `A2AClient` and every model call are refused
 * also when the files are on the local disk or in memory, the index is SQLite or an answer is cached. The
 * same code on object storage or a vector database would hold the lock across the network, and an
 * application would learn it in production only. What never leaves the process whatever is configured
 * (`Files.fromUrl`: it only names an address) is allowed.
 */
export function assertOutsideRunOnce(what: string, remedy = EXTERNAL_CALL): void {
  const outer = runOnceNameOf();
  if (outer !== undefined)
    throw new IdempotencyError.ExternalCallInTransaction({
      message: `${what} inside runOnce "${outer}": ${remedy}`,
    });
}

/** `call`, refused as `assertOutsideRunOnce` refuses `what`: as a rejection, before anything of it is read or sent. */
export async function callRefusedInRunOnce<TAnswer>(
  what: string,
  call: () => Promise<TAnswer>,
): Promise<TAnswer> {
  assertOutsideRunOnce(what);
  return call();
}
