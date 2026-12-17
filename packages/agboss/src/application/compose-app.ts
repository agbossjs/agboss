import { ExecutionRole, runsForeground } from "../app/execution-role.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { ExpectationRecorder } from "./expectation-reservoir.js";
import { logBuild } from "./instance-build.js";
import type { StartedBuild } from "../manifest/build-status.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { operatorCallsOf } from "./operator-calls.js";
import type { RagTarget } from "../app/erase-rags.js";
import { erasureResumeOf, ragTargetsOf, type EraseStores } from "./erase-calls.js";
import { keptAlive, pauseCallsOf } from "./kept-alive-app.js";
import { assemblyWarningsOf, logStart, warningText } from "./start-log.js";
import { stopOf, type InstanceParts } from "./graceful-stop.js";
import type { BuiltApplication } from "./create-app.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { appWorkflowOf, rememberAppWorkflow } from "../app/app-workflow.js";
import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { Class } from "../components/injection.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { AssembledApplication } from "./assemble.js";
import type { GracefulStop } from "./graceful-stop.js";
import { listedProviderCheckOf, rememberListedProviders } from "./listed-providers.js";
import type { ApplicationHealth } from "../health/health-sources.js";
import { instanceHealthOf } from "./instance-health.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionAuditLogRepository } from "../infrastructure/execution-audit-log.repository.js";
import type { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import { instanceReadsOf, listPausesOf } from "./instance-reads.js";
import { feedbackCallOf } from "./execution-feedback.js";
import { rememberMeshSettings } from "../mesh/mesh-settings.js";
import { meshSettingsFor } from "../mesh/mesh-start.js";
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

/** An `Ingress` instance runs no execution in its process (#1614): `execute` and `resume` are refused before anything is read. */
function refusedOnIngress(role: ExecutionRole, operation: "execute" | "resume"): void {
  if (!runsForeground(role)) throw new ExecutionError.RoleForbidden({ role, operation });
}

/** `execute` and `resume` of an instance with `role`: refused on an `Ingress` one. */
const foregroundOf = (
  role: ExecutionRole,
  calls: Pick<AnyTenantApp, "execute" | "resume">,
): Pick<AnyTenantApp, "execute" | "resume"> => ({
  execute: (...call) => {
    refusedOnIngress(role, "execute");
    return calls.execute(...call);
  },
  resume: (...call) => {
    refusedOnIngress(role, "resume");
    return calls.resume(...call);
  },
});

/** `enqueue` and `enqueueResume` take no lease and run no step here: every role may call them (#1614). */
const intakeOf = (
  starts: ReadonlyMap<Class, BuiltApp>,
  first: BuiltApp,
  ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
): Pick<AnyTenantApp, "enqueue" | "enqueueResume"> => ({
  enqueue: (start, input, ...options) =>
    (starts.get(start) ?? first).app.enqueue(start, input, ...options),
  enqueueResume: async (request, options) =>
    (await ofPause(request.pauseId, options?.tenantId)).app.enqueueResume(request, options),
});

/** What an instance adds to its workflows' apps: its graceful stop, warnings and probes. */
export interface InstanceSurface
  extends
    Pick<
      Infrastructure,
      "pausedExecutions" | "executionHistory" | "records" | "executionLeases" | "clock"
    >,
    EraseStores,
    Pick<InstanceParts, "ownBuild" | "role"> {
  readonly stop: GracefulStop;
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
  /** The instance's log pipeline (#1610): `app.flushLogs()`, and what a call settles before it returns. */
  readonly logs?: LogPipeline | undefined;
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
  ofThread: (thread: string, tenantId?: string) => Promise<BuiltApp>,
  settled: ReturnType<typeof logsSettled>,
): Pick<AnyTenantApp, "cancel" | "stop" | "pause" | "unpause" | "steer"> => ({
  cancel: async (threadId, options) =>
    settled(async () =>
      (await ofThread(threadId, options?.tenantId)).app.cancel(threadId, options),
    ),
  stop: async (threadId, options) =>
    settled(async () => (await ofThread(threadId, options?.tenantId)).app.stop(threadId, options)),
  pause: async (threadId, options) =>
    (await ofThread(threadId, options?.tenantId)).app.pause(threadId, options),
  unpause: async (threadId, options) =>
    settled(async () =>
      (await ofThread(threadId, options?.tenantId)).app.unpause(threadId, options),
    ),
  steer: async (threadId, options) =>
    (await ofThread(threadId, options.tenantId)).app.steer(threadId, options),
});

/** Which workflow a tenant's thread and a tenant's pause belong to: the first for what no workflow knows. */
function routesOf(workflows: readonly BuiltApp[], first: BuiltApp) {
  /** The workflow a tenant's thread belongs to; an unknown thread goes to the first, which rejects it. */
  const ofThread = async (thread: string, tenantId = DEFAULT_TENANT_ID): Promise<BuiltApp> => {
    for (const workflow of workflows) {
      const { turns, config } = workflow.deps;
      if (await turns.hasThread(config.name, tenantId, thread)) return workflow;
    }
    return first;
  };
  /** The workflow a tenant's pause waits in (a child's: its root's); an unknown one goes to the first. */
  const ofPause = async (pauseId: string, tenantId = DEFAULT_TENANT_ID): Promise<BuiltApp> => {
    const pause = await first.deps.pause?.pauses.findByTenantIdAndPauseId(tenantId, pauseId);
    // a pause inside a child workflow (#263) is resumed by its root's workflow: the thread's
    if (pause !== undefined && pause.executionId !== pause.rootExecutionId)
      return ofThread(pause.threadId, tenantId);
    return workflows.find((workflow) => workflow.deps.config.name === pause?.workflow) ?? first;
  };
  return { ofThread, ofPause };
}

export function composeApp(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  surface: InstanceSurface,
  processEnv: NodeJS.ProcessEnv = process.env,
): AnyTenantApp {
  const { stop, warnings } = surface;
  const settled = logsSettled(surface.logs);
  const [first] = workflows;
  // the assembly rejects an application without workflows
  if (first === undefined) throw new Error(`${assembled.name} has no workflows`);
  const starts = startsOf(workflows);
  const { ofThread, ofPause } = routesOf(workflows, first);
  const role = surface.role ?? ExecutionRole.All;
  const app: AnyTenantApp = keptAlive(assembled.hasTenantContext, {
    name: assembled.name,
    version: assembled.version,
    warnings,
    models: [...new Set(workflows.flatMap((workflow) => workflow.app.models))],
    // the start a plain text goes to: the first listed workflow's that has one
    textStart: workflows.map((one) => one.app.textStart).find((start) => start !== undefined),
    // a start no workflow has goes to the first, whose check rejects it (`onRunRejected`)
    role,
    ...foregroundOf(role, {
      execute: async (start, input, ...options) =>
        settled(async () => (starts.get(start) ?? first).app.execute(start, input, ...options)),
      resume: async (request, options) =>
        settled(async () =>
          (await ofPause(request.pauseId, options?.tenantId)).app.resume(request, options),
        ),
    }),
    ...intakeOf(starts, first, ofPause),
    ...pauseCallsOf(ofPause),
    ...threadCallsOf(ofThread, settled),
    close: async (options) => stop.close(options),
    flushLogs: async () => surface.logs?.flush(),
    ...instanceReadsOf(surface),
    listPauses: async (query) => listPausesOf(workflows, ofThread, surface.pausedExecutions)(query),
    ...feedbackCallOf({ history: surface.executionHistory, workflows }),
    ...operatorCallsOf(surface, ofThread, ofPause, () => app),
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
  readonly build?: StartedBuild | undefined;
  /** The instance's window of ended executions (#1550). */
  readonly expectations?: ExpectationRecorder | undefined;
}

/** The instance's stop and sweep started, its start logged, its app composed (the sweep's erasures bound last, #1471). */
export function instanceAppOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  parts: InstanceAppParts,
): Pick<BuiltApplication, "app" | "infrastructure" | "closed" | "log"> {
  const { infrastructure, log, build } = parts;
  const { stop, sweep, timers, erasures } = stopOf(assembled, workflows, parts);
  const warnings = startupWarningsOf(assembled, workflows);
  if (build !== undefined) logBuild(log, build);
  if (parts.quiet !== true)
    logStart(log, parts.contexts.application, assembled.workflows, warnings);
  const health = instanceHealthOf(assembled, workflows, { stop, sweep, timers, ...parts });
  const rags = ragTargetsOf(assembled, (token) => app.resolve(token));
  const surface = {
    ...{ stop, warnings, health, rags, ownBuild: parts.ownBuild, expectations: parts.expectations },
    logs: parts.logs,
    role: parts.role,
    ...infrastructure,
  };
  const app = composeApp(assembled, workflows, surface, parts.processEnv);
  erasures.resume = erasureResumeOf(surface, () => app);
  return { app, infrastructure, closed: stop.closed, log };
}

/** The assembly warnings, then each workflow's own (a config changed without a version bump). */
const startupWarningsOf = (
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
): readonly string[] => [
  ...assemblyWarningsOf(assembled).map(warningText),
  ...workflows.flatMap((workflow) => workflow.app.warnings),
];
