import type { ClusterWakeDemand } from "../infrastructure/wake-demand.js";

/** `app.readClusterDemand({ buildId })` (#786). */
export interface ClusterDemandOptions {
  /**
   * Only what needs this build: the roots pinned to it, the children it launched, the trees it took last. The pool of a canary
   * asks for its own. Absent: the pool of the asked instance's build, with the queued roots pinned to it or to no build.
   */
  readonly buildId?: string | undefined;
  /**
   * Roots per page when scanning an off-database child queue via `listDemandByRoot` (#786).
   * Default `200`, integer in `1..1_000`.
   */
  readonly childDemandPageSize?: number | undefined;
  /**
   * Maximum total roots scanned per read when using `listDemandByRoot` (#786).
   * Default `2_000`, integer `>= 1`. When hit with pages left, `isTruncated: true` and `totalWakeDemand >= 1`.
   */
  readonly childDemandMaxRoots?: number | undefined;
  /**
   * Maximum total `runningExecutionIds` read per `listDemandByRoot` page (#786).
   * Default `1_000`, integer `>= 1`. Bounds memory during a mass crash under one root; when hit, `isTruncated: true`.
   */
  readonly childDemandMaxRunningIdsPerPage?: number | undefined;
}

/** What an autoscaler asks an application (#786). */
export interface ClusterDemandRead {
  /**
   * What needs a live worker now, over the whole application and by source (#786): `totalWakeDemand` above 0 means at least
   * one worker is needed, 0 that the pool may rest. Read from the shared stores by any instance, one that runs no work
   * included, so an autoscaler can ask the web tier. `buildId`: only what needs that build (#1665). A queued root pinned to
   * another build is that build's pool's to be woken for (`agboss.cluster.roots.unclaimable` counts those with no worker). An
   * execution that waits — for an operator, for an answer, for a future time — is not counted; work a live worker holds is not either, so a pool
   * must not scale down on 0 alone while it is busy. Rejects when a store fails or cannot count
   * (`StoreError.DeploymentUnsupported`): never 0 for a read that was not made.
   */
  readClusterDemand(options?: ClusterDemandOptions): Promise<ClusterWakeDemand>;
}
