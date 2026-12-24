import { AsyncResource } from "node:async_hooks";

/**
 * `callback` bound to the context it is given in (#1865), for work that belongs to no call: a worker's claim, which a wake-up
 * begins inside whatever call queued something. Every `AsyncLocalStorage` of that call is left at once — its frame, lease and
 * trace, its dry run, its tenant's stores —, since the claimed row may be anybody's. Bound once, when the worker starts, so that
 * an eval attempt's or a shadow replay's worker keeps the scope it was built in.
 *
 * Not for a call made from inside a step (`outsideStep`, #1894): that one is its caller's still, and leaves the step alone.
 * Outside its dry run it would write for real.
 */
export const inNobodysCall = <TArgs extends unknown[]>(
  callback: (...args: TArgs) => void,
): ((...args: TArgs) => void) => AsyncResource.bind(callback);
