import type { ReflectionScoring } from "../reflection/scoring.js";
import type { ForkSources } from "../app/fork.js";
import { ExecutionRole } from "../app/execution-role.js";
import { intakeOf } from "./foreground-calls.js";
import type { ExpectationRecorder } from "./expectation-reservoir.js";
import { logBuild } from "./instance-build.js";
import type { StartedBuild } from "../manifest/build-status.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { operatorCallsOf } from "./operator-calls.js";
import { scheduleCallsOf } from "./schedule-calls.js";
import { routesOf, type OfThread } from "./thread-routes.js";
import type { RagTarget } from "../app/erase-rags.js";
import { erasureResumeOf, ragTargetsOf, type EraseStores } from "./erase-calls.js";
import { keptAlive, pauseCallsOf } from "./kept-alive-app.js";
import type { Secret } from "../environments/secret.js";
import { logStart, startupWarningsOf } from "./start-log.js";
import { stopOf } from "./graceful-stop.js";
import type { InstanceParts } from "./instance-parts.js";
import type { BuiltApplication } from "./create-app.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { appWorkflowOf, rememberAppWorkflow } from "../app/app-workflow.js";
import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { Class } from "../components/injection.js";
import type { AssembledApplication } from "./assemble.js";
import type { GracefulStop } from "./graceful-stop.js";
import type { RecoverySweep } from "../infrastructure/recovery.js";
import type { AnsweredRoot } from "../infrastructure/root-wakes.js";
import { listedProviderCheckOf, rememberListedProviders } from "./listed-providers.js";
import type { ApplicationHealth } from "../health/health-sources.js";
import { instanceHealthOf } from "./instance-health.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionAuditLogRepository } from "../infrastructure/execution-audit-log.repository.js";
import type { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import { instanceReadsOf, listPausesOf } from "./instance-reads.js";
import { keptExecutionCallsOf } from "./kept-execution-calls.js";
import { rememberMeshSettings } from "../mesh/mesh-settings.js";
import { meshSettingsFor } from "../mesh/mesh-start.js";
import type { DryRunHost } from "./dry-run-host.js";
import { runCallsOf } from "./run-calls.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { LogPipeline } from "../logging/log-pipeline.js";

/**
 * The app of an application instance (#261): `execute` runs the workflow its start belongs to (a
 * start is the door of one workflow), `resume` the workflow its pause waits in, `cancel` the
 * workflow of the thread; `close()` is
 * the instance's graceful stop (`graceful-stop.ts`); `checkLiveness()` / `checkReadiness()` its
 * probes (#300, loaded on first use).
 */

/** Each start class with the workflow it opens. */
function startsOf(workflows: readonly BuiltApp[]): ReadonlyMap<Class, BuiltApp> {
  const starts = new Map<Class, BuiltApp>();
  for (const workflow of workflows) {
    for (const node of workflow.bundle.graph.nodes.values()) {
      if (node.kind === ComponentKind.WorkflowStart) starts.set(node.component, workflow);
    }
  }
  return starts;
}

/** What an instance adds to its workflows' apps: its graceful stop, warnings and probes. */
export interface InstanceSurface
  extends
    Pick<
      Infrastructure,
      "pausedExecutions" | "executionHistory" | "records" | "executionLeases" | "costLedger"
    >,
    Pick<Infrastructure, "clock" | "businessClock">,
    EraseStores,
    Pick<InstanceParts, "ownBuild" | "role"> {
  readonly stop: GracefulStop;
  /** Continues an answered tree on this instance now, when it runs the background (#1614). */
  readonly wake: RecoverySweep["wake"];
  /** The application's knowledge bases, for an erasure (#1471). */
  readonly rags: () => readonly RagTarget[];
  /** `app.checkLiveness()` / `app.checkReadiness()` (#300). */
  readonly health: ApplicationHealth;
  /** The assembly warnings, then each workflow's (a config changed without a version bump). */
  readonly warnings: readonly string[];
  /** `app.auditLogOf` (#501): the instance's audit log. */
  readonly auditLog: ExecutionAuditLogRepository;
  /** `app.outboundCallsOf` / `app.pendingOutboundCallsOf` (#505): the instance's outbound calls. */
  readonly outboundCalls: OutboundCallRepository;
  /** `app.executionExpectations` (#1550): the instance's window of ended executions. */
  readonly expectations?: ExpectationRecorder | undefined;
  /** What answers a dry run (#1620): its stores' overlays; absent for an instance that has none. */
  readonly dryRun?: DryRunHost | undefined;
  /** The instance's log pipeline (#1610): `app.flushLogs()`, and what a call settles before it returns. */
  readonly logs?: LogPipeline | undefined;
  readonly reflectionScoring?: ReflectionScoring | undefined;
  readonly forkWithProfile?: ForkSources["withProfile"];
  /** The instance's own log: what an operator's call could not record (#1843). */
  readonly log: FrameworkLog;
  /** This instance, as the audit log names it. */
  readonly instanceId: string;
}

/**
 * A call that returns only once the entries its steps logged are written (#1610): a caller reads the
 * log or the provider's records right after `await app.execute(…)`.
 */
const logsSettled =
  (logs: LogPipeline | undefined) =>
  async <TResult>(call: () => Promise<TResult>): Promise<TResult> => {
    try {
      return await call();
    } finally {
      await logs?.settled();
    }
  };

/** `cancel` and `stop`: each routed to the workflow its thread belongs to. */
const threadCallsOf = (
  ofThread: OfThread,
  settled: ReturnType<typeof logsSettled>,
): Pick<AnyTenantApp, "cancel" | "stop" | "pause" | "unpause" | "steer"> => ({
  cancel: async (threadId, options) =>
    settled(async () =>
      (await ofThread(threadId, options?.tenantId, options)).app.cancel(threadId, options),
    ),
  stop: async (threadId, options) =>
    settled(async () =>
      (await ofThread(threadId, options?.tenantId, options)).app.stop(threadId, options),
    ),
  pause: async (threadId, options) =>
    (await ofThread(threadId, options?.tenantId, options)).app.pause(threadId, options),
  unpause: async (threadId, options) =>
    settled(async () =>
      (await ofThread(threadId, options?.tenantId, options)).app.unpause(threadId, options),
    ),
  steer: async (threadId, options) =>
    (await ofThread(threadId, options.tenantId, options)).app.steer(threadId, options),
});

export function composeApp(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  surface: InstanceSurface,
  processEnv: NodeJS.ProcessEnv = process.env,
): AnyTenantApp {
  const { stop, warnings, role = ExecutionRole.All } = surface;
  const settled = logsSettled(surface.logs);
  const [first] = workflows;
  // the assembly rejects an application without workflows
  if (first === undefined) throw new Error(`${assembled.name} has no workflows`);
  const starts = startsOf(workflows);
  const { ofThread, ofPause } = routesOf(workflows, first, surface.rootQueue);
  const foregroundOn = runCallsOf(surface, ofPause, settled);
  const app: AnyTenantApp = keptAlive(assembled.hasTenantContext, {
    name: assembled.name,
    version: assembled.version,
    warnings,
    models: [...new Set(workflows.flatMap((workflow) => workflow.app.models))],
    // the start a plain text goes to: the first listed workflow's that has one
    textStart: workflows.map((one) => one.app.textStart).find((start) => start !== undefined),
    // a start no workflow has goes to the first, whose check rejects it (`onRunRejected`)
    role,
    ...foregroundOn((start) => starts.get(start) ?? first),
    ...intakeOf(starts, first, ofPause, surface.wake),
    ...pauseCallsOf(ofPause),
    ...threadCallsOf(ofThread, settled),
    close: async (options) => stop.close(options),
    flushLogs: async () => surface.logs?.flush(),
    ...instanceReadsOf(surface, workflows),
    listPauses: async (query) => listPausesOf(workflows, ofThread, surface.pausedExecutions)(query),
    ...keptExecutionCallsOf(
      {
        ...{ surface, workflows, settled },
        withProfile: surface.forkWithProfile,
        executeOn: (workflow) => foregroundOn(() => workflow).execute,
      },
      () => app,
    ),
    ...operatorCallsOf(surface, ofThread, ofPause, () => app, workflows),
    ...scheduleCallsOf(assembled, workflows, surface, first.deps.log),
    resolve: (token) => first.app.resolve(token),
    hasTool: (name) => workflows.some((workflow) => workflow.app.hasTool(name)),
  });
  const remembered = appWorkflowOf(first.app);
  if (remembered !== undefined) rememberAppWorkflow(app, remembered);
  rememberListedProviders(app, listedProviderCheckOf(assembled.modules));
  // the instance's one observer manager: every workflow's is it (#875, #860)
  const mesh = meshSettingsFor(assembled, app, processEnv);
  rememberMeshSettings(app, () => mesh);
  return app;
}

/**
 * An application instance once its workflows are built and started (#261): its recovery sweep and
 * graceful stop, its start logged with its warnings, its probes and its app.
 */

/** What an instance's app is made of once its workflows are built. */
export interface InstanceAppParts extends InstanceParts {
  /** The instance's log pipeline (#1610): `app.flushLogs()` and what a call settles. */
  readonly logs?: LogPipeline | undefined;
  readonly contexts: RuntimeContexts;
  readonly quiet: boolean | undefined;
  /** The process environment the instance reads its references from (the mesh's keys). */
  readonly processEnv: NodeJS.ProcessEnv;
  /** Resolved rotating secrets from cloud stores (#1843): checked for short unscrubbable values. */
  readonly resolvedSecrets?: ReadonlyMap<unknown, Secret> | undefined;
  readonly build?: StartedBuild | undefined;
  /** What answers a dry run (#1620). */
  readonly dryRun?: DryRunHost | undefined;
  /** The instance's window of ended executions (#1550). */
  readonly expectations?: ExpectationRecorder | undefined;
  readonly reflectionScoring?: ReflectionScoring | undefined;
  readonly forkWithProfile?: ForkSources["withProfile"];
}

/** The instance's stop and sweep started, its start logged, its app composed (the sweep's erasures bound last, #1471). */
export function instanceAppOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  parts: InstanceAppParts,
): Pick<BuiltApplication, "app" | "infrastructure" | "closed" | "log"> {
  const { infrastructure, log, build } = parts;
  const { stop, erasures, refuser, ...probes } = stopOf(assembled, workflows, parts);
  const warnings = startupWarningsOf(
    assembled,
    workflows.flatMap((workflow) => workflow.app.warnings),
    parts.processEnv,
    parts.resolvedSecrets,
  );
  if (build !== undefined) logBuild(log, build);
  if (parts.quiet !== true)
    logStart(log, parts.contexts.application, assembled.workflows, warnings);
  const health = instanceHealthOf(assembled, workflows, { stop, ...probes, ...parts });
  const rags = ragTargetsOf(assembled, (token) => app.resolve(token));
  const surface = {
    ...{ stop, warnings, health, rags, ownBuild: parts.ownBuild, expectations: parts.expectations },
    wake: (root: AnsweredRoot) => {
      probes.sweep.wake(root);
    },
    ...{ dryRun: parts.dryRun, logs: parts.logs, log, role: parts.role },
    ...{ reflectionScoring: parts.reflectionScoring, forkWithProfile: parts.forkWithProfile },
    instanceId: parts.contexts.application.instanceId,
    ...infrastructure,
  };
  const app = composeApp(assembled, workflows, surface, parts.processEnv);
  const { maxErasureRetryPause: maxRetryPause } = assembled;
  erasures.resume = erasureResumeOf(surface, () => app, { maxRetryPause, refuser });
  return { app, infrastructure, closed: stop.closed, log };
}
