import { ComponentKind } from "../../runtime/records.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import { MAX_TIMEOUT, timerProblemOf } from "../../../units/timer-limits.js";
import { arbiterOf, isCodeArbiter } from "../../decorators/arbiter.js";
import type { Class } from "../../../components/injection.js";
import { isCodeRouter } from "../../decorators/router.js";
import type { AnalysisContext } from "./context.js";

/**
 * The wall-clock bound of user code (#1462, decision 83): every `@Action` has a `timeout` of its own or
 * from the cascade `@Workflow({ defaults: { actions: { timeout } } })` over
 * `@Application({ defaults: { actions: { timeout } } })`, and so has every code router and code arbiter
 * of the flow (`[limits.timeout-required]`, no built-in value). A timeout that is no duration above 0 up
 * to 24 hours — `0`, a negative number, `NaN`, `Infinity` — is `[limits.timeout-invalid]`; the default
 * is reported once, an action's own with the action.
 */

/** A bound's problem as text, or `undefined`: above 0, a number, at most 24 hours. */
export function timeoutProblemOf(field: string, timeout: unknown): string | undefined {
  if (typeof timeout !== "number" || Number.isNaN(timeout))
    return `${field} is ${String(timeout)}, not a duration — give it with units: seconds(30)`;
  if (timeout <= 0)
    return `${field} is ${String(timeout)} ms, not above 0 — give it with units: seconds(30)`;
  return timerProblemOf(field, timeout, MAX_TIMEOUT);
}

/** What a missing timeout says: the component and both places of the cascade. */
export const timeoutRequiredMessage = (component: string, what: string, own: string): string =>
  `${component} (${what}) has no timeout — ${own}` +
  "@Workflow({ defaults: { actions: { timeout: seconds(30) } } }) or " +
  "@Application({ defaults: { actions: { timeout: seconds(30) } } }) bounds it, with no built-in default";

/** The user code of the graph with the bound it declares of its own: actions, code routers, code arbiters. */
function boundedNodes(
  context: AnalysisContext,
): readonly { readonly name: string; readonly what: string; readonly own?: unknown }[] {
  const nodes = [...context.graph.nodes.values()].flatMap((node) => {
    const { declaration } = node;
    if (declaration.kind === ComponentKind.Action)
      return [{ name: node.name, what: "@Action", own: declaration.options.timeout }];
    if (declaration.kind === ComponentKind.Router && isCodeRouter(declaration.options))
      return [{ name: node.name, what: "code @Router", own: declaration.options.timeout }];
    return [];
  });
  const arbiters = new Map<string, unknown>();
  for (const edge of context.graph.edges) {
    // no launch, no arbiter: `arbiterOf` answers `undefined` for no class, as for an undecorated one
    const declaration = arbiterOf(edge.launch?.arbitratedBy as Class);
    if (declaration !== undefined && isCodeArbiter(declaration.options))
      arbiters.set(declaration.options.name, declaration.options.timeout);
  }
  return [...nodes, ...[...arbiters].map(([name, own]) => ({ name, what: "code @Arbiter", own }))];
}

export function actionTimeoutRules(context: AnalysisContext): readonly RuleViolation[] {
  const inherited: unknown = context.workflow.defaults?.actions?.timeout;
  const inheritedProblem =
    inherited === undefined ? undefined : timeoutProblemOf("defaults.actions.timeout", inherited);
  const own = (name: string, field: string, value: unknown): RuleViolation[] => {
    const problem = timeoutProblemOf(field, value);
    return problem === undefined
      ? []
      : [violation("limits.timeout-invalid", `${name}: ${problem}`, [name])];
  };
  const found = boundedNodes(context).flatMap(({ name, what, own: declared }) => {
    if (declared !== undefined) return own(name, "timeout", declared);
    if (inherited !== undefined) return [];
    const message = timeoutRequiredMessage(name, what, "set its own timeout, or ");
    return [violation("limits.timeout-required", message, [name])];
  });
  return inheritedProblem === undefined
    ? found
    : [violation("limits.timeout-invalid", inheritedProblem, [context.workflow.name]), ...found];
}
