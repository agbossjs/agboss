import { hours, minutes, days, Ttl, seconds } from "../../src/units/index.js";
// #811 — the conformance application the official A2A TCK (a2aproject/a2a-tck) runs against: a task
// skill, the expose's `defaultSkill` (the TCK names none), whose paths end at a text finish, at a DTO
// finish (a `data` artifact) or at a pause its caller answers (INPUT_REQUIRED); and (#860) a skill
// that answers with a direct `Message` (`A2AReply.Message`, `tck-message-response-*`), which
// `tck-serve.ts` names in the message's metadata. Which path a message takes is the
// TCK's scenario — its in-band signal is the messageId's prefix (`tck-complete-task-<session>`),
// which no workflow sees: `tck-serve.ts` puts it in a header and the caller resolver passes it to
// the execution as a declared context field. Everything past that is AGBoss as an application
// serves it.
import { A2AEndpoint, A2AReply } from "../../src/a2a/a2a-endpoint.decorator.js";
import { WorkflowFinishFileDto } from "../../src/dto/standard/file.js";
import { FilePolicy } from "../../src/files/file-policy.js";
import { Files } from "../../src/a2a/files/files.service.js";
import { Application } from "../../src/application/application.js";
import { Channel } from "../../src/components/decorators.js";
import { type ChannelAsk } from "../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import {
  ChannelInterpretation,
  ChannelInterpreter,
} from "../../src/channels/channel-interpreter.js";
import { AGBossError } from "../../src/core/errors.js";
import { Integer, Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionContext } from "../../src/flow/context/execution-context.js";
import { Action } from "../../src/flow/decorators/action.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import { oneOf } from "../../src/flow/dto-wrappers.js";
import { type Tracked, ExternalTask } from "../../src/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toFinish, toExternalTask } from "../helpers/flow.js";
import { HttpAuthResult, type HttpAuthRequest, HttpAuthenticator } from "../../src/index.js";
import { PauseRespondent } from "../../src/pause/respondent.js";

/** The header the TCK adapter (`tck-serve.ts`) names a message's scenario in. */
export const TCK_SCENARIO_HEADER = "x-agboss-tck-scenario";

/** The one owner of every TCK call: the TCK authenticates nothing. */
export const TCK_OWNER = "tck";

/** What the execution runs for: the TCK scenario its message names. */
export class TckExecutionContext extends ExecutionContext {
  @Text({ optional: true })
  scenario?: string;
}

/** A data answer (`tck-artifact-data`): `{ "key": "value", "count": 42 }`. */
export class TckDataDto {
  @Text()
  key!: string;

  @Integer()
  count!: number;
}

/** What the paused path asks its caller. */
export class TckAskDto {
  @Text({ prompt: "what the task needs from its caller" })
  ask!: string;
}

/** The caller's reply to it. */
export class TckReplyDto {
  @Text({ prompt: "the caller's reply" })
  reply!: string;
}

/** A scenario that rejects its task (`tck-reject-task`): a coded failure. */
export class TckRejectedError extends AGBossError {
  static override readonly code: string = "tck.rejected";
}

/** The text a scenario answers with: the TCK scenarios' own texts (`scenarios/*.feature`). */
const TEXTS: Readonly<Record<string, string>> = {
  "complete-task": "Hello from TCK",
  "artifact-text": "Generated text content",
  "stream-001": "Stream hello from TCK",
  "stream-002": "Stream hello from TCK",
  "stream-003": "Stream task lifecycle",
  "stream-ordering-001": "Ordered output",
  "stream-artifact-text": "Streamed text content",
  "stream-artifact-chunked": "chunk-1 chunk-2",
};

/** The file the file scenarios answer with (`tck-artifact-file`, `-url`, #859). */
const TCK_FILE = { filename: "output.txt", mediaType: "text/plain" } as const;

/** What a scenario answers with. */
type TckAnswer = WorkflowFinishTextDto | TckDataDto | TckAskDto | WorkflowFinishFileDto;

/** A scenario's answer: a text, a data value, a file, or a question for its caller. */
@Action({
  timeout: seconds(30),
  name: "tck-scenario-action",
  description: "Answers as the TCK scenario of the message says",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: oneOf(WorkflowFinishTextDto, TckDataDto, TckAskDto, WorkflowFinishFileDto),
  deps: [TckExecutionContext, Files],
})
export class TckScenarioAction {
  constructor(
    private readonly tckExecutionContext: TckExecutionContext,
    private readonly a2aFiles: Files,
  ) {}

  async execute(_input: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<TckAnswer> {
    const scenario = this.tckExecutionContext.scenario ?? "complete-task";
    if (scenario === "artifact-file") {
      const bytes = new TextEncoder().encode("Generated file content");
      const file = await this.a2aFiles.save({ ...TCK_FILE, bytes });
      return { file };
    }
    if (scenario === "artifact-file-url") {
      const file = this.a2aFiles.fromUrl("https://example.com/output.txt", TCK_FILE);
      return { file };
    }
    return this.#answerOf(scenario);
  }

  #answerOf(scenario: string): Promise<TckAnswer> {
    if (scenario === "reject-task") return Promise.reject(new TckRejectedError("rejected"));
    if (scenario === "artifact-data") return Promise.resolve({ key: "value", count: 42 });
    if (scenario === "input-required") return Promise.resolve({ ask: "the TCK's next message" });
    const text = TEXTS[scenario] ?? "Hello from TCK";
    return Promise.resolve({ text });
  }
}

