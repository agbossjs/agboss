import type { IdempotencyError } from "../core/error-families/effect-errors.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "./execution-lease.repository.js";
import { storeMismatch } from "./idempotency-errors.js";

/** The store-match check of an in-memory store: its leases must be the in-memory ones. */
export function inMemoryLeaseMismatch(
  store: object,
  leases: ExecutionLeaseRepository,
): IdempotencyError.StoreMismatch | undefined {
  return leases instanceof InMemoryExecutionLeaseRepository
    ? undefined
    : storeMismatch({
        fencedEffectRepository: store.constructor.name,
        leaseRepository: leases.constructor.name,
        expectedLeaseRepository: InMemoryExecutionLeaseRepository.name,
      });
}
