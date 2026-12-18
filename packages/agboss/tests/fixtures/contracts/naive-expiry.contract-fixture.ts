// #534 acceptance: the lease's boundary cases against naive stores (naive-expiry.ts).
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryFencedEffectRepository } from "../../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryOutboundCallRepository } from "../../../src/infrastructure/in-memory-outbound-call.repository.js";
import {
  executionLeaseContract,
  fencedEffectContract,
  outboundCallContract,
  StoreCapability,
} from "../../../src/testing/contracts/index.js";
import { hours, seconds, type Milliseconds } from "../../../src/units/index.js";
import { inMemoryFencedEffects } from "../../infrastructure/contracts/fenced-effect-stores.js";
import { inMemoryTarget } from "../../infrastructure/contracts/store-kinds.js";
import {
  FromOldEndLeaseRepository,
  holderAndEpochOnly,
  LaggingClock,
  NaiveExpiryLeaseRepository,
  throughExpiry,
  type HolderLiveness,
} from "./naive-expiry.js";

const leasesWith = (liveness: HolderLiveness) =>
  inMemoryTarget(
    ({ storeClock, application, database }) =>
      new NaiveExpiryLeaseRepository(storeClock, application, database, liveness),
  );

executionLeaseContract({
  ...leasesWith(holderAndEpochOnly),
  name: "leases by holder and epoch only",
  capabilities: [StoreCapability.EndedTreeMetadataGc],
});
executionLeaseContract({
  ...leasesWith(throughExpiry),
  name: "leases live through expiresAt",
  capabilities: [StoreCapability.EndedTreeMetadataGc],
});
executionLeaseContract({
  ...inMemoryTarget(
    ({ storeClock, application, database }) =>
      new FromOldEndLeaseRepository(storeClock, application, database),
  ),
  name: "leases renewed from their old end",
  capabilities: [StoreCapability.EndedTreeMetadataGc],
});

/** The fencing stores of a test on a clock `lag` behind their lease store's. */
const effectsLagging = (lag: Milliseconds) =>
  inMemoryTarget((seam) => {
    const honest = inMemoryFencedEffects(false)(seam);
    const late = new StoreClock(StoreTimeSource.Test, new LaggingClock(seam.clock, lag));
    const effects = new InMemoryFencedEffectRepository(late, seam.database, honest.leases);
    return { ...honest, effects };
  });

const callsLagging = (lag: Milliseconds) =>
  inMemoryTarget((seam) => {
    const leases = new InMemoryExecutionLeaseRepository(
      seam.storeClock,
      seam.application,
      seam.database,
    );
    const late = new StoreClock(StoreTimeSource.Test, new LaggingClock(seam.clock, lag));
    return { calls: new InMemoryOutboundCallRepository(late, seam.database, leases), leases };
  });

const ONE_MILLISECOND = seconds(0.001);

fencedEffectContract({
  ...effectsLagging(ONE_MILLISECOND),
  name: "effects fenced through expiresAt",
});
fencedEffectContract({
  ...effectsLagging(hours(1)),
  name: "effects fenced by holder and epoch only",
});
outboundCallContract({ ...callsLagging(ONE_MILLISECOND), name: "calls fenced through expiresAt" });
outboundCallContract({ ...callsLagging(hours(1)), name: "calls fenced by holder and epoch only" });
