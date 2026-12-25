import { declaredEffectOf, effectsOf } from "../../a2a/a2a-effect-reach.js";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { nameOf } from "../../components/name-of.js";
import { isWriting } from "../../components/service-effect.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { ComponentKind } from "../../flow/runtime/records.js";

/**
 * The components that run beside a node because its options, its workflow's or the application's name them (#884):
 * guardrails, tool interceptors, a memory, knowledge bases and their rerankers, PII policies, judges, budgets,
 * observers. Read from the options as they are, not from a list of kinds, so a kind added later counts too.
 */

/**
 * The options that name classes a run does not run by naming them: what the container may bind (`deps` are read by
 * `effectsOf`), what the flow or the channels are read for, and what serves requests or schedules from outside a run.
 * A model provider's calls are what an eval is for.
 */
const NOT_RUN: ReadonlySet<string> = new Set([
  "deps",
  "injectAs",
  "providers",
  "services",
  "storage",
  "workflows",
  "flow",
  "channels",
  "channelSelectors",
  "channelListeners",
  "endpoints",
  "schedules",
  "healthChecks",
  "mesh",
  "modelProvider",
  "embeddingProvider",
  "excludeGuardrails",
  "excludePiiPolicies",
  "excludeToolInterceptors",
]);

/** The options a class was decorated with; none for a class that is no component, or is a workflow with a run of its own. */
function optionsOf(cls: Class): object | undefined {
  const declaration = declarationOf(cls);
  if (declaration?.kind === ComponentKind.Workflow) return undefined;
  return declaration?.options ?? componentOf(cls)?.meta;
}

const isPlain = (value: object): boolean => Object.getPrototypeOf(value) === Object.prototype;

/** Every component `value` names, at any depth, and what those name in turn. */
function gather(value: unknown, found: Set<Class>): void {
  if (Array.isArray(value)) {
    for (const one of value) gather(one, found);
    return;
  }
  if (typeof value === "function") {
    const cls = value as Class;
    const options = optionsOf(cls);
    if (options === undefined || found.has(cls)) return;
    found.add(cls);
    gatherOptions(options, found);
    return;
  }
  if (typeof value === "object" && value !== null && isPlain(value)) gatherOptions(value, found);
}

function gatherOptions(options: object, found: Set<Class>): void {
  for (const [key, value] of Object.entries(options)) if (!NOT_RUN.has(key)) gather(value, found);
}

/** The components named in `options` that change something outside the run: by their own word, or by what their `deps` reach. */
export function writersAmong(options: object, bound: readonly Class[]): readonly string[] {
  const found = new Set<Class>();
  gatherOptions(options, found);
  return [...found]
    .filter((cls) => isWriting(declaredEffectOf(cls)) || effectsOf(cls, bound).length > 0)
    .map(nameOf);
}

/** The writers attached to a node or a workflow by its own options. */
export function attachedEffectsOf(cls: Class, bound: readonly Class[]): readonly string[] {
  const options = declarationOf(cls)?.options ?? componentOf(cls)?.meta;
  return options === undefined ? [] : writersAmong(options, bound);
}
