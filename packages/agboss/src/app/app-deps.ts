import type { StartedBuild } from "../manifest/build-status.js";
import type { SteerSeam } from "../graph/agent-loop/steer-seam.js";
import type { BudgetListing } from "./budget-listing.js";

export type { BudgetListing } from "./budget-listing.js";
import { buildDepsOf, type OwnBuild } from "./own-build.js";
import type { ExecutionRole } from "./execution-role.js";
import { runPartsOf } from "./run-parts.js";
import type { MeterProvider, TracerProvider } from "@opentelemetry/api";
import type { BuildDrift } from "../turns/index.js";
import { withChainedChildren } from "./pii-chain.js";
import { type AssembledWorkflow } from "../workflow.js";
import { historySourcesOf } from "./history-sources.js";
import { redactorValuesViolations } from "../files/redactor-rules.js";
import { throwIfViolated } from "../graph/rule-error.js";
import type { StepSlots } from "./step-slots.js";
import type { StepEntries } from "../flow/runtime/step-entries.js";
import type { CompensationParts } from "../flow/runtime/compensation/registry.js";
import type { RemoteChildren } from "../flow/runtime/remote/remote-child.js";
import type { AgentsConfigOf } from "../config/types.js";
import type { ContainerOptions } from "../components/container/container.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { EvalDeps } from "../eval/eval.js";
import type { AgentExecutionDeps } from "../run/types.js";
import type { TracingAdapter } from "../tracing/index.js";
import type { LoggingAdapter, OtelLoggerProvider } from "../logging/otel-logs.js";
import type { ModelGateway } from "../llm/gateway.js";
import { declaredFeaturesGateway } from "../llm/features/declared-gateway.js";
import { componentsAndBudgetsOf } from "./components-and-budgets.js";
import { createModelRegistry } from "../llm/registry.js";
import type { ProviderFetch } from "../models/resilient-fetch.js";
import type { ChaosOptions } from "../eval/chaos/chaos-failure.js";
import type { EnvOverrides } from "../environments/define-env.js";
import type { EnvContract } from "../environments/env-ref.js";
import { startedModels } from "./started-models.js";
import { appModelsFor } from "./models.js";
import type { McpConnections, McpIdentity, TransportFactory } from "../tools/index.js";
import {
  evaluationFor,
  flowFor,
  policiesFor,
  pauseFor,
  repliesFor,
  servicesFor,
  toolLookup,
} from "./parts.js";
import {
  closeOf,
  configKeeperOf,
  connectConfigured,
  mcpIdentityOf,
  observedBy,
  treeDepsOf,
} from "./app-deps-parts.js";
import { tracingFor } from "./tracing-for.js";
import { ownNoticesOf } from "./own-notices.js";
import { startedOwn } from "./own-start.js";
import { historyKeeperOf, type ExecutionHistoryKeeper } from "./execution-history.js";
import { piiFor } from "./pii-parts.js";

import type { ApplicationPiiKey } from "../application/application-pii.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { StreamRecording } from "./stream-recording.js";
import type { AuditLogWriter } from "./execution-leases.js";
import type { BranchScheduler } from "../flow/runtime/launch/branch-schedule.js";
import type { Class } from "../components/injection.js";
import { lifecycleOf } from "./workflow-lifecycle.js";
import {
  contextsOutsideExecution,
  type RuntimeContexts,
} from "../flow/context/runtime-contexts.js";
import type { GraphDeps } from "../graph/deps.js";
import type { ReplyReaderParts } from "../channels/reply-reader.js";
import type { PauseNoticeHub } from "../application/pause-notice-hub.js";
import type { ExpectationRecorder } from "../application/expectation-reservoir.js";

