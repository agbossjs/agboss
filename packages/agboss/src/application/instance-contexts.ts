import type { ApplicationContainer } from "../components/container/container.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type * as InstanceSteps from "./instance-steps.js";
import { randomUUID } from "node:crypto";
import type { AppDepsOptions } from "../app/app-deps.js";
import { applicationContextOf } from "../flow/context/application-context.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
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

/** The instance's step slots and running step bodies (#332, #367), loaded with the instance; what its bounds saw fail comes with its stores (#1878). */
export const partsOf = async (
  { bounds }: ApplicationContainer,
  infrastructure: Infrastructure,
  assembled: AssembledApplication,
  ...[clock, log, contexts, seams]: [Clock, FrameworkLog, RuntimeContexts, InstanceSeams]
): Promise<InstanceSteps.SharedInstanceParts> => {
  const { instancePartsOf } = await lazyLoad(import("./instance-steps.js"));
  const stores = { ...infrastructure, outages: bounds?.outages };
  return instancePartsOf(assembled, clock, log, stores, contexts, seams);
};
