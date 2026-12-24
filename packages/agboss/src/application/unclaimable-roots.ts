import type { OwnBuild } from "../app/own-build.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import type { DemandQuery } from "../infrastructure/wake-demand.js";

/**
 * The queued roots pinned to a build that has no worker now (#786): no pool of another build is woken for them, so a gauge says
 * that they wait.
 */
export interface UnclaimableRoots {
  /** Pinned to a build the application never registered: nobody can take them. */
  readonly unregistered: number;
  /** Pinned to a registered build with no live worker: its own pool may be at zero and be woken for them. */
  readonly offline: number;
}

/** Sums the queued roots pinned to each of `builds`. */
async function pinnedTo(
  count: (query: DemandQuery) => Promise<number>,
  builds: Iterable<string>,
): Promise<number> {
  let sum = 0;
  for (const buildId of builds) sum += await count({ buildId });
  return sum;
}

/**
 * What is left of the queue without what this build's pool and the live builds take. Mostly nothing: two counts, and the
 * builds are asked for only when something is left. `undefined` for a store that cannot count. The counts are not one
 * snapshot, so a root taken between two of them is never read as a negative rest.
 */
export async function unclaimableRootsOf(
  rootQueue: Pick<RootExecutionQueueRepository, "countDemand">,
  own: OwnBuild,
): Promise<UnclaimableRoots | undefined> {
  const count = rootQueue.countDemand?.bind(rootQueue);
  if (count === undefined) return undefined;
  const { application, records, clock, deployment, sources } = own;
  const { buildId } = sources;
  const others = (await count({})) - (await count({ primaryBuildId: buildId }));
  if (others <= 0) return { unregistered: 0, offline: 0 };
  const since = clock.now().getTime() - deployment.livenessTtl;
  const live = new Set((await records.liveBuilds(application, since)).map((one) => one.buildId));
  const registered = (await records.listBuilds(application)).map((one) => one.buildId);
  const isOther = (id: string): boolean => id !== buildId;
  const taken = await pinnedTo(count, [...live].filter(isOther));
  const resting = registered.filter((id) => isOther(id) && !live.has(id));
  const offline = await pinnedTo(count, resting);
  return { unregistered: Math.max(0, others - taken - offline), offline };
}
