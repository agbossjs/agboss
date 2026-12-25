import { Bool, Text } from "../../src/dto/index.js";
import {
  Action,
  ApplicationContext,
  Channel,
  ChannelOutcome,
  ChannelSelector,
  ChildPlacement,
  ExternalTask,
  PauseExpiration,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ChannelAsk,
  type Tracked,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import type { DtoClass } from "../../src/dto/types.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toExternalTask, toWorkflow } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";
import {
  SharedCheckpointSaver,
  SharedExecutionRecordRepository,
  SharedPausedExecutionRepository,
} from "../helpers/shared-infrastructure.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * Builds of an order whose review is a child on any instance, and asks a person (#1614). The builds of a test differ in the form of
 * that answer: the newer one knows a `note` the older one does not. `questionLog` says what was asked and which instance went on.
 */
export const questionLog = {
  asked: [] as string[],
  /** What the channel waits for before its `send` returns; none: it returns at once. */
  gate: undefined as Promise<void> | undefined,
  ranOn: [] as { readonly instanceId: string; readonly note: string | undefined }[],
};

export function resetQuestionLog(): void {
  questionLog.asked = [];
  questionLog.gate = undefined;
  questionLog.ranOn = [];
}

export interface QuestionOptions {
  /** Whether the answer's form has a `note`. */
  readonly isNoted?: boolean;
  /** Whether it has a `note` and a `signedBy`: a third build, whose form takes what the noted one takes. */
  readonly isSigned?: boolean;
  /** On the test's SQLite file; default: the shared stores in memory. */
  readonly isSqlite?: boolean;
  /** Where the review runs. */
  readonly placement?: ChildPlacement;
  /** Whether the review is a child of a child, both on `placement`; default: a child of the order. */
  readonly isNested?: boolean;
  /** What the task answers itself with when nobody does in a day; absent: it fails. */
  readonly byDefault?: Readonly<Record<string, unknown>>;
  /** Whether the order asks another person beside its review: answered false by its own deadline, in two hours. */
  readonly isBeside?: boolean;
  /** Whether the review can be moved to another channel, its desk: a moved pause has a new id (#946). */
  readonly hasDesk?: boolean;
}

class OrderDto {
  @Text({ prompt: "the order" })
  order!: string;
}

class FiledDto {
  @Text({ prompt: "the filed order" })
  filed!: string;
}

class BesideVerdictDto {
  @Bool({ prompt: "approved beside" })
  isFine!: boolean;
}

class VerdictDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;
}

class NotedVerdictDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;
  @Text({ prompt: "a note", optional: true })
  note?: string;
}

class SignedVerdictDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;
  @Text({ prompt: "a note", optional: true })
  note?: string;
  @Text({ prompt: "who signed it", optional: true })
  signedBy?: string;
}
// a DTO is known by its class name: every build calls it one thing
for (const dto of [NotedVerdictDto, SignedVerdictDto])
  Object.defineProperty(dto, "name", { value: VerdictDto.name });

function verdictOf({ isNoted, isSigned }: QuestionOptions): DtoClass {
  if (isSigned === true) return SignedVerdictDto;
  return isNoted === true ? NotedVerdictDto : VerdictDto;
}

const SHARED = [
  RecordingLogger,
  SharedCheckpointSaver,
  SharedPausedExecutionRepository,
  SharedExecutionRecordRepository,
];

