import { ConfigError } from "../core/error-families/config-errors.js";
import { AgentFilesSchema } from "../files/files-schema.js";
import type { AgentSettings, AgentsConfig } from "./settings-types.js";
import type { ModelPrice } from "../models/cost.js";
import { ModelKind } from "../models/model-kind.js";

import { z } from "zod";
import { RagRetrievalSettingSchema } from "./rag-retrieval-schema.js";
import { ReasoningEffort, type Reasoning } from "../models/reasoning.js";
import { EmptyIndexPolicy, RagScope, RerankFailurePolicy } from "../rag/types.js";
import { CachedPart, CacheRetention, type PromptCaching } from "../models/prompt-caching.js";
import { CompactionStrategy, CUSTOM_COMPACTION } from "../memory/memory.decorator.js";

/** Limits without a number (#120 S132): enums, next to each other — one spelling per value. */

/** A window without a limit: `uncompactedTurns: TurnLimit.All` — every turn of the thread in full. */
export enum TurnLimit {
  All = "all",
}

/** An output ceiling: a whole number of tokens from 1 (#1462: no "model's maximum"). */
export const MaxTokensSchema = z.number().int().positive();

/** A `Reasoning` value (`@agboss/core/models`): `Reasoning.on({ budget, effort? })` with a bound, or `off()` (#1462). */
export const ReasoningValueSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("on"),
      effort: z.enum(ReasoningEffort).optional(),
      // an effort alone is a model whose `maxTokens` already bounds completion and thinking together (#1462)
      budget: z.object({ tokens: z.number().int().positive() }).optional(),
    })
    .refine((on) => on.effort !== undefined || on.budget !== undefined, {
      error: "thinking that is on has a bound: a budget or an effort",
    }),
  z.object({ kind: z.literal("off") }),
]);

/**
 * A component's reasoning until #152 brings `reasoning` to the decorators: "none" = off,
 * `{ budgetTokens }`, or a `Reasoning` value. Every way of thinking has a bound (#1462).
 */
export const ThinkingSchema = z.union([
  z.literal("none"),
  z.object({ budgetTokens: z.number().int().positive() }),
  ReasoningValueSchema,
]);

/** A `PromptCaching` value (`@agboss/core/models`). */
export const PromptCachingValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("on"),
    retention: z.enum(CacheRetention),
    cachedParts: z.array(z.enum(CachedPart)).min(1).readonly(),
    key: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("off") }),
]);

/** A component's prompt caching until #152: true = the provider's, false = off, or a `PromptCaching`. */
export const CacheSettingSchema = z.union([z.boolean(), PromptCachingValueSchema]);

/**
 * Defaults for every chat model (agents and LLM routers). Reasoning and caching default to the
 * model provider's (`@ModelProvider`); timeouts, retries and request fields live on the provider.
 */
export const ChatDefaultsSchema = z.object({
  /** Unset: a provider that always sends one sends its default, Azure OpenAI none (review 0.1.4 Q2). */
  temperature: z.number().min(0).max(2).optional(),
  /** The output ceiling of every chat model that sets none — required through the cascade (`[limits.max-tokens-required]`, #1462). */
  maxTokens: MaxTokensSchema.optional(),
  thinking: ThinkingSchema.optional(),
  cache: CacheSettingSchema.optional(),
});

export const ModelSettingsSchema = z.object({
  model: z.string().min(1),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: MaxTokensSchema.optional(),
  thinking: ThinkingSchema.optional(),
  cache: CacheSettingSchema.optional(),
  /**
   * The `@ModelProvider` this model is served from, by its `name` (#1313): the component's own, else
   * its workflow's, else its application's. Absent: the older providers' `serves` patterns decide.
   */
  modelProvider: z.string().min(1).optional(),
  /**
   * A provider's pinned or observed version of `model` (#1466): part of a judge's model identity and of
   * the build manifest's, so a model that changed behind an alias is seen, not trusted.
   */
  modelSnapshot: z.string().min(1).optional(),
  /**
   * The provider has no `cost` (#1313): a call with no reported cost and no price is recorded
   * `CostSource.Unpriced` at 0 USD, its tokens counted — set by the cascade, never by hand.
   */
  unpriced: z.literal(true).optional(),
});

