import { byName } from "../core/order.js";
import type { AssembledApplication } from "../application/assemble.js";
import { depsOf } from "../a2a/a2a-effect-reach.js";
import { allowancesOf, type AllowanceKind } from "../components/allowances.js";
import { createdClassesOf, tokenName, type Class, type Token } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { declarationOf } from "../flow/decorators/declaration.js";

/**
 * Every allowance of the application (#1460 AC3, Decision 90): `@AllowAmbientEffects` and
 * `@AllowInProcessState` on any component — not only on the tools, actions and services a step reaches — are
 * listed by `agboss describe` (text and `--json`) and covered by the runtime config hash. A quiet `agboss check`
 * says nothing of them; this is the one place to read what a project switched off, and why.
 */

/** One allowance: the class that gave it, its kind and its reason. */
export interface DescribedAllowance {
  readonly component: string;
  readonly kind: AllowanceKind;
  readonly reason: string;
}

/** The classes a value holds directly: itself, or the items of an array. */
const classesIn = (value: unknown): readonly Class[] =>
  typeof value === "function"
    ? [value as Class]
    : Array.isArray(value)
      ? value.filter((one): one is Class => typeof one === "function")
      : [];

/** The classes an options object names (`tools`, `judges`, `guardrails`, `rag`, `memory`, …), one level deep. */
function namedIn(options: unknown): readonly Class[] {
  if (typeof options !== "object" || options === null) return [];
  return Object.values(options).flatMap(classesIn);
}

/** What a class declares around it: its `deps`, and the classes its decorator's options name. */
function aroundOf(cls: Class): readonly Class[] {
  const declared = declarationOf(cls)?.options ?? componentOf(cls)?.meta;
  return [...classesIn(depsOf(cls)), ...namedIn(declared)];
}

/** The roots: what the application lists, each workflow with its nodes and the providers it lists. */
function rootsOf(assembled: AssembledApplication): readonly Class[] {
  const listed = (providers: readonly unknown[] | undefined): readonly Class[] =>
    createdClassesOf((providers ?? []) as Parameters<typeof createdClassesOf>[0]);
  return [
    assembled.application,
    ...listed(assembled.providers),
    ...assembled.modules.flatMap((module) => [
      ...listed(module.providers),
      ...listed(module.services),
    ]),
    ...assembled.budgets,
    ...assembled.observers,
    ...assembled.healthChecks,
    ...assembled.schedules,
    ...assembled.endpoints,
    ...assembled.workflows.flatMap((workflow) => [
      workflow.graph.type,
      ...[...workflow.graph.nodes.values()].flatMap((node) => [node.component]),
    ]),
  ];
}

/** Every allowance of every component the application is made of, sorted by component and kind. */
export function describedAllowancesOf(
  assembled: AssembledApplication,
): readonly DescribedAllowance[] {
  const seen = new Set<Token>();
  const found: DescribedAllowance[] = [];
  const visit = (cls: Class): void => {
    if (seen.has(cls)) return;
    seen.add(cls);
    for (const one of allowancesOf(cls)) found.push({ component: tokenName(cls), ...one });
    for (const next of aroundOf(cls)) visit(next);
  };
  for (const root of rootsOf(assembled)) visit(root);
  return found.sort(
    (left, right) => byName(left.component, right.component) || byName(left.kind, right.kind),
  );
}

/** `allowances` and one line per allowance: `  PricingRouter allows in-process-state: "a memo of rates"`; none → no section. */
export function allowanceLines(allowances: readonly DescribedAllowance[]): string[] {
  return allowances.length === 0
    ? []
    : [
        "allowances",
        ...allowances.map(
          (one) => `  ${one.component} allows ${one.kind}: ${JSON.stringify(one.reason)}`,
        ),
      ];
}
