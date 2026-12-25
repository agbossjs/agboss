/**
 * `@agboss/core` — the authoring API (#195): the component decorators and dependency injection, the
 * flow DSL and workflow settings, environments, observers, `createApp`, the errors and the public
 * types. Focused entries: `@agboss/core/dto`, `/units`, `/models`, `/testing`, and the integrations
 * `/mcp`, `/rag`, `/a2a`, `/memory`.
 *
 * Importing it has no side effects beyond the `Symbol.metadata` polyfill decorators need: tracing,
 * the MCP SDK, SQLite and `.env` are loaded only when an app uses them (tested in
 * tests/public-api/side-effects.test.ts). Wiki → Components.
 */
import "./polyfills/symbol-metadata.js";

export * from "./public/components.js";
export * from "./public/features.js";
export * from "./public/flow.js";
export * from "./public/observers.js";
// types only: the root loads no module for them (#1552)
export type * from "./public/application-limits.js";
export * from "./public/pause-notices.js";
export * from "./public/pause-targets.js";
export * from "./public/calendar.js";
export * from "./public/http.js";
export * from "./public/app.js";
export type * from "./public/fork.js";
export * from "./public/schedules.js";
export * from "./public/logging.js";
export * from "./public/execution-roles.js";
export * from "./public/root-queue.js";
export * from "./public/reflection.js";
export * from "./public/retrieval.js";
export * from "./public/environments.js";
export * from "./public/infrastructure.js";
export * from "./public/outbound-calls.js";
export * from "./public/execution-stream.js";
export * from "./public/experiments.js";
export * from "./public/schedule-store.js";
export * from "./public/wake-demand.js";
export * from "./public/interrupt.js";
// where the application's rows go (#1321)
export * from "./storage/index.js";
export * from "./public/mesh.js";
export type * from "./public/runtime-types.js";
export type * from "./public/dsl-types.js";
/** @beta Type machinery of the flow DSL and the decorators: not a contract, names may change. */
export type * as FlowTypes from "./public/flow-types.js";
export * from "./public/files.js";
export * from "./errors.js";
// the error families (#1325): each a type, a namespace of variants and a constructor
export * from "./core/error-families/config-errors.js";
export * from "./core/error-families/decision-errors.js";
export * from "./core/error-families/effect-errors.js";
export * from "./core/error-families/history-errors.js";
export type { UnprotectedWriteFacts } from "./core/error-families/effect-guard-facts.js";
export * from "./core/error-families/limit-errors.js";
export * from "./core/error-families/pause-errors.js";
export { ExecutionError, ExecutionErrorKind } from "./core/error-families/run-errors.js";
export { SimulationError, SimulationErrorKind } from "./core/error-families/simulation-errors.js";
export { ForkError, ForkErrorKind } from "./core/error-families/fork-errors.js";
export { FileError, FileErrorKind } from "./core/error-families/remote-errors.js";
export * from "./core/error-families/step-errors.js";
/** @beta Type machinery of the error families: not a contract, names may change. */
export type * as ErrorTypes from "./public/error-types.js";
export { Result, type TryOutcome } from "./core/result.js";
export * from "./infrastructure/store-call-timeout.js";
export { Timeout, Ttl } from "./units/index.js";
// `defineConfig` (#1318): one profile, `src/config/<name>.config.ts`
export { defineConfig, type ConfigOverlay } from "./config/define-config.js";
export type { BudgetOverlay } from "./budgets/budget-overlay.js";
export type { MemoryOverlay } from "./memory/memory.decorator.js";
export type { PauseTargetOverlay } from "./channels/pause-targets.js";
export type { ScheduleOverlay } from "./schedules/schedule-overlay.js";
export type {
  A2AAgentOverlay,
  A2AEndpointOverlay,
  ChannelOverlay,
  ComponentModelConfig,
  ComponentModelOverlay,
  ConfigSpec,
  DatabaseStorageOverlay,
  FileModelOverlay,
  McpServerOverlay,
  MeshOverlay,
  ModelProviderOverlay,
  OverlayPartial,
  PromptOverride,
  QueueFairnessOverlay,
  WorkflowConfig,
  WorkflowOverlay,
} from "./config/overlay-types.js";
export type { ProfileSelection } from "./config/profile-names.js";
// `defineEnv` (#1324): the one reader of the process's variables
export {
  bearer,
  configureEnv,
  configureSecrets,
  fromProcess,
  defineEnv,
  type HeaderSecretTemplate,
  type EnvContract,
  type EnvOptions,
  type EnvOverrides,
  type EnvReader,
  type EnvReaders,
  type EnvRef,
  type EnvSpec,
  type EnvTtlOptions,
  type EnvValue,
  type InferEnv,
  type InferEnvValue,
  type OptionalSecretRef,
  type ReservedEnvKey,
  type SecretBindingTarget,
  type SecretFieldSelector,
  type SecretOverrides,
  type SecretReader,
  type SecretRef,
  type SecretsOption,
  type SecretsOptions,
} from "./environments/index.js";