/** Run dependencies, eval dependencies, and resources to release after the run. */
export interface AppDeps extends AgentExecutionDeps<string> {
  /** Where its agents read an operator's directive and `app.steer` records one (#1529): always set for a workflow of an application. */
  readonly steering: SteerSeam;
  /** The application's observers (`@Application({ observers })`); none for a workflow on its own. */
  readonly observer: ExecutionObserverManager;
  /** The application's log (its `Logger`, stamped by its clock). */
  readonly log: FrameworkLog;
  readonly evaluation: EvalDeps;
  /** Startup warnings, e.g. a config changed without a version bump. */
  readonly warnings: readonly string[];
  /**
   * Adds the drift warnings of this workflow to `warnings` (#747, #1465): the application's build registers once every
   * component started — no store is called before its `onInit` — and tells which workflows' versions another build
   * registered with another config hash.
   */
  readonly warnDrift: (drift: readonly BuildDrift[]) => void;
  /** One line per model use: its provider, reasoning and caching (the startup log). */
  readonly models: readonly string[];
  /** The reply interpreters of its tree's channel roles (#267 PR 3): `app.resume({ reply })`. */
  readonly replies: ReplyReaderParts;
  /** What keeps each root execution\'s record (#401), when the application keeps them. */
  readonly executionHistory?: ExecutionHistoryKeeper | undefined;
  /** The instance's window of ended executions and its soft limits (#1550); absent for a workflow on its own. */
  readonly expectations?: ExpectationRecorder | undefined;
  /**
   * Runs `onStop` of the components, waits for `executionsDone` (the running executions), runs
   * `onDestroy`, then closes MCP connections, tracing and the stores it opened.
   */
  readonly close: (executionsDone?: () => Promise<void>) => Promise<void>;
}

/** The instance's parts a workflow takes only when it has them: its expectations (#1550) and its stream recording (#1613). */
const optionalPartsOf = (
  parts: Pick<WorkflowDepsParts, "expectations" | "streamRecording">,
): Pick<AppDeps, "expectations" | "streamRecording"> => ({
  ...(parts.expectations === undefined ? {} : { expectations: parts.expectations }),
  ...(parts.streamRecording === undefined ? {} : { streamRecording: parts.streamRecording }),
});

/** How the MCP servers of a workflow get connected (default: their configured transports). */
export type McpConnect = (
  bundle: AssembledWorkflow,
  config: AgentsConfigOf<string>,
  env: NodeJS.ProcessEnv,
  identity: McpIdentity,
) => Promise<McpConnections>;

/** Everything an app may be given instead of its production default. */
export interface AppDepsOptions {
  /** The process environment: model provider keys, MCP servers, stores. Default: process.env. */
  readonly processEnv?: NodeJS.ProcessEnv;
  /** Which execution duties the instance runs (#1614, `CreateAppOptions.role`); default `ExecutionRole.All`. */
  readonly role?: ExecutionRole | undefined;
  /**
   * Every model call goes through it. Default: the workflow's model providers, credentials from
   * `processEnv`, each model's settings checked against what its provider says it supports.
   */
  readonly gateway?: ModelGateway;
  /** The raw HTTP client under every model provider (default: global fetch; tests: a local stub). */
  readonly providerFetch?: ProviderFetch;
  /**
   * The raw HTTP client of the cloud secret stores (#1619; default: global fetch). Never `providerFetch`: a test's stub of
   * the model providers must not see credential traffic.
   */
  readonly secretsFetch?: typeof fetch;
  /**
   * Whether the secrets `configureSecrets` binds are fetched from their stores (default true). `testWith` and the test
   * builders say false unless the test opts in: a test reads the process and calls no cloud.
   */
  readonly cloudSecrets?: boolean;

  /** MCP transports by server (default: stdio / streamable HTTP from the server's config). */
  readonly transport?: TransportFactory;
  /** Replaces how MCP servers are connected (test stubs). */
  readonly connectMcp?: McpConnect;
  readonly container?: ContainerOptions;
  /** How launch branches are scheduled: a test's `TestConcurrency` (#262 S33); default the real way. */
  readonly branchScheduler?: BranchScheduler;
  /**
   * Where the instance publishes its metrics (#485, Wiki → Metrics): an OpenTelemetry
   * `MeterProvider` — an SDK one with a Prometheus or an OTLP exporter, or the global one
   * (`metrics.getMeterProvider()`). Absent = no metrics: nothing loaded, no store read.
   */
  readonly meterProvider?: MeterProvider;
  /**
   * Where the instance's spans go (#1324f, Wiki → Tracing): an OpenTelemetry `TracerProvider` the
   * caller owns (`app.close()` flushes it), or a `TracingAdapter` the application owns (`app.close()`
   * flushes and shuts it down, `ExecutionOutput.traceUrl` comes from it). Every value is masked by
   * the workflow's PII policies before it reaches a span. Absent = no tracing.
   */
  readonly tracerProvider?: TracerProvider | TracingAdapter;
  /** Where the instance's log records go besides its `Logger` (#1610): see `CreateAppOptions`. */
  readonly loggerProvider?: OtelLoggerProvider | LoggingAdapter;
}

