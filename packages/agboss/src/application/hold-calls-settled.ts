import { areItsCallsSettled } from "../app/held-effects.js";
import { bookCompletedTreePrices } from "../app/settle-price-booking.js";
import {
  counted,
  HoldPolicyAction,
  liftedUnderLease,
  subjectOf,
  surfaceOf,
  type HoldPolicySources,
  type Looked,
} from "./hold-policy-actions.js";

/** Lifts a tree held for calls that all ended meanwhile (#1843); `true` when nothing else is to be done this tick. */
export async function callsSettledLifted(
  sources: HoldPolicySources,
  looked: Looked,
): Promise<boolean> {
  const { tree } = looked;
  const surface = surfaceOf(sources);
  if (!(await areItsCallsSettled(surface, tree))) return false;
  try {
    await bookCompletedTreePrices(
      {
        costLedger: sources.infrastructure.costLedger,
        outboundCalls: sources.infrastructure.outboundCalls,
        log: sources.log,
      },
      tree,
    );
  } catch {
    // Keep the hold so the next sweep retries booking idempotently by `cost.ledgerId`.
    return false;
  }
  const isLifted = await liftedUnderLease(sources, looked, "auto-lift: its outbound calls ended");
  counted(sources, looked, HoldPolicyAction.AutoLift, isLifted ? "lifted" : "gone");
  if (isLifted)
    sources.log.info(
      "hold.calls-settled",
      `execution ${tree.rootExecutionId} goes on: every outbound call it was held for has ended`,
      subjectOf(tree),
    );
  return true;
}
