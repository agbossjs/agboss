import type { BuiltApp } from "../app/create-app.js";
import {
  executionLeasesOf,
  type AuditLogWriter,
  type ExecutionLeases,
} from "../app/execution-leases.js";
import type { OwnBuild } from "../app/own-build.js";
import type { ForkLauncher } from "../app/remote/isolated-supervisor.js";
import type { StepHolds } from "../app/step-slots.js";
import { launchesQueued } from "../flow/analyse/child-placements.js";
import { leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { RecoverySweep } from "../infrastructure/recovery.js";
import { driverOf } from "../storage/storage-assembly.js";
import { StorageRole } from "../storage/storage-driver.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceExperiments } from "./instance-experiments.js";
import type { InstanceSeams } from "./instance-seams.js";
import type { StepsAtStop } from "./instance-steps.js";
import { startPauseTimers, type PauseTimers } from "./pause-timers.js";
import { ExecutionRole, runsBackground } from "../app/execution-role.js";
import { rootWorkersOf } from "./root-worker-start.js";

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
  // the set of a candidate profile (#1665) starts no application: it says nothing
  quiet: seams.host === undefined ? seams.quiet : true,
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
  /** Whether it is a canary (#1665): it claims only the roots pinned to its build. */
  readonly isCanary?: boolean | undefined;
  /** The instance's online experiments (#1665): a queued child of a variant's tree runs on its profile's set. */
  readonly experiments?: Pick<InstanceExperiments, "onTreeRegistry"> | undefined;
}

/** A worker that stops. */
interface Stoppable {
  readonly stop: () => Promise<void>;
}

const NONE: Stoppable = { stop: () => Promise.resolve() };

/** Whether a workflow of the instance launches a child on any instance (#333 PR 2). */
const launchesAnywhere = (workflows: readonly BuiltApp[]): boolean =>
  workflows.some((workflow) => launchesQueued(workflow.deps.graph.nodes.values()));

/** The leases of the instance's lease holders (its child workers), on its leasing (#471). */
function leasesOf(infrastructure: Infrastructure, events?: AuditLogWriter): ExecutionLeases {
  const { repository, clock } = leasingOf(infrastructure);
  return executionLeasesOf(repository, clock, { events });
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
      leases: leasesOf(infrastructure, parts.auditLog),
      trees: infrastructure.executionTrees,
      clock: infrastructure.clock,
      log,
      capacity: parts.stepSlots,
      interruption,
      registry: registry.childRegistryOf(workflows),
      onTreeRegistry: parts.experiments?.onTreeRegistry,
      serde: infrastructure.checkpointer.serde,
      // #1465: the claim takes only what this build may continue, in the store's one atomic step
      eligibility: eligible.eligibilityOf(parts.ownBuild),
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
    }),
  );
  return { stop: async () => (await started).stop() };
}

/** The sweep and the pause timers of a fork (#1286b): nothing to look for, a fork runs one child. */
export function idleLooks(clock: Clock): {
  readonly sweep: RecoverySweep;
  readonly timers: PauseTimers;
} {
  let isStopped = false;
  const stop = (): Promise<void> => {
    isStopped = true;
    return Promise.resolve();
  };
  const now = (): Date => clock.now();
  return {
    sweep: { stop, lastSweptAt: now, isStopped: () => isStopped },
    timers: { stop, lastTickAt: now, isStopped: () => isStopped },
  };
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
  const children = childWorkersOf(workflows, parts, signal);
  const roots = rootWorkersOf(workflows, parts, signal);
  return {
    workers: {
      stop: async () => {
        await Promise.all([children.stop(), roots.stop()]);
      },
    },
    supervisor: isolatedSupervisorOf(assembled, parts),
  };
}
