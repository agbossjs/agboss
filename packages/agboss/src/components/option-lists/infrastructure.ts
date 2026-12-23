/** The keys of the infrastructure and the contracts an application serves or calls: each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type { A2AAgentConfig } from "../../a2a/a2a-decorator.js";
import type { A2AEndpointOptions } from "../../a2a/a2a-endpoint.decorator.js";
import type {
  EvalNodeSuiteOptions,
  EvalSuiteOptions,
} from "../../eval/suite/eval-suite.decorator.js";
import type { ControlPlaneAuthenticatorOptions } from "../../http/control-plane/authenticator.decorator.js";
import type { HttpAuthenticatorOptions } from "../../http/http-authenticator.js";
import type { McpEndpointOptions } from "../../mcp/mcp-endpoint.decorator.js";
import type { MeshOptions } from "../../mesh/mesh.decorator.js";
import type { ModelProviderOptions } from "../../models/model-provider.decorator.js";
import type {
  AnthropicDriverOptions,
  DecisionsDriverOptions,
  OpenAiCompatibleDriverOptions,
  OpenRouterDriverOptions,
} from "../../models/model-drivers.js";
import type { OpenRouterRouting } from "../../models/openrouter-routing.js";
import type {
  ClusterStorageOptions,
  DatabaseStorageOptions,
  ObjectStorageOptions,
} from "../../storage/storage-decorators.js";
import type { McpServerOptions } from "../decorators.js";
import type { ServerTools } from "../mcp-client.js";
import { optionKeys } from "../option-keys.js";

export const MODEL_PROVIDER_KEYS = optionKeys<ModelProviderOptions>()([
  "name",
  "description",
  "timeout",
  "maxStreamDuration",
  "cost",
  "retryPolicy",
  "rateLimitPolicy",
  "circuitBreakerPolicy",
  "fallback",
  "reasoning",
  "promptCaching",
  "deps",
  "driver",
  "model",
  "models",
]);

/**
 * What each model driver factory takes (bughunt 2026-11-25 #5): a stray key (`baseURL`, `apikey`) would
 * otherwise be dropped and the call sent to the driver's default upstream with the key it was given.
 * `headers` and `requestFields` are free records by design — the server's own names — so only their bag is listed.
 */
export const OPENROUTER_ROUTING_KEYS = optionKeys<OpenRouterRouting>()([
  "order",
  "only",
  "ignore",
  "sort",
  "quantizations",
  "allowFallbacks",
]);

export const OPENAI_COMPATIBLE_DRIVER_KEYS = optionKeys<OpenAiCompatibleDriverOptions>()([
  "baseUrl",
  "apiKey",
  "headers",
  "requestFields",
]);

export const OPENROUTER_DRIVER_KEYS = optionKeys<OpenRouterDriverOptions>()(
  ["apiKey", "baseUrl", "headers", "routing", "transforms"],
  { routing: OPENROUTER_ROUTING_KEYS },
);

export const ANTHROPIC_DRIVER_KEYS = optionKeys<AnthropicDriverOptions>()([
  "apiKey",
  "baseUrl",
  "anthropicVersion",
  "betas",
  "headers",
]);

export const DECISIONS_DRIVER_KEYS = optionKeys<DecisionsDriverOptions>()([
  "baseUrl",
  "apiKey",
  "headers",
  "path",
  "knownModels",
]);

export const MCP_SERVER_KEYS = optionKeys<
  McpServerOptions<ServerTools> & { readonly injectAs?: readonly unknown[] }
>()([
  "name",
  "tools",
  "toolEffects",
  "effect",
  "reason",
  "injectAs",
  "transport",
  "target",
  "timeout",
  "costPerCall",
  "maxConcurrentCalls",
  "command",
  "args",
  "env",
  "inheritSystemEnv",
  "url",
  "headers",
]);

export const MCP_ENDPOINT_KEYS = optionKeys<McpEndpointOptions>()([
  "name",
  "version",
  "description",
  "tools",
]);

export const A2A_AGENT_KEYS = optionKeys<A2AAgentConfig>()([
  "name",
  "url",
  "headers",
  "timeout",
  "target",
  "costPerCall",
  "mesh",
  "allowedOrigins",
  "deps",
  "injectAs",
  "input",
  "output",
  "effect",
  "reason",
]);

export const A2A_ENDPOINT_KEYS = optionKeys<A2AEndpointOptions>()([
  "name",
  "version",
  "description",
  "ttl",
  "skills",
  "defaultSkill",
  "provider",
  "cardFileFields",
]);

export const MESH_KEYS = optionKeys<MeshOptions>()([
  "name",
  "description",
  "signingKey",
  "inboundMode",
  "deduplicationTtl",
  "maxHops",
  "envelopeTtl",
  "maxClockSkew",
  "peers",
]);

export const HTTP_AUTHENTICATOR_KEYS = optionKeys<HttpAuthenticatorOptions>()([
  "name",
  "description",
  "schemes",
  "deps",
]);

export const CONTROL_PLANE_AUTHENTICATOR_KEYS = optionKeys<ControlPlaneAuthenticatorOptions>()([
  "name",
  "description",
  "deps",
]);

export const DATABASE_STORAGE_KEYS = optionKeys<DatabaseStorageOptions>()([
  "name",
  "description",
  "driver",
  "auditLogTtl",
  "ledgerEntriesTtl",
  "idempotencySecret",
  "previousIdempotencySecret",
  "piiSecret",
  "previousPiiSecret",
  "anonymisationSecret",
  "compression",
  "additionalDecoders",
  "unknownCodecWait",
]);

export const CLUSTER_STORAGE_KEYS = optionKeys<ClusterStorageOptions>()([
  "name",
  "description",
  "driver",
]);

export const OBJECT_STORAGE_KEYS = optionKeys<ObjectStorageOptions>()([
  "name",
  "description",
  "driver",
]);

export const EVAL_SUITE_KEYS = optionKeys<EvalSuiteOptions | EvalNodeSuiteOptions>()([
  "name",
  "description",
  "start",
  "target",
  "tenant",
  "execution",
  "toolEvalMode",
  "toolCassette",
  "sandbox",
  "modelCassette",
  "judges",
  "tools",
  "modelProvider",
  "beforeAttempt",
  "afterAttempt",
  "runs",
  "cascade",
  "slices",
  "sliceTolerance",
  "driftMinSamples",
  "pareto",
  "ratchetNoiseFloor",
  "cases",
  "casesFrom",
  "holdoutReference",
  "holdoutMaxGap",
  "holdoutBudget",
]);
