import type { Page } from "../../../src/app/page.js";
import {
  ApplicationContext,
  Clock,
  IdGenerator,
  Injectable,
  type QueuedChildExecution,
} from "../../../src/index.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import {
  InMemoryExecutionRecordRepository,
  type ExecutionRecordStatus,
  type ExecutionRecordStatusQuery,
} from "../../../src/infrastructure/execution-record.repository.js";
import type { Turn } from "../../../src/turns/index.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import {
  IN_MEMORY_DATABASE,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import { StoreClock } from "../../../src/infrastructure/clock.js";
import { Application } from "../../../src/application/application.js";
import { seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { RecordingLogger } from "../../helpers/log.js";
import { Checkout } from "./run-context.workflow.js";
import { ClaimRoomBatchWorkflow, ClaimRoomItemWorkflow } from "./claim-room.workflow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/**
 * #923 AC3 — a store whose call is never answered: from the moment the test sets a flag, the
 * child queue's claim and the record store's look at the running executions return a promise that
 * never settles, as a call to a server that went quiet does.
 */
export const hung = {
  claim: false,
  records: false,
  lease: false,
  destroy: false,
  /** The Clock time from which `claim` and `records` hang: a call before it is answered. */
  from: 0,
  calls: 0,
};

/**
 * Hangs the claim and the records' look from the application clock's `at`, not from the moment of
 * the call: the first look of a worker or a sweep may still be on its way when a test arms the
 * hang (real time), and it must not be the one that hangs — its call would give up at the store
 * call bound on the clock before the stop, leaving nothing pending.
 */
export const hangFrom = (at: Date): void => {
  hung.from = at.getTime();
};

export const resetHung = (): void => {
  hung.claim = false;
  hung.records = false;
  hung.lease = false;
  hung.destroy = false;
  hung.from = 0;
  hung.calls = 0;
};

const never = <T>(): Promise<T> => {
  hung.calls += 1;
  return new Promise<T>(() => undefined);
};

const waiting: (() => void)[] = [];

/** A call that waits until `answerHung()` (a server that came back). */
const held = (): Promise<void> => {
  hung.calls += 1;
  return new Promise<void>((resolve) => {
    waiting.push(resolve);
  });
};

/** Answers every lease release left hanging: the server came back. */
export const answerHung = (): void => {
  for (const answer of waiting.splice(0)) answer();
};

@Injectable({ deps: [Clock, ApplicationContext, IN_MEMORY_DATABASE] })
export class HungQueueRepository extends InMemoryChildExecutionQueueRepository {
  readonly #now: Clock;

  constructor(clock: Clock, context: ApplicationContext, database: InMemoryDatabase) {
    super(clock, context, database);
    this.#now = clock;
  }

  override claimFirstByStatusQueuedOrderByDepthDesc(): Promise<QueuedChildExecution | undefined> {
    return hung.claim && this.#now.now().getTime() >= hung.from
      ? never()
      : super.claimFirstByStatusQueuedOrderByDepthDesc();
  }
}

@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
export class HungRecordRepository extends InMemoryExecutionRecordRepository {
  readonly #now: Clock;

  constructor(clock: Clock, idGenerator: IdGenerator, database: InMemoryDatabase) {
    super(clock, idGenerator, database);
    this.#now = clock;
  }

  override findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    return hung.records && this.#now.now().getTime() >= hung.from
      ? never()
      : super.findByStatus(query);
  }
}

/** A lease release that is never answered: the interrupted execution waits for it, deaf to its signal. */
@Injectable({ deps: [StoreClock, ApplicationContext, IN_MEMORY_DATABASE] })
export class HungLeaseRepository extends InMemoryExecutionLeaseRepository {
  override release(
    lease: Parameters<InMemoryExecutionLeaseRepository["release"]>[0],
  ): Promise<void> {
    return hung.lease ? held() : super.release(lease);
  }
}

/** A connection whose close is never answered (a quiet server: `client.close()` waits for it). */
@Injectable({ deps: [] })
export class HungConnection {
  onDestroy(): Promise<void> {
    return hung.destroy ? never() : Promise.resolve();
  }
}

/** The claim-room workflows (children on any instance) on stores that can go quiet. */
@Application({
  name: "hung-store-application",
  version: "1.0.0",
  workflows: [ClaimRoomBatchWorkflow, ClaimRoomItemWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: {
    maxConcurrentSteps: 3,
    // below the store calls' bound (#928, 15 s): the stop gives up on a hung call first
    shutdownTimeout: seconds(5),
  },
  providers: [
    HungConnection,
    HungLeaseRepository,
    HungQueueRepository,
    HungRecordRepository,
    RecordingLogger,
  ],
})
export class HungStoreApplication {}

/** The checkout workflow (it pauses for an approval) on a lease store that can go quiet: for a `resume()`. */
@Application({
  name: "hung-checkout-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [Checkout],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(5) },
  providers: [HungConnection, HungLeaseRepository, RecordingLogger],
})
export class HungCheckoutApplication {}
