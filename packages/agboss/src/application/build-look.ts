import { assignmentOf } from "../app/tree-assignment.js";
import { OwnBuild, type OldSnapshot } from "../app/own-build.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { leasingOf } from "../infrastructure/contracts.js";
import { PauseStatus } from "../infrastructure/pause-record.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { restingProblems } from "../resume/resume-relation.js";
import type { RestingPoint } from "../resume/resume-problems.js";
import {
  StatusTrigger,
  ThreadStatus,
  type BuildRef,
  type LiveBuild,
  type RestingRoot,
  type Turn,
} from "../turns/index.js";
import { minutes } from "../units/index.js";
import type { TimerLook } from "./pause-timers.js";
import { hasPrimary } from "./canary.js";
import { isLeftAsleep, type ScaleToZeroFacts } from "./build-scale-to-zero.js";

/**
 * The builds look of the pause timers (#1465, ADR-0043): each tick the instance renews its liveness row, and — while no
 * build alive can continue an execution that rests under another — holds it, before its pause deadline can expire it.
 * While one live build can continue it (a rolling deployment) nothing is held; a build of which only canaries are alive (#1665)
 * continues what is pinned to it, and nothing else. Held, it is on the list of
 * `app.listHeld` with `HoldReason.NoCompatibleBuild`, and a rollback's `agboss snapshots activate` and one lift bring it back.
 */

/** Roots one page of the stranded scan reads, and pages one tick goes through. */
export const STRANDED_PAGE = 50;
const STRANDED_PAGES_PER_TICK = 4;
/** How often the snapshots nothing names are swept. */
const SNAPSHOT_SWEEP_EVERY = minutes(10);

/** The snapshot of a live build, as this instance can read it: its own, or the store's; `undefined` when it cannot be read. */
async function snapshotOfLive(own: OwnBuild, live: LiveBuild): Promise<OldSnapshot> {
  if (live.snapshotHash === own.ref?.snapshotHash)
    return { kind: "snapshot", snapshot: own.snapshot };
  return own.oldSnapshot(live.snapshotHash);
}

/** Whether a live build can continue an execution resting at `points` under the build `latest`. */
async function canContinue(
  own: OwnBuild,
  live: LiveBuild,
  held: {
    readonly latest: BuildRef;
    readonly points: readonly RestingPoint[];
    /** The workflow of the tree's root: what it hands down to a child the execution rests inside of is part of the checkpoint. */
    readonly rootWorkflow: string;
  },
): Promise<boolean> {
  if (live.buildSequence < held.latest.buildSequence) return false;
  if (live.snapshotHash === held.latest.snapshotHash) return true;
  const old = await own.oldSnapshot(held.latest.snapshotHash);
  // a snapshot nobody can read: not held on a guess (its absence is the resume's refusal, a missing one is for an operator)
  if (old.kind !== "snapshot") return true;
  const next = await snapshotOfLive(own, live);
  // a newer build alive that this instance cannot read may well continue it: nothing is held for a build unseen
  if (next.kind !== "snapshot") return true;
  return held.points.every(
    (point) => restingProblems(old.snapshot, next.snapshot, point, held.rootWorkflow).length === 0,
  );
}

/** The pending pauses of a root, as the points it rests at. */
export async function pointsOf(
  infrastructure: {
    readonly pausedExecutions: Pick<
      PausedExecutionRepository,
      "findAllByTenantIdAndRootExecutionId"
    >;
  },
  root: Pick<RestingRoot, "tenantId" | "rootExecutionId">,
): Promise<readonly RestingPoint[]> {
  const pauses = await infrastructure.pausedExecutions.findAllByTenantIdAndRootExecutionId(
    root.tenantId,
    root.rootExecutionId,
  );
  return pauses
    .filter((pause) => pause.status === PauseStatus.Pending)
    .map((pause) => ({ workflow: pause.workflow, node: pause.nodeId }));
}

/** Holds one root: durable, fencing its lease token, its history row in the same step; logged once. */
async function hold(
  own: OwnBuild,
  infrastructure: Infrastructure,
  log: FrameworkLog,
  root: RestingRoot,
  record: Turn,
): Promise<void> {
  const reason = HoldReason.NoCompatibleBuild;
  const raised = await leasingOf(infrastructure).repository.raiseFrameworkHold(
    { tenantId: root.tenantId, rootExecutionId: root.rootExecutionId },
    { reason, heldByBuildId: own.ref?.buildId },
    {
      tenantId: root.tenantId,
      threadId: record.threadId,
      toStatus: ThreadStatus.Held,
      trigger: StatusTrigger.Hold,
      reason,
    },
  );
  log.warn(
    "execution.held",
    `execution ${root.rootExecutionId} is held by the framework (${raised.reason}): no build alive can continue it — deploy one that can, or roll back (agboss snapshots activate), then lift the hold`,
    { executionId: root.rootExecutionId, tenantId: root.tenantId },
  );
}

