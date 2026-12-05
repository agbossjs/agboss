import {
  Application,
  ExecutionLeaseRepository,
  InMemoryFencedEffectRepository,
  Injectable,
  LeaseCheck,
  StoreClock,
  type StoreDescriptor,
} from "../../../../agboss/src/index.js";
import { IN_MEMORY_DATABASE } from "../../../../agboss/src/infrastructure/in-memory-database.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";

/** A fenced-effect store on no declared backend that opts out of the atomic lease check. */
@Injectable({
  deps: [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository],
})
export class OptedOutEffects extends InMemoryFencedEffectRepository {
  static override readonly store: StoreDescriptor = {
    backend: undefined,
    leaseCheck: LeaseCheck.WithoutDoubleChargeProtection,
    leaseCheckReason: "a test fixture: the lease is read outside the write",
  };
}

/**
 * `agboss check` fixture (#526 AC1, acceptance): the opt-out is not checked against the leases —
 * a warning, `[application.lease-check-not-atomic]`, promoted by `language: { warnings: error }`.
 */
@Application({
  modelProvider: TestModelProvider,
  name: "opted-out-store-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  providers: [OptedOutEffects],
  budgets: TEST_BUDGETS,
})
export class OptedOutStoreApplication {}

// the workflow agboss check types (.agboss/types.d.ts)
export { TestWorkflow };
