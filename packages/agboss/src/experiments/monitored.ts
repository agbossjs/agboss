/** What somebody watches of the experiments (#1665, ADR-0048): what is watched by nobody is refused, not kept without effect. */
export interface Monitored {
  /** An instance runs the `ExperimentMonitor`: a spend cap, an offline build and a held execution act. */
  readonly monitor: boolean;
  /** It sees how runs went: the application records its reflection rollups (#1664). */
  readonly runs: boolean;
  /** The width of those rollups: nothing is judged before one is over. */
  readonly bucketWidthMs?: number | undefined;
}

/** Nobody watches. */
export const UNMONITORED: Monitored = { monitor: false, runs: false };
