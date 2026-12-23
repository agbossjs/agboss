/**
 * `@agboss/core/models` — model providers: `@ModelProvider` classes (a driver — `OpenAiCompatibleDriver`,
 * `OpenRouterDriver`, `DecisionsDriver` — or a transport's `complete(request)`, #385),
 * what each model costs, how it reasons and caches, retries, rate limits and circuit breakers, and
 * the fail-fast check of settings against models.
 * Wiki → Model providers.
 */
export {
  ModelProvider,
  type ModelFallback,
  type ModelProviderOptions,
  type ModelProviderType,
} from "./model-provider.decorator.js";
export type { ModelProviderDecisionRequest, ModelProviderHandler } from "./handler.js";
export {
  ModelProviderMessageRole,
  type ModelProviderMessage,
  type ModelProviderRequest,
  type ModelProviderResponse,
  type ModelProviderStream,
  type ModelProviderStreamResult,
  type ModelProviderToolCall,
  type ModelProviderToolDefinition,
} from "./transport/transport.js";
/** What a streamed call used (#1311): the ledger's own token counts. */
export type { TokenUsage } from "../finops/usage.js";
export {
  ModelProviderFailureError,
  type ModelProviderFailureOptions,
} from "./transport/failure-error.js";
export {
  ModelProviderInputError,
  type ModelProviderInputErrorOptions,
} from "./transport/input-error.js";
export type {
  ModelAudioPart,
  ModelBlobPart,
  ModelFilePart,
  ModelImagePart,
  ModelInputKind,
  ModelInputPart,
  ModelProviderPart,
  ModelTextPart,
  ModelVideoPart,
  PartMeta,
} from "./content.js";
export type {
  ModelMessage,
  ModelMessageRole,
  ShownBlock,
  ShownContent,
  ShownModelMessage,
  ShownTextBlock,
  ShownToolCall,
} from "./messages.js";
export { CliModelProvider, type CliInvocation, type CliResult } from "./cli-model-provider.js";
export { FinishReason } from "./finish-reason.js";
export type { ModelCapabilities, PromptCachingSupport, ReasoningSupport } from "./capabilities.js";
export { ProviderSort, Quantization, type OpenRouterRouting } from "./openrouter-routing.js";
export { DECISION_MODELS } from "./decision-models.js";
export { ModelCost, type ModelPrice, type ModelPrices } from "./cost.js";
export {
  Reasoning,
  ReasoningEffort,
  type ReasoningBudget,
  type ReasoningOnOptions,
} from "./reasoning.js";
export {
  CachedPart,
  CacheRetention,
  PromptCaching,
  type PromptCachingOnOptions,
  type PromptCachingOptions,
} from "./prompt-caching.js";
export {
  Backoff,
  RetryPolicy,
  TRANSIENT_FAILURES,
  type ExponentialRetryOptions,
  type FixedRetryOptions,
} from "./retry-policy.js";
export { ModelFailure } from "./model-failure.js";
export {
  BreakerBackoff,
  CircuitBreakerPolicy,
  type ExponentialCircuitBreakerOptions,
  type FixedCircuitBreakerOptions,
} from "./circuit-breaker-policy.js";
export {
  ModelCallError,
  type ModelCallErrorOptions,
  type ModelCallErrorCode,
} from "./circuit-breaker.js";
export {
  QueueBalancingStrategy,
  RateLimitPolicy,
  type PerMinuteLimits,
  type RateLimitOptions,
} from "./policies/rate-limit-policy.js";
export { type ModelProblem, type ModelProblemCode } from "./problems.js";
export type {
  AGBossErrorOptions,
  ErrorDetails,
  MessageErrorOptions,
  PlainErrorOptions,
} from "../core/errors.js";
export { ModelKind } from "./model-kind.js";
export { toWireRequest, type WirePlan, type WireRequest } from "./wire.js";
export { type ResolvedModelSettings } from "../config/types.js";
export { type JevDecisionRequest } from "../llm/jev-client.js";
export { type RoutingProblem } from "./handler.js";
export { type ModelEntry } from "./model-list.js";
export {
  AnthropicDriver,
  DecisionsDriver,
  OpenAiCompatibleDriver,
  OpenRouterDriver,
  type AnthropicDriverOptions,
  type DecisionsDriverOptions,
  type OpenAiCompatibleDriverOptions,
  type OpenRouterDriverOptions,
} from "./model-drivers.js";
export {
  GeminiDriver,
  VertexGeminiDriver,
  type GeminiDriverOptions,
  type VertexGeminiDriverOptions,
} from "./model-drivers.js";
export {
  BedrockDriver,
  BedrockEmbeddingsDriver,
  type BedrockDriverOptions,
  type BedrockEmbeddingsDriverOptions,
} from "./bedrock/bedrock-drivers.js";
export {
  AzureOpenAIDriver,
  AzureOpenAIEmbeddingsDriver,
  type AzureEndpointMode,
  type AzureOpenAIDriverOptions,
  type AzureOpenAIEmbeddingsDriverOptions,
} from "./azure/azure-drivers.js";
// the cloud secret stores an application's secrets can live in (#1619), and the call that says a secret was refused
export {
  AwsSecretsManagerProvider,
  type AwsSecretsManagerOptions,
} from "../cloud/aws-secrets-manager.js";
export {
  GcpSecretManagerProvider,
  type GcpSecretManagerOptions,
} from "../cloud/gcp-secret-manager.js";
export {
  VaultSecretProvider,
  type VaultAuth,
  type VaultSecretOptions,
} from "../cloud/vault-secrets.js";
export type { SecretDriver, SecretDriverContext } from "../cloud/secret-driver.js";
export { SecretStoreError } from "../cloud/secret-request.js";
export {
  secretInvalidate,
  type SecretSourceProvider,
  type SecretTarget,
  type SecretValueLease,
} from "../environments/secret-runtime.js";
export {
  AwsAuth,
  AzureAuth,
  GcpAuth,
  type AwsCredentialsOptions,
  type AwsIamOptions,
  type AzureEntraOptions,
  type ExchangeTimeoutOption,
  type GcpServiceAccountOptions,
  type GcpWorkloadIdentityOptions,
  type MetadataTimeoutOption,
} from "../cloud/auth-descriptors.js";
export {
  GeminiEmbeddingsDriver,
  OpenAiCompatibleEmbeddingsDriver,
  VertexGeminiEmbeddingsDriver,
  type EmbeddingsDriverLimits,
  type GeminiEmbeddingsDriverOptions,
  type OpenAiCompatibleEmbeddingsDriverOptions,
  type VertexGeminiEmbeddingsDriverOptions,
} from "./embeddings/embeddings-drivers.js";
export { type EmbeddingTask } from "./handler.js";
export {
  type ChatModelDriver,
  type DecisionsModelDriver,
  type EmbeddingsModelDriver,
  type DriverConnectionSettings,
  type DriverHeaders,
  type ModelDriver,
  type ModelDriverSettings,
  type TextSetting,
} from "./model-driver.js";
export {
  type ChatDriverModelProviderOptions,
  type DecisionsDriverModelProviderOptions,
  type EmbeddingsDriverModelProviderOptions,
  type DriverModelProviderBase,
  type DriverModelProviderOptions,
  type DriverModelProviderType,
  type TransportModelProviderOptions,
  type TransportModelProviderType,
} from "./model-provider.decorator.js";
export { type CacheControl, type WireMessage, type WireTool } from "./wire.js";
export { type MaxTokens } from "../config/types.js";
export { type WireContentPart, type WireFunction } from "./wire.js";
