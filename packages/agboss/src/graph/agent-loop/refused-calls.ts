import { errorRecordOf } from "../../core/error-record.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { PiiPolicySet } from "../../pii/policy-set.js";
import type { AgentLoopDeps, ToolCallRequest } from "./deps.js";
import { loopPoliciesOf } from "./model-pii.js";
import { unknownToolPrepared } from "./move-entries.js";
import type { AgentLoopStateType, PreparedCall, PreparedCallEnd } from "./state.js";
import { argumentsRefusalOf, screenedArguments, type ScreenedArguments } from "./tool-pii.js";

/** The end of a call the PII policies refused. */
type RefusedEnd = Extract<PreparedCallEnd, { readonly kind: "refused" }>;

/** The first of the arguments' searches that refuses the call, as the call's end. */
export async function refusedBy(
  set: PiiPolicySet | undefined,
  screened: ScreenedArguments,
): Promise<RefusedEnd | undefined> {
  const refused = await argumentsRefusalOf(set, screened);
  return refused === undefined
    ? undefined
    : { kind: "refused", content: refused.content, refusal: errorRecordOf(refused.refusal) };
}

/**
 * A call to a tool the agent does not have, searched like any other (#1774): the model is sent it back too. Its end when a policy
 * refuses its arguments, and what the search cost.
 */
export async function refusedUnknownCall(
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
  call: ToolCallRequest,
): Promise<{
  readonly refused: (PreparedCall & RefusedEnd) | undefined;
  readonly usage: readonly UsageRecord[];
}> {
  const set = loopPoliciesOf(state, deps);
  if (set === undefined) return { refused: undefined, usage: [] };
  const screened = await screenedArguments(
    set,
    call.args,
    state.piiTokens,
    undefined,
    state.piiMasked,
  );
  const end = await refusedBy(set, screened);
  const refused = end === undefined ? undefined : { ...unknownToolPrepared(call), ...end };
  return { refused, usage: screened.usage };
}
