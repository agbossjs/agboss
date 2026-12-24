import type { BuildCommands } from "./build-types.js";
import type { ClusterDemandRead } from "./cluster-demand-read.js";
import type { EnqueueCommands } from "./enqueue-types.js";
import type { EraseCommands } from "./erase-types.js";
import type { HoldCommands } from "./hold-types.js";
import type { SettleCommands } from "./settle-types.js";
import type { OperatorCommands } from "./watch-types.js";

/** The operator and intake commands of `App`, each family declared beside its own types. */
export interface AppCommands<TApp>
  extends
    HoldCommands<TApp>,
    EraseCommands,
    SettleCommands<TApp>,
    BuildCommands,
    ClusterDemandRead,
    OperatorCommands<TApp>,
    EnqueueCommands<TApp> {}
