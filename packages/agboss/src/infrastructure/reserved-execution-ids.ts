import { ExecutionError } from "../core/error-families/run-errors.js";
import { idGeneratorNameOf, type IdGenerator } from "./clock.js";
import type { ExecutionIdentity, ExecutionLeaseRepository } from "./execution-lease.repository.js";

/**
 * An execution id reserved before its execution starts (#807: an A2A task's id, known when the task
 * is accepted): minted like any other, kept by the lease store only when the execution starts — or
 * when a sweep fences it, so that none ever can. The claim is the same arbiter as a minted id's, so
 * one reserved id starts at most one execution, ever.
 */
export interface ReservedExecutionIds {
  /** Keeps the id now: `true` when this call kept it, `false` when it was kept before. */
  claim(identity: ExecutionIdentity): Promise<boolean>;
  /** The id, kept now for its execution; `ExecutionError.DuplicateExecutionId` when it was kept before. */
  keep(identity: ExecutionIdentity): Promise<string>;
}

/** The reserved ids of an application instance, kept in `leases`. */
export const reservedExecutionIdsOf = (
  idGenerator: IdGenerator,
  leases: Pick<ExecutionLeaseRepository, "claimExecutionId">,
): ReservedExecutionIds => ({
  claim: (identity) => leases.claimExecutionId(identity),
  async keep(identity: ExecutionIdentity): Promise<string> {
    if (await leases.claimExecutionId(identity)) return identity.executionId;
    throw new ExecutionError.DuplicateExecutionId({ generator: idGeneratorNameOf(idGenerator) });
  },
});
