import type { ClusterWakeDemand } from "../infrastructure/wake-demand.js";

/** `app.readClusterDemand({ buildId })` (#786). */
export interface ClusterDemandOptions {
  /** Only what needs this build: the roots pinned to it, the children it launched, the trees it took last. */
  readonly buildId?: string | undefined;
}

/** What an autoscaler asks an application (#786). */
export interface ClusterDemandRead {
  /**
   * What needs a live worker now, over the whole application and by source (#786): `totalWakeDemand` above 0 means at least
   * one worker is needed, 0 that the pool may rest. Read from the shared stores by any instance, one that runs no work
   * included, so an autoscaler can ask the web tier. `buildId`: only what needs that build (#1665). An execution that is
   * held, externally paused or waiting for a future time is not counted; work a live worker holds is not either, so a pool
   * must not scale down on 0 alone while it is busy. Rejects when a store fails or cannot count
   * (`StoreError.DeploymentUnsupported`): never 0 for a read that was not made.
   */
  readClusterDemand(options?: ClusterDemandOptions): Promise<ClusterWakeDemand>;
}
