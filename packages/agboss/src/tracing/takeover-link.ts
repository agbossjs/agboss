import type { AgbossSpanLink } from "./trace-origin.js";
import { parseTraceparent } from "./w3c-trace-context.js";

/**
 * The link from a pass that takes an execution over (a crash, a stop, a lost lease) to the span the
 * lost pass got to (#1611): `lease-takeover`. The new pass starts a trace of its own — the old one may
 * be days old and its spans never ended. A checkpoint with no (valid) `traceparent` — written before
 * #1611, or outside a traced step — gives none.
 */
export function takeoverLinkOf(
  lastPassTraceparent: string | undefined,
  facts?: TakeoverFacts,
): AgbossSpanLink | undefined {
  const parsed = parseTraceparent(lastPassTraceparent);
  if (parsed === undefined) return undefined;
  const attributes = {
    ...(facts === undefined ? {} : { "agboss.lease.reason": facts.reason }),
    ...(facts?.token === undefined ? {} : { "agboss.lease.token": facts.token }),
    ...(facts?.previousToken === undefined
      ? {}
      : { "agboss.lease.previous_token": facts.previousToken }),
  };
  return {
    traceparent: parsed.traceparent,
    kind: "lease-takeover",
    ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
  };
}

/** What the take that gave the pass the execution says: why, the new lease's token and the one before it (#1611). */
export interface TakeoverFacts {
  readonly reason: string;
  readonly token?: number | undefined;
  readonly previousToken?: number | undefined;
}
