import { ExecutionRole } from "../app/execution-role.js";
import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { Class } from "../components/injection.js";
import type { InstanceSurface } from "./compose-app.js";
import { dryRunCallsOf } from "./dry-run-execute.js";
import { foregroundOf } from "./foreground-calls.js";

/**
 * The calls of an application instance that run an execution, on the workflow `routed` gives a start: the one the start
 * opens, or — for a fork (#1621) — that one over its overrides.
 */
export const runCallsOf =
  (
    surface: Pick<InstanceSurface, "dryRun" | "clock" | "role">,
    ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
    settled: <TResult>(call: () => Promise<TResult>) => Promise<TResult>,
  ) =>
  (routed: (start: Class) => BuiltApp): Pick<AnyTenantApp, "execute" | "simulate" | "resume"> =>
    foregroundOf(surface.role ?? ExecutionRole.All, {
      ...dryRunCallsOf(surface, (start) => routed(start).app, settled),
      resume: async (request, options) =>
        settled(async () =>
          (await ofPause(request.pauseId, options?.tenantId)).app.resume(request, options),
        ),
    });
