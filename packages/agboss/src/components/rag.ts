import { ConfigError } from "../core/error-families/config-errors.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import type { RagRuntime } from "../rag/rag-source.js";
import type { RecordedRerankerMeta } from "../rag/reranker.decorator.js";
import { RerankFailurePolicy, type KnowledgeSource } from "../rag/types.js";
import {
  declaresRetrieval,
  resolvedRetrievalOf,
  type ResolvedRagRetrievalPolicy,
} from "../rag/retrieval-policy.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { AgentsConfigOf } from "../config/types.js";
import { isModelProviderClass, modelProviderOf } from "../models/model-provider.decorator.js";
import type { RagEmbeddingUse } from "../workflow.js";
import type { Class, Token } from "./injection.js";
import { componentOf, requireComponent } from "./metadata.js";
import type { AgentMeta, WorkflowMeta } from "./meta-types.js";

export type RagMeta = Extract<ReturnType<typeof componentOf>, { kind: "rag" }>["meta"];

/** `[agent.duplicate-rag]`: one `@Rag` listed twice in one agent's `rag`. */
const duplicateRagViolations = (agents: readonly AgentMeta[]): RuleViolation[] =>
  agents.flatMap((agent) => {
    const twice = agent.rag?.filter((cls, index, rags) => rags.indexOf(cls) !== index) ?? [];
    return [...new Set(twice)].map((cls) =>
      violation(
        "agent.duplicate-rag",
        `@Agent "${agent.name}": ${cls.name} is listed twice in rag — list it once`,
        [agent.name],
      ),
    );
  });

/**
 * The `@Rag` classes of a workflow, checked: the agents' `rag` (context injection) and the ones the
 * workflow's tools inject (`deps`), each once.
 */
export function ragClassesOf(
  bundle: WorkflowMeta,
  agents: readonly AgentMeta[],
  tools?: readonly Class[],
): Class[] {
  const duplicates = duplicateRagViolations(agents);
  if (duplicates.length > 0) throw new ConfigError.GraphRules({ violations: duplicates });
  const listed = agents.flatMap((agent) => agent.rag ?? []);
  for (const cls of listed) {
    if (componentOf(cls)?.kind !== "rag") {
      throw new ConfigError.Component({
        message: `@Workflow "${bundle.name}": ${cls.name} in an agent's rag is not a @Rag`,
      });
    }
  }
  const injected =
    tools?.flatMap((cls) => {
      const found = componentOf(cls);
      const deps: readonly Token[] | undefined =
        found?.kind === "tool" ? found.meta.deps : undefined;
      return deps?.filter(isRagClass) ?? [];
    }) ?? [];
  return [...new Set([...listed, ...injected])];
}

/** Whether a dependency is a `@Rag` class: a token that is no class has no record, as a class that is none. */
const isRagClass = (dep: Token): dep is Class => componentOf(dep)?.kind === "rag";

export const ragMeta = (cls: Class): RagMeta => requireComponent(cls, "rag", "workflowOf").meta;

/** The `@Rag` classes the workflow uses: scope declared, reranking checked (lazily). */
export async function checkedRagClassesOf(
  bundle: WorkflowMeta,
  agents: readonly AgentMeta[],
  tools?: readonly Class[],
): Promise<Class[]> {
  const rags = ragClassesOf(bundle, agents, tools);
  if (rags.length > 0) (await lazyLoad(import("../rag/rag-checks.js"))).checkRags(rags);
  return rags;
}

/** A knowledge base's reranking as its config entry says it. */
export interface RagRerankSetting {
  readonly reranker: string;
  readonly candidates: number;
  readonly onFailure: RerankFailurePolicy;
}

/** A knowledge base's reranker class and its meta; none without `reranker`, or when it is no reranker. */
export const rerankedBy = (
  meta: RagMeta,
): { readonly cls: Class; readonly meta: RecordedRerankerMeta } | undefined => {
  const { reranker } = meta;
  if (reranker === undefined) return undefined;
  const found = componentOf(reranker);
  return found?.kind === "reranker" ? { cls: reranker, meta: found.meta } : undefined;
};

/** A knowledge base's reranking for describe and `configHash`. */
const rerankSettingOf = (meta: RagMeta): { readonly rerank?: RagRerankSetting } => {
  const reranked = rerankedBy(meta);
  if (reranked === undefined) return {};
  const { name, candidates, onFailure = RerankFailurePolicy.FailStep } = reranked.meta;
  return { rerank: { reranker: name, candidates, onFailure } };
};

/** A knowledge base's embedding model for describe and `configHash` (#1519); none without `embeddingModel`. */
const embeddingSettingOf = (
  cls: Class,
): { readonly embedding?: { model: string; dimensions?: number; provider?: string } } => {
  const [use] = ragEmbeddingsOf([cls]);
  if (use === undefined) return {};
  const { model, dimensions, modelProvider } = use;
  return {
    embedding: {
      model,
      ...(dimensions === undefined ? {} : { dimensions }),
      ...(modelProvider === undefined ? {} : { provider: modelProvider }),
    },
  };
};

