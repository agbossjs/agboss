import { AsyncLocalStorage } from "node:async_hooks";
import type { ShadowCassette } from "./shadow-cassette.js";
import type { ShadowTripwire } from "./shadow-tripwire.js";

/**
 * The replay a piece of code runs for (#1477): its cassette and its tripwire, carried by the async context — so with
 * `--concurrency` above 1 a boundary call or a request is answered, or stopped, for the replay that made it and no
 * other. A frozen boundary called outside any replay is refused; the network is blocked inside every scope.
 */
export interface ShadowScope {
  readonly cassette: ShadowCassette;
  readonly tripwire: ShadowTripwire;
}

const scopes = new AsyncLocalStorage<ShadowScope>();

/** Runs `work`, and everything it starts, for one replay (or for the build, with a cassette of no call). */
export const inShadowScope = <T>(scope: ShadowScope, work: () => Promise<T>): Promise<T> =>
  scopes.run(scope, work);

/** The replay the running code belongs to; `undefined` outside every one. */
export const currentShadowScope = (): ShadowScope | undefined => scopes.getStore();
