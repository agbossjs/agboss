import { Bool, Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Agent,
  Arbiter,
  Channel,
  ExternalTask,
  ExecutionContext,
  FileRedactor,
  FileTranscriber,
  Injectable,
  listOf,
  oneOf,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
  type RedactionResult,
  type Tracked,
} from "../../src/index.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import type { ChannelAsk } from "../../src/channels/channel-handler.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { Application } from "../../src/application/application.js";
import { DecidedBy, Router } from "../../src/flow/decorators/router.js";
import { applicationOf } from "../../src/application/assemble.js";
import { describeApplicationData } from "../../src/describe/index.js";
import {
  resumeContractOf,
  resumeSnapshotOf,
  type WorkflowFacts,
} from "../../src/resume/resume-contracts.js";
import type { ResumeSnapshot, WorkflowResumeContract } from "../../src/resume/resume-snapshot.js";
import {
  TestDecisionsModelProvider,
  TestModelProvider,
} from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toAction, toAgent, toFinish, toWorkflow } from "../flow/fixtures/paths.js";
import { ContactPiiPolicy } from "../pii/pii.fixture.js";

/**
 * A build that uses every part of a workflow the resume contract reads (#1465): a model router with two routes, an
 * agent with two tools and a PII policy, an action with an undo and a committer, a child workflow with a side path on
 * its error, a parallel launch with a quorum and a model arbiter, a recursive limit, the application's own file
 * redactor and transcriber. A test reads the contract of it as `describe --json` carries it.
 */

export class DeclinedError extends Error {
  override name = "DeclinedError";
}

class QuestionDto {
  @Text({ prompt: "the question" })
  question!: string;
}

class AnswerDto {
  @Text({ prompt: "the answer" })
  answer!: string;
}

class BookingDto {
  @Text({ prompt: "the booking id" })
  bookingId!: string;
}

class ReceiptDto {
  @Bool({ prompt: "booked" })
  isBooked!: boolean;
}

class LookupDto {
  @Text({ prompt: "what to look up" })
  term!: string;
}

@Tool({
  name: "rich-lookup-tool",
  description: "Looks a term up",
  effect: "read-only",
  input: LookupDto,
  output: LookupDto,
})
class LookupTool {
  execute(input: LookupDto): Promise<LookupDto> {
    return Promise.resolve(input);
  }
}

@Tool({
  name: "rich-hold-tool",
  description: "Holds a term",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: LookupDto,
  output: LookupDto,
  deps: [ExecutionContext],
})
class HoldTool {
  execute(input: LookupDto): Promise<LookupDto> {
    return Promise.resolve(input);
  }
}

@Agent({
  name: "rich-researcher-agent",
  description: "Researches with tools",
  prompt: inline("Research the question."),
  model: "test/researcher",
  input: { question: QuestionDto },
  output: AnswerDto,
  tools: [LookupTool, HoldTool],
  piiPolicies: [ContactPiiPolicy],
  executionLimits: { maxVisits: 2 },
})
class ResearcherAgent {}

@Agent({
  name: "rich-voter-agent",
  description: "Gives one vote",
  prompt: inline("Vote."),
  model: "test/voter",
  input: { question: QuestionDto },
  output: AnswerDto,
})
class VoterAgent {}

@Arbiter({
  name: "rich-vote-arbiter",
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Count an answer that names a choice."),
  criteria: [{ target: VoterAgent, prompt: "Names a choice" }],
})
class VoteArbiter {}

@Action({
  timeout: hours(1),
  name: "rich-cancel-action",
  description: "Cancels the booking",
  effect: "idempotent",
  input: { booking: BookingDto, answer: AnswerDto },
})
class CancelAction {
  execute(_input: Record<string, unknown>): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: hours(1),
  name: "rich-record-action",
  description: "Records the booking",
  effect: "read-only",
  input: { booking: BookingDto },
  output: ReceiptDto,
})
class RecordAction {
  execute(_input: Record<string, unknown>): Promise<ReceiptDto> {
    return Promise.resolve({ isBooked: true });
  }
}

