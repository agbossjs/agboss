import type { BuildOptions } from "../app/app-deps.js";
import type { ForkLauncher } from "../app/remote/fork-handle.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { InstanceBase } from "./instance-base.js";
import type * as InstanceExperiments from "./instance-experiments.js";
import type { InstanceSeams } from "./instance-seams.js";

/** What an instance's app is composed from, and what is attached to it — less of it for the set of a candidate profile (#1665). */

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

/** The instance's online experiments (#1665), loaded with the instance; none for the set of a candidate profile, built on `lentBy`. */
export const experimentsOf = async (
  lentBy: InstanceBase | undefined,
  host: InstanceExperiments.ExperimentHost,
): Promise<InstanceExperiments.InstanceExperiments | undefined> =>
  lentBy === undefined
    ? (await lazyLoad(import("./instance-experiments.js"))).instanceExperimentsOf(host)
    : undefined;

/** What the channel transports of the instance count on (#1612); a candidate profile's set is given no channel's events. */
export const channelsOf = (
  { role }: BuildOptions,
  seams: InstanceSeams,
  { onChannelInbound }: InstanceBase["observed"],
): {
  readonly role: BuildOptions["role"];
  readonly seams: InstanceSeams;
  readonly onInbound: InstanceBase["observed"]["onChannelInbound"] | undefined;
} => ({ role, seams, onInbound: seams.host === undefined ? onChannelInbound : undefined });
