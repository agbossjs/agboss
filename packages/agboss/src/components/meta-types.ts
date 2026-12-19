import type { PauseTargetOverrides } from "../channels/pause-targets.js";
import type { AgentLoopPolicy } from "../flow/decorators/agent.js";
import type { MemoryOverrides } from "../memory/memory.decorator.js";
import type { PromptVariables } from "./prompt-variables.js";
import type { PromptSource } from "./prompt-source.js";
import type { AgentSettings, AgentsConfig } from "../config/types.js";
import type { ModelFiles } from "../files/model-files.js";
import type { AgentToolClass } from "./decorators.js";
import type { ModelCascade } from "../models/model-cascade.js";
import type { Class, Provider } from "./injection.js";
import type { ApplicationStorage } from "../storage/storage-assembly.js";
import type { FeatureSet } from "../llm/features/feature-set.js";

/**
 * The guardrails an agent or a router adds to what it inherits (`@Application` → `@Workflow`), and
 * the inherited ones it removes for its own model (#120): `@InputGuardrail` / `@OutputGuardrail`
 * classes.
 */
export interface GuardrailFields {
  readonly guardrails?: readonly Class[];
  readonly excludeGuardrails?: readonly Class[];
}

/**
 * The tool interceptors an agent adds to what it inherits (`@Application` → `@Workflow`) for every
 * call it makes to its tools, and the inherited ones it removes (#384): `@ToolInterceptor` classes.
 */
export interface ToolInterceptorFields {
  readonly toolInterceptors?: readonly Class[];
  readonly excludeToolInterceptors?: readonly Class[];
}

/** The memory an agent or a router reads (#1303): its own `@Memory` class, over the workflow's. */
export interface MemoryFields {
  readonly memory?: Class;
}

/**
 * The PII policies an agent or a router adds to what it inherits (`@Application` → `@Workflow`),
 * and the inherited ones it removes for its own model and tools (#120) — never for logs and traces.
 */
export interface PiiPolicyFields {
  readonly piiPolicies?: readonly Class[];
  readonly excludePiiPolicies?: readonly Class[];
}

/**
 * One agent's settings as assembly reads them (from its `@Agent` options, #272): its model, prompt,
 * tools (class references), knowledge bases, judges and memory.
 */
export interface AgentMeta
  extends GuardrailFields, PiiPolicyFields, MemoryFields, ToolInterceptorFields {
  readonly name: string;
  readonly description: string;
  readonly prompt?: PromptSource;
  readonly model?: string;
  /** The `@ModelProvider` class its model is served from (#1313); left out: its workflow's, its application's. */
  readonly modelProvider?: Class;
  readonly thinking?: AgentSettings["thinking"];
  readonly temperature?: number;
  readonly maxTokens?: AgentSettings["maxTokens"];
  /** `{{key}}` in agent prompts is replaced with the value (assembly fails on unknown keys). */
  readonly promptVariables?: PromptVariables;
  readonly cache?: AgentSettings["cache"];
  /** Model calls per call of the agent (`agents.<name>.limits.modelCalls`); default 12. */
  readonly maxModelCalls?: number;
  /** Tool calls per call of the agent (`agents.<name>.limits.toolCalls`); default 20. */
  readonly maxToolCalls?: number;
  /** Its own spin protection (`executionLimits.loopPolicy`, #1525); over its workflow's default. */
  readonly loopPolicy?: AgentLoopPolicy;
  /** `@Tool` classes, and question roles (#712). */
  readonly tools?: readonly AgentToolClass[];
  /** `@Judge` classes. */
  readonly judges?: readonly Class<object>[];
  readonly maxRetries?: number;
  /** Knowledge bases (`@Rag` classes): their passages come with the input, before the first model call. */
  readonly rag?: readonly Class[];
  /** Files for the agent's model (#899): the sources, views and limits it opted in to. */
  readonly files?: ModelFiles;
  /** The file the agent is declared in. */
  readonly source?: string;
}

/**
 * The module of a `@Workflow` (#272): what its container, config and policies are built from — its
 * graph is the analysed flow, kept apart. Built once per workflow class (`moduleOf`).
 */
export interface WorkflowMeta {
  /** The `@Workflow` class: how the application that lists it is found (`agboss check`'s container). */
  readonly type?: Class;
  /** The `@Application` class that assembled this bundle (none: assembled on its own). */
  readonly application?: Class;
  /** The `storage` of that application, as the profiles leave it: what a container outside an application reads. */
  readonly storage?: ApplicationStorage | undefined;
  readonly name: string;
  readonly version: string;
  /** The file the workflow is declared in. */
  readonly source?: string;
  readonly defaults: AgentsConfig["defaults"];
  /** `defaults.tools.loopPolicy` as the cascade leaves it (#1525): tool classes, kept out of the config's defaults. */
  readonly loopPolicy?: AgentLoopPolicy;
  readonly piiPolicies?: readonly Class[];
  /** Inherited PII policies removed at the workflow's models (#1150); never for observability. */
  readonly excludePiiPolicies?: readonly Class[];
  /** `@InputGuardrail` / `@OutputGuardrail` classes of every agent and router, over the application's. */
  readonly guardrails?: readonly Class[];
  /** `@ToolInterceptor` classes of every agent's tool calls, over the application's (#384). */
  readonly toolInterceptors?: readonly Class[];
  /** Application-level tool interceptors removed for every agent of the workflow (#1295). */
  readonly excludeToolInterceptors?: readonly Class[];
  /** `@Memory` of every agent and model router (#1303); none: the workflow is stateless. */
  readonly memory?: Class;
  /** What the selected profiles change of the memories, by memory name (the workflow reads them as changed). */
  readonly memoryOverrides?: MemoryOverrides | undefined;
  /** What the selected profiles change of the pause targets, by target name (the workflow's channels read them as changed). */
  readonly pauseOverrides?: PauseTargetOverrides | undefined;
  readonly providers?: readonly Provider[];
  /** `@Workflow({ services })` (#1324): scoped to the workflow's own container. */
  readonly services?: readonly Provider[];
  readonly promptVariables?: PromptVariables;
  /** `@Workflow({ features })` (#1703): the feature sets its components ask, as listed. */
  readonly features?: readonly FeatureSet[];
  /** The workflow's and its application's `modelProvider` (#1313), the levels over a component's own. */
  readonly modelCascade?: ModelCascade;
}
