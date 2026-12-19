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
): AgbossSpanLink | undefined {
  const parsed = parseTraceparent(lastPassTraceparent);
  return parsed === undefined
    ? undefined
    : { traceparent: parsed.traceparent, kind: "lease-takeover" };
}
