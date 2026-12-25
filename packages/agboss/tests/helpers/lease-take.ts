import type { LeaseTake } from "../../src/app/execution-leases.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";

/** Why a test takes a tree's lease when the test is not about it. */
export const TEST_TAKE: LeaseTake = { reason: LeaseTakeoverReason.Recovered };