export function buildQuestion(options: QuestionOptions = {}): {
  readonly app: Class;
  readonly Start: Class;
} {
  const Verdict = verdictOf(options);

  @ExternalTask({
    name: "review-order-external-task",
    description: "A person reviews the order",
    input: OrderDto,
    output: Verdict,
    respondent: PauseRespondent.Owner,
    timeout: days(1),
  })
  class ReviewTask {}
  const { byDefault } = options;
  if (byDefault !== undefined)
    Object.defineProperty(ReviewTask.prototype, "onExpired", {
      value: () => PauseExpiration.decide(byDefault),
    });

  const asked = async (ask: ChannelAsk<ReviewTask>): Promise<ChannelOutcome<ReviewTask>> => {
    questionLog.asked.push(ask.pauseId);
    await questionLog.gate;
    return ChannelOutcome.awaitReply();
  };

  @Channel({
    name: "review-inbox-channel",
    description: "The inbox",
    target: ReviewTask,
    ttl: days(1),
  })
  class InboxChannel {
    send(ask: ChannelAsk<ReviewTask>): Promise<ChannelOutcome<ReviewTask>> {
      return asked(ask);
    }
  }

  @Channel({
    name: "review-desk-channel",
    description: "The desk",
    target: ReviewTask,
    ttl: days(1),
  })
  class DeskChannel {
    send(ask: ChannelAsk<ReviewTask>): Promise<ChannelOutcome<ReviewTask>> {
      return asked(ask);
    }
  }

  @ChannelSelector({
    timeout: seconds(30),
    name: "review-channel-selector",
    description: "The inbox first",
    target: ReviewTask,
  })
  class ReviewChannelSelector {
    selectChannel(): typeof InboxChannel {
      return InboxChannel;
    }
  }
  const channels =
    options.hasDesk === true ? [InboxChannel, DeskChannel, ReviewChannelSelector] : [InboxChannel];

  @Action({
    timeout: seconds(30),
    name: "file-review-action",
    description: "Files the review",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { verdict: Verdict },
    output: FiledDto,
    deps: [ApplicationContext],
  })
  class FileAction {
    constructor(private readonly application: ApplicationContext) {}

    execute(input: { readonly verdict: Tracked<NotedVerdictDto> }): Promise<FiledDto> {
      const { note } = input.verdict;
      questionLog.ranOn.push({ instanceId: this.application.instanceId, note });
      return Promise.resolve({ filed: "filed" });
    }
  }

  @Action({
    timeout: seconds(30),
    name: "join-action",
    description: "Joins",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { filed: FiledDto, beside: BesideVerdictDto },
    output: FiledDto,
  })
  class JoinAction {
    execute(): Promise<FiledDto> {
      return Promise.resolve({ filed: "joined" });
    }
  }

  @WorkflowStart({ name: "review-workflow-start", description: "One order", input: OrderDto })
  class ReviewStart {}

  @WorkflowFinish({ name: "review-workflow-finish", description: "Filed", output: FiledDto })
  class ReviewFinish {}

  @Workflow({
    name: "review-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    placement: options.placement ?? ChildPlacement.AnyWorker,
    flow: [
      onStart(ReviewStart).toExternalTask(ReviewTask).toAction(FileAction).toFinish(ReviewFinish),
    ],
  })
  class ReviewWorkflow {}

  @WorkflowStart({ name: "desk-workflow-start", description: "One order", input: OrderDto })
  class DeskStart {}

  @WorkflowFinish({ name: "desk-workflow-finish", description: "Filed", output: FiledDto })
  class DeskFinish {}

  @Workflow({
    name: "desk-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    placement: options.placement ?? ChildPlacement.AnyWorker,
    flow: [onStart(DeskStart).toWorkflow(ReviewWorkflow).toFinish(DeskFinish)],
  })
  class DeskWorkflow {}
  const Child = options.isNested === true ? DeskWorkflow : ReviewWorkflow;

  @ExternalTask({
    name: "beside-external-task",
    description: "Another person",
    input: OrderDto,
    output: BesideVerdictDto,
    respondent: PauseRespondent.Owner,
    timeout: hours(2),
  })
  class BesideTask {
    onExpired(): ReturnType<typeof PauseExpiration.decide<BesideVerdictDto>> {
      return PauseExpiration.decide({ isFine: false });
    }
  }

  @WorkflowStart({ name: "order-workflow-start", description: "One order", input: OrderDto })
  class OrderStart {}

  @WorkflowFinish({ name: "order-workflow-finish", description: "Done", output: FiledDto })
  class OrderFinish {}

  @Workflow({
    name: "order-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      options.isBeside === true
        ? onStart(OrderStart)
            .inParallel([toWorkflow(Child), toExternalTask(BesideTask)])
            .join()
            .toAction(JoinAction)
            .toFinish(OrderFinish)
        : onStart(OrderStart).toWorkflow(Child).toFinish(OrderFinish),
    ],
  })
  class OrderWorkflow {}

  @Application({
    name: "order-application",
    version: "1.0.0",
    workflows: [OrderWorkflow],
    executionLimits: { childClaimTimeout: hours(1) },
    budgets: TEST_BUDGETS,
    ...(options.isSqlite === true
      ? { storage: sqliteTestStorage(), providers: [...channels, RecordingLogger] }
      : { providers: [...channels, ...SHARED] }),
  })
  class OrderApplication {}
  return { app: OrderApplication, Start: OrderStart };
}
