import { areItsCallsSettled } from "../app/held-effects.js";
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
  if (!(await areItsCallsSettled(surfaceOf(sources), tree))) return false;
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