/** How many recent turns a reader sees in full: a whole number from 0, or `TurnLimit.All`. */
export const UncompactedTurnsSchema = z.union([
  z.number().int().nonnegative(),
  z.literal(TurnLimit.All),
]);

/**
 * A `@Memory` that compacts (#1303), by name: its strategy (`custom`: its class's `compact()`) and — when it writes summaries — its
 * model (`maxTokens` = its `summaryMaxTokens`), how many turns gather before a compaction, and for
 * a queue how many summaries are kept. A profile may change any of them.
 */
export const CompactionSettingsSchema = z.object({
  strategy: z.union([z.enum(CompactionStrategy), z.literal(CUSTOM_COMPACTION)]),
  model: ModelSettingsSchema.optional(),
  turnsBetweenCompactions: z.number().int().positive().optional(),
  summaryQueueLength: z.number().int().positive().optional(),
});

/**
 * A judge's own model: the settings of any model, and the kind its code calls (#1463) — the token it
 * injects names it (`JudgeChatModel` chat, `JudgeDecisionModel` decisions). Absent for a declarative
 * judge, whose provider's driver says.
 */
export const JudgeSettingsSchema = ModelSettingsSchema.extend({
  kind: z.enum(ModelKind).optional(),
});

/** A spin threshold (#1525). */
const SpinThresholdSchema = z.object({
  remindAt: z.number().optional(),
  failAt: z.number(),
});

export const AgentSettingsSchema = ModelSettingsSchema.extend({
  /** Files for the agent's model (#899), resolved over its workflow's and application's defaults. */
  files: AgentFilesSchema.optional(),
  description: z.string().min(1),
  /** Tool names from the registry (src/tools/catalog.ts). */
  tools: z.array(z.string()).optional(),
  /** How many recent turns of the thread the agent sees in full; default `defaults.uncompactedTurns`. */
  uncompactedTurns: UncompactedTurnsSchema.optional(),
  /** Model calls per call of the agent; crossing it fails the run. Default 12. */
  maxModelCalls: z.number().int().nonnegative().optional(),
  /** Tool calls per call of the agent; crossing it fails the run. Default: defaults.tools.maxToolCalls, else 20. */
  maxToolCalls: z.number().int().nonnegative().optional(),
  /** Its spin protection (#1525); its bounds are `[limits.loop-policy-invalid]`'s, checked before this schema. */
  loopPolicy: z
    .object({
      identicalCalls: SpinThresholdSchema.optional(),
      consecutiveErrors: SpinThresholdSchema.optional(),
      windowSize: z.number().optional(),
      ignoreTools: z.array(z.string()).optional(),
    })
    .optional(),
  /** Judges of the agent's reply (names in `judges`), and how often a rejected reply is retried (default 0). */
  judges: z.array(z.string()).optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  /** Knowledge bases the agent uses (from `@Agent({ rag })`): name, scope and passages per retrieval. */
  rag: z
    .array(
      z.object({
        name: z.string(),
        topK: z.number().int().positive(),
        /** Whose content it serves. */
        scope: z.enum(RagScope),
        /** Present when a search of an index with no documents goes on (`Continue`). */
        onEmptyIndex: z.enum(EmptyIndexPolicy).optional(),
        /** Reranked: its `@RagReranker`, the candidates fetched, what a failure does. */
        rerank: z
          .object({
            reranker: z.string(),
            candidates: z.number().int().positive(),
            onFailure: z.enum(RerankFailurePolicy),
          })
          .optional(),
        /** Its embedding model (#1519): the model, its vectors' length, the provider it names. */
        embedding: z
          .object({
            model: z.string(),
            dimensions: z.number().int().positive().optional(),
            provider: z.string().optional(),
          })
          .optional(),
        /** How it retrieves (#1551), every default set: present when the `@Rag` declares a retrieval. */
        retrieval: RagRetrievalSettingSchema.optional(),
      }),
    )
    .optional(),
});

/** Jev (TypeSafe) via OpenRouter Decisions API: probabilities over options, exact cost. */
export const JevRouterModelSchema = z.object({
  kind: z.literal("jev"),
  model: z.string().min(1),
  modelProvider: z.string().min(1).optional(),
});

/** A chat model asked to reply with JSON. */
export const LlmRouterModelSchema = ModelSettingsSchema.extend({ kind: z.literal("llm") });

