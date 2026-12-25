import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { ExperimentsOfApp } from "../app/experiment-types.js";
import type { InstanceSurface } from "./compose-app.js";
import { buildCallsOf } from "./build-calls.js";
import { eraseCallsOf } from "./erase-calls.js";
import { forwardedCommandsOf } from "./experiment-calls.js";
import { settleCallsOf } from "./settle-calls.js";
import { heldCallsOf } from "./held-calls.js";
import { experimentsOfApp } from "./remembered-experiments.js";

/** The operator's calls over an instance's stores: the held executions (#1458), the erasure (#1471), the builds (#1465), the calls of unknown outcome (#1843) and the experiments (#1665). */
export const operatorCallsOf = (
  surface: InstanceSurface,
  ofThread: (thread: string, tenantId?: string) => Promise<BuiltApp>,
  ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
  app: () => AnyTenantApp,
  workflows: readonly BuiltApp[],
): ReturnType<typeof heldCallsOf> &
  ReturnType<typeof eraseCallsOf> &
  ReturnType<typeof buildCallsOf> &
  ReturnType<typeof settleCallsOf> &
  ExperimentsOfApp => ({
  ...heldCallsOf(surface, ofThread),
  ...eraseCallsOf(surface, app, ofPause),
  ...settleCallsOf(surface, workflows),
  experiments: forwardedCommandsOf(() => experimentsOfApp(app())?.commands),
  ...buildCallsOf({ build: surface.ownBuild, pauses: surface.pausedExecutions }),
});
