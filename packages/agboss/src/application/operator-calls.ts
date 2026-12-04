import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { InstanceSurface } from "./compose-app.js";
import { eraseCallsOf } from "./erase-calls.js";
import { heldCallsOf } from "./held-calls.js";

/** The operator's calls over an instance's stores: the held executions (#1458) and the erasure (#1471). */
export const operatorCallsOf = (
  surface: InstanceSurface,
  ofThread: (thread: string, tenantId?: string) => Promise<BuiltApp>,
  app: () => AnyTenantApp,
): ReturnType<typeof heldCallsOf> & ReturnType<typeof eraseCallsOf> => ({
  ...heldCallsOf(surface, ofThread),
  ...eraseCallsOf(surface, app),
});