/**
 * What the internal build path takes beyond `AppDepsOptions` (#396 PR 6): failures injected into
 * every model call — `agboss eval run --chaos` only, through `builtApplicationOf`; never an option of
 * `createApp` or `createAppDeps`.
 */
export interface BuildOptions extends AppDepsOptions {
  /** 429s, timeouts and truncated answers under the retry policy, the rate limit and the breaker. */
  readonly chaos?: ChaosOptions;
  /**
   * Wraps the providers' gateway instead (#439: a VCR recording), built as without `gateway` — an
   * option of this internal path only (`testWith`), never of `createApp`.
   */
  readonly gatewayOverProviders?: (real: () => ModelGateway) => ModelGateway;
  /**
   * `configureEnv(appEnv, { … })` values that take the place of the process's for their keys — a
   * test's (`testWith(App, { env })`), over the selected profiles' own. A key not named here resolves
   * as it always did.
   */
  readonly envOverrides?: readonly EnvOverrides<EnvContract>[];
}

/**
 * What the application gives each of its workflows: the infrastructure (one per application) and,
 * when the application runs the lifecycle hooks itself (all its workflows' components at once), the
 * list its container's instances go into.
 */
export interface WorkflowDepsParts {
  /** The instance's build (#1461), checked at start. */
  readonly build?: StartedBuild;
  readonly ownBuild?: OwnBuild;
  /** The instance's window of ended executions and its soft limits (#1550). */
  readonly expectations?: ExpectationRecorder | undefined;
  /** What records the execution streams (#1613): only an application that opted in has one. */
  readonly streamRecording?: StreamRecording | undefined;
  readonly infrastructure: Infrastructure;
  /** The application's instances in creation order; absent = this workflow runs its own hooks. */
  readonly created?: unknown[];
  /** The application's context levels (#261); absent = the workflow's own (a workflow on its own). */
  readonly contexts?: RuntimeContexts;
  /** The application's budgets (#261): every `@Budget` it lists and its name; absent = none. */
  readonly budgets?: BudgetListing;
  /** The application's observers (#261), one manager for all its workflows; absent = none. */
  readonly observer?: ExecutionObserverManager;
  /** The instance's audit log (#501): its takeovers and hand-overs; absent = none kept. */
  readonly auditLog?: AuditLogWriter;
  /**
   * The key of the tokens of `sensitive` fields (#120) and whether it is the instance's own (S94,
   * #334: then one per root execution); absent = a new one.
   */
  readonly piiKey?: ApplicationPiiKey;
  /** The instance's step slots (#332, `@Application({ maxConcurrentSteps })`); absent = no cap. */
  readonly stepSlots?: StepSlots;
  /** The instance's running step bodies (#367), one for all its workflows; absent = untracked. */
  readonly stepEntries?: StepEntries;
  /** The instance's undo of undoable actions (#340): its bound and its trees' registry. */
  readonly compensation?: CompensationParts;
  /** The instance's queue of children on any instance (#333 PR 2). */
  readonly remoteChildren?: RemoteChildren;
  /** The run dependencies of the application's other workflows, its children's (#263). */
  readonly childDepsOf?: (workflow: Class) => GraphDeps<string> | undefined;
  readonly executionHistory?: Infrastructure["executionHistory"] | undefined;
  /** The instance's pause notices (#940): each workflow's seam is made with them; absent = none. */
  readonly notices?: PauseNoticeHub;
}

