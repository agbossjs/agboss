import { byName } from "../core/order.js";
import { compactionPromptTexts } from "../prompts/compaction.js";
import type { AssembledMemories } from "../memory/assembly.js";
import { memorySnapshot } from "../memory/snapshot.js";
import { ragPromptTexts } from "../prompts/rag.js";
import { routerLaunchPromptTexts } from "../prompts/router-launch.js";
import { arbiterPromptTexts } from "../prompts/arbiter.js";
import { guardrailPromptTexts } from "../prompts/guardrail.js";
import { arbiterModelsOf, arbitersOf, arbiterTexts } from "./arbiter-snapshot.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { routerPromptTexts } from "../routers/index.js";
import { versionOf } from "../turns/index.js";
import { byComponentName, flowLines } from "../flow/print.js";
import type { AgentExecutionDeps } from "./types.js";

import type { AgentsConfigOf } from "../config/types.js";
import { stripFunctions } from "./strip-functions.js";
import { componentModels, withoutOperational } from "./operational-config.js";
import type { AssembledToolInterceptors } from "../tool-interceptors/assembly.js";
import { effectsOfGraph } from "../describe/effects.js";
import {
  guardrailSnapshot,
  toolInterceptorSnapshot,
  toolPromptSnapshot,
} from "./policy-snapshots.js";
import { transportSnapshot } from "./transport-snapshot.js";
import {
  featureSetPrompts,
  guardrailModels,
  guardrailPrompts,
  interpreterPrompts,
  rerankerPrompts,
} from "./prompt-snapshot.js";
import { fileProcessorSnapshot } from "./file-snapshot.js";
import { handedDownSnapshot } from "./pii-snapshot.js";
import type { Class } from "../components/injection.js";
import { childClassesOf } from "../flow/analyse/child-workflow.js";
import {
  agentFramePromptTexts,
  elementFingerprintsOf,
  type FingerprintDeps,
} from "./fingerprints.js";
import { promptTextOf } from "../components/prompt-render.js";
import type { LoadedRouter } from "../flow/runtime/routers.js";
import {
  modelGuardrailsOf,
  type LoadedGuardrail,
  type LoadedModelGuardrail,
} from "../guardrails/loaded.js";

/** A prompt as hashed: its rendered text (never the files' paths). */
const hashedText = (input: unknown): string => promptTextOf(input) ?? "";

const agentTexts = (prompts: Readonly<Record<string, unknown>>): Record<string, string> =>
  Object.fromEntries(Object.entries(prompts).map(([name, input]) => [name, hashedText(input)]));

/** Routers with their instructions and route conditions as rendered text. */
const routerTexts = (routers: readonly LoadedRouter[]) =>
  routers.map((router) => ({
    ...router,
    instructions: hashedText(router.instructions),
    routes: router.routes.map((route) => ({ ...route, condition: hashedText(route.condition) })),
  }));

/** What one workflow's snapshot is made of: its assembly (`AssembledWorkflow`) or its run deps. */
export type SnapshotSource<TName extends string = string> = Pick<
  AgentExecutionDeps<TName>,
  | "config"
  | "prompts"
  | "graph"
  | "maxSteps"
  | "routers"
  | "memories"
  | "modelProviders"
  | "ownFileRedactor"
  | "ownFileTranscriber"
  | "replyInterpreters"
  | "rerankers"
  | "featureSets"
> & {
  readonly guardrails?: { readonly guardrails: readonly LoadedGuardrail[] } | undefined;
  readonly pii?: FingerprintDeps["pii"];
  readonly toolInterceptors?: AssembledToolInterceptors | undefined;
};

/**
 * The snapshot sources of the child workflows of an application by class (#336): its run deps'
 * `childDepsOf`, or its assembled workflows (`childSourcesIn`) where nothing runs (`describe`).
 */
export type ChildSnapshotSources = (workflow: Class) => SnapshotSource | undefined;

