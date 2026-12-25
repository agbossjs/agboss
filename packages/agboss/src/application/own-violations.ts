import type { Class } from "../components/injection.js";
import type { RuleViolation } from "../graph/rule-error.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { applicationRuleViolations } from "./application-rules.js";
import type { AppliedProfiles } from "./effective-options.js";
import { reflectionViolationsOf } from "./assemble-fields.js";
import { unknownOptionViolations } from "./unknown-option-rules.js";

/** The rules of the application's own options; `holdPolicy`'s (#1552) and the schedules' (#1615) loaded with the assembly, never by the root import. */
export async function ownViolationsOf(
  application: Class,
  { options, budgetOverlays, componentOptions }: AppliedProfiles,
): Promise<readonly RuleViolation[]> {
  const { holdPolicyViolations } = await lazyLoad(
    import("../flow/analyse/rules/hold-policy-rules.js"),
  );
  const { scheduleViolations } = await lazyLoad(import("../schedules/schedule-rules.js"));
  return [
    ...unknownOptionViolations([application]),
    ...applicationRuleViolations(application, options, budgetOverlays),
    ...holdPolicyViolations(options),
    ...reflectionViolationsOf(options),
    ...scheduleViolations(options, componentOptions),
  ];
}
