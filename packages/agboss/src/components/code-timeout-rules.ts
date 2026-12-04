import { violation, type RuleViolation } from "../graph/rule-error.js";
import { timeoutProblemOf, timeoutRequiredMessage } from "../flow/analyse/rules/action-timeout.js";
import { pauseTargetOf } from "../channels/pause-targets.js";
import { isCodeGuardrail } from "./policy-decorators.js";
import { isDeclarativeJudge } from "./judge-decorators.js";
import { componentOf } from "./metadata.js";
import { tokenName, type Class } from "./injection.js";

/**
 * `[limits.timeout-required]` for the user code outside the flow's nodes that the workflow runs (#1462,
 * decision 83): a code `@Judge`, a code guardrail, a `@ChannelSelector` (`selectChannel`) and a
 * `@ToolApproval` / `@ExternalTask` with an async hook (`assign`, `resolveTimeout`, `permitAnswer`,
 * `permitTimeoutChange`, `permitReassign`, `onExpired`) take `defaults.actions.timeout` of their workflow
 * or application — there is no built-in value. The flow's own nodes (actions, code routers, code
 * arbiters) are `analyse`'s (`rules/action-timeout.ts`).
 */

const HOOKS = [
  "assign",
  "resolveTimeout",
  "permitAnswer",
  "permitTimeoutChange",
  "permitReassign",
  "onExpired",
] as const;

interface Bounded {
  readonly name: string;
  readonly what: string;
}

/** A pause target with an async hook (`assign`, `permitAnswer`, …), by its decorator. */
function targetHooksOf(cls: Class): Bounded | undefined {
  const target = pauseTargetOf(cls);
  if (target === undefined) return undefined;
  const proto = cls.prototype as object;
  if (!HOOKS.some((hook) => typeof Reflect.get(proto, hook) === "function")) return undefined;
  const what = target.kind === "tool-approval" ? "@ToolApproval hooks" : "@ExternalTask hooks";
  return { name: target.options.name, what };
}

/** What the class's code is, when it is user code that waits for the cascade's bound; else `undefined`. */
function boundedKindOf(cls: Class): Bounded | undefined {
  const component = componentOf(cls);
  if (component?.kind === "judge")
    return isDeclarativeJudge(component.meta)
      ? undefined
      : { name: component.meta.name, what: "code @Judge" };
  if (component?.kind === "guardrail")
    return isCodeGuardrail(component.meta)
      ? { name: component.meta.name, what: "code guardrail" }
      : undefined;
  if (component?.kind === "channel-selector")
    return { name: component.meta.name, what: "@ChannelSelector" };
  return targetHooksOf(cls);
}

export function codeTimeoutViolations(
  components: readonly Class[],
  inherited: number | undefined,
): readonly RuleViolation[] {
  if (inherited !== undefined) {
    const problem = timeoutProblemOf("defaults.actions.timeout", inherited);
    return problem === undefined ? [] : [violation("limits.timeout-invalid", problem, [])];
  }
  return [...new Set(components)].flatMap((cls) => {
    const found = boundedKindOf(cls);
    if (found === undefined) return [];
    const message = timeoutRequiredMessage(`${tokenName(cls)} (${found.name})`, found.what, "");
    return [violation("limits.timeout-required", message, [found.name])];
  });
}