/** A workflow's snapshot, and how its children's are found (default: its deps' `childDepsOf`). */
export type SnapshotDeps<TName extends string> = SnapshotSource<TName> & {
  readonly childDepsOf?: ChildSnapshotSources | undefined;
};

/** The children of an application's assembled workflows, by class: every workflow it assembled. */
export function childSourcesIn(workflows: readonly SnapshotSource[]): ChildSnapshotSources {
  const byClass = new Map<Class, SnapshotSource>(
    workflows.map((workflow) => [workflow.graph.type, workflow]),
  );
  return (workflow) => byClass.get(workflow);
}

/**
 * Everything a run's behaviour depends on in one workflow's own config and prompts: the config, the
 * flow, the texts each model is sent (normalised, #120) and, per agent and model router, what its
 * model reads that its decorator does not say (`elements`, #120 PR 4), and the framework's own
 * texts (`frame`).
 */
const ownSnapshot = <TName extends string>(
  deps: SnapshotSource<TName>,
): Record<string, unknown> => ({
  // without the operational limits (#1318): a profile tunes them, a paused run still resumes
  config: stripFunctions(withoutOperational(deps.config)),
  flow: flowLines(deps.graph.flow, byComponentName),
  routers: routerTexts(deps.routers),
  prompts: agentTexts(deps.prompts),
  elements: elementFingerprintsOf(deps),
  // what a repeat of each tool and action does (#1459): a changed statement is a changed build
  effects: effectsOfGraph(deps.graph),
  frame: framePrompts(deps.graph, deps.memories, modelGuardrailsOf(deps.guardrails)),
  // the compactions (#120 PR 3): only a workflow that has one, so the others keep their hash
  ...memorySnapshot(deps.memories),
  // the reply interpreters' instructions (#1347c): only a workflow that has a model one
  ...interpreterPrompts(deps.replyInterpreters),
  // the model rerankers' prompts (#1347): only a workflow that has one
  ...rerankerPrompts(deps.rerankers),
  // the feature sets (#1703): only a workflow that has one
  ...featureSetPrompts(deps.featureSets),
  // the guardrails (#120): only a workflow that has one, so the others keep their hash
  ...guardrailSnapshot(deps.guardrails?.guardrails ?? []),
  // the tool interceptors (#384): only a workflow that has one, so the others keep their hash
  ...toolInterceptorSnapshot(deps.toolInterceptors),
  // the tools' own words for their models (#1527): likewise
  ...toolPromptSnapshot(deps.graph),
  // transport providers (#385): likewise
  ...transportSnapshot(deps.modelProviders),
  // the application's own file redactor and transcriber (#1269): likewise
  ...fileProcessorSnapshot(deps),
  // what it hands down to its children (#1150): only a workflow that launches one and has a list
  ...handedDownSnapshot(deps),
});

/**
 * Every child workflow reachable from a workflow's flow (#336), depth first, each once, by name with
 * its own snapshot — never itself (a recursive workflow is hashed once, as the root), never
 * the workflow itself; a child `children` does not know is left out.
 */
function childSnapshotsOf(
  root: SnapshotSource,
  children: ChildSnapshotSources | undefined,
): readonly (readonly [string, unknown])[] {
  if (children === undefined) return [];
  const seen = new Set<Class>([root.graph.type]);
  const found: (readonly [string, unknown])[] = [];
  const visit = (source: SnapshotSource): void => {
    for (const workflow of childClassesOf(source.graph.flow)) {
      if (seen.has(workflow)) continue;
      seen.add(workflow);
      const child = children(workflow);
      if (child === undefined) continue;
      found.push([child.config.name, ownSnapshot(child)]);
      visit(child);
    }
  };
  visit(root);
  return [...found].sort(([left], [right]) => byName(left, right));
}

/**
 * What `configHash` hashes: the workflow's own snapshot and, for a workflow that launches child
 * workflows, `children` — every child reachable from its flow, recursively, each once by name
 * (#336: a child's change is a change of its root; a workflow without children keeps its hash).
 */
