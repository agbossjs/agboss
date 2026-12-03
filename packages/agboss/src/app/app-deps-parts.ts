import type { Class } from "../components/injection.js";
import { stopComponents } from "../components/container/lifecycle.js";
import { ExecutionObserverManager } from "../core/observer-manager.js";
import { executionIdsOf, type Clock } from "../infrastructure/clock.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import { frameworkLogOf, type FrameworkLog } from "../infrastructure/logger.js";
import {
  connectMcpServers,
  type McpConnections,
  type McpIdentity,
  type TransportFactory,
} from "../tools/index.js";
import type { McpConnect } from "./app-deps.js";
import type { ExecutionTracing } from "../tracing/index.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import type { GraphDeps } from "../graph/deps.js";
import type { AgentExecutionDeps } from "../run/types.js";
import { configSnapshot, executionVersions } from "../run/versions.js";
import { shortVersion, stableJson } from "../turns/index.js";
import type { StepSlots } from "./step-slots.js";
import type { StepEntries } from "../flow/runtime/step-entries.js";
import type { CompensationParts } from "../flow/runtime/compensation/registry.js";
import type { RemoteChildren } from "../flow/runtime/remote/remote-child.js";
import type { AssembledWorkflow, WorkflowServices } from "../workflow.js";
import type { ApplicationContext } from "../flow/context/application-context.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import type { ExecutionAuditLogRepository } from "../infrastructure/execution-audit-log.repository.js";
import type { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type { PiiRuntime } from "../pii/runtime.js";

/** The container's instances: lookup by class. */
export interface ContainerDeps {
  readonly container: { readonly get: <T>(token: Class<T>) => T };
}

export function containerDepsOf(
  bundle: AssembledWorkflow,
  services: WorkflowServices,
): ContainerDeps {
  const resolve = bundle.resolve(services);
  return {
    container: {
      // the container creates `token` itself: the instance is of that class
      get: <T>(token: Class<T>): T => resolve(token) as T,
    },
  };
}

/**
 * The application's observers (none for a workflow on its own) and its log, stamped by its clock —
 * both masked by the workflow's observability policies (#120 AC7).
 */
export const observedBy = (
  observer: ExecutionObserverManager | undefined,
  infrastructure: Pick<Infrastructure, "logger" | "clock" | "businessClock">,
  mask: ObservabilityMask,
): { readonly observer: ExecutionObserverManager; readonly log: FrameworkLog } => ({
  observer: (observer ?? new ExecutionObserverManager([])).masked((event) => mask.value(event)),
  // stamped by the business time (#884)
  log: frameworkLogOf(infrastructure.logger, businessClockOf(infrastructure), (message) =>
    mask.text(message),
  ),
});

/** The clocks a workflow's deps keep: the runtime's, and the business one when it is another (#884). */
export const clockPartsOf = (
  infrastructure: Pick<Infrastructure, "clock" | "businessClock">,
): { readonly clock: Clock; readonly businessClock?: Clock } => ({
  clock: infrastructure.clock,
  ...(infrastructure.businessClock === undefined ||
  infrastructure.businessClock === infrastructure.clock
    ? {}
    : { businessClock: infrastructure.businessClock }),
});

/** Closes what the app opened besides its components: MCP connections, tracing. */
export const releaseOf =
  (mcp: McpConnections, tracing: ExecutionTracing | undefined) => async (): Promise<void> => {
    try {
      await mcp.close();
    } finally {
      await tracing?.close();
    }
  };

/**
 * The stop of a workflow's parts (#261): with `created` (its own hooks) `onStop` of the
 * components, the running executions awaited, `onDestroy`; without (the application runs the hooks)
 * the executions awaited only. Then MCP and tracing — also when a hook failed.
 */
export const closeOf =
  (created: unknown[] | undefined, mcp: McpConnections, tracing: ExecutionTracing | undefined) =>
  async (executionsDone?: () => Promise<void>): Promise<void> => {
    try {
      if (created === undefined) await executionsDone?.();
      else await stopComponents(created, executionsDone);
    } finally {
      await releaseOf(mcp, tracing)();
    }
  };

/** What the instance gives each workflow's tree (#263, #332, #367). */
export interface TreeParts {
  readonly childDepsOf?: ((workflow: Class) => GraphDeps<string> | undefined) | undefined;
  readonly stepSlots?: StepSlots | undefined;
  readonly stepEntries?: StepEntries | undefined;
  readonly compensation?: CompensationParts | undefined;
  /** The instance's queue of children on any instance (#333 PR 2). */
  readonly remoteChildren?: RemoteChildren | undefined;
  /** The application's idempotency keys (#825): its steps' business-key fingerprints. */
  readonly fingerprintKeys?: GraphDeps<string>["fingerprintKeys"];
}

/**
 * What a workflow's deps make its tree with: its ids (#313, kept before use, #591), its children's deps when given (#263),
 * the instance's step slots when the application caps them (#332), its running step bodies (#367).
 */
export const treeDepsOf = (
  { idGenerator, executionLeases }: Pick<Infrastructure, "idGenerator" | "executionLeases">,
  { childDepsOf, stepSlots, stepEntries, compensation, remoteChildren, fingerprintKeys }: TreeParts,
): Pick<
  GraphDeps<string>,
  | "childDepsOf"
  | "executionIds"
  | "stepSlots"
  | "stepEntries"
  | "compensation"
  | "remoteChildren"
  | "fingerprintKeys"
> => ({
  executionIds: executionIdsOf(idGenerator, executionLeases),
  ...(childDepsOf === undefined ? {} : { childDepsOf }),
  ...(stepSlots === undefined ? {} : { stepSlots }),
  ...(stepEntries === undefined ? {} : { stepEntries }),
  ...(compensation === undefined ? {} : { compensation }),
  ...(remoteChildren === undefined ? {} : { remoteChildren }),
  // what its steps' business-key fingerprints are keyed by (#825)
  ...(fingerprintKeys === undefined ? {} : { fingerprintKeys }),
});

/** Stores the config snapshot of this version; warns when the version already had other content. */
export async function versionWarnings(deps: AgentExecutionDeps<string>): Promise<string[]> {
  const { configVersion, configHash } = executionVersions(deps);
  const { drift } = await deps.turns.rememberConfig(
    deps.config.name,
    configVersion,
    configHash,
    stableJson(configSnapshot(deps)),
  );
  return drift
    ? [
        `config "${deps.config.name}" ${configVersion} changed without a version bump (hash ${shortVersion(configHash)})`,
      ]
    : [];
}

/** The config snapshot's write and the warnings it adds (#747): written once the stores started. */
export function configKeeperOf(deps: AgentExecutionDeps<string>): {
  readonly warnings: readonly string[];
  readonly rememberConfig: () => Promise<void>;
} {
  const warnings: string[] = [];
  const rememberConfig = async (): Promise<void> => {
    warnings.push(...(await versionWarnings(deps)));
  };
  return { warnings, rememberConfig };
}

/** What a workflow saves its roots' history with: the store and what a record is made of. */
export interface ExecutionHistoryKeeper {
  readonly repository: ExecutionHistoryRepository;
  readonly clock: Clock;
  readonly application: ApplicationContext;
  /** The workflow's observability mask: what a trace shows of a value. */
  readonly mask: ObservabilityMask;
  /** Who answered each pause of a tree (#267 S107). */
  readonly answers: Pick<ExecutionRecordRepository, "findPauseAnswersByTenantIdAndRootExecutionId">;
  /** The audit log (#501): a record carries its tree's rows as they stand when it is saved. */
  readonly auditLog?: AuditLogReader | undefined;
  /** The calls that left the system (#505): a record carries its tree's as they stand when saved. */
  readonly outboundCalls?: OutboundCallsReader | undefined;
}

/** What a record reads of the outbound calls: its tree's. */
export type OutboundCallsReader = Pick<
  OutboundCallRepository,
  "findAllByTenantIdAndRootExecutionId"
>;

/** What a record reads of the audit log: its tree's rows. */
export type AuditLogReader = Pick<
  ExecutionAuditLogRepository,
  "findAllByTenantIdAndRootExecutionIdOrderByOccurredAt"
>;

/** What a keeper is made from: the workflow's clock, contexts, PII runtime and pause answers. */
export interface ExecutionHistoryParts {
  readonly clock: Clock;
  readonly contexts: Pick<RuntimeContexts, "application">;
  readonly pii: Pick<PiiRuntime, "observability">;
  readonly answers: ExecutionHistoryKeeper["answers"];
}

/** Where a workflow's history goes (#401) and what it reads of the audit log (#501). */
export interface HistorySources {
  readonly executionHistory?: ExecutionHistoryRepository | undefined;
  readonly infrastructure: {
    readonly auditLog?: AuditLogReader | undefined;
    readonly outboundCalls?: OutboundCallsReader | undefined;
    readonly businessClock?: Clock | undefined;
  };
}

/** A workflow's keeper, when its application keeps the history; nothing otherwise. */
export const historyKeeperOf = (
  sources: HistorySources,
  parts: ExecutionHistoryParts,
): { readonly executionHistory?: ExecutionHistoryKeeper } =>
  sources.executionHistory === undefined
    ? {}
    : {
        executionHistory: {
          repository: sources.executionHistory,
          // the history's times are the business time (#884)
          clock: sources.infrastructure.businessClock ?? parts.clock,
          application: parts.contexts.application,
          mask: parts.pii.observability,
          answers: parts.answers,
          auditLog: sources.infrastructure.auditLog,
          outboundCalls: sources.infrastructure.outboundCalls,
        },
      };

/** What an MCP server's handshake says: the application's name and version. */
export const mcpIdentityOf = (contexts: RuntimeContexts): McpIdentity => ({
  name: contexts.application.name,
  version: contexts.application.version,
  application: contexts.application,
});

/** How the MCP servers of a workflow get connected by default: their configured transports. */
export const connectConfigured =
  (transport: TransportFactory | undefined): McpConnect =>
  (bundle, _config, env, identity) =>
    connectMcpServers(
      bundle.mcpServerConfigs,
      bundle.mcpServers,
      bundle.serverTools ?? [],
      env,
      transport,
      identity,
    );
