import type { BuildRef, ListedBuild, LiveBuild } from "../turns/index.js";
import type { ApplicationDeployment } from "./deployment.js";

/**
 * The scale-to-zero rule of the builds look (#1465, ADR-0043, decision 125, #786): where no instance is alive between two
 * requests, a build with no live row is asleep rather than dead, so the look does not hold what it rests under for want of
 * a live instance. Without `deployment.scaleToZero` nothing here applies and the look holds at once.
 *
 *  - the highest registered build, with no instance alive at or above its rank, is asleep: what rests under it is not
 *    held (the build that took it may be woken by the next request);
 *  - what rests under a superseded build is held only once the build that looks has been registered for `livenessTtl` (a
 *    newer build that has only just woken has not yet seen the older ones beat), and never for want of a live instance
 *    when `allowScaledToZeroOlderBuilds` says older revisions are still woken by their traffic.
 */
export interface ScaleToZeroFacts {
  readonly deployment: ApplicationDeployment;
  /** Every build the application registered. */
  readonly builds: readonly ListedBuild[];
  /** The builds with a primary worker alive. */
  readonly live: readonly LiveBuild[];
  /** The build that looks; none when it registered nothing. */
  readonly own: { readonly buildId?: string | undefined };
  /** The `Clock`'s ms. */
  readonly now: number;
}

/** Whether what rests under `latest` is left alone now, though no live build can continue it. */
export function isLeftAsleep(facts: ScaleToZeroFacts, latest: BuildRef): boolean {
  const { deployment, builds, live, own, now } = facts;
  if (!deployment.scaleToZero) return false;
  const top = Math.max(...builds.map((build) => build.buildSequence));
  if (latest.buildSequence >= top)
    return live.every((build) => build.buildSequence < latest.buildSequence);
  if (deployment.allowScaledToZeroOlderBuilds) return true;
  const mine = builds.find((build) => build.buildId === own.buildId);
  // a build the store does not list is no proof of a wait: it is held
  return mine !== undefined && now - mine.registeredAt < deployment.livenessTtl;
}
