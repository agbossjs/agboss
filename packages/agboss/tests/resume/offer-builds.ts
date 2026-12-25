import { Bool, Integer, Text } from "../../src/dto/index.js";
import {
  Action,
  Agent,
  Channel,
  ExternalTask,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
  type Tracked,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import type { ChannelAsk } from "../../src/channels/channel-handler.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { days, hours } from "../../src/units/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { describeApplicationData } from "../../src/describe/index.js";
import { resumeSnapshotOf } from "../../src/resume/resume-contracts.js";
import type { ResumeSnapshot } from "../../src/resume/resume-snapshot.js";
import type { Class } from "../../src/components/injection.js";
import type { DtoClass } from "../../src/dto/types.js";
import type { InputFields } from "../../src/flow/decorators/declaration.js";
import { RecordingLogger } from "../helpers/log.js";
import {
  SharedCheckpointSaver,
  SharedExecutionRecordRepository,
  SharedPausedExecutionRepository,
} from "../helpers/shared-infrastructure.js";

/** What every build of a test runs on: a database the builds share, as a real durable store is. */
const DURABLE = [
  RecordingLogger,
  SharedCheckpointSaver,
  SharedPausedExecutionRepository,
  SharedExecutionRecordRepository,
];

/**
 * Builds of one offer workflow (#1465): a draft is approved by a person and booked, the booking undone by a cancel.
 * Each option is one change a deployment may make — a prompt edit, a changed answer DTO, an agent on another route,
 * an undo that reads another DTO, a renamed node, a tighter ceiling — so a test says which.
 */
export interface OfferOptions {
  readonly prompt?: string;
  /** The approval's answer: its `note` required (the first build), optional, or gone. */
  readonly note?: "required" | "optional" | "gone";
  /** A new required field of the answer. */
  readonly reasonRequired?: boolean;
  /** An agent on another route, with a start of its own. */
  readonly extraRoute?: boolean;
  /** What the undo reads: the booking (the first build) or the draft. */
  readonly undoReads?: "booking" | "draft";
  /** The approval task's name: a renamed node is a removed one. */
  readonly taskName?: string;
  /** `maxVisits` of the drafting agent. */
  readonly maxVisits?: number;
  /** A bound on the draft's text: another schema for a value the checkpoint holds. */
  readonly draftMaxLength?: number;
  /** What the task's `permitAnswer` says to every answer; absent: the task has none. */
  readonly permits?: boolean;
  /** Runs on the shared durable stores of a test: every build of it reads the same database. */
  readonly durable?: boolean;
  /** Runs on this database storage instead: stores that can erase, as an erasure asks of them. */
  readonly storage?: Class;
}

/** A build of the offer application, with the classes a test runs it by. */
export interface OfferBuild {
  readonly app: Class;
  readonly Start: Class;
  readonly Draft: DtoClass;
}

/** A DTO class under the name every build gives it: a DTO is known by its class name. */
function named<T extends DtoClass>(cls: T, name: string): T {
  Object.defineProperty(cls, "name", { value: name });
  return cls;
}

class RequestDto {
  @Text({ prompt: "what to offer" })
  item!: string;
}

class DraftDto {
  @Text({ prompt: "the draft" })
  text!: string;
}

class BoundedDraftDto {
  @Text({ prompt: "the draft", maxLength: 50 })
  text!: string;
}

class BookingDto {
  @Text({ prompt: "the booking id" })
  bookingId!: string;
}

class ReceiptDto {
  @Text({ prompt: "the receipt" })
  status!: string;
}

class ApprovalRequiredDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;
  @Text({ prompt: "a note" })
  note!: string;
}

class ApprovalOptionalDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;
  @Text({ prompt: "a note", optional: true })
  note?: string;
}

class ApprovalGoneDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;
}

class ApprovalReasonDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;
  @Text({ prompt: "a note" })
  note!: string;
  @Integer({ prompt: "a reason code", min: 0 })
  reason!: number;
}

function answerDto(options: OfferOptions): DtoClass {
  if (options.reasonRequired === true) return named(ApprovalReasonDto, "ApprovalDto");
  switch (options.note) {
    case "optional":
      return named(ApprovalOptionalDto, "ApprovalDto");
    case "gone":
      return named(ApprovalGoneDto, "ApprovalDto");
    default:
      return named(ApprovalRequiredDto, "ApprovalDto");
  }
}

/** The application of one build; its classes differ build to build, their names do not. */
export const offerBuild = (options: OfferOptions = {}): Class => buildOffer(options).app;

function attachPermitAnswer(task: Class, permits: OfferOptions["permits"]): void {
  if (permits !== undefined)
    Object.defineProperty(task.prototype, "permitAnswer", {
      value: () => Promise.resolve(permits),
    });
}

