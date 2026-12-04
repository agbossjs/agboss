import { violation, type RuleViolation } from "../graph/rule-error.js";
import { shownLimit } from "../graph/count-limit.js";
import { DecisionModel } from "./decision-model.js";
import { isDeclarativeJudge, judgeModelKindsOf } from "./judge-decorators.js";
import { componentOf } from "./metadata.js";
import { tokenName, type Class } from "./injection.js";

/**
 * `maxModelCalls` (#1462, decision 83): a component whose code asks its own model — a code `@Judge`
 * that injects `JudgeChatModel` / `JudgeDecisionModel`, a code `@Arbiter` that injects
 * `ArbiterChatModel` / `ArbiterDecisionModel`, a `@Tool` that injects `DecisionModel` — declares a whole
 * number from 1: the model calls one run of its code may make. Left out it is
 * `[limits.max-model-calls-required]`, and a value that is no whole number from 1 is
 * `[limits.max-model-calls-invalid]`. The arbiters are checked by the flow analysis, the others here.
 */

/** What is wrong with a declared `maxModelCalls`: missing, or no whole number from 1; else nothing. */
export function modelCallsProblemOf(
  value: unknown,
): { readonly code: RuleViolation["code"]; readonly message: string } | undefined {
  if (value === undefined)
    return {
      code: "limits.max-model-calls-required",
      message:
        "it asks its own model, so it needs maxModelCalls — a whole number from 1: the model calls one run of its code may make",
    };
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return undefined;
  return {
    code: "limits.max-model-calls-invalid",
    message: `maxModelCalls is ${shownLimit(value)}, not a whole number from 1`,
  };
}

/** `[limits.max-model-calls-required]` / `[limits.max-model-calls-invalid]` for the judges and tools among `components`. */
export function modelCallsViolations(components: readonly Class[]): readonly RuleViolation[] {
  return [...new Set(components)].flatMap((cls) => {
    const component = componentOf(cls);
    const found =
      component?.kind === "judge" &&
      !isDeclarativeJudge(component.meta) &&
      judgeModelKindsOf(component.meta).length > 0
        ? { name: component.meta.name, what: "code @Judge", value: component.meta.maxModelCalls }
        : component?.kind === "tool" && component.meta.deps.includes(DecisionModel)
          ? { name: component.meta.name, what: "@Tool", value: component.meta.maxModelCalls }
          : undefined;
    if (found === undefined) return [];
    const problem = modelCallsProblemOf(found.value);
    return problem === undefined
      ? []
      : [
          violation(
            problem.code,
            `${tokenName(cls)} (${found.name}, ${found.what}): ${problem.message}`,
            [found.name],
          ),
        ];
  });
}
