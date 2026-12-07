import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { InstanceSurface } from "./compose-app.js";
import { buildCallsOf } from "./build-calls.js";
import { eraseCallsOf } from "./erase-calls.js";
import { heldCallsOf } from "./held-calls.js";

/** The operator's calls over an instance's stores: the held executions (#1458), the erasure (#1471) and the builds (#1465). */
export const operatorCallsOf = (
  surface: InstanceSurface,
  ofThread: (thread: string, tenantId?: string) => Promise<BuiltApp>,
  ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
  app: () => AnyTenantApp,
): ReturnType<typeof heldCallsOf> &
  ReturnType<typeof eraseCallsOf> &
  ReturnType<typeof buildCallsOf> => ({
  ...heldCallsOf(surface, ofThread),
  ...eraseCallsOf(surface, app, ofPause),
  ...buildCallsOf({ build: surface.ownBuild, pauses: surface.pausedExecutions }),
});