/** One build of the offer application and the classes a test starts and answers it by. */
export function buildOffer(options: OfferOptions = {}): OfferBuild {
  const Draft =
    options.draftMaxLength === undefined ? DraftDto : named(BoundedDraftDto, "DraftDto");
  const Approval = answerDto(options);
  const taskName = options.taskName ?? "approve-offer-external-task";
  const readsDraft = options.undoReads === "draft";

  @WorkflowStart({ name: "offer-workflow-start", description: "A request", input: RequestDto })
  class OfferStart {}

  const agentLimits =
    options.maxVisits === undefined ? {} : { executionLimits: { maxVisits: options.maxVisits } };

  @Agent({
    name: "drafter-agent",
    description: "Drafts the offer",
    prompt: inline(options.prompt ?? "Draft the offer."),
    model: "test/drafter",
    input: { request: RequestDto },
    output: Draft,
    ...agentLimits,
  })
  class DrafterAgent {}

  @ExternalTask({
    name: taskName,
    description: "A person approves the draft",
    input: Draft,
    output: Approval,
    respondent: PauseRespondent.Owner,
    timeout: days(1),
  })
  class ApproveTask {}
  attachPermitAnswer(ApproveTask, options.permits);

  @Channel({
    name: "offer-inbox-channel",
    description: "The inbox",
    target: ApproveTask,
    ttl: days(1),
  })
  class InboxChannel {
    send(_ask: ChannelAsk<ApproveTask>): Promise<ChannelOutcome<ApproveTask>> {
      return Promise.resolve(ChannelOutcome.awaitReply());
    }
  }

  const cancelInput: InputFields = readsDraft ? { draft: Draft } : { booking: BookingDto };
  @Action({
    timeout: hours(1),
    name: "cancel-booking-action",
    description: "Cancels the booking",
    effect: "idempotent",
    input: cancelInput,
  })
  class CancelAction {
    execute(_input: Record<string, unknown>): Promise<void> {
      return Promise.resolve();
    }
  }

  @Action({
    timeout: hours(1),
    name: "book-offer-action",
    description: "Books the offer",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { draft: Draft },
    output: BookingDto,
    compensateWith: CancelAction,
  })
  class BookAction {
    execute(_input: { readonly draft: Tracked<DraftDto> }): Promise<BookingDto> {
      return Promise.resolve({ bookingId: "b-1" });
    }
  }

  @Action({
    timeout: hours(1),
    name: "record-offer-action",
    description: "Records the approved booking",
    effect: "read-only",
    input: { booking: BookingDto, approval: Approval },
    output: ReceiptDto,
  })
  class RecordAction {
    execute(_input: Record<string, unknown>): Promise<ReceiptDto> {
      return Promise.resolve({ status: "recorded" });
    }
  }

  @WorkflowFinish({ name: "offer-workflow-finish", description: "Booked", output: ReceiptDto })
  class OfferFinish {}

  const flow = [
    onStart(OfferStart)
      .toAgent(DrafterAgent)
      .toAction(BookAction)
      .toExternalTask(ApproveTask)
      .toAction(RecordAction)
      .toFinish(OfferFinish),
  ];
  if (options.extraRoute === true) {
    @WorkflowStart({
      name: "express-workflow-start",
      description: "An express request",
      input: RequestDto,
    })
    class ExpressStart {}
    @Agent({
      name: "express-agent",
      description: "Books at once",
      prompt: inline("Book at once."),
      model: "test/express",
      input: { request: RequestDto },
      output: ReceiptDto,
    })
    class ExpressAgent {}
    flow.push(onStart(ExpressStart).toAgent(ExpressAgent).toFinish(OfferFinish));
  }

  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: "offer-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow,
  })
  class OfferWorkflow {}

  @Application({
    name: "offer-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [OfferWorkflow],
    budgets: TEST_BUDGETS,
    ...(options.storage === undefined ? {} : { storage: options.storage }),
    providers: options.durable === true ? [InboxChannel, ...DURABLE] : [InboxChannel],
  })
  class OfferApplication {}
  return { app: OfferApplication, Start: OfferStart, Draft };
}

/** The resume snapshot of a build, as `describe --json` carries it. */
export async function snapshotOf(options: OfferOptions = {}): Promise<{
  readonly snapshot: ResumeSnapshot;
  readonly snapshotHash: string;
}> {
  const data = await describeApplicationData(offerBuild(options));
  return {
    snapshot: resumeSnapshotOf(data.application.name, data.workflows),
    snapshotHash: data.snapshotHash,
  };
}