/** Any reply answers the question: its text. */
@ChannelInterpreter({
  name: "tck-reply-interpreter",
  description: "Takes the caller's reply as it is",
})
export class TckReplyInterpreter {
  interpret(input: { readonly reply: string }): ChannelInterpretation<TckReplyDto> {
    return ChannelInterpretation.understood({ reply: input.reply });
  }
}

@ExternalTask({
  name: "tck-input-external-task",
  description: "Asks the task's caller for its next message",
  input: TckAskDto,
  output: TckReplyDto,
  respondent: PauseRespondent.Owner,
  timeout: days(365),
  channelInterpreter: TckReplyInterpreter,
})
export class TckInputExternalTask {}

/** The caller answers over A2A: the question waits for its follow-up message. */
@Channel({
  name: "tck-caller-channel",
  description: "The task's caller",
  target: TckInputExternalTask,
  ttl: days(1),
})
export class TckCallerChannel {
  send(_ask: ChannelAsk<TckInputExternalTask>): Promise<ChannelOutcome<TckInputExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

/** The answered question completes the task. */
@Action({
  timeout: seconds(30),
  name: "tck-answered-action",
  description: "Completes the task once its caller answered",
  effect: "read-only",
  input: { reply: TckReplyDto },
  output: WorkflowFinishTextDto,
})
export class TckAnsweredAction {
  execute(_input: { readonly reply: Tracked<TckReplyDto> }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "Hello from TCK" });
  }
}

@WorkflowStart({
  name: "tck-workflow-start",
  description: "A message of the A2A TCK",
  input: WorkflowStartTextDto,
})
export class TckWorkflowStart {}

@WorkflowFinish({
  name: "tck-text-workflow-finish",
  description: "A text answer",
  output: WorkflowFinishTextDto,
})
export class TckTextFinish {}

@WorkflowFinish({
  name: "tck-file-workflow-finish",
  description: "A file answer",
  output: WorkflowFinishFileDto,
})
export class TckFileFinish {}

@WorkflowFinish({
  name: "tck-data-workflow-finish",
  description: "A data answer",
  output: TckDataDto,
})
export class TckDataFinish {}

@FilePolicy({ ttl: hours(24), name: "tck-file-policy" })
export class TckFilePolicy {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "tck-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  filePolicy: TckFilePolicy,
  flow: [
    onStart(TckWorkflowStart)
      .toAction(TckScenarioAction)
      .toOneOf([
        toFinish(TckTextFinish),
        toFinish(TckFileFinish),
        toFinish(TckDataFinish),
        toExternalTask(TckInputExternalTask).toAction(TckAnsweredAction).toFinish(TckTextFinish),
      ]),
  ],
})
export class TckWorkflow {}

/** Every caller is the TCK; its scenario is the adapter's header. */
@HttpAuthenticator()
export class TckAuthenticator {
  authenticate(request: HttpAuthRequest): HttpAuthResult {
    const scenario = request.http.headers[TCK_SCENARIO_HEADER];
    const caller: Record<string, unknown> =
      typeof scenario === "string"
        ? { ownerId: TCK_OWNER, execution: { scenario } }
        : { ownerId: TCK_OWNER };
    // the generated types (check:types) cover the flow fixtures, not this application: its
    // declared context field is checked when the execution starts, like every caller's values
    return HttpAuthResult.authenticated(caller);
  }
}

/** The direct reply of `tck-message-response` (DM-MSG-001): its text, no task. */
@Action({
  timeout: seconds(30),
  name: "tck-message-action",
  description: "Answers with the TCK's direct message",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class TckMessageAction {
  execute(_input: {
    readonly message: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "Direct message response" });
  }
}

@WorkflowStart({
  name: "tck-message-workflow-start",
  description: "A message of the A2A TCK answered with a direct message",
  input: WorkflowStartTextDto,
})
export class TckMessageWorkflowStart {}

@WorkflowFinish({
  name: "tck-message-workflow-finish",
  description: "The direct message",
  output: WorkflowFinishTextDto,
})
export class TckMessageFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "tck-message-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  filePolicy: TckFilePolicy,
  flow: [onStart(TckMessageWorkflowStart).toAction(TckMessageAction).toFinish(TckMessageFinish)],
})
export class TckMessageWorkflow {}

@A2AEndpoint({
  name: "tck-a2a-expose",
  version: "1.0.0",
  description: "The AGBoss conformance agent of the A2A TCK",
  defaultSkill: TckWorkflowStart,
  ttl: { tasks: hours(24), messages: minutes(15) },
  skills: [TckWorkflowStart, { start: TckMessageWorkflowStart, reply: A2AReply.Message }],
})
export class TckA2AExpose {}

@Application({
  name: "tck-application",
  version: "1.0.0",
  executionContext: TckExecutionContext,
  workflows: [TckWorkflow, TckMessageWorkflow],
  providers: [TckCallerChannel, TckAuthenticator],
  endpoints: [TckA2AExpose],
  budgets: TEST_BUDGETS,
})
export class TckApplication {}