export const configSnapshot = <TName extends string>(
  deps: SnapshotDeps<TName>,
  children: ChildSnapshotSources | undefined = deps.childDepsOf,
): unknown => {
  const known = childSnapshotsOf(deps, children);
  return {
    ...ownSnapshot(deps),
    ...(known.length === 0 ? {} : { children: Object.fromEntries(known) }),
  };
};

/**
 * The framework's texts a workflow's models read (#120: part of the assembled prompt): the routers',
 * the agent loop's, the knowledge bases' framing; a launch router's, a compaction's, an arbiter's
 * and a guardrail's only where there is one.
 */
const framePrompts = (
  graph: RuntimeGraph,
  compactions: AssembledMemories | undefined,
  guardrails: readonly LoadedModelGuardrail[],
): object => ({
  routers: routerPromptTexts,
  agentLoop: agentFramePromptTexts,
  rag: ragPromptTexts,
  // a router before a launch (#273 S23): only a workflow that has one
  ...(graph.launches.some((launch) => launch.launch.isRouterLaunch)
    ? { routerLaunch: routerLaunchPromptTexts }
    : {}),
  ...(summarisingOf(compactions).length === 0 ? {} : { compactionFrame: compactionPromptTexts }),
  ...(arbiterTexts(graph).length === 0 ? {} : { arbiterFrame: arbiterPromptTexts }),
  ...(guardrails.length === 0 ? {} : { guardrailFrame: guardrailPromptTexts }),
});

/** The compactions that write summaries (their prompt is not `""`). */
const summarisingOf = (compactions: AssembledMemories | undefined) =>
  (compactions?.memories ?? []).filter((c) => c.prompt !== "");

/** The compactions' prompts (#120 PR 3) in the prompt version, only where one writes summaries. */
function compactionPrompts(compactions: AssembledMemories | undefined): object {
  const summarising = summarisingOf(compactions);
  return summarising.length === 0
    ? {}
    : { compactions: summarising.map(({ name, prompt }) => ({ name, prompt })) };
}

/** Prompt and model versions of the current configuration — stored with every Turn. */
export function executionVersions<TName extends string>(
  deps: AgentExecutionDeps<TName>,
): {
  readonly promptVersion: string;
  readonly modelVersion: string;
  readonly configVersion: string;
  readonly configHash: string;
} {
  const guardrails = modelGuardrailsOf(deps.guardrails);
  const operational = withoutOperational(deps.config) as AgentsConfigOf<string>;
  return {
    promptVersion: versionOf({
      agents: agentTexts(deps.prompts),
      flowRouters: routerTexts(deps.routers).map(({ name, instructions, routes }) => ({
        name,
        instructions,
        routes,
      })),
      ...framePrompts(deps.graph, deps.memories, guardrails),
      ...compactionPrompts(deps.memories),
      // model arbiters (#279): only a workflow that has one
      ...(arbiterTexts(deps.graph).length === 0
        ? {}
        : { arbiters: arbiterTexts(deps.graph, arbitersOf(deps)) }),
      ...guardrailPrompts(guardrails),
      ...interpreterPrompts(deps.replyInterpreters),
      ...rerankerPrompts(deps.rerankers),
      // the set versions (#1703): a changed feature is a changed prompt
      ...featureSetPrompts(deps.featureSets),
    }),
    modelVersion: versionOf({
      defaults: operational.defaults,
      routers: deps.routers.map(({ name, model }) => ({ name, model })),
      // the arbiters' models, never their prompts: those are the prompt version's
      ...(arbitersOf(deps).length === 0 ? {} : { arbiters: arbiterModelsOf(deps) }),
      agents: operational.agents,
      // every other model-backed component too: the judges' and the compactions' models
      ...componentModels(operational),
      ...guardrailModels(guardrails),
    }),
    configVersion: deps.config.version,
    configHash: versionOf(configSnapshot(deps)),
  };
}
