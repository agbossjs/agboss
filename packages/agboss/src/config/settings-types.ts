/**
 * The settings types of a workflow's config (#895), written out: what `AgentsConfig`, `AgentSettings`
 * & co. are, no `z.infer` of a schema — so the zod version and the shape of a schema are no part of
 * the public API. `config/types.ts` keeps the schemas internal; tests/config/settings-types.test.ts
 * checks that each pair is the same type, so the two cannot drift.
 */
import type { ResolvedModelFiles } from "../files/file-settings.js";
import type { CompactionStrategy } from "../memory/memory.decorator.js";
import type { ModelKind } from "../models/model-kind.js";
import type { CachedPart, CacheRetention } from "../models/prompt-caching.js";
import type { ReasoningEffort } from "../models/reasoning.js";
import type { EmptyIndexPolicy, RagScope, RerankFailurePolicy } from "../rag/types.js";
import type { TurnLimit } from "./types.js";

/** An output ceiling: a whole number of tokens from 1 (#1462: no "what the model allows"). */
export type MaxTokens = number;

/**
 * A component's reasoning: "none" = off, `{ budgetTokens }`, or a `Reasoning` value
 * (`@agboss/core/models`) — every way of thinking has a bound (#1462).
 */
export type Thinking =
  | "none"
  | { budgetTokens: number }
  | {
      kind: "on";
      effort?: ReasoningEffort | undefined;
      budget?: { tokens: number } | undefined;
    }
  | { kind: "off" };

/** A component's prompt caching: true = the provider's, false = off, or a `PromptCaching` value. */
export type CacheSetting =
  | boolean
  | {
      kind: "on";
      retention: CacheRetention;
      cachedParts: readonly CachedPart[];
      key?: string | undefined;
    }
  | { kind: "off" };

/** A chat model's settings: its name, and what it overrides of the defaults. */
export interface ModelSettings {
  model: string;
  temperature?: number | undefined;
  maxTokens?: MaxTokens | undefined;
  thinking?: Thinking | undefined;
  cache?: CacheSetting | undefined;
  /** The `@ModelProvider` this model is served from, by `name` (#1313); absent = by `serves`. */
  modelProvider?: string | undefined;
  /** A provider's pinned or observed version of `model` (#1466): part of a judge's model identity. */
  modelSnapshot?: string | undefined;
  /** The provider has no `cost`: a call left unpriced is `CostSource.Unpriced` (#1313). */
  unpriced?: true | undefined;
}

/**
 * A `@Memory` that compacts, by name: its strategy and — when it writes summaries — its model, how
 * many turns gather before a compaction, and for a queue how many summaries are kept.
 */
export interface CompactionSettings {
  strategy: CompactionStrategy | "custom";
  model?: ModelSettings | undefined;
  turnsBetweenCompactions?: number | undefined;
  summaryQueueLength?: number | undefined;
}

/** When a spin counts (#1525): the reminder's count and the failing one. */
export interface SpinThresholdSettings {
  remindAt?: number | undefined;
  failAt: number;
}

/** An agent's spin protection as the config holds it (#1525): its tools to ignore by name. */
export interface LoopPolicySettings {
  identicalCalls?: SpinThresholdSettings | undefined;
  consecutiveErrors?: SpinThresholdSettings | undefined;
  windowSize?: number | undefined;
  ignoreTools?: string[] | undefined;
}

/** One agent's settings: its model, tools, judges, knowledge bases and memory. */
export interface AgentSettings extends ModelSettings {
  description: string;
  /** Tool names from the registry. */
  tools?: string[] | undefined;
  /** How many recent turns of the thread the agent sees in full. */
  uncompactedTurns?: number | TurnLimit.All | undefined;
  /** Model calls per call of the agent; crossing it fails the run. */
  maxModelCalls?: number | undefined;
  /** Tool calls per call of the agent; crossing it fails the run. */
  maxToolCalls?: number | undefined;
  /**
   * Its spin protection (#1525): its own `executionLimits.loopPolicy`, else its workflow's
   * `defaults.tools.loopPolicy`, ignored tools by name; absent = its loop is never guarded.
   */
  loopPolicy?: LoopPolicySettings | undefined;
  /** Judges of the agent's reply (names in `judges`), and how often a rejected reply is retried. */
  judges?: string[] | undefined;
  maxRetries?: number | undefined;
  /** Files for the agent's model (#899), every level applied; absent = no byte goes to the model. */
  files?: ResolvedModelFiles | undefined;
  /** Knowledge bases the agent uses: name, scope and passages per retrieval. */
  rag?:
    | {
        name: string;
        topK: number;
        scope: RagScope;
        /** Present when a search of an index with no documents goes on (`Continue`). */
        onEmptyIndex?: EmptyIndexPolicy | undefined;
        rerank?:
          { reranker: string; candidates: number; onFailure: RerankFailurePolicy } | undefined;
        /** Its embedding model (#1519). */
        embedding?:
          | { model: string; dimensions?: number | undefined; provider?: string | undefined }
          | undefined;
        /** How it retrieves (#1551), every default set: present when the `@Rag` declares a retrieval. */
        retrieval?: RagRetrievalSetting | undefined;
      }[]
    | undefined;
}

/** The two weights of a fusion (#1551). */
export interface RagFusionWeightsSetting {
  lexical: number;
  dense: number;
}

/** A knowledge base's resolved retrieval as its config entry says it (#1551). */
export interface RagRetrievalSetting {
  mode: "lexical" | "dense" | "hybrid";
  lexical?: { kind?: "bm25" | "full-text" | undefined; language: string } | undefined;
  dense?:
    | {
        embeddingModel: string;
        dimensions?: number | undefined;
        similarity: "cosine" | "dot" | "l2";
      }
    | undefined;
  fusion?:
    | {
        strategy: "rrf" | "weighted";
        k?: number | undefined;
        weights: RagFusionWeightsSetting;
        normalization?: "min-max" | "rank" | undefined;
      }
    | undefined;
  candidatesPerArm?: number | undefined;
}

/** A workflow's config: its name and version, the defaults, the MCP servers and every agent. */
export interface AgentsConfig {
  /** Agent workflow id: key of the daily spend ledger. */
  name: string;
  /** Readable config version (e.g. 1.3.0) — labels every run. */
  version: string;
  defaults: {
    models: {
      temperature?: number | undefined;
      maxTokens?: MaxTokens | undefined;
      thinking?: Thinking | undefined;
      cache?: CacheSetting | undefined;
    };
    /** The model of `ROUTER_FACTORY` routers and of eval; none = they need their own. */
    router?:
      | { kind: "jev"; model: string; modelProvider?: string | undefined }
      | (ModelSettings & { kind: "llm" })
      | undefined;
    tools?: { maxToolCalls?: number | undefined; maxResultSize?: number | undefined } | undefined;
    /** The wall-clock bound of user code that sets none (#1462): an action's, a code router's, a code guardrail's… */
    actions?: { timeout?: number | undefined } | undefined;
    /** Recent turns every agent and model router sees in full. */
    uncompactedTurns: number | TurnLimit.All;
  };
  /** The `@Compaction`s its agents and model routers use, by name. */
  memories?: Record<string, CompactionSettings> | undefined;
  /** `@Judge` models by judge name; `kind`: the kind of model a code judge's token names (#1463). */
  judges?: Record<string, ModelSettings & { kind?: ModelKind | undefined }> | undefined;
  agents: Record<string, AgentSettings>;
}
