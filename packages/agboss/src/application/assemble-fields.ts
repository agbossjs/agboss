import type { OverlaidBudgets } from "../budgets/budget-overlay.js";
import { ExecutionContext } from "../flow/context/execution-context.js";
import { TenantContext } from "../flow/context/tenant-context.js";
import { withChildWorkflows } from "../flow/analyse/child-workflow.js";
import type { RuleViolation } from "../graph/rule-error.js";
import { reflectionPolicyViolations } from "../reflection/policy.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { ApplicationOptions } from "./application.js";
import { budgetsOfApplication } from "./application-rules.js";
import type { AssembledApplication } from "./assemble.js";

/** What the application lists besides its workflows, each list empty when it lists none. */
export const listedOf = (
  options: ApplicationOptions,
  budgetOverlays: OverlaidBudgets["budgetOverlays"],
): Pick<
  AssembledApplication,
  "providers" | "budgets" | "observers" | "healthChecks" | "schedules"
> => ({
  providers: options.providers ?? [],
  budgets: budgetsOfApplication({ ...options, budgetOverlays }),
  observers: options.observers ?? [],
  healthChecks: options.healthChecks ?? [],
  schedules: options.schedules ?? [],
});

/** The context classes an application declares, else the built-in ones (#261). */
export const declaredContextsOf = (
  options: Pick<ApplicationOptions, "tenantContext" | "executionContext">,
): Pick<AssembledApplication, "tenantContext" | "executionContext"> => ({
  tenantContext: options.tenantContext ?? TenantContext,
  executionContext: options.executionContext ?? ExecutionContext,
});

/** Whether anything stored must be masked: the application or a workflow lists PII policies. */
export const hasPiiPolicies = (
  options: ApplicationOptions,
  workflows: readonly AssembledWorkflow[],
): boolean =>
  (options.piiPolicies ?? []).length > 0 ||
  workflows.some((workflow) => (workflow.pii?.observability ?? []).length > 0);

/** The rules of the application's reflection policy (#1664), read against every workflow it runs. */
export const reflectionViolationsOf = ({
  name,
  reflection,
  workflows,
}: ApplicationOptions): readonly RuleViolation[] =>
  reflectionPolicyViolations(name, reflection, withChildWorkflows(workflows));
