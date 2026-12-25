import type { BuiltApp } from "../app/create-app.js";
import type { AuditLogWriter } from "../app/execution-leases.js";
import type { ForkLauncher } from "../app/remote/fork-handle.js";
import type { StepHolds } from "../app/step-slots.js";
import { launchesQueued } from "../flow/analyse/child-placements.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { StartedBuild } from "../manifest/build-status.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceSeams } from "./instance-seams.js";
import { isolatedSupervisorOf } from "./isolated-supervisor-of.js";
import type { StepsAtStop } from "./instance-steps.js";
import { startPauseTimers, type PauseTimers } from "./pause-timers.js";
import { ExecutionRole, runsBackground } from "../app/execution-role.js";
import type { RefusingParts } from "./wake-refuser.js";
import { rootWorkersOf } from "./root-worker-start.js";
import { workerLeasesOf } from "./worker-leases.js";
import {
  fairnessWiringOf,
  type QueueFairnessWiring,
  type QuotaSkip,
} from "../app/remote/queue-fairness-wiring.js";
import { allOf, schedulesOf, type ScheduleMetered } from "./schedule-worker-start.js";

/**
 * The workers of one application instance besides its executions: the claims of queued children
 * (#333 PR 2), the supervisor of its isolated workers (#1286b) and, in the fork of an isolated
 * worker, its one targeted claim and the idle looks that stand in for the sweep and the pause timers.
 */

/** What an instance needs of `@Application({ isolatedWorker })` (#1286b). */
export interface IsolatedParts {
  /** An eval attempt (#884): a virtual worker claims the isolated children, and no process is forked. */
  readonly isVirtual?: boolean | undefined;
  /** Set in the fork of an isolated child: the child it runs. */
  readonly child?: InstanceSeams["isolatedChild"] | undefined;
  /** How its supervisor starts a process; absent = a child process. */
  readonly launch?: ForkLauncher | undefined;
}

/** What an instance's seams and contexts give its isolated workers (#1286b). */
export const isolatedPartsOf = (
  seams: Pick<InstanceSeams, "isolatedChild" | "isolatedLauncher" | "virtualWorker">,
): IsolatedParts => ({
  child: seams.isolatedChild,
  launch: seams.isolatedLauncher,
  isVirtual: seams.virtualWorker,
});

/** What the instance's app is composed from: the shared parts, its observer, log and contexts, and what its seams say. */
export const surfaceOf = <TCommon extends object, TOwn extends object>(
  common: TCommon,
  own: TOwn,
  seams: InstanceSeams,
): TCommon &
  TOwn & { readonly quiet: InstanceSeams["quiet"]; readonly isolated: IsolatedParts } => ({
  ...common,
  ...own,
  quiet: seams.quiet,
  isolated: isolatedPartsOf(seams),
});

/** What the workers read of the instance. */
export interface WorkerParts extends RefusingParts, ScheduleMetered {
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  /** What the instance's build was checked as (#1758): its isolated children are checked against the same manifest. */
  readonly build?: StartedBuild | undefined;
  readonly stepSlots?: StepHolds | undefined;
  readonly isolated?: IsolatedParts | undefined;
  readonly stepsAtStop: StepsAtStop;
  readonly auditLog?: AuditLogWriter;
  /** Which duties the instance runs (#1614); default `All`. */
  readonly role?: ExecutionRole | undefined;
  /** Counts a claim a tenant's cap skipped (#1616). */
  readonly onQuotaSkip?: ((skip: QuotaSkip) => void) | undefined;
}

/** A worker that stops. */
export interface Stoppable {
  readonly stop: () => Promise<void>;
  /** Why the workers did not start (#1609), `undefined` while they did. */
  readonly startFailure?: () => string | undefined;
}

/** What an instance that continues nothing runs in place of its workers. */
const NO_WORKER: Stoppable = { stop: () => Promise.resolve() };

/** Whether a workflow of the instance launches a child on any instance (#333 PR 2). */
const launchesAnywhere = (workflows: readonly BuiltApp[]): boolean =>
  workflows.some((workflow) => launchesQueued(workflow.deps.graph.nodes.values()));

/**
 * The instance's claims of queued children (#333 PR 2), loaded and started only when one of its
 * workflows launches a child on any instance — in the fork of an isolated worker (#1286b), its one
 * targeted claim; `stop()` resolves once they ended.
 */
