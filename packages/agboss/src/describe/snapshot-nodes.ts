import { toolInterceptorsAt } from "./tool-interceptors.js";
import { memoryPlanOf, readerOf } from "../memory/plan.js";
import type { UncompactedTurns } from "../memory/memory.decorator.js";
import { promptTextOf } from "../components/prompt-render.js";
import type { RagScope } from "../rag/types.js";
import { DecidedBy, isCodeRouter, routesOf } from "../flow/decorators/router.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import type { RuntimeNode } from "../flow/runtime/graph-model.js";
import {
  componentIoOf,
  describedIoOf,
  nodeRecordOf,
  type DescribedShape,
} from "../flow/runtime/join-keys.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { resolveAgentLimits, resolveLoopPolicy } from "../graph/agent-loop/index.js";
import { reasoningLabel, reasoningOfThinking } from "../models/reasoning.js";
import { resolvedModelUsesOf } from "../models/resolution.js";
import { piiPolicyMetaOf } from "../pii/policy-checks.js";
import type { AssembledWorkflow } from "../workflow.js";
import { defaultMaxResultSizeOf } from "../tools/index.js";
import { filesSnapshotOf, type AgentFilesSnapshot } from "./files.js";
import { guardrailsAt, type ElementGuardrailsSnapshot } from "./guardrails.js";

export type { ElementGuardrailsSnapshot };
import { actionSnapshotOf, type ActionSnapshot } from "./compensation.js";

/** One agent's settings in the assembled config. */
type AgentSettings = AssembledWorkflow["config"]["agents"][string];

/**
 * Every node of a workflow as data (#268 S92 / S93, `agboss describe --json`): its name, kind, join
 * keys (`promptHash`, `schemaHash`), what it reads and writes, and — an agent's internals — its
 * model and provider, reasoning, limits, memory, tools, knowledge bases, the guardrails and PII
 * policies in effect after the application → workflow → agent cascade, its judges and its
 * instructions; a router's `decidedBy`, model, instructions and routes with their policies; an
 * action's `compensateWith` / `committedBy` (#339).
 */

/** One knowledge base of an agent (whose content it serves). */
export interface RagSnapshot {
  readonly name: string;
  readonly topK: number;
  readonly scope: RagScope;
}

/** An agent's spin protection as its loop reads it (#1525): the thresholds, the window, the tools never counted. */
export interface LoopPolicySnapshot {
  readonly identicalCalls?: { readonly remindAt?: number; readonly failAt: number };
  readonly consecutiveErrors?: { readonly remindAt?: number; readonly failAt: number };
  readonly windowSize: number;
  readonly ignoreTools: readonly string[];
}

/** An agent's internals. */
export interface AgentSnapshot {
  readonly model: string;
  /** The model provider its model resolves to (#266). */
  readonly provider: string;
  readonly reasoning: string;
  /** `undefined` only where assembly refuses (`[limits.max-tokens-required]`, #1462). */
  readonly maxTokens: number | undefined;
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  /** Its declared spin protection, resolved (#1525): only an agent that declares one. */
  readonly loopPolicy?: LoopPolicySnapshot;
  /** What its model reads of one tool result (a tool without its own) and knowledge block, in bytes (#336). */
  readonly maxResultSize: number;
  readonly uncompactedTurns: UncompactedTurns;
  readonly memory?: string;
  readonly tools: readonly string[];
  readonly rag: readonly RagSnapshot[];
  readonly guardrails: ElementGuardrailsSnapshot;
  /** Its tool interceptors per tool, outer first (#384); only an agent that has one. */
  readonly toolInterceptors?: Readonly<Record<string, readonly string[]>>;
  readonly piiPolicies: readonly string[];
  /** Its model's files (#899): only an agent that opted in. */
  readonly files?: AgentFilesSnapshot;
  readonly judges: readonly string[];
  readonly maxRetries: number;
  /** The instructions its model reads, as rendered (what `promptHash` hashes). */
  readonly instructions: string;
}

/** One route of a router. */
export interface RouteSnapshot {
  readonly target: string;
  readonly prompt?: string;
}

/** A router's internals. */
export interface RouterSnapshot {
  readonly decidedBy: DecidedBy;
  readonly model?: string;
  readonly provider?: string;
  readonly instructions?: string;
  readonly guardrails?: ElementGuardrailsSnapshot;
  readonly piiPolicies?: readonly string[];
  readonly routes: readonly RouteSnapshot[];
}

/** One node of the flow. */
export interface NodeSnapshot {
  readonly name: string;
  readonly kind: ComponentKind;
  readonly description?: string;
  readonly promptHash: string | undefined;
  readonly schemaHash: string | undefined;
  readonly input?: DescribedShape;
  readonly output?: DescribedShape;
  readonly maxVisits?: number;
  readonly agent?: AgentSnapshot;
  readonly router?: RouterSnapshot;
  /** An action's `compensateWith` / `committedBy` (#339). */
  readonly action?: ActionSnapshot;
}

/** Who serves each model of the workflow, by its use's key (`agents.<name>`, `routers.<name>`). */
const providersOf = (bundle: AssembledWorkflow): ReadonlyMap<string, string> =>
  new Map(resolvedModelUsesOf(bundle).map((use) => [use.key, use.provider]));

