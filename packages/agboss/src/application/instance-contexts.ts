import { randomUUID } from "node:crypto";
import type { AppDepsOptions } from "../app/app-deps.js";
import { applicationContextOf } from "../flow/context/application-context.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { Clock } from "../infrastructure/clock.js";
import { markKeepsNoRecords } from "../infrastructure/execution-history-export.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceSeams } from "./instance-seams.js";

/**
 * The instance's context levels (#261): its one `ApplicationContext` — name, version, its id,
 * when it started (the framework's clock), the profiles and the host — and
 * the context classes the application declares.
 */
export function contextsOf(
  assembled: AssembledApplication,
  options: AppDepsOptions,
  seams: InstanceSeams,
  clock: Clock,
): RuntimeContexts {
  const application = applicationContextOf({
    name: assembled.name,
    version: assembled.version,
    instanceId: seams.instanceId ?? randomUUID(),
    startedAt: clock.now(),
    profiles: assembled.profiles,
  });
  // the control plane reads it off the context (#1626): an empty history of this instance is no fact
  if (assembled.executionRecordRetention === undefined) markKeepsNoRecords(application);
  const { tenantContext, executionContext } = assembled;
  return { application, tenantContext, executionContext };
}
