import { ComponentKind } from "../flow/runtime/records.js";
import type { Class } from "../components/injection.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { isCodeRouter, type RouterOptions } from "../flow/decorators/router.js";
import type { FlowNode } from "../flow/analyse/flow-graph.js";
import { ownBoundsOf, type OwnBounds, type VisitBound } from "../flow/analyse/worst-bounds.js";
import type { WorstCase } from "../flow/analyse/worst-case.js";
import { resolveAgentLimits } from "../graph/agent-loop/limits.js";
import { callBoundOf, type CallBound } from "../models/call-bound.js";
import { directoryOf } from "../models/workflow-models.js";
import { workflowModelUsesOf } from "../models/resolution.js";
import { DEFAULT_TOOL_TIMEOUT } from "../tools/index.js";
import { durationLabel, spanLabel } from "../units/duration-label.js";
import type { AssembledWorkflow } from "../workflow.js";

/**
 * The worst case of a workflow in time and in output tokens (#1462, decisions 30 and 42), read from what
 * the assembly knows: an action by its timeout (its own, else `defaults.actions.timeout`), a code router
 * by the same cascade, an agent by `maxModelCalls` model calls over their providers' bounds and
 * `maxToolCalls` tool calls, a model router by one call. A pause (`@ExternalTask`) is listed apart with
 * its own timeout; queue, slot, 429 and claim waits have no declared bound and are not in any figure.
 */

/** What the figures do not cover yet: said next to them, so a number is never read as more than it is. */
export const NOT_COUNTED = [
  "the model calls of judges, guardrails, memory compaction and PII detection",
  "a tool's own timeout above 30 s",
  "queue, slot, 429 and claim waits",
] as const;

const none = (label: string): VisitBound => ({ time: 0, tokens: 0, rollback: 0, label });

/** An undo action's own timeout, else the cascade's; 0 for an action that has no undo. */
function undoTimeoutOf(compensator: Class | undefined, inherited: number | undefined): number {
  // no undo, no declaration: `declarationOf` answers `undefined` for no class, as for an undecorated one
  const declaration = declarationOf(compensator as Class);
  return declaration?.kind === ComponentKind.Action
    ? (declaration.options.timeout ?? inherited ?? 0)
    : 0;
}

/** The bound of one model call per `ModelUse` key (`agents.scout-agent`, `routers.main-router`). */
function callBoundsOf(bundle: AssembledWorkflow): ReadonlyMap<string, CallBound | undefined> {
  const directory = directoryOf(bundle.modelProviders);
  return new Map(workflowModelUsesOf(bundle).map((use) => [use.key, callBoundOf(use, directory)]));
}

/** What a workflow's nodes are weighed by: the cascade's timeout, each model call's bound by `ModelUse` key, its agents' limits. */
interface Weighing {
  readonly bundle: AssembledWorkflow;
  readonly calls: ReadonlyMap<string, CallBound | undefined>;
  readonly actionTimeout: number | undefined;
}

const timeoutBound = (timeout: number, rollback = 0): VisitBound => ({
  time: timeout,
  tokens: 0,
  rollback,
  label: `timeout ${durationLabel(timeout)}`,
});

/** An action takes its timeout, and its undo (if any) the undo action's. */
function actionBound(
  { actionTimeout }: Weighing,
  action: Extract<FlowNode["declaration"], { kind: ComponentKind.Action }>,
): VisitBound {
  const { timeout, compensateWith } = action.options;
  return timeoutBound(timeout ?? actionTimeout ?? 0, undoTimeoutOf(compensateWith, actionTimeout));
}

/** A model router makes one call; a code router takes the cascade's timeout. */
function routerBound(
  { calls, actionTimeout }: Weighing,
  name: string,
  options: RouterOptions,
): VisitBound {
  if (isCodeRouter(options)) return timeoutBound(options.timeout ?? actionTimeout ?? 0);
  const call = calls.get(`routers.${name}`);
  return call === undefined
    ? none("no bound")
    : { time: call.time, tokens: call.tokens, rollback: 0, label: `1 model call: ${call.label}` };
}

/** An agent makes up to `maxModelCalls` model calls and `maxToolCalls` tool calls (a tool at the default timeout: its own is not read). */
function agentBound({ bundle, calls }: Weighing, node: FlowNode): VisitBound {
  const call = calls.get(`agents.${node.name}`);
  if (call === undefined) return none("no bound");
  const { limits } = resolveAgentLimits(
    bundle.config.agents[node.name],
    bundle.config.defaults.tools?.maxToolCalls,
  );
  return {
    time: limits.modelCalls * call.time + limits.toolCalls * DEFAULT_TOOL_TIMEOUT,
    tokens: limits.modelCalls * call.tokens,
    rollback: 0,
    label:
      `${String(limits.modelCalls)} model calls (${call.label})` +
      ` + ${String(limits.toolCalls)} tool calls × ${durationLabel(DEFAULT_TOOL_TIMEOUT)}`,
  };
}

/** What one visit of each node of the workflow can take at most. */
export function visitBoundOfBundle(bundle: AssembledWorkflow): (node: FlowNode) => VisitBound {
  const weighing: Weighing = {
    bundle,
    calls: callBoundsOf(bundle),
    actionTimeout: bundle.config.defaults.actions?.timeout,
  };
  return (node) => {
    const { declaration } = node;
    if (declaration.kind === ComponentKind.Action) return actionBound(weighing, declaration);
    if (declaration.kind === ComponentKind.Router)
      return routerBound(weighing, node.name, declaration.options);
    if (declaration.kind === ComponentKind.Agent) return agentBound(weighing, node);
    return none("no work");
  };
}