const piiPoliciesAt = (bundle: AssembledWorkflow, element: string): readonly string[] =>
  (bundle.pii?.byElement.get(element) ?? []).map((cls) => piiPolicyMetaOf(cls)?.name ?? cls.name);

/** An agent's model settings: its model and provider, reasoning, output ceiling and limits. */
function modelSettingsOf(
  bundle: AssembledWorkflow,
  name: string,
  agent: AgentSettings,
  providers: ReadonlyMap<string, string>,
) {
  const { defaults } = bundle.config;
  const { limits } = resolveAgentLimits(agent, defaults.tools?.maxToolCalls);
  const thinking = agent.thinking ?? defaults.models.thinking;
  return {
    model: agent.model,
    provider: providers.get(`agents.${name}`) ?? "",
    reasoning: thinking === undefined ? "provider" : reasoningLabel(reasoningOfThinking(thinking)),
    maxTokens: agent.maxTokens ?? defaults.models.maxTokens,
    maxModelCalls: limits.modelCalls,
    maxToolCalls: limits.toolCalls,
    ...loopPolicyOf(agent, limits.toolCalls),
    maxResultSize: defaultMaxResultSizeOf(defaults.tools?.maxResultSize),
  };
}

/** An agent's resolved loop policy, when it declares one (#1525). */
function loopPolicyOf(
  agent: AgentSettings,
  toolCalls: number,
): { readonly loopPolicy?: LoopPolicySnapshot } {
  const loopPolicy = resolveLoopPolicy(agent.loopPolicy, toolCalls);
  return loopPolicy === undefined ? {} : { loopPolicy };
}

function agentOf(
  bundle: AssembledWorkflow,
  name: string,
  providers: ReadonlyMap<string, string>,
): AgentSnapshot | undefined {
  const agent = bundle.config.agents[name];
  if (agent === undefined) return undefined;
  const reader = readerOf(memoryPlanOf(bundle.config, bundle.memories), name);
  return {
    ...modelSettingsOf(bundle, name, agent, providers),
    uncompactedTurns: reader.window,
    ...(reader.compaction === undefined ? {} : { memory: reader.compaction.name }),
    tools: agent.tools ?? [],
    rag: (agent.rag ?? []).map(({ name, topK, scope }) => ({ name, topK, scope })),
    guardrails: guardrailsAt(bundle, name),
    ...toolInterceptorsAt(bundle, name),
    piiPolicies: piiPoliciesAt(bundle, name),
    ...(agent.files === undefined ? {} : { files: filesSnapshotOf(agent.files) }),
    judges: agent.judges ?? [],
    maxRetries: agent.maxRetries ?? 0,
    instructions: promptTextOf(Reflect.get(bundle.prompts, name)) ?? "",
  };
}

function routerOf(
  bundle: AssembledWorkflow,
  node: RuntimeNode,
  providers: ReadonlyMap<string, string>,
): RouterSnapshot | undefined {
  if (node.declaration.kind !== ComponentKind.Router) return undefined;
  const { options } = node.declaration;
  const loaded = bundle.routers.find((router) => router.name === node.id);
  const routes = routesOf(options).map((route) => {
    const target = declarationOf(route.target)?.options.name ?? route.target.name;
    const prompt = loaded?.routes.find((loadedRoute) => loadedRoute.option === target)?.condition;
    return {
      target,
      ...(prompt === undefined ? {} : { prompt }),
    };
  });
  if (isCodeRouter(options) || loaded === undefined) return { decidedBy: DecidedBy.Code, routes };
  return {
    decidedBy: DecidedBy.Model,
    model: loaded.model,
    provider: providers.get(`routers.${node.id}`) ?? "",
    instructions: loaded.instructions,
    guardrails: guardrailsAt(bundle, node.id),
    piiPolicies: piiPoliciesAt(bundle, node.id),
    routes,
  };
}

const descriptionOf = (node: RuntimeNode): string | undefined =>
  "description" in node.declaration.options &&
  typeof node.declaration.options.description === "string"
    ? node.declaration.options.description
    : undefined;

/** Every node of the workflow, in the graph's order. */
export function nodesOf(bundle: AssembledWorkflow): readonly NodeSnapshot[] {
  const providers = providersOf(bundle);
  return [...bundle.graph.nodes.values()].map((node) => {
    const record = nodeRecordOf(node, bundle);
    const description = descriptionOf(node);
    const agent =
      node.kind === ComponentKind.Agent ? agentOf(bundle, node.id, providers) : undefined;
    const router = routerOf(bundle, node, providers);
    const action = actionSnapshotOf(node);
    return {
      name: record.name,
      kind: record.kind,
      ...(description === undefined ? {} : { description }),
      promptHash: record.promptHash,
      schemaHash: record.schemaHash,
      ...describedIoOf(componentIoOf(node.declaration)),
      ...(node.maxVisits === undefined ? {} : { maxVisits: node.maxVisits }),
      ...(agent === undefined ? {} : { agent }),
      ...(router === undefined ? {} : { router }),
      ...(action === undefined ? {} : { action }),
    };
  });
}