@Action({
  timeout: hours(1),
  name: "rich-book-action",
  description: "Books the answer",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { answer: AnswerDto },
  output: BookingDto,
  compensateWith: CancelAction,
  committedBy: RecordAction,
})
class BookAction {
  execute(_input: { readonly answer: Tracked<AnswerDto> }): Promise<BookingDto> {
    return Promise.resolve({ bookingId: "b-1" });
  }
}

@Action({
  timeout: hours(1),
  name: "rich-count-action",
  description: "Counts the votes",
  effect: "read-only",
  input: { votes: listOf(AnswerDto) },
  output: WorkflowFinishTextDto,
})
class CountAction {
  execute(_input: Record<string, unknown>): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "counted" });
  }
}

@Action({
  timeout: hours(1),
  name: "rich-release-action",
  description: "Releases the hold",
  effect: "idempotent",
  input: { answer: AnswerDto },
})
class ReleaseAction {
  execute(_input: Record<string, unknown>): Promise<void> {
    return Promise.resolve();
  }
}

/** An action with an undo and no committer. */
@Action({
  timeout: hours(1),
  name: "rich-hold-action",
  description: "Holds the answer",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { answer: AnswerDto },
  output: ReceiptDto,
  compensateWith: ReleaseAction,
})
class HoldAction {
  execute(_input: { readonly answer: Tracked<AnswerDto> }): Promise<ReceiptDto> {
    return Promise.resolve({ isBooked: true });
  }
}

class ZetaDto {
  @Text({ prompt: "zeta" })
  zeta!: string;
}

class AlphaDto {
  @Text({ prompt: "alpha" })
  alpha!: string;
}

@Agent({
  name: "rich-split-agent",
  description: "Answers one of two",
  prompt: inline("Pick."),
  model: "test/split",
  output: oneOf(ZetaDto, AlphaDto),
})
class SplitAgent {}

@WorkflowStart({
  name: "rich-split-workflow-start",
  description: "A pick",
  input: WorkflowStartTextDto,
})
class SplitStart {}

@WorkflowFinish({ name: "rich-zeta-workflow-finish", description: "Zeta", output: ZetaDto })
class ZetaFinish {}

@WorkflowFinish({ name: "rich-alpha-workflow-finish", description: "Alpha", output: AlphaDto })
class AlphaFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "rich-split-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SplitStart)
      .toAgent(SplitAgent)
      .toOneOf([toFinish(ZetaFinish), toFinish(AlphaFinish)]),
  ],
})
class SplitWorkflow {}

