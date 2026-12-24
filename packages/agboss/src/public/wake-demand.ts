/** What needs a live worker (#786): `app.readClusterDemand`, and the query a KEDA scaler asks at zero pods. */
export type { ClusterWakeDemand } from "../infrastructure/wake-demand.js";
export type { ClusterDemandOptions, ClusterDemandRead } from "../app/cluster-demand-read.js";
export {
  kedaWakeQueryOf,
  type KedaWakeQuery,
  type KedaWakeQueryOptions,
} from "../deploy/keda-queries.js";
