import { ConfigError } from "../core/error-families/config-errors.js";
import { hasFileStore, ownFileRedactorOf, ownFileTranscriberOf } from "../files/assemble-files.js";
import { modelArbitersOf, type ModelArbiterUse } from "../flow/runtime/launch/runtime-launch.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import type { LoadedGuardrail } from "../guardrails/assembly.js";
import { resolvedModelProvidersOf, type WorkflowModels } from "../models/resolution.js";
import { providerNameViolations, providerRuleViolations } from "../models/provider-mode-rules.js";
import type { AssembledPii } from "../pii/assembly.js";
import type { AssembledWorkflow, RagEmbeddingUse, RerankerModelUse } from "../workflow.js";
import { ragEmbeddingProvidersOf, ragEmbeddingsOf } from "./rag.js";
import type { AgentsConfigOf } from "../config/types.js";
import { referencedModelProvidersOf, type ModelCascade } from "../models/model-cascade.js";
import { withModelProviders } from "../models/config-cascade.js";
import { modelResolverOf, type ModelResolver } from "../models/model-resolver.js";
import type { WorkflowDefaults, WorkflowOptions } from "../flow/decorators/workflow.js";
import type { Class, Provider } from "./injection.js";
import { componentOf } from "./metadata.js";
import { decisionTargetOfWorkflow } from "./decision-target.js";
import { rerankerModelsOf, rerankerPromptsOf } from "./rag-reranker.js";
import { arbiterPromptsOf } from "../flow/runtime/launch/arbiter-prompts.js";
import type { PromptLoader } from "./prompt-render.js";
import { checkProviderClasses } from "./assemble-checks.js";
import { judgesOf, type AssembledJudges } from "./judge-parts.js";
import type { AgentMeta, WorkflowMeta } from "./meta-types.js";
import type { AssembledReplyInterpreter } from "../channels/discovery.js";

/** The models of a workflow's policies: PII detections (#120) and guardrails (#120 PR 2). */
export interface PolicyModels {
  readonly pii: AssembledPii["detectors"];
  readonly guardrails: readonly LoadedGuardrail[];
}

/** The model-calling components besides config and routers: policies and reply interpreters. */
export interface ModelUsers extends PolicyModels {
  readonly replyInterpreters: readonly AssembledReplyInterpreter[];
  /** The knowledge bases' model rerankers (#703). */
  readonly rerankers: readonly RerankerModelUse[];
  /** The knowledge bases' embedding models (#1519). */
  readonly embeddings: readonly RagEmbeddingUse[];
  /** The model arbiters with their models resolved (#1313); none given: as declared. */
  readonly arbiters?: readonly ModelArbiterUse[];
}

/**
 * The workflow's model arbiters (#279), its reply interpreters (#267) and its model providers,
 * every model resolved to one — its policies' models (#120) too.
 */
export function modelPartsOf(
  owner: { readonly providers?: readonly Provider[] } | undefined,
  models: Pick<WorkflowModels, "config" | "routers">,
  graph: RuntimeGraph,
  users: ModelUsers,
  cascade: ModelCascade = {},
): Pick<
  AssembledWorkflow,
  | "arbiters"
  | "modelProviders"
  | "replyInterpreters"
  | "rerankers"
  | "embeddings"
  | "ownFileTranscriber"
  | "ownFileRedactor"
  | "hasFileStore"
> {
  const arbiters = users.arbiters ?? modelArbitersOf(graph.launches);
  const { replyInterpreters, rerankers, embeddings } = users;
  // a provider only a workflow or a component names is checked like a listed one (#1313)
  const referenced = referencedModelProvidersOf(cascade);
  const named = [
    ...providerRuleViolations(models.config.name, referenced),
    // one name, one class among every provider the workflow reaches: listed, named, a profile's, a fallback
    ...providerNameViolations(models.config.name, [...(owner?.providers ?? []), ...referenced]),
  ];
  if (named.length > 0) throw new ConfigError.GraphRules({ violations: named });
  return {
    arbiters,
    // the application lists its own `FileTranscriber` (#899): the built-in's model is no use then
    ownFileTranscriber: ownFileTranscriberOf(owner?.providers),
    ownFileRedactor: ownFileRedactorOf(owner?.providers),
    hasFileStore: hasFileStore(owner?.providers),
    replyInterpreters,
    rerankers,
    embeddings,
    modelProviders: resolvedModelProvidersOf(
      owner?.providers,
      {
        ...models,
        arbiters,
        pii: { detectors: users.pii },
        guardrails: { guardrails: users.guardrails },
        replyInterpreters,
        rerankers,
        embeddings,
      },
      referenced,
    ),
  };
}

/** The `modelProvider` each judge of the agents names itself (#1290). */
const judgeProvidersOf = (agents: readonly AgentMeta[]): readonly (Class | undefined)[] =>
  agents.flatMap((agent) =>
    (agent.judges ?? []).map((cls) => {
      const component = componentOf(cls);
      return component?.kind === "judge" ? component.meta.modelProvider : undefined;
    }),
  );

/** The levels a workflow's model providers come from: itself, its application, its agents and judges (#1313). */
export const modelCascadeOf = (
  bundle: Pick<WorkflowMeta, "modelCascade">,
  agents: readonly AgentMeta[],
): ModelCascade => ({
  ...bundle.modelCascade,
  components: [...agents.map((agent) => agent.modelProvider), ...judgeProvidersOf(agents)],
});