@ExternalTask({
  name: "rich-review-external-task",
  description: "A person answers",
  input: AnswerDto,
  output: AlphaDto,
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
class ReviewTask {}

@Channel({
  name: "rich-inbox-channel",
  description: "The inbox",
  target: ReviewTask,
  ttl: days(1),
})
class InboxChannel {
  send(_ask: ChannelAsk<ReviewTask>): Promise<ChannelOutcome<ReviewTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@WorkflowStart({ name: "rich-review-workflow-start", description: "A review", input: AnswerDto })
class ReviewStart {}

@WorkflowStart({ name: "rich-hold-workflow-start", description: "A hold", input: AnswerDto })
class HoldStart {}

@WorkflowStart({
  name: "rich-spread-workflow-start",
  description: "A pick",
  input: WorkflowStartTextDto,
})
class SpreadStart {}

@WorkflowStart({ name: "rich-ask-workflow-start", description: "A question", input: QuestionDto })
class AskStart {}

@WorkflowStart({
  name: "rich-call-workflow-start",
  description: "A call",
  input: WorkflowStartTextDto,
})
class CallStart {}

@WorkflowStart({ name: "rich-vote-workflow-start", description: "A vote", input: QuestionDto })
class VoteStart {}

@WorkflowFinish({ name: "rich-receipt-workflow-finish", description: "Booked", output: ReceiptDto })
class ReceiptFinish {}

@WorkflowFinish({
  name: "rich-refused-workflow-finish",
  description: "Not booked",
  output: QuestionDto,
})
class RefusedFinish {}

@WorkflowFinish({
  name: "rich-text-workflow-finish",
  description: "Said",
  output: WorkflowFinishTextDto,
})
class TextFinish {}

@WorkflowFinish({
  name: "rich-declined-workflow-finish",
  description: "Declined",
  output: WorkflowStartTextDto,
})
class DeclinedFinish {}

@Router({
  name: "rich-gate-router",
  description: "Books the answer, or refuses",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Research and book, or refuse."),
  input: { question: QuestionDto },
  maxVisits: 1,
  routes: [
    { target: ResearcherAgent, prompt: "Research it" },
    { target: RefusedFinish, prompt: "Refuse" },
  ],
})
class GateRouter {}

@Agent({
  name: "rich-clerk-agent",
  description: "Writes down what it is asked",
  prompt: inline("Write it down."),
  model: "test/clerk",
})
class ClerkAgent {}

@WorkflowStart({
  name: "rich-child-workflow-start",
  description: "The call",
  input: WorkflowStartTextDto,
})
class ChildStart {}

@WorkflowFinish({
  name: "rich-child-workflow-finish",
  description: "Written",
  output: WorkflowFinishTextDto,
})
class ChildFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "rich-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ChildStart).toAgent(ClerkAgent).toFinish(ChildFinish)],
})
class ChildWorkflow {}

@Injectable()
class OwnRedactor extends FileRedactor {
  supports(mediaType: string): boolean {
    return mediaType === "image/png";
  }

  redact(): Promise<RedactionResult> {
    return Promise.reject(new Error("not asked"));
  }
}

@Injectable()
class OwnTranscriber extends FileTranscriber {
  transcribe(): Promise<{ text: string }> {
    return Promise.resolve({ text: "" });
  }
}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "rich-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  executionLimits: { maxDepth: 3 },
  flow: [
    onStart(AskStart)
      .toRouter(GateRouter)
      .onRoute(
        toAgent(ResearcherAgent)
          .toAction(BookAction)
          .toAction(RecordAction)
          .toFinish(ReceiptFinish),
      )
      .onRoute(toFinish(RefusedFinish)),
    onStart(CallStart)
      .toWorkflow(ChildWorkflow)
      .onError(DeclinedError, toFinish(DeclinedFinish))
      .toFinish(TextFinish),
    onStart(ReviewStart).toExternalTask(ReviewTask).toFinish(AlphaFinish),
    onStart(HoldStart).toAction(HoldAction).toFinish(ReceiptFinish),
    onStart(SpreadStart)
      .toWorkflow(SplitWorkflow)
      .toOneOf([toFinish(ZetaFinish), toFinish(AlphaFinish)]),
    onStart(VoteStart)
      .inParallel([toAgent(VoterAgent), toAgent(VoterAgent)])
      .arbitratedBy(VoteArbiter)
      .joinQuorum({ min: 2 })
      .toAction(CountAction)
      .toFinish(TextFinish),
  ],
})
class RichWorkflow {}

@Application({
  name: "rich-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [RichWorkflow],
  providers: [OwnRedactor, OwnTranscriber, InboxChannel],
  budgets: TEST_BUDGETS,
})
class RichApplication {}

/** The resume snapshot of the rich build, as `describe --json` carries it. */
export async function richSnapshot(): Promise<ResumeSnapshot> {
  const data = await describeApplicationData(RichApplication);
  return resumeSnapshotOf(data.application.name, data.workflows);
}

/** The rich workflow as the contract reads it: its assembly, the application's, and the `describe` facts to read it by. */
export async function richParts(): Promise<{
  readonly facts: WorkflowFacts;
  readonly contractOf: (read: WorkflowFacts) => WorkflowResumeContract;
}> {
  const assembled = await applicationOf(RichApplication);
  const bundle = assembled.workflows.find((one) => one.config.name === "rich-workflow");
  const data = await describeApplicationData(RichApplication);
  const described = data.workflows.find((one) => one.name === "rich-workflow");
  if (bundle === undefined || described === undefined) throw new Error("no rich-workflow");
  const { resumeContracts: _contract, ...facts } = described;
  return {
    facts,
    contractOf: (read: WorkflowFacts) => resumeContractOf(bundle, read, assembled),
  };
}
