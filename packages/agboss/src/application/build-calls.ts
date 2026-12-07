import type { BuildCommands } from "../app/build-types.js";
import type { OwnBuild } from "../app/own-build.js";
import { AGBossError } from "../core/errors.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { RestingCountAt, ExportedBuild } from "../app/build-types.js";
import type { BuildRef, BuildStore, RestingRoot } from "../turns/index.js";
import { pointsOf } from "./build-look.js";

/**
 * The operator's calls over the builds of an application (#1465, ADR-0043): `app.exportLiveSnapshots` writes what the
 * store holds, for `agboss check --against` before a deployment; `app.activateBuild` is a rollback — the build takes
 * the highest rank. They read and write the build store only (the rank rule itself is the store's, `turns/builds.ts`).
 */

/** The records are a store of its own written before the build store: there is nothing to export or activate. */
export class BuildStoreUnavailable extends AGBossError {
  static override readonly code: string = "build.store-unavailable";
}

/** Roots one page of the resting scan reads. */
const PAGE = 500;

/** A snapshot hash no snapshot has: asked as "the live ones", it leaves every resting root stranded, so the scan reads them all. */
const NO_SNAPSHOT = "";

/** What the calls read: the instance's build (its store) and the pauses the roots rest at. */
export interface BuildSurface {
  readonly build:
    | (Pick<OwnBuild, "application" | "aliveSince"> & {
        readonly records: Pick<
          BuildStore,
          | "listSnapshots"
          | "listBuilds"
          | "liveBuilds"
          | "strandedRoots"
          | "buildSequenceOf"
          | "activateBuild"
        >;
      })
    | undefined;
  readonly pauses: Pick<PausedExecutionRepository, "findAllByTenantIdAndRootExecutionId">;
}

const needed = (surface: BuildSurface): NonNullable<BuildSurface["build"]> => {
  if (surface.build === undefined)
    throw new BuildStoreUnavailable(
      "the records of this application are a store of its own with no build store: it has no snapshots to export and no build to activate",
    );
  return surface.build;
};

/** How many pauses rest at each point under each snapshot hash: every resting root of the application, one scan. */
async function restingBySnapshot(
  surface: BuildSurface,
  build: NonNullable<BuildSurface["build"]>,
): Promise<ReadonlyMap<string, ReadonlyMap<string, RestingCountAt>>> {
  const bySnapshot = new Map<string, Map<string, RestingCountAt>>();
  let after: string | undefined;
  do {
    const page = await build.records.strandedRoots({
      application: build.application,
      liveSnapshotHashes: [NO_SNAPSHOT],
      highestLiveSequence: 0,
      limit: PAGE,
      after,
    });
    for (const root of page.items) await count(surface, bySnapshot, root);
    after = page.next;
  } while (after !== undefined);
  return bySnapshot;
}

/** Adds the pending pauses of one root to the counts of the snapshot it rests under. */
async function count(
  surface: BuildSurface,
  bySnapshot: Map<string, Map<string, RestingCountAt>>,
  root: RestingRoot,
): Promise<void> {
  const counts = bySnapshot.get(root.latest.snapshotHash) ?? new Map<string, RestingCountAt>();
  bySnapshot.set(root.latest.snapshotHash, counts);
  for (const point of await pointsOf({ pausedExecutions: surface.pauses }, root)) {
    const key = JSON.stringify([point.workflow, point.node]);
    counts.set(key, { ...point, count: (counts.get(key)?.count ?? 0) + 1 });
  }
}

const orderOf = (left: RestingCountAt, right: RestingCountAt): number =>
  left.workflow.localeCompare(right.workflow) || left.node.localeCompare(right.node);

const buildOf = (ref: BuildRef, liveIds: ReadonlySet<string>): ExportedBuild => ({
  buildId: ref.buildId,
  buildSequence: ref.buildSequence,
  isLive: liveIds.has(ref.buildId),
});

export const buildCallsOf = (surface: BuildSurface): BuildCommands => ({
  exportLiveSnapshots: async () => {
    const build = needed(surface);
    const { records, application } = build;
    const [snapshots, builds, live, resting] = await Promise.all([
      records.listSnapshots(application),
      records.listBuilds(application),
      records.liveBuilds(application, build.aliveSince()),
      restingBySnapshot(surface, build),
    ]);
    const liveIds = new Set(live.map((one) => one.buildId));
    return {
      application,
      snapshots: snapshots.map((stored) => ({
        snapshotHash: stored.snapshotHash,
        snapshot: JSON.parse(stored.payload) as Readonly<Record<string, unknown>>,
        builds: builds
          .filter((one) => one.snapshotHash === stored.snapshotHash)
          .map((one) => buildOf(one, liveIds)),
        resting: [...(resting.get(stored.snapshotHash)?.values() ?? [])].sort(orderOf),
      })),
    };
  },
  activateBuild: async ({ buildId, dryRun = false }) => {
    const { records, application } = needed(surface);
    const previousSequence = await records.buildSequenceOf(application, buildId);
    if (previousSequence === undefined) return { buildId, dryRun, isRegistered: false };
    if (dryRun) {
      const top = Math.max(
        ...(await records.listBuilds(application)).map((one) => one.buildSequence),
      );
      return { buildId, dryRun, isRegistered: true, previousSequence, buildSequence: top + 1 };
    }
    const activated = await records.activateBuild(application, buildId);
    // the build was registered a moment ago; one that is none now (removed in between) is reported as none
    if (activated === undefined) return { buildId, dryRun, isRegistered: false };
    return {
      ...{ buildId, dryRun, isRegistered: true, previousSequence },
      buildSequence: activated.buildSequence,
    };
  },
});
