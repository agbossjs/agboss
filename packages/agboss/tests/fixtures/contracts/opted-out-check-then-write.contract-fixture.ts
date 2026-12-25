// #543 AC1, AC2: storeConformance on a set whose fenced-effect store really checks the lease, then
// writes, and says so (LeaseCheck.WithoutDoubleChargeProtection), the opt-out accepted.
import { InMemoryExecutionAuditLogRepository } from "../../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { storeConformance } from "../../../src/testing/contracts/index.js";
import { inMemoryOutboundCalls } from "../../infrastructure/contracts/outbound-call-stores.js";
import { inMemoryTarget } from "../../infrastructure/contracts/store-kinds.js";
import { brokenEffects, UncheckedCalls } from "./broken-fencing-stores.js";
import { OptedOutCheckThenWriteEffects } from "./opted-out-stores.js";
import { FIXTURE_INTERLEAVINGS } from "./fixture-budget.js";

storeConformance({
  interleavings: FIXTURE_INTERLEAVINGS,
  name: "an honest check-then-write store",
  acceptWithoutDoubleChargeProtection: true,
  stores: {
    executionLease: inMemoryTarget(
      ({ storeClock, application, database }) =>
        new InMemoryExecutionLeaseRepository(storeClock, application, database),
    ),
    executionAuditLog: inMemoryTarget(
      ({ database }) => new InMemoryExecutionAuditLogRepository(database),
    ),
    fencedEffect: inMemoryTarget(brokenEffects(OptedOutCheckThenWriteEffects)),
    outboundCall: inMemoryTarget((seam) => {
      const leases = new InMemoryExecutionLeaseRepository(
        seam.storeClock,
        seam.application,
        seam.database,
      );
      return { calls: new UncheckedCalls(seam.storeClock, seam.database, leases), leases };
    }),
  },
});