/**
 * The run dependencies of one workflow of an application: its model providers behind the model
 * gateway (every model setting checked against its model first), MCP servers, and the application's
 * infrastructure. Fails fast when an MCP server is unavailable or drifted. Without `parts.created`
 * the components' `onInit` → `onStart` run at the end (a failing one stops the start, MCP and
 * tracing are closed); with it the application runs them once for all its workflows.
 */
/** What of the application's providers is in `configHash`: transport providers (#385), its own file redactor and transcriber (#1269); and its reply interpreters' instructions (#1347c). */
const hashedProvidersOf = (
  bundle: AssembledWorkflow,
): Pick<
  AppDeps,
  "modelProviders" | "ownFileRedactor" | "ownFileTranscriber" | "replyInterpreters" | "rerankers"
> => ({
  modelProviders: bundle.modelProviders,
  replyInterpreters: bundle.replyInterpreters,
  rerankers: bundle.rerankers,
  ownFileRedactor: bundle.ownFileRedactor,
  ownFileTranscriber: bundle.ownFileTranscriber,
});

export async function createWorkflowDeps(
  bundle: AssembledWorkflow,
  options: BuildOptions,
  parts: WorkflowDepsParts,
): Promise<AppDeps> {
  const env = options.processEnv ?? process.env;
  const { clock, records: turns, checkpointer } = parts.infrastructure;
  const contexts = parts.contexts ?? contextsOutsideExecution(bundle.config, clock);
  const started = await appModelsFor(bundle, options, parts);
  const { gateway: provided, evalGateway, pricing, ...models } = started;
  // a decision over a feature set its workflow does not declare fails before any request (#1703)
  const gateway = declaredFeaturesGateway(provided, bundle.featureSets);
  const lifecycle = lifecycleOf(options.container, parts.infrastructure, parts.created);
  const services = servicesFor(bundle, gateway, contexts, lifecycle.options, pricing, clock);
  const { tools, config } = await startedModels(bundle, started, services, lifecycle);
  const connect = options.connectMcp ?? connectConfigured(options.transport);
  const mcp = await connect(bundle, config, env, mcpIdentityOf(contexts));
  throwIfViolated(redactorValuesViolations(bundle, config, contexts));
  const pii = piiFor(bundle, config, { gateway, pricing, services, contexts, env }, parts);
  const tracing = await tracingFor(options, pii.observability, config.name, parts);
  const { components, budgets } = await componentsAndBudgetsOf(bundle, services, parts);
  const own = ownNoticesOf(parts.notices);
  const deps = {
    config,
    registry: createModelRegistry(config, gateway, pricing),
    ...flowFor(bundle, config, gateway, pricing, options.branchScheduler),
    prompts: bundle.prompts,
    ...hashedProvidersOf(bundle),
    ...policiesFor(bundle, services, config, gateway, pricing),
    tools: toolLookup(tools),
    pause: pauseFor(checkpointer, parts.infrastructure.pausedExecutions, turns, own.notices),
    ...(bundle.memories === undefined ? {} : { memories: bundle.memories }),
    ...components,
    pii,
    budgets,
    ...buildDepsOf(parts),
    ...optionalPartsOf(parts),
    turns,
    evaluation: evaluationFor({ turns, budgets }, evalGateway ?? gateway, pricing),
    tracing,
    contexts,
    ...runPartsOf(parts.infrastructure),
    replies: repliesFor(bundle, config, gateway, pricing, components.container),
    ...observedBy(parts.observer, parts.infrastructure, pii.observability),
    ...treeDepsOf(parts.infrastructure, withChainedChildren(parts, pii)), // #1150
    ...historyKeeperOf(historySourcesOf(parts, bundle), { clock, contexts, pii, answers: turns }),
    close: closeOf(parts.created === undefined ? lifecycle.created : undefined, mcp, tracing),
  };
  // with an application its stores start later: its build registers then (#747, #1465)
  await startedOwn(parts.created === undefined, lifecycle.created, [mcp, tracing]);
  return own.made({ ...deps, models: models.summary, ...configKeeperOf(deps) });
}

export { createAppDeps } from "./standalone-deps.js";