/**
 * How a knowledge base retrieves (#1551), every default set: its `retrieval`, else a dense retrieval on its
 * `embeddingModel`, else a lexical one. Reads a checked declaration (`[rag.invalid-retrieval]` at assembly).
 */
export function retrievalOf(cls: Class): ResolvedRagRetrievalPolicy {
  const meta = ragMeta(cls);
  const candidates = rerankedBy(meta)?.meta.candidates;
  return resolvedRetrievalOf({ ...meta, ...(candidates === undefined ? {} : { candidates }) });
}

/** A knowledge base's retrieval for describe and `configHash` (#1551); none when it declares none (lexical). */
const retrievalSettingOf = (cls: Class): { readonly retrieval?: ResolvedRagRetrievalPolicy } =>
  declaresRetrieval(ragMeta(cls)) ? { retrieval: retrievalOf(cls) } : {};

/** An agent's knowledge bases as config entries (describe, profiles, `configHash`). */
export const ragSettings = (
  agent: AgentMeta,
): AgentsConfigOf<string>["agents"][string]["rag"] & {} =>
  (agent.rag ?? []).map((cls) => {
    const meta = ragMeta(cls);
    const { name, topK, scope } = meta;
    return {
      name,
      topK,
      scope,
      ...rerankSettingOf(meta),
      ...embeddingSettingOf(cls),
      ...retrievalSettingOf(cls),
    };
  });

/**
 * A knowledge base's embedding model and `dimensions` (#1519, #1551): its `retrieval`'s dense arm, else its
 * `embeddingModel` (which assembly holds equal to the dense arm when both are set).
 */
const embeddingOf = (
  meta: RagMeta,
): { readonly embeddingModel?: string; readonly dimensions?: number } => {
  const { retrieval } = meta;
  // a JS caller's malformed policy has no dense arm to read: assembly reports it
  const dense =
    retrieval !== undefined && retrieval.mode !== "lexical"
      ? (retrieval.dense as unknown)
      : undefined;
  if (typeof dense === "object" && dense !== null) {
    const { embeddingModel, dimensions } = dense as {
      readonly embeddingModel?: string;
      readonly dimensions?: number;
    };
    return {
      ...(embeddingModel === undefined ? {} : { embeddingModel }),
      ...(dimensions === undefined ? {} : { dimensions }),
    };
  }
  return {
    ...(meta.embeddingModel === undefined ? {} : { embeddingModel: meta.embeddingModel }),
    ...(meta.dimensions === undefined ? {} : { dimensions: meta.dimensions }),
  };
};

/**
 * The embedding models of knowledge bases (#1519), each `@Rag` that names one (its `embeddingModel` or its
 * `retrieval`'s dense arm, #1551): its name, model, `dimensions` and the `name` of the provider it names
 * (`embeddingProvider`, read off its `@ModelProvider`).
 */
export const ragEmbeddingsOf = (rags: readonly Class[]): readonly RagEmbeddingUse[] =>
  rags.flatMap((cls) => {
    const meta = ragMeta(cls);
    const { name, embeddingProvider } = meta;
    const { embeddingModel, dimensions } = embeddingOf(meta);
    if (embeddingModel === undefined) return [];
    const named = providerNameOf(embeddingProvider);
    return [
      {
        name,
        model: embeddingModel,
        ...(named === undefined ? {} : { modelProvider: named }),
        ...(dimensions === undefined ? {} : { dimensions }),
      },
    ];
  });

/** The `@ModelProvider` classes knowledge bases name for their embeddings (`embeddingProvider`, #1519). */
export const ragEmbeddingProvidersOf = (rags: readonly Class[]): readonly Class[] =>
  rags.flatMap((cls) => {
    const { embeddingProvider } = ragMeta(cls);
    return isModelProviderClass(embeddingProvider) ? [embeddingProvider] : [];
  });

/** The `name` of a `@ModelProvider` class; none for a class that is no provider (assembly reports it). */
const providerNameOf = (cls: unknown): string | undefined =>
  isModelProviderClass(cls) ? modelProviderOf(cls).name : undefined;

/** The `@RagReranker` classes of knowledge bases, for the container. */
export const rerankerClassesOf = (rags: readonly Class[]): Class[] =>
  rags.flatMap((cls) => {
    const reranker = ragMeta(cls).reranker;
    return reranker === undefined ? [] : [reranker];
  });

/** Context mode: per agent, the knowledge bases the core retrieves from before the agent runs. */
export function contextSources(
  agents: readonly AgentMeta[],
  runtimeOf: (cls: Class) => RagRuntime,
): ReadonlyMap<string, readonly KnowledgeSource[]> {
  return new Map(
    agents.map((agent) => [
      agent.name,
      (agent.rag ?? []).map((cls): KnowledgeSource => {
        const { name, topK, retrieve, retrieval } = runtimeOf(cls);
        return { name, topK, retrieve, ...(retrieval === undefined ? {} : { retrieval }) };
      }),
    ]),
  );
}
