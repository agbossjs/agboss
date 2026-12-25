import { Window1Memory } from "../../helpers/window-memory.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  ExecutionContext,
  ExecutionRecordStatus,
  ExecutionTreeRepository,
  Injectable,
  Observer,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ExecutionCancelEvent,
  type ExecutionErrorEvent,
  type ExecutionTreeValue,
  type PausedExecution,
  type ExecutionResumeEvent,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { TurnStoreRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import {
  createSqliteTurnStore,
  type NewTurn,
  type RecordEnd,
  type Turn,
  type TurnOutcome,
} from "../../../src/turns/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days } from "../../../src/units/index.js";

/**
 * #265 PR 1 — a clerk that charges (each charge waits for an approval), holds (the first hold
 * waits until its execution is stopped) and claims keys of its execution tree; the application
 * lists its own paused-execution store (with a hook the tests use to answer a pause while its
 * tree still moves) and execution records (every write seen).
 */

/** What the components and stores saw, in order (reset with `resetLease`). */
export const seen = {
  charges: [] as string[],
  holds: [] as AbortSignal[],
  claims: [] as boolean[],
  recalls: [] as (ExecutionTreeValue | undefined)[],
  trees: [] as ExecutionTreeRepository[],
  errors: [] as Error[],
  /** The cancels (#1341): an execution cancelled is an outcome, never an error. */
  cancels: [] as ExecutionCancelEvent[],
  resumes: [] as unknown[],
  answerers: [] as (string | undefined)[],
  appended: [] as string[],
  completed: [] as string[],
  /** Each compare-and-set write: the status it wrote and whether it landed. */
  guarded: [] as { readonly status: string; readonly landed: boolean }[],
  records: [] as SeenExecutionRecordRepository[],
};

/** The test's hooks: run after a pause is saved; resolves when the first hold starts. */
export const hooks: {
  afterSave?: (
    paused: PausedExecution,
    repository: HookedPausedExecutionRepository,
  ) => Promise<void>;
  holdStarted?: () => void;
  /** Runs before a compare-and-set record write (a resume's `running`). */
  beforeGuardedWrite?: () => Promise<void>;
  /** Runs when a pass is announced as taking a decision (`onExecutionResume`), before it moves. */
  onResume?: () => Promise<void>;
} = {};

export function resetLease(): void {
  for (const list of Object.values(seen)) list.length = 0;
  delete hooks.afterSave;
  delete hooks.holdStarted;
  delete hooks.beforeGuardedWrite;
  delete hooks.onResume;
}

export class ReceiptDto {
  @Text({ prompt: "what was done" })
  text!: string;
}

export class Query {
  @Text({ prompt: "what to do" })
  text!: string;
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

/** The first call waits until its execution is stopped (a holder frozen in a long call); later ones return. */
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
    const { signal } = this.executionContext;
    seen.holds.push(signal);
    if (seen.holds.length > 1) return Promise.resolve(input);
    hooks.holdStarted?.();
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        resolve(input);
      });
    });
  }
}

/** The tree of the execution a tool runs in: its tenant and its root execution. */
const treeOf = (context: ExecutionContext) => ({
  tenantId: context.tenant.tenantId,
  rootExecutionId: context.root.executionId,
});

/** Claims `claim:<text>` once per request (`saveIfAbsent`). */
@Tool({
  name: "claim-tool",
  description: "Claims a key",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: Query,
  output: Query,
  deps: [ExecutionTreeRepository, ExecutionContext],
})
export class Claim {
  constructor(
    private readonly executionTreeRepository: ExecutionTreeRepository,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: Query): Promise<Query> {
    seen.trees.push(this.executionTreeRepository);
    seen.claims.push(
      await this.executionTreeRepository.saveIfAbsentInTree(
        treeOf(this.executionContext),
        `claim:${input.text}`,
        true,
      ),
    );
    return input;
  }
}

/** Reads `claim:<text>` of the request. */
@Tool({
  name: "recall-tool",
  description: "Reads a key",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: Query,
  output: Query,
  deps: [ExecutionTreeRepository, ExecutionContext],
})
export class Recall {
  constructor(
    private readonly executionTreeRepository: ExecutionTreeRepository,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: Query): Promise<Query> {
    seen.recalls.push(
      await this.executionTreeRepository.findByIdInTree(
        treeOf(this.executionContext),
        `claim:${input.text}`,
      ),
    );
    return input;
  }
}

@Agent({
  name: "clerk-agent",
  description: "Charges, holds and claims",
  prompt: inline("Do what you are asked."),
  tools: [Charge, Hold, Claim, Recall],
  model: "test/clerk",
  input: { message: WorkflowStartTextDto },
  output: ReceiptDto,
})
export class Clerk {}

/** The errors and resumes the observers saw. */
@Observer()
export class LeaseLog {
  onExecutionError(event: ExecutionErrorEvent): void {
    seen.errors.push(event.error);
  }
  onExecutionCancel(event: ExecutionCancelEvent): void {
    seen.cancels.push(event);
  }
  async onExecutionResume(event: ExecutionResumeEvent): Promise<void> {
    seen.resumes.push(event.decision);
    seen.answerers.push(event.actor?.id);
    await hooks.onResume?.();
  }
}

/** The application's paused executions: in memory, with the test's hook after each save. */
@Injectable()
export class HookedPausedExecutionRepository extends InMemoryPausedExecutionRepository {
  override async save(paused: PausedExecution): Promise<void> {
    await super.save(paused);
    await hooks.afterSave?.(paused, this);
  }
}

/** The application's execution records: in memory, every write seen. */
@Injectable()
export class SeenExecutionRecordRepository extends TurnStoreRecordRepository {
  /** Rows of their own, on no database of a lease store (#1614). */
  static override readonly store = { backend: "test-records" };

  constructor() {
    super(createSqliteTurnStore(":memory:", () => new Date()));
    seen.records.push(this);
  }

  override async completeIfStatus(
    turnId: string,
    expected: ExecutionRecordStatus,
    outcome: TurnOutcome,
  ): Promise<boolean> {
    await hooks.beforeGuardedWrite?.();
    const landed = await super.completeIfStatus(turnId, expected, outcome);
    seen.guarded.push({ status: outcome.status, landed });
    return landed;
  }

  override append(turn: NewTurn): Promise<Turn> {
    seen.appended.push(turn.status);
    return super.append(turn);
  }

  override complete(turnId: string, outcome: TurnOutcome): Promise<void> {
    seen.completed.push(outcome.status);
    return super.complete(turnId, outcome);
  }

  override completeUnderLease(
    ...end: Parameters<TurnStoreRecordRepository["completeUnderLease"]>
  ): Promise<RecordEnd> {
    seen.completed.push(end[1].status);
    return super.completeUnderLease(...end);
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
  name: "lease-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  defaults: {
    models: { maxTokens: 100, temperature: 0 },
    tools: { maxToolCalls: 8 },
  },
  memory: Window1Memory,
  flow: [onStart(OrderWorkflowStart)
    .toAgent(Clerk)
    .toFinish(ReceiptWorkflowFinish)],
})
export class LeaseWorkflow {}

@Application({
  name: "lease-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [LeaseWorkflow],
  observers: [LeaseLog],
  providers: [HookedPausedExecutionRepository, SeenExecutionRecordRepository],
  budgets: TEST_BUDGETS,
})
export class LeaseApplication {}