/** The levels over a component's own provider: the workflow's and its application's, with their default models (#1313). */
export const levelCascadeOf = (
  options: Pick<WorkflowOptions, "modelProvider" | "defaults">,
  owner: { readonly modelProvider?: Class; readonly defaults?: WorkflowDefaults } | undefined,
): ModelCascade => ({
  workflow: options.modelProvider,
  application: owner?.modelProvider,
  models: {
    workflow: options.defaults?.models?.model,
    application: owner?.defaults?.models?.model,
  },
});

/** The resolver of a workflow's model cascade: its levels and the providers its agents name. */
export const resolverOf = (
  bundle: Pick<WorkflowMeta, "name" | "modelCascade">,
  agents: readonly AgentMeta[],
): ModelResolver => modelResolverOf(bundle.name, modelCascadeOf(bundle, agents));

/** What a workflow's models are read from, and the policies' and channels' own. */
interface WorkflowModelParts {
  readonly owner:
    { readonly providers?: readonly Provider[]; readonly modelProvider?: Class } | undefined;
  readonly bundle: Pick<WorkflowMeta, "name" | "modelCascade">;
  readonly agents: readonly AgentMeta[];
  readonly config: WorkflowModels["config"];
  readonly routers: WorkflowModels["routers"];
  readonly graph: RuntimeGraph;
  /** Resolved every model of the workflow through its cascade so far (#1313). */
  readonly resolver: ModelResolver;
  /** The model arbiters' prompts as assembly read them, by arbiter name (#1347). */
  readonly modelPrompts: ModelPrompts;
}

/** What a run resolves later through the workflow's cascade. */
type CascadeReaders = Required<Pick<AssembledWorkflow, "decisionTargetOf" | "judgeLevels">>;

/** The workflow's model parts: its policies', interpreters' and rerankers' models resolved with its cascade (#1313). */
export const workflowModelPartsOf = (
  parts: WorkflowModelParts,
  users: Omit<ModelUsers, "rerankers" | "embeddings"> & {
    readonly rags: Parameters<typeof rerankerModelsOf>[0];
  },
): ReturnType<typeof modelPartsOf> & CascadeReaders => {
  const { owner, bundle, agents, config, routers, graph, resolver, modelPrompts } = parts;
  const { rags, ...rest } = users;
  // every model through its cascade; a model that resolves to nothing fails the assembly here
  const arbiters = modelArbitersOf(graph.launches, resolver, modelPrompts.arbiterPrompts);
  // the rerankers through the same resolver (bughunt 2026-11-25 #6): a profile's overlay reaches them
  const rerankers = rerankerModelsOf(
    rags,
    bundle.modelCascade ?? {},
    modelPrompts.rerankerPrompts,
    resolver,
  );
  resolver.check();
  const base = modelCascadeOf(bundle, agents);
  // the providers the components named and the cascade's own are all subject to the provider rules
  const cascade = {
    ...base,
    components: [
      ...(base.components ?? []),
      ...resolver.providers(),
      // a provider a @Rag names for its embeddings is part of the application, like one a component names (#1519)
      ...ragEmbeddingProvidersOf(rags),
    ],
  };
  return {
    decisionTargetOf: decisionTargetOfWorkflow(bundle.name, base, config),
    judgeLevels: { application: base.application, providerOverlays: base.providerOverlays },
    ...modelPartsOf(
      owner,
      { config, routers },
      graph,
      {
        ...rest,
        rerankers,
        embeddings: ragEmbeddingsOf(rags),
        arbiters,
      },
      cascade,
    ),
  };
};

/** The config with every model resolved through its cascade (#1313). */
export const cascadedConfigOf = (
  config: AgentsConfigOf<string>,
  bundle: Pick<WorkflowMeta, "modelCascade">,
  agents: readonly AgentMeta[],
  resolver: ModelResolver,
): AgentsConfigOf<string> => withModelProviders(config, modelCascadeOf(bundle, agents), resolver);

/** The model arbiters' and rerankers' prompts as assembly read them, by component name (#1347). */
export interface ModelPrompts {
  readonly arbiterPrompts: ReadonlyMap<string, string>;
  readonly rerankerPrompts: ReadonlyMap<string, string>;
}

/** The model arbiters' and model rerankers' prompts, read at assembly like every prompt (#1347). */
export async function modelPromptsOf(
  graph: RuntimeGraph,
  rags: readonly Class[],
  loader: PromptLoader,
): Promise<ModelPrompts> {
  return {
    arbiterPrompts: await arbiterPromptsOf(graph.launches, loader),
    rerankerPrompts: await rerankerPromptsOf(rags, loader),
  };
}

/** The workflow's provider classes, checked before the graph; then its judges and the arbiters' and rerankers' prompts. */
export async function checkedJudgesOf(
  bundle: WorkflowMeta,
  agents: readonly AgentMeta[],
  loader: PromptLoader,
  graph: RuntimeGraph,
  rags: readonly Class[],
): Promise<{ readonly judges: AssembledJudges; readonly modelPrompts: ModelPrompts }> {
  checkProviderClasses(bundle);
  const judges = await judgesOf(agents, loader);
  return { judges, modelPrompts: await modelPromptsOf(graph, rags, loader) };
}