export function childWorkersOf(
  workflows: readonly BuiltApp[],
  parts: WorkerParts,
  interruption: AbortSignal,
  fairness?: QueueFairnessWiring,
): Stoppable {
  const target = parts.isolated?.child;
  if (target === undefined && !launchesAnywhere(workflows)) return NO_WORKER;
  const { infrastructure, log } = parts;
  const started = Promise.all([
    lazyLoad(import("../app/remote/child-workers.js")),
    lazyLoad(import("../app/remote/child-target-worker.js")),
    lazyLoad(import("../app/remote/child-registry.js")),
    lazyLoad(import("../app/remote/virtual-worker.js")),
    lazyLoad(import("../app/remote/child-eligibility.js")),
  ]).then(([workers, targeted, registry, virtual, eligible]) => {
    const own = {
      queue: infrastructure.childQueue,
      // the limit is the application's, so every workflow has the same
      leases: workerLeasesOf(
        parts,
        fairness?.isWaitMarked === true,
        workflows[0]?.deps.takeoverLimit,
      ),
      trees: infrastructure.executionTrees,
      records: infrastructure.records,
      clock: infrastructure.clock,
      log,
      capacity: parts.stepSlots,
      interruption,
      registry: registry.childRegistryOf(workflows),
      serde: infrastructure.checkpointer.serde,
      // #1465: the claim takes only what this build may continue, in the store's one atomic step
      eligibility: eligible.eligibilityOf(parts.ownBuild),
      fairness,
    };
    const general =
      target === undefined
        ? workers.startChildWorkers(own)
        : targeted.startTargetWorker(own, target);
    // an eval attempt (#884): a worker of another instance beside this one, so no child waits for a process that is not there
    const other = parts.isolated?.isVirtual === true ? virtual.startVirtualWorker(own) : undefined;
    return {
      stop: async () => {
        await Promise.all([general.stop(), other?.stop()]);
      },
    };
  });
  return { stop: async () => (await started).stop() };
}

/**
 * The timers of an instance that runs no background duty (#1614): an `Api` instance still beats its liveness row — a loop of
 * that one look, so its build is alive for `buildLook` yet never a worker; any other (an `Ingress`, a fork) keeps `idle`.
 */
export function beatOnlyTimersOf(
  parts: Pick<WorkerParts, "infrastructure" | "log" | "ownBuild">,
  role: ExecutionRole,
  signal: AbortSignal,
  idle: PauseTimers,
): PauseTimers {
  const { ownBuild } = parts;
  if (role !== ExecutionRole.Api || ownBuild === undefined || ownBuild.isReadOnly) return idle;
  return startPauseTimers({
    clock: parts.infrastructure.clock,
    log: parts.log,
    signal,
    looks: [{ name: "beat", run: () => ownBuild.beat() }],
  });
}

/**
 * Whether the instance runs no sweep and no timer of its own: a fork runs one child; an instance that registered no build
 * (#1465, an operator's read) has no rank, so it continues nothing — an execution is never taken without the gate.
 */
export const continuesNothing = (parts: WorkerParts): boolean =>
  parts.isolated?.child !== undefined || parts.ownBuild?.isReadOnly === true;

/** The claims of queued children and the supervisor of isolated workers; none for an instance that registered no build. */
export function workersOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  parts: WorkerParts,
  signal: AbortSignal,
): { readonly workers: Stoppable; readonly supervisor: Stoppable } {
  if (parts.ownBuild?.isReadOnly === true) return { workers: NO_WORKER, supervisor: NO_WORKER };
  // #1614: an `Ingress` or an `Api` instance claims nothing in the background
  if (parts.role !== undefined && !runsBackground(parts.role))
    return { workers: NO_WORKER, supervisor: NO_WORKER };
  // #1616: one tenant load for the roots' and the children's claims of this instance
  const { infrastructure, onQuotaSkip } = parts;
  const fairness = fairnessWiringOf(assembled.queueFairness, infrastructure, onQuotaSkip);
  return {
    workers: allOf(
      childWorkersOf(workflows, parts, signal, fairness),
      rootWorkersOf(workflows, parts, signal, fairness),
      schedulesOf(assembled, workflows, parts, signal),
    ),
    supervisor: isolatedSupervisorOf(assembled, parts, fairness),
  };
}
