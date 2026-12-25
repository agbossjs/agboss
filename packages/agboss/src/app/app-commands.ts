import type { BuildCommands } from "./build-types.js";
import type { ClusterDemandRead } from "./cluster-demand-read.js";
import type { EnqueueCommands } from "./enqueue-types.js";
import type { EraseCommands } from "./erase-types.js";
import type { HoldCommands } from "./hold-types.js";
import type { ScheduleCommands } from "./schedule-control-types.js";
import type { ExperimentsOfApp } from "./experiment-types.js";
import type { SettleCommands } from "./settle-types.js";
import type { OperatorCommands } from "./watch-types.js";
import type { ReflectionReads } from "../reflection/service.js";

/** The operator and intake commands of `App`, each family declared beside its own types. */
export interface AppCommands<TApp>
  extends
    HoldCommands<TApp>,
    EraseCommands,
    SettleCommands<TApp>,
    BuildCommands,
    ExperimentsOfApp,
    ClusterDemandRead,
    ScheduleCommands,
    OperatorCommands<TApp>,
    EnqueueCommands<TApp> {
  /**
   * What the application recorded of its own runs (#1664, `@Application({ reflection })`): `summarize`, `detectHotspots`,
   * `listAnomalies` and `getSample`, at no model cost and with no text of a person. Read from the store, so it covers every
   * instance and outlives `historyTtl`. A read always names its tenant (`ValidationError.TenantRequired`).
   */
  readonly reflection: ReflectionReads;
}