/** The bounds of every start of the workflow, its own execution only. */
export function ownBoundsOfBundle(bundle: AssembledWorkflow): readonly OwnBounds[] {
  const { graph } = bundle.graph.analysis;
  const boundOf = visitBoundOfBundle(bundle);
  return graph.starts.map((start) => ownBoundsOf(graph, start, bundle.maxSteps, boundOf));
}

/** The pauses of one start's tree apart from its time: each `@ExternalTask` it can reach with its timeout. */
export function pausesOf(bundle: AssembledWorkflow): readonly string[] {
  const { graph } = bundle.graph.analysis;
  return [...graph.nodes.values()].flatMap((node) =>
    node.declaration.kind === ComponentKind.ExternalTask
      ? [`${node.name} waits up to ${spanLabel(node.declaration.options.target.timeout)}`]
      : [],
  );
}

/** One start's bounds over its tree: its own, plus what each child workflow it launches adds. */
export interface TreeBounds {
  readonly start: string;
  /** Milliseconds, or `undefined` when a child's bounds are not known here. */
  readonly time: number | undefined;
  readonly tokens: number | undefined;
  /** The longest rollback of the tree in milliseconds: every undo action's timeout along the longest path, a child's added. */
  readonly rollback: number | undefined;
  /** What the seconds are made of: the nodes that take time, then each child launched. */
  readonly parts: readonly string[];
  /** What the tokens are made of: the nodes that bill tokens, then each child launched. */
  readonly tokenParts: readonly string[];
  /** The pauses a start can reach, apart from `time`. */
  readonly pauses: readonly string[];
}

/** The workflows of an application by name, each with its starts' own bounds and its pauses. */
export type WorkflowBounds = ReadonlyMap<
  string,
  { readonly own: readonly OwnBounds[]; readonly pauses: readonly string[] }
>;

/** The bounds of every workflow of `bundles`, by workflow name. */
export function workflowBoundsOf(bundles: readonly AssembledWorkflow[]): WorkflowBounds {
  return new Map(
    bundles.map((bundle) => [
      bundle.graph.analysis.workflow,
      { own: ownBoundsOfBundle(bundle), pauses: pausesOf(bundle) },
    ]),
  );
}

/**
 * The own bounds a worst case stands on: the start itself at the root, and for a child the heaviest of its starts
 * in each measure (the worst case picks the child's start by executions, not by time, tokens or rollback).
 */
function ownOf(
  workflows: WorkflowBounds,
  worst: WorstCase,
  isRoot: boolean,
): OwnBounds | undefined {
  const found = workflows.get(worst.workflow)?.own ?? [];
  if (isRoot) return found.find((one) => one.start === worst.start);
  return found.reduce<OwnBounds | undefined>(
    (heaviest, one) =>
      heaviest === undefined
        ? one
        : {
            // the start, its parts and the rest are the first one's: only the three measures are read of a child
            ...heaviest,
            time: Math.max(one.time, heaviest.time),
            tokens: Math.max(one.tokens, heaviest.tokens),
            rollback: Math.max(one.rollback, heaviest.rollback),
          },
    undefined,
  );
}

interface Sum {
  readonly time: number;
  readonly tokens: number;
  readonly rollback: number;
  readonly parts: readonly string[];
  readonly tokenParts: readonly string[];
}

/** A worst case's time and tokens: its own execution plus each child edge — `count` runs, `atOnce` of them at a time. */
function sumOf(workflows: WorkflowBounds, worst: WorstCase, isRoot: boolean): Sum | undefined {
  const own = ownOf(workflows, worst, isRoot);
  if (own === undefined) return undefined;
  let total: Sum = {
    time: own.time,
    tokens: own.tokens,
    rollback: own.rollback,
    parts: own.parts,
    tokenParts: own.tokenParts,
  };
  for (const child of worst.children) {
    const below = sumOf(workflows, child.worst, false);
    if (below === undefined) return undefined;
    total = {
      time: total.time + Math.ceil(child.count / child.atOnce) * below.time,
      tokens: total.tokens + child.count * below.tokens,
      rollback: total.rollback + child.count * below.rollback,
      parts: [...total.parts, `${String(child.count)} × ${child.worst.workflow}`],
      tokenParts: [...total.tokenParts, `${String(child.count)} × ${child.worst.workflow}`],
    };
  }
  return total;
}

/** The workflows of a worst case's tree: its own, each child's, and theirs. */
const workflowsOfTree = (worst: WorstCase): readonly string[] => [
  worst.workflow,
  ...worst.children.flatMap((child) => workflowsOfTree(child.worst)),
];

/** The bounds of one start over its tree; `time` and `tokens` unknown when a child workflow is not among `workflows`. */
export function treeBoundsOf(workflows: WorkflowBounds, worst: WorstCase): TreeBounds {
  const total = sumOf(workflows, worst, true);
  const pauses = [
    ...new Set(workflowsOfTree(worst).flatMap((name) => workflows.get(name)?.pauses ?? [])),
  ];
  return {
    start: worst.start,
    time: total?.time,
    tokens: total?.tokens,
    rollback: total?.rollback,
    parts: total?.parts ?? [],
    tokenParts: total?.tokenParts ?? [],
    pauses,
  };
}
