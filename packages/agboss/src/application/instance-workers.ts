import type { BuiltApp } from "../app/create-app.js";
import {
  executionLeasesOf,
  type AuditLogWriter,
  type ExecutionLeases,
} from "../app/execution-leases.js";
import type { OwnBuild } from "../app/own-build.js";
import type { ForkLauncher } from "../app/remote/fork-handle.js";
import type { StepHolds } from "../app/step-slots.js";
import { launchesQueued } from "../flow/analyse/child-placements.js";
import { leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { driverOf } from "../storage/storage-assembly.js";
import { StorageRole } from "../storage/storage-driver.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceSeams } from "./instance-seams.js";
import type { StepsAtStop } from "./instance-steps.js";
import { startPauseTimers, type PauseTimers } from "./pause-timers.js";
import { ExecutionRole, runsBackground } from "../app/execution-role.js";
import { rootWorkersOf } from "./root-worker-start.js";
import { markedRowsOf } from "../app/waiting-mark.js";
import {
  fairnessWiringOf,
  type QueueFairnessWiring,
  type QuotaSkip,
} from "../app/remote/queue-fairness-wiring.js";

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
export interface WorkerParts {
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  readonly stepSlots?: StepHolds | undefined;
  readonly isolated?: IsolatedParts | undefined;
  readonly stepsAtStop: StepsAtStop;
  readonly auditLog?: AuditLogWriter;
  /** The instance's build (#1465): one that registered none (an operator's read) runs no worker. */
  readonly ownBuild?: OwnBuild | undefined;
  /** Which duties the instance runs (#1614); default `All`. */
  readonly role?: ExecutionRole | undefined;
  /** Counts a claim a tenant's cap skipped (#1616). */
  readonly onQuotaSkip?: ((skip: QuotaSkip) => void) | undefined;
}

/** A worker that stops. */
interface Stoppable {
  readonly stop: () => Promise<void>;
  /** Why the workers did not start (#1609), `undefined` while they did. */
  readonly startFailure?: () => string | undefined;
}

const NONE: Stoppable = { stop: () => Promise.resolve() };

/** Whether a workflow of the instance launches a child on any instance (#333 PR 2). */
const launchesAnywhere = (workflows: readonly BuiltApp[]): boolean =>
  workflows.some((workflow) => launchesQueued(workflow.deps.graph.nodes.values()));

/** The leases of the instance's lease holders (its child workers), on its leasing (#471). */
function leasesOf(parts: WorkerParts, isWaitMarked: boolean): ExecutionLeases {
  const { infrastructure, auditLog: events } = parts;
  const { repository, clock } = leasingOf(infrastructure);
  // #1616: a child that waits for its own remote children leaves its tenant's place to them
  const waitingRows = markedRowsOf(isWaitMarked, infrastructure, "childQueue");
  return executionLeasesOf(repository, clock, { events, waitingRows });
}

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
  if (target === undefined && !launchesAnywhere(workflows)) return NONE;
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
      leases: leasesOf(parts, fairness?.isWaitMarked === true),
      trees: infrastructure.executionTrees,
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

/** The temporary SQLite file the instance's database is, when it is one: what its forks open too (#1286b). */
function temporaryDatabasePathOf(assembled: AssembledApplication): string | undefined {
  const meta = assembled.storage?.database?.meta;
  const driver = driverOf(meta, StorageRole.Database);
  const settings: Record<string, unknown> = { ...driver?.settings };
  if (settings.isTemporary !== true) return undefined;
  return typeof settings.path === "string" ? settings.path : undefined;
}

/**
 * The instance's supervisor of isolated workers (#1286b): only when the application sets
 * `isolatedWorker`, and never in a fork — a fork runs its one child and starts nothing.
 */
export function isolatedSupervisorOf(
  assembled: AssembledApplication,
  parts: WorkerParts,
  fairness?: QueueFairnessWiring,
): Stoppable {
  const entry = assembled.isolatedWorker?.entry;
  // an eval attempt forks nothing: its virtual worker runs the isolated children in place (#884)
  if (
    entry === undefined ||
    parts.isolated?.child !== undefined ||
    parts.isolated?.isVirtual === true
  )
    return NONE;
  const { infrastructure, log } = parts;
  const started = Promise.all([
    lazyLoad(import("../app/remote/isolated-supervisor.js")),
    lazyLoad(import("../app/remote/isolated-fork.js")),
    lazyLoad(import("../app/remote/child-eligibility.js")),
  ]).then(([supervisor, fork, eligible]) =>
    supervisor.startIsolatedSupervisor({
      queue: infrastructure.childQueue,
      clock: infrastructure.clock,
      log,
      spec: {
        entry,
        profile: assembled.profileSelection,
        databasePath: temporaryDatabasePathOf(assembled),
      },
      launch: parts.isolated?.launch ?? fork.launchFork,
      slots: parts.stepSlots,
      eligibility: eligible.eligibilityOf(parts.ownBuild),
      deadline: parts.stepsAtStop.signal,
      startTimeout: assembled.isolatedWorker?.startTimeout,
      shutdownTimeout: assembled.shutdownTimeout,
      fairness,
    }),
  );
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

/** What an instance that continues nothing runs in place of its workers. */
const NO_WORKER = { stop: (): Promise<void> => Promise.resolve() };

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
  const children = childWorkersOf(workflows, parts, signal, fairness);
  const roots = rootWorkersOf(workflows, parts, signal, fairness);
  return {
    workers: {
      stop: () => Promise.all([children.stop(), roots.stop()]).then(() => undefined),
      startFailure: roots.startFailure,
    },
    supervisor: isolatedSupervisorOf(assembled, parts, fairness),
  };
}
