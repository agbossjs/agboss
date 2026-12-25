import { declaredEffectOf, effectsOf } from "../../a2a/a2a-effect-reach.js";
import type { ApplicationOptions } from "../../application/application.js";
import { channelUsesOf } from "../../channels/discovery.js";
import { channelTargetOf, pauseTargetOf } from "../../channels/pause-targets.js";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { nameOf } from "../../components/name-of.js";
import { isWriting } from "../../components/service-effect.js";
import { flowClassesOf, withChildWorkflows } from "../../flow/analyse/child-workflow.js";
import { reachableFrom, type FlowGraph } from "../../flow/analyse/flow-graph.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import type { ComponentName } from "../../flow/registry.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { attachedEffectsOf, writersAmong } from "./attached-effects.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";

/**
 * What a `ToolEvalMode.Live` run would do for real, by name (#884, #1459): the components a suite reaches that
 * change something outside the run, or do not say they do not. A tool or an action counts unless it is
 * `read-only` and reaches — through its `deps` — no service, MCP server or A2A agent that writes or says nothing.
 */

/**
 * Whether a tool or an action may change something outside the run: by its own statement (one that says nothing may)
 * or by what its `deps` reach. A live run may not repeat it, and an answered attempt never runs an action like that.
 */
export const isEffectful = (cls: Class, effect: unknown, bound: readonly Class[]): boolean =>
  effect !== "read-only" || effectsOf(cls, bound).length > 0;

/** The tools of an agent a repeat would repeat for real; what is attached to them is `attachedEffectsOf` the agent. */
export function effectfulToolsOf(agent: Class, bound: readonly Class[]): readonly string[] {
  const declaration = declarationOf(agent);
  if (declaration?.kind !== ComponentKind.Agent) return [];
  return (declaration.options.tools ?? []).flatMap((tool) => {
    const component = componentOf(tool);
    if (component?.kind !== "tool") return [];
    const { effect, name } = component.meta;
    return isEffectful(tool, effect, bound) ? [name] : [];
  });
}

/** The effects of one node: an action's own, an agent's tools, a peer or a server that writes, and what is attached to it. */
function effectsOfNode(cls: Class, bound: readonly Class[]): readonly string[] {
  const declaration = declarationOf(cls);
  switch (declaration?.kind) {
    case ComponentKind.Action:
      return isEffectful(cls, declaration.options.effect, bound) ? [nameOf(cls)] : [];
    case ComponentKind.Agent:
      return [...effectfulToolsOf(cls, bound), ...attachedEffectsOf(cls, bound)];
    case ComponentKind.Workflow:
      return attachedEffectsOf(cls, bound);
    default:
      // an MCP server or an A2A agent on the path itself: one that says nothing writes
      return [
        ...(isWriting(declaredEffectOf(cls)) || effectsOf(cls, bound).length > 0
          ? [nameOf(cls)]
          : []),
        ...attachedEffectsOf(cls, bound),
      ];
  }
}

/** What the start's own graph is, as the suite's rules read it. */
export interface OpenedStart {
  readonly entry: ComponentName;
  readonly graph: FlowGraph | undefined;
  readonly workflow: Class;
}

/** Every class a run through `entry` may run: the reachable nodes and, whole, the child workflows they launch. */
function reachedClasses({ graph, entry, workflow }: OpenedStart): readonly Class[] {
  // a workflow that does not analyse says nothing of its paths: all of it counts
  const nodes =
    graph === undefined
      ? wholeOf(workflow)
      : [...reachableFrom([entry], graph.edges)].flatMap((name) => {
          const node = graph.nodes.get(name);
          return node === undefined ? [] : [node.component];
        });
  const children = nodes.filter((cls) => declarationOf(cls)?.kind === ComponentKind.Workflow);
  return [...new Set([workflow, ...nodes, ...withChildWorkflows(children).flatMap(wholeOf)])];
}

/** A workflow with every class its flow names. */
function wholeOf(workflow: Class): readonly Class[] {
  const declaration = declarationOf(workflow);
  return declaration?.kind === ComponentKind.Workflow
    ? [workflow, ...flowClassesOf(declaration.options.flow)]
    : [];
}

/** The pause targets a run may wait for: its external tasks, its tools' approvals, and what those escalate to. */
function askedTargets(reached: readonly Class[]): ReadonlySet<Class> {
  const asked = new Set<Class>();
  const add = (target: Class): void => {
    const declaration = pauseTargetOf(target);
    if (declaration === undefined || asked.has(target)) return;
    asked.add(target);
    (declaration.options.escalatesTo ?? []).forEach(add);
  };
  for (const cls of reached) {
    add(cls);
    const declaration = declarationOf(cls);
    if (declaration?.kind !== ComponentKind.Agent) continue;
    for (const tool of declaration.options.tools ?? []) {
      add(tool);
      const component = componentOf(tool);
      if (component?.kind === "tool" && component.meta.approval !== undefined)
        add(component.meta.approval);
    }
  }
  return asked;
}

/**
 * The channels a run may speak through: a channel tells a person something. One whose target no workflow of the
 * application is seen to ask is reached in a way not known here, so it counts (fail closed).
 */
function channelsOf(
  options: ApplicationOptions,
  reached: readonly Class[],
  bound: readonly Class[],
): readonly Class[] {
  const asked = askedTargets(reached);
  const known = new Set(channelUsesOf(options.workflows).map(({ target }) => target));
  return [...(options.channels ?? []), ...bound].filter((cls) => {
    const target = channelTargetOf(cls);
    return target !== undefined && (asked.has(target) || !known.has(target));
  });
}

/**
 * The effects a run through a workflow's start may have for real, each once: its tools', its actions', its
 * MCP servers', A2A agents', those of the components attached to any of them or to the application (guardrails,
 * interceptors, memory, knowledge bases, PII policies, judges, observers, …), and the channels its pauses ask through.
 */
export function liveEffectsOf(
  options: ApplicationOptions,
  opened: OpenedStart,
  bound: readonly Class[],
): readonly string[] {
  const reached = reachedClasses(opened);
  return [
    ...new Set([
      ...reached.flatMap((cls) => effectsOfNode(cls, bound)),
      ...writersAmong(options, bound),
      ...channelsOf(options, reached, bound).map(nameOf),
    ]),
  ];
}

/** How a run repeats: planned runs, variants that run too, cases at once. */
export interface Repeats {
  readonly runs: number;
  readonly hasVariants: boolean;
  readonly concurrency?: number;
}

/** Whether anything runs more than once, or beside itself. */
export const isRepeated = ({ runs, hasVariants, concurrency = 1 }: Repeats): boolean =>
  runs > 1 || hasVariants || concurrency > 1;

/** The repeats the suite itself writes; the run adds its own (`--runs`, `--concurrency`). */
export const writtenRepeatsOf = (meta: Pick<EvalSuiteMeta, "runs" | "cases">): Repeats => ({
  runs: meta.runs ?? 1,
  hasVariants: meta.cases.some((one) => (one.variants?.length ?? 0) > 0),
});