export const RouterModelSchema = z.discriminatedUnion("kind", [
  JevRouterModelSchema,
  LlmRouterModelSchema,
]);

export const AgentsConfigSchema = z.object({
  /** Agent workflow id: key of the daily spend ledger. */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
  /** Readable config version (e.g. 1.3.0) — labels every run; profiles set their own. */
  version: z.string().min(1),
  defaults: z.object({
    models: ChatDefaultsSchema,
    /** The model of `ROUTER_FACTORY` routers and of eval; none = they need their own. */
    router: RouterModelSchema.optional(),
    /**
     * Tool calls per call of an agent (`agents.<name>.limits.toolCalls`); default 20. What a model
     * reads of one tool result at most, in bytes (#336); default 128 KB.
     */
    tools: z
      .object({
        maxToolCalls: z.number().int().nonnegative().optional(),
        maxResultSize: z.number().int().positive().optional(),
      })
      .optional(),
    /** The wall-clock bound of the user code that sets none (#1462), in milliseconds. */
    actions: z.object({ timeout: z.number().int().positive().optional() }).optional(),
    /** Recent turns every agent and model router sees in full (workflow over application; 5). */
    uncompactedTurns: UncompactedTurnsSchema,
  }),
  /** The `@Compaction`s its agents and model routers use, by name (#120 PR 3). */
  memories: z.record(z.string(), CompactionSettingsSchema).optional(),
  /** `@Judge` models by judge name. */
  judges: z.record(z.string(), JudgeSettingsSchema).optional(),
  agents: z.record(z.string(), AgentSettingsSchema),
});

export type ChatDefaults = z.infer<typeof ChatDefaultsSchema>;
export type RouterModel = z.infer<typeof RouterModelSchema>;
export type {
  AgentSettings,
  AgentsConfig,
  CacheSetting,
  CompactionSettings,
  MaxTokens,
  ModelSettings,
  Thinking,
} from "./settings-types.js";

/** An agent whose tool names are a literal union — a typo does not compile. */
export type AgentSettingsOf<TTool extends string> = Omit<AgentSettings, "tools"> & {
  readonly tools?: readonly TTool[];
};

/** Config with literal agent and tool names — the compiler checks prompts, routing and tools. */
export type AgentsConfigOf<TName extends string, TTool extends string = string> = Omit<
  AgentsConfig,
  "agents"
> & {
  readonly agents: Readonly<Record<TName, AgentSettingsOf<TTool>>>;
};

/** One system prompt per configured agent; a missing prompt is a compile error. */
export type AgentPrompts<TName extends string> = Readonly<Record<TName, string>>;

/**
 * Chat model settings after defaults are applied — what a model provider receives. Reasoning and
 * caching left unset are the provider's own.
 */
export interface ResolvedModelSettings {
  readonly model: string;
  /** Set by a component, its workflow or its application; unset: the provider's (`models/sampling.ts`). */
  readonly temperature?: number | undefined;
  /** Never unset in a call: the cascade resolved it or assembly refused (`[limits.max-tokens-required]`). */
  readonly maxTokens: number;
  readonly reasoning?: Reasoning | undefined;
  readonly promptCaching?: PromptCaching | undefined;
  /** The provider's price table entry for the model; none = the provider reports the cost. */
  readonly price?: ModelPrice | undefined;
  /** The provider's `name` its cascade resolved (#1313); absent = by `serves`. */
  readonly modelProvider?: string | undefined;
  /** The provider has no `cost`: a call it leaves unpriced is `CostSource.Unpriced` (#1313). */
  readonly unpriced?: true | undefined;
}

/** Validates at startup and keeps the literal type of the config; checks tool names if given. */
export function validateAgentsConfig<TConfig extends AgentsConfigOf<string>>(
  config: TConfig,
  knownTools?: readonly string[],
): TConfig {
  AgentsConfigSchema.parse(config);
  const unknown = Object.entries(config.agents).flatMap(([agent, settings]) =>
    (settings.tools ?? [])
      .filter((tool) => knownTools !== undefined && !knownTools.includes(tool))
      .map((tool) => `${agent} → ${tool}`),
  );
  if (unknown.length > 0)
    throw new ConfigError.Component({ message: `Unknown tools: ${unknown.join(", ")}` });
  return config;
}
