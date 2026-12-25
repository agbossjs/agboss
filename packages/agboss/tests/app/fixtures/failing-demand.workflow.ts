import { ApplicationContext, Clock, Injectable } from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { IN_MEMORY_DATABASE } from "../../../src/infrastructure/in-memory-database.js";
import type { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  MortalExecutionLeaseRepository,
  StampedExecutionRecordRepository,
} from "../../infrastructure/fixtures/recovery.workflow.js";
import { parts } from "./takeover-limit.workflow.js";

/** How often the look at the work that waits for a worker (#786) failed. */
export const demandLooks = { failed: 0 };

/** Its leases work; its look at what waits never does, with an error of the driver and not of the network. */
@Injectable({ deps: [Clock, ApplicationContext, IN_MEMORY_DATABASE] })
export class FailingDemandLeaseRepository extends MortalExecutionLeaseRepository {
  override findWaitingRows(): ReturnType<NonNullable<ExecutionLeaseRepository["findWaitingRows"]>> {
    demandLooks.failed += 1;
    return Promise.reject(new Error("no such column: hold_action_at"));
  }
}

@Application({
  ...parts,
  name: "failing-demand-application",
  providers: [FailingDemandLeaseRepository, StampedExecutionRecordRepository, RecordingLogger],
})
export class FailingDemandApplication {}
