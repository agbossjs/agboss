import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Clock,
  ExecutionContext,
  ExecutionLeaseRepository,
  FencedEffectRepository,
  Injectable,
  InMemoryFencedEffectRepository,
  StoreClock,
  StoreOutcomeSource,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type IdempotencyRunOutcome,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { IN_MEMORY_DATABASE } from "../../../src/infrastructure/in-memory-database.js";
import type {
  EffectKey,
  FencedEffectWork,
} from "../../../src/infrastructure/fenced-effect.repository.js";
import { effectKeyOf } from "../../../src/stores/index.js";
import { days, hours, seconds, type Milliseconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { RecoveryLog } from "../../infrastructure/fixtures/recovery.workflow.js";

/** The `commandTimeout` of the store. */
export const COMMAND_TIMEOUT = seconds(10);

export const slow = {
  /** How long the effect's work takes. */
  work: seconds(12),
  /** Each run of the work, by its tree and token: what it does outside the transaction is done that often. */
  begun: [] as string[],
};

export function resetSlow(): void {
  slow.work = seconds(12);
  slow.begun.length = 0;
}

/**
 * #928: a fenced-effect store whose call always runs past its `commandTimeout`: the work runs, the store gives the call up as
 * `StoreError.CallTimeout`, and nothing is committed. What `@agboss/mongodb` answers to a work that calls a model.
 */
@Injectable({ deps: [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository] })
export class TooSlowFencedEffects extends InMemoryFencedEffectRepository {
  protected override async runInTransaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    slow.begun.push(`${key.scopeKey} ${String(key.token)}`);
    await work();
    throw new StoreError.CallTimeout({
      store: "MongoConnection",
      operation: "withTransaction",
      timeout: COMMAND_TIMEOUT,
      source: StoreOutcomeSource.Command,
    });
  }
}

/** Two calls of one key in one step: the second joins the first and gets the same error. */
@Action({
  name: "slow-effect-action",
  description: "Does its work inside a fenced effect",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  timeout: hours(1),
  input: { message: WorkflowStartTextDto },
  output: WorkflowStartTextDto,
  deps: [ExecutionContext, FencedEffectRepository, Clock],
})
class SlowEffectAction {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly fencedEffects: FencedEffectRepository,
    private readonly clock: Clock,
  ) {}

  async execute({
    message,
  }: {
    readonly message: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowStartTextDto> {
    const { text } = message;
    const run = () =>
      this.fencedEffects.runOnce(effectKeyOf(this.executionContext, "slow"), async () => {
        await this.clock.sleep(slow.work);
        return { text };
      });
    const [outcome] = await Promise.all([run(), run()]);
    return outcome.result;
  }
}

@WorkflowStart({
  name: "slow-effect-workflow-start",
  description: "What to do",
  input: WorkflowStartTextDto,
})
export class SlowEffectWorkflowStart {}

@WorkflowFinish({
  name: "slow-effect-workflow-finish",
  description: "Done",
  output: WorkflowStartTextDto,
})
class SlowEffectWorkflowFinish {}

@Workflow({
  name: "slow-effect-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SlowEffectWorkflowStart).toAction(SlowEffectAction).toFinish(SlowEffectWorkflowFinish),
  ],
})
class SlowEffectWorkflow {}

@Application({
  name: "slow-effect-application",
  version: "1.0.0",
  workflows: [SlowEffectWorkflow],
  observers: [RecoveryLog],
  budgets: TEST_BUDGETS,
  providers: [TooSlowFencedEffects, RecordingLogger],
})
export class SlowEffectApplication {}
