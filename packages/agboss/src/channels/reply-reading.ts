/**
 * Reading a reply by its interpreter (#267 PR 3, #644): by code, by a decision model or by a chat
 * model, in the call's frame, the answer validated by the call — the reader of a tree's pauses
 * (`replyReaderOf`) and `testReplyInterpreter`'s one reading (`readReplyBy`).
 */
import { withSpan } from "../tracing/internal-spans.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { pauseKeyOf, replyAskOf } from "../infrastructure/pause-record.js";
import { runInFrame, type FrameSpec } from "../flow/context/frame.js";
import { resolveSettings } from "../llm/registry.js";
import { ModelKind } from "../models/model-kind.js";
import type { AssembledReplyInterpreter } from "./discovery.js";
import { crashed, readByCode, type Declined, type Interpreted } from "./reply-code.js";
import { readByDecision } from "./reply-decision.js";
import { missingInputsDtoOf } from "./missing-input-dto.js";
import { expectedReplyOf, type MissingInputField } from "./missing-input-format.js";
import { observedReading } from "./reply-events.js";
import {
  readByModel,
  replyInterpreterCaller,
  type ReplyCall,
  type ReplyInterpreterInput,
  type ReplyReader,
  type ReplyReaderParts,
  type ReplyReading,
} from "./reply-reader.js";

async function byModel(
  interpreter: AssembledReplyInterpreter,
  model: string,
  input: ReplyInterpreterInput,
  call: Pick<ReplyCall, "beforeModelCall" | "callbacks" | "pii">,
  parts: ReplyReaderParts,
): Promise<Interpreted> {
  await call.beforeModelCall();
  // the driver of the provider the cascade resolved says what the model is (#1313); no name does
  const { modelProvider, unpriced } = interpreter;
  const kind = parts.gateway.kindOf?.(modelProvider) ?? ModelKind.Chat;
  if (kind === ModelKind.Decisions) {
    const caller = replyInterpreterCaller(interpreter.name);
    const site = { gateway: parts.gateway, model, modelProvider, caller, pii: call.pii };
    return readByDecision(interpreter, input, site);
  }
  const settings = resolveSettings(
    {
      ...parts.chatModelSettings(model, modelProvider),
      model,
      ...(modelProvider === undefined ? {} : { modelProvider }),
      ...(unpriced === undefined ? {} : { unpriced }),
    },
    parts.chatDefaults,
  );
  const site = { gateway: parts.gateway, settings, callbacks: call.callbacks, pii: call.pii };
  return readByModel(interpreter, input, site);
}

/** One reply to read by one interpreter: the question it answers and where it is reported. */
export interface InterpreterCall extends Omit<ReplyCall, "pause"> {
  /** What the reply answers: the pause's question. */
  readonly ask: unknown;
  /** Who it answers, for the error's message: `pause <key>`. */
  readonly label: string;
}

/**
 * One interpreter reads one reply: in the call's frame, by code or by its model, the answer
 * validated by the call — the reader of a tree's pauses, and `testReplyInterpreter` (#644).
 */
export function readReplyBy(
  interpreter: AssembledReplyInterpreter,
  call: InterpreterCall,
  parts: ReplyReaderParts,
): Promise<ReplyReading> {
  const site = { observer: call.observer, frame: call.frame, interpreter };
  return observedReading(site, () => readOnce(interpreter, call, parts));
}

/** The frame of a reading: a model's has the call's report, code has none, so a paid call in it is refused. */
const frameOfReading = ({ frame, report }: InterpreterCall, isByModel: boolean): FrameSpec =>
  report === undefined || !isByModel
    ? frame
    : { ...frame, services: { ...frame.services, reportUsage: report } };

async function readOnce(
  interpreter: AssembledReplyInterpreter,
  call: InterpreterCall,
  parts: ReplyReaderParts,
): Promise<ReplyReading> {
  const input = { ask: call.ask, reply: call.reply };
  const { model } = interpreter;
  const interpreted = await runInFrame(frameOfReading(call, model !== undefined), () =>
    // a span of its own (#1611): the reply and the question masked by the workflow chain's policies
    withSpan(
      {
        name: `channel-interpreter:${interpreter.name}`,
        operation: "channel-interpreter",
        kind: "internal",
        safeAttributes: { "agboss.interpreter": interpreter.name },
        input,
      },
      () =>
        model === undefined
          ? readByCode(interpreter, input, parts.instanceOf(interpreter.interpreter))
          : byModel(interpreter, model, input, call, parts),
    ),
  );
  const unreadable = (declined: Declined): ReplyReading => {
    const { reason, cause } = declined;
    const why = `${call.label}: ${interpreter.name} could not read the reply — ${reason}`;
    const expected = call.missing === undefined ? undefined : expectedReplyOf(call.missing);
    const error = new PauseError.UninterpretableReply({
      message: expected === undefined ? why : `${why}; it waits for ${expected}`,
      reason,
      cause,
      ...(expected === undefined ? {} : { expected }),
    });
    return { kind: "unreadable", error, usage: interpreted.usage };
  };
  if (interpreted.kind === "declined") return unreadable(interpreted);
  try {
    return { kind: "read", decision: call.validate(interpreted.answer), usage: interpreted.usage };
  } catch (invalid) {
    return unreadable(crashed(invalid, interpreted.usage));
  }
}

/** An ask nobody can read this reply to: the person is told what it waits for. */
function unreadAsk(pause: string, missing: readonly MissingInputField[]): ReplyReading {
  const expected = expectedReplyOf(missing);
  const error = new PauseError.UninterpretableReply({
    message: `${pause}: the reply is not what the ask waits for — ${expected}`,
    reason: "the reply is not what the ask waits for",
    expected,
  });
  return { kind: "unreadable", error, usage: [] };
}

/** The interpreter as it reads this ask: a model's answer tool has the missing fields; `undefined`: it cannot. */
function readingAsk(
  interpreter: AssembledReplyInterpreter | undefined,
  missing: readonly MissingInputField[],
): AssembledReplyInterpreter | undefined {
  if (interpreter?.model === undefined) return interpreter;
  const answer = missingInputsDtoOf(missing);
  return answer === undefined ? undefined : { ...interpreter, answer };
}

/** The reader of a workflow's tree. */
export function replyReaderOf(parts: ReplyReaderParts): ReplyReader {
  return async (call) => {
    const { pause, ...rest } = call;
    // by its key: a message reaches logs and chats, and the id is the right to answer the pause
    const label = `pause ${pauseKeyOf(pause.tenantId, pause.pauseId)}`;
    const named = parts.interpreters.find(
      ({ target, workflow }) =>
        target === pause.target && (workflow === undefined || workflow === pause.workflow),
    );
    const interpreter = call.missing === undefined ? named : readingAsk(named, call.missing);
    if (interpreter === undefined && call.missing !== undefined)
      return unreadAsk(label, call.missing);
    if (interpreter === undefined) {
      throw new PauseError.ChannelInterpreterMissing({
        message: `${label}: pause target ${pause.target} has no channelInterpreter — answer it with a decision, or name one on its @ToolApproval or @ExternalTask`,
      });
    }
    return readReplyBy(interpreter, { ...rest, ask: replyAskOf(pause), label }, parts);
  };
}