/** What a scan reads once for all its roots. */
interface Scan {
  readonly own: OwnBuild;
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  /** The builds with a primary worker alive: what is pinned to no build is continued by one of them alone. */
  readonly primaries: readonly LiveBuild[];
  /** Those with a canary alive: it continues what is pinned to its build. */
  readonly canaries: readonly LiveBuild[];
  /** The facts of the scale-to-zero rule: read only where `deployment.scaleToZero` asks for them. */
  readonly asleep?: ScaleToZeroFacts | undefined;
}

/** Whether a tree is pinned to its build (#1665) and a canary of it is alive to continue it. */
async function isWithItsCanary(
  { canaries, infrastructure }: Scan,
  { tenantId, rootExecutionId, latest: { buildId } }: RestingRoot,
): Promise<boolean> {
  if (!canaries.some((one) => one.buildId === buildId)) return false;
  const { executionTrees, rootQueue } = infrastructure;
  const pin = await assignmentOf(executionTrees, rootQueue, { tenantId, rootExecutionId });
  return pin?.targetBuildId === buildId;
}

/** Holds one stranded root when no live build can continue it and the scale-to-zero rule leaves it no grace; whether it was held. */
async function heldIfStranded(scan: Scan, root: RestingRoot): Promise<boolean> {
  const { own, infrastructure, primaries } = scan;
  const points = await pointsOf(infrastructure, root);
  if (points.length === 0) return false;
  const record = await infrastructure.records.findByTenantIdAndRunId(
    root.tenantId,
    root.rootExecutionId,
  );
  if (record === undefined) return false;
  const can = await Promise.all(
    primaries.map((one) =>
      canContinue(own, one, { latest: root.latest, points, rootWorkflow: record.workflow }),
    ),
  );
  if (can.some(Boolean) || (await isWithItsCanary(scan, root))) return false;
  if (scan.asleep !== undefined && isLeftAsleep(scan.asleep, root.latest)) return false;
  await hold(own, infrastructure, scan.log, root, record);
  return true;
}

/** One scan: the resting roots under another snapshot or a higher rank than any live build, held when none alive can continue them. */
export async function holdStranded(
  own: OwnBuild,
  infrastructure: Infrastructure,
  log: FrameworkLog,
  from?: string,
): Promise<{ readonly held: number; readonly next?: string | undefined }> {
  const live = await own.records.liveBuilds(own.application, own.aliveSince());
  const primaries = live.filter(hasPrimary);
  if (primaries.length === 0) return { held: 0 };
  const query = {
    application: own.application,
    liveSnapshotHashes: [...new Set(primaries.map((one) => one.snapshotHash))],
    highestLiveSequence: Math.max(...primaries.map((one) => one.buildSequence)),
    limit: STRANDED_PAGE,
  };
  // the builds are read only where the scale-to-zero rule needs them: it asks when each registered
  const asleep = own.deployment.scaleToZero
    ? {
        deployment: own.deployment,
        builds: await own.records.listBuilds(own.application),
        live: primaries,
        // a build that registered nothing is none of the listed ones: it is given no grace
        own: { buildId: own.ref?.buildId },
        now: own.clock.now().getTime(),
      }
    : undefined;
  const canaries = live.filter((one) => one.canaryInstances > 0);
  const scan = { own, infrastructure, log, primaries, canaries, asleep };
  let held = 0;
  let after = from;
  for (let page = 0; page < STRANDED_PAGES_PER_TICK; page += 1) {
    const found = await own.records.strandedRoots({ ...query, after });
    for (const root of found.items) if (await heldIfStranded(scan, root)) held += 1;
    after = found.next;
    if (after === undefined) break;
  }
  // a scan that did not reach the end goes on from here at the next tick: no root behind the first pages is never looked at
  return { held, next: after };
}

/** The look: the beat, the stranded scan, now and then the sweep of the snapshots nothing names. */
export function buildLookOf(
  own: OwnBuild,
  infrastructure: Infrastructure,
  log: FrameworkLog,
): TimerLook {
  let sweptAt = Number.NEGATIVE_INFINITY;
  let cursor: string | undefined;
  return {
    name: "builds",
    run: async () => {
      // an instance that registered no build (an operator's read) is no build alive: it holds and sweeps nothing
      if (own.ref === undefined) return;
      await own.beat();
      cursor = (await holdStranded(own, infrastructure, log, cursor)).next;
      const now = own.clock.now().getTime();
      if (now - sweptAt < SNAPSHOT_SWEEP_EVERY) return;
      sweptAt = now;
      await own.records.sweepSnapshots(own.application, own.aliveSince());
    },
  };
}
