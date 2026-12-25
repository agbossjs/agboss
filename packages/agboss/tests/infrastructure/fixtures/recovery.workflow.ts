import { sqliteTestStorage } from "../sqlite/fixtures/sqlite-test-storage.js";
import { Window1Memory } from "../../helpers/window-memory.js";
import type { Page } from "../../../src/app/page.js";
import { until } from "../../helpers/until.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  ExecutionContext,
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  Injectable,
  Observer,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ExecutionEndEvent,
  type ExecutionCancelEvent,
  type ExecutionStopEvent,
  type ExecutionErrorEvent,
  type ExecutionLease,
  type ExecutionResumeEvent,
  inline,
  Ttl,
} from "../../../src/index.js";
import { ApplicationContext, Clock } from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { IN_MEMORY_DATABASE } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import {
  TurnStoreRecordRepository,
  type ExecutionRecordStatusQuery,
} from "../../../src/infrastructure/execution-record.repository.js";
import type { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import type { ClaimedExecution, TreeGone } from "../../../src/infrastructure/tree-gone.js";
import { createSqliteTurnStore, type BuildStore, type Turn } from "../../../src/turns/index.js";
import { inMemoryEndGuardOf } from "../../../src/infrastructure/in-memory-tree-fence.js";
import { days, hours, seconds, type Milliseconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/**
 * #265 PR 2 — a clerk that takes steps (each one counted), holds (the first hold waits until its
 * execution is stopped, or the test lets it go) and charges (each charge waits for an approval).
 * The application lists a lease store whose instances the test can kill (a dead instance takes no
 * lease and renews none — what a crashed process looks like to the store), and execution records
 * whose `running` ones the test can stamp with another config (a record of another deploy).
 */

/** An execution that ended at a finish: the finish, and its output (from its record). */
export interface EndSeen {
  readonly finish: string;
  readonly output: unknown;
}

/** What the components and observers saw, in order (reset with `resetRecovery`). */
export const seen = {
  steps: [] as string[],
  holds: [] as AbortSignal[],
  /** Each hold's idempotency key (#335 AC2). */
  holdKeys: [] as string[],
  charges: [] as string[],
  resumes: [] as Pick<ExecutionResumeEvent, "reason" | "decision">[],
  ends: [] as EndSeen[],
  errors: [] as Error[],
  /** The cancels (#1341): an execution cancelled is an outcome, never an error. */
  cancels: [] as ExecutionCancelEvent[],
  /** The stops (#1341b): halted where it stood, an outcome too. */
  stops: [] as ExecutionStopEvent[],
  leases: [] as ExecutionLease[],
};

/**
 * The test's levers: the dead instances, the instances whose lease store does not answer (#335),
 * a hold to let go, a config to stamp the records with.
 */
export const levers: {
  readonly dead: Set<string>;
  readonly storeDown: Set<string>;
  /** The instances whose lease store cannot read the mark of an erased tree. */
  readonly marksDown: Set<string>;
  holdStarted?: () => void;
  letGo?: () => void;
  stampedHash?: string;
} = { dead: new Set(), storeDown: new Set(), marksDown: new Set() };

/** The records the test's first instance created (the instances of a test share them). */
export const stores: { records?: StampedExecutionRecordRepository } = {};

export function resetRecovery(): void {
  delete stores.records;
  for (const list of Object.values(seen)) list.length = 0;
  levers.dead.clear();
  levers.storeDown.clear();
  levers.marksDown.clear();
  delete levers.holdStarted;
  delete levers.letGo;
  delete levers.stampedHash;
}

/** Kills an instance (`instance-1`, …): from now on it takes no lease and keeps none. */
export const kill = (instanceId: string): void => {
  levers.dead.add(instanceId);
};

/** Until the observers saw `count` ends (a recovery runs in the background of its instance). */
export async function ends(count: number): Promise<readonly EndSeen[]> {
  // in real time, not in turns (#509); short of `count`, the test's own expectation names it
  try {
    await until(() => seen.ends.length >= count, `${String(count)} ends seen`);
  } catch {
    // fewer ends than asked for: the caller's expectation reports it
  }
  return seen.ends;
}

export class ReceiptDto {
  @Text({ prompt: "what was done" })
  text!: string;
}

export class Query {
  @Text({ prompt: "what to do" })
  text!: string;
}

/** A step: counted, so a test sees whether it ran again. */
@Tool({ name: "step-tool", description: "Takes a step", effect: "read-only", input: Query, output: Query })
export class Step {
  execute(input: Query): Promise<Query> {
    seen.steps.push(input.text);
    return Promise.resolve(input);
  }
}

/** The first call waits until its execution is stopped or the test lets it go; later ones return. */
@Tool({
  name: "hold-tool",
  description: "Waits",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: Query,
  output: Query,
  deps: [ExecutionContext],
})
export class Hold {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: Query): Promise<Query> {
    const { signal, step } = this.executionContext;
    seen.holds.push(signal);
    seen.holdKeys.push(step.idempotencyKey);
    if (seen.holds.length > 1) return Promise.resolve(input);
    return new Promise((resolve) => {
      levers.letGo = () => {
        resolve(input);
      };
      signal.addEventListener("abort", () => {
        resolve(input);
      });
      levers.holdStarted?.();
    });
  }
}

/** A write: each call waits for an approval. */
@Tool({
  name: "charge-tool",
  description: "Charges the card",
  effect: "read-only",
  approval: OwnerToolApproval,
  input: Query,
  output: Query,
})
export class Charge {
  execute(input: Query): Promise<Query> {
    seen.charges.push(input.text);
    return Promise.resolve(input);
  }
}

@Agent({
  name: "clerk-agent",
  description: "Steps, holds and charges",
  prompt: inline("Do what you are asked."),
  tools: [Step, Hold, Charge],
  model: "test/clerk",
  input: { message: WorkflowStartTextDto },
  output: ReceiptDto,
})
export class Clerk {}

/**
 * What the observers saw: resumes (with their reason), ends and errors. An event carries no DTO
 * value, so an end's output is read from the execution's record (its finish line).
 */
@Observer({ deps: [ExecutionRecordRepository] })
export class RecoveryLog {
  constructor(private readonly executionRecordRepository: ExecutionRecordRepository) {}

  onExecutionResume(event: ExecutionResumeEvent): void {
    seen.resumes.push({ reason: event.reason, decision: event.decision });
  }
  async onExecutionEnd(event: ExecutionEndEvent): Promise<void> {
    const [record] = await this.executionRecordRepository.lastTurns(
      event.tenantId,
      event.threadId,
      1,
    );
    const line = record?.replyWith ?? "";
    const prefix = `finish ${event.finish.name}: `;
    const output: unknown = line.startsWith(prefix) ? JSON.parse(line.slice(prefix.length)) : line;
    seen.ends.push({ finish: event.finish.name, output });
  }
  onExecutionError(event: ExecutionErrorEvent): void {
    seen.errors.push(event.error);
  }
  onExecutionCancel(event: ExecutionCancelEvent): void {
    seen.cancels.push(event);
  }
  onExecutionStop(event: ExecutionStopEvent): void {
    seen.stops.push(event);
  }
}

/**
 * The leases in the test's memory; a dead instance takes none and renews none; an instance whose
 * store is down (`levers.storeDown`) gets an error from every renewal.
 */
@Injectable({ deps: [Clock, ApplicationContext, IN_MEMORY_DATABASE] })
export class MortalExecutionLeaseRepository extends InMemoryExecutionLeaseRepository {
  readonly #instanceId: string;

  constructor(clock: Clock, applicationContext: ApplicationContext, database: InMemoryDatabase) {
    super(storeClockOf(clock), applicationContext, database);
    this.#instanceId = applicationContext.instanceId;
  }

  override async acquire(
    tenantId: string,
    rootExecutionId: string,
    lease: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    if (levers.dead.has(this.#instanceId)) return undefined;
    const taken = await super.acquire(tenantId, rootExecutionId, lease);
    if (taken !== undefined) seen.leases.push(taken);
    return taken;
  }

  override renew(
    executionLease: ExecutionLease,
    lease: Milliseconds,
  ): Promise<Milliseconds | undefined> {
    if (levers.storeDown.has(this.#instanceId)) {
      return Promise.reject(new Error("the lease store does not answer"));
    }
    if (levers.dead.has(this.#instanceId)) return Promise.resolve(undefined);
    return super.renew(executionLease, lease);
  }

  override treeGoneOf(execution: ClaimedExecution): Promise<TreeGone | undefined> {
    return levers.marksDown.has(this.#instanceId)
      ? Promise.reject(new Error("the lease store cannot read the mark"))
      : super.treeGoneOf(execution);
  }

  override yield(executionLease: ExecutionLease): Promise<Milliseconds | undefined> {
    if (levers.dead.has(this.#instanceId)) return Promise.resolve(undefined);
    return super.yield(executionLease);
  }

  override async reclaim(
    executionLease: ExecutionLease,
    lease: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    if (levers.dead.has(this.#instanceId)) return undefined;
    const reclaimed = await super.reclaim(executionLease, lease);
    if (reclaimed !== undefined) seen.leases.push(reclaimed);
    return reclaimed;
  }
}

/**
 * The records in memory; `levers.stampedHash` makes the running ones read as another deploy's: by the 0.1.1 config
 * hash of the record, and by the build that took the execution last (#1465), whose snapshot the store does not have. A
 * finish reads the in-memory lease store's marks, as the built-in records do (#1341b).
 */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class StampedExecutionRecordRepository extends TurnStoreRecordRepository {
  /** Rows of their own, on no database of a lease store (#1614). */
  static override readonly store = { backend: "test-records" };

  constructor(database: InMemoryDatabase) {
    super(
      createSqliteTurnStore(":memory:", () => new Date()),
      inMemoryEndGuardOf(database),
    );
    stores.records ??= this;
  }

  override get builds(): BuildStore {
    const store = super.builds;
    return {
      ...store,
      executionBuild: async (tenantId, rootExecutionId) => {
        const row = await store.executionBuild(tenantId, rootExecutionId);
        const snapshotHash = levers.stampedHash;
        if (row === undefined || snapshotHash === undefined) return row;
        return { ...row, latest: { ...row.latest, buildId: snapshotHash, snapshotHash } };
      },
    };
  }

  override async findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    const page = await super.findByStatus(query);
    const configHash = levers.stampedHash;
    return configHash === undefined
      ? page
      : { ...page, items: page.items.map((record) => ({ ...record, configHash })) };
  }
}

@WorkflowStart({
  name: "order-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class OrderWorkflowStart {}

@WorkflowFinish({ name: "receipt-workflow-finish", description: "The receipt", output: ReceiptDto })
export class ReceiptWorkflowFinish {}

@Workflow({
  name: "recovery-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: {
    models: { maxTokens: 100, temperature: 0 },
    tools: { maxToolCalls: 8 },
  },
  memory: Window1Memory,
  flow: [onStart(OrderWorkflowStart)
    .toAgent(Clerk)
    .toFinish(ReceiptWorkflowFinish)],
})
export class RecoveryWorkflow {}

const providers = [
  MortalExecutionLeaseRepository,
  StampedExecutionRecordRepository,
  RecordingLogger,
];

@Application({
  name: "recovery-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [RecoveryWorkflow],
  observers: [RecoveryLog],
  providers,
  budgets: TEST_BUDGETS,
})
export class RecoveryApplication {}

/** The same application keeping its executions' records (#401): what `executions export` reads. */
@Application({
  name: "kept-recovery-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [RecoveryWorkflow],
  observers: [RecoveryLog],
  providers,
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class KeptRecoveryApplication {}

/** The same application on SQLite. */
@Application({
  name: "kept-recovery-sqlite-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [RecoveryWorkflow],
  observers: [RecoveryLog],
  // its stores are the storage's own: the ones in memory above are no part of it
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  storage: sqliteTestStorage({ keyed: false }),
  retention: { executionRecords: hours(24) },
})
export class KeptRecoverySqliteApplication {}

/** The same application with its own shutdown timeout. */
@Application({
  name: "quick-stop-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [RecoveryWorkflow],
  observers: [RecoveryLog],
  providers,
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(5) },
})
export class QuickStopApplication {}
