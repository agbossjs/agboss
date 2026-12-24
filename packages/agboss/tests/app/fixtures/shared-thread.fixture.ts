/** An order that asks two questions with work between them, which a test can hold up: two of them can wait on one thread. */
import { Application } from "../../../src/application/application.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Idempotency,
  PauseExpiration,
  StepError,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type DecideExpiration,
  type FailExpiration,
  type PauseExpiryHandler,
} from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toFinish } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** What the paid action between the two questions did, and what it waits for. Reset per test. */
export const between = {
  runs: 0,
  /** The orders it was paid for, by their text. */
  paidFor: [] as string[],
  undone: 0,
  gate: undefined as Promise<void> | undefined,
  /** Whether a question nobody answered is answered by its target (`decide`), or fails its step. */
  isDecidedOnExpiry: false,
};
export function resetBetween(): void {
  between.runs = 0;
  between.paidFor = [];
  between.undone = 0;
  between.gate = undefined;
  between.isDecidedOnExpiry = false;
}

export class AnswerDto {
  @Text({ prompt: "the answer" })
  text!: string;
}

export class WorkDto {
  @Text({ prompt: "what the work found" })
  found!: string;
}

const expiryOf = (): FailExpiration | DecideExpiration<never> =>
  between.isDecidedOnExpiry
    ? PauseExpiration.decide({ text: "nobody" } as never)
    : PauseExpiration.fail();

const question = {
  output: AnswerDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
} as const;

@ExternalTask({
  name: "first-external-task",
  description: "The first question",
  input: WorkflowStartTextDto,
  ...question,
})
export class FirstTask implements PauseExpiryHandler<FirstTask> {
  onExpired(): PauseExpiration<FirstTask> {
    return expiryOf();
  }
}
@ExternalTask({
  name: "second-external-task",
  description: "The second question",
  input: WorkDto,
  ...question,
})
export class SecondTask implements PauseExpiryHandler<SecondTask> {
  onExpired(): PauseExpiration<SecondTask> {
    return expiryOf();
  }
}

@Channel({ name: "first-channel", description: "Asks", target: FirstTask, ttl: days(1) })
export class FirstChannel {
  send(): Promise<ChannelOutcome<FirstTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}
@Channel({ name: "second-channel", description: "Asks", target: SecondTask, ttl: days(1) })
export class SecondChannel {
  send(): Promise<ChannelOutcome<SecondTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Action({
  timeout: seconds(30),
  name: "undo-between-action",
  description: "Gives the paid work back",
  effect: "idempotent",
  input: { work: WorkDto },
  deps: [Idempotency],
})
export class UndoBetweenAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute({ work }: { work: WorkDto }): Promise<void> {
    await this.idempotency.runOnce({
      name: "give-back",
      ttl: hours(24),
      execute: () => {
        between.undone += 1;
        return { found: work.found };
      },
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "between-action",
  description: "Works between the questions",
  effect: "at-least-once",
  reason: "a test double: the test counts its runs",
  input: { answer: AnswerDto, order: WorkflowStartTextDto },
  output: WorkDto,
  compensateWith: UndoBetweenAction,
})
export class BetweenAction {
  async execute({
    answer,
    order,
  }: {
    answer: AnswerDto;
    order: WorkflowStartTextDto;
  }): Promise<WorkDto> {
    between.runs += 1;
    between.paidFor.push(order.text);
    await between.gate;
    return { found: answer.text };
  }
}

@WorkflowStart({
  name: "shared-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class SharedStart {}
@WorkflowFinish({ name: "shared-workflow-finish", description: "The answer", output: AnswerDto })
export class SharedFinish {}
@Workflow({
  name: "shared-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SharedStart)
      .toExternalTask(FirstTask)
      .toAction(BetweenAction)
      .toExternalTask(SecondTask)
      .toFinish(SharedFinish),
  ],
})
export class SharedWorkflow {}

@WorkflowStart({
  name: "routed-workflow-start",
  description: "An order with a way out for a question nobody answers",
  input: WorkflowStartTextDto,
})
export class RoutedStart {}
@WorkflowFinish({ name: "routed-workflow-finish", description: "The answer", output: AnswerDto })
export class RoutedFinish {}
@WorkflowFinish({
  name: "unanswered-workflow-finish",
  description: "Nobody answered",
  output: WorkflowStartTextDto,
})
export class UnansweredFinish {}
@Workflow({
  name: "routed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(RoutedStart)
      .toExternalTask(FirstTask)
      .onError(StepError.PauseExpired, toFinish(UnansweredFinish))
      .toAction(BetweenAction)
      .toExternalTask(SecondTask)
      .onError(StepError.PauseExpired, toAction(UndoBetweenAction).toFinish(UnansweredFinish))
      .toFinish(RoutedFinish),
  ],
})
export class RoutedWorkflow {}

const declared = {
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [SharedWorkflow, RoutedWorkflow],
  providers: [FirstChannel, SecondChannel, RecordingLogger],
  budgets: TEST_BUDGETS,
};

@Application({ name: "shared-memory-application", ...declared })
export class SharedMemoryApplication {}

@Application({
  name: "shared-sqlite-application",
  ...declared,
  storage: sqliteTestStorage(),
})
export class SharedSqliteApplication {}

/** The same application on both stores. */
export const STORES = [
  { store: "in-memory", application: SharedMemoryApplication },
  { store: "SQLite", application: SharedSqliteApplication },
] as const;
