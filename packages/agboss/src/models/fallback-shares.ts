import { billedSpendsOf } from "./transport/billed-answer.js";
import {
  withFailoverTrace,
  type EarlierShare,
  type FallbackServer,
} from "./transport/stream-partial.js";

/**
 * What the providers of a chain were billed of a call that was not streamed (review 0.1.4 H4): each share is recorded
 * under the provider it is of, whether another one answers after it or none does.
 */

/** What a provider was billed before it failed, each attempt a share of `server` (none: the call's own provider). */
export function sharesOf(error: unknown, server?: FallbackServer): readonly EarlierShare[] {
  return billedSpendsOf(error).map((reported) => ({ server, reported, chars: 0 }));
}

/** The failure of a chain at `server`, with the shares of those before it: `error` as it is when none was billed. */
export const failedChainOf = (
  error: unknown,
  server: FallbackServer,
  earlier: readonly EarlierShare[],
): unknown =>
  earlier.length === 0 && sharesOf(error).length === 0
    ? error
    : withFailoverTrace(error, { server, earlier: [...earlier] });
