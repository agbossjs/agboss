import { ConfigError } from "../../core/error-families/config-errors.js";
import { HumanMessage, type BaseMessage } from "../../langchain-adapter/messages.js";
import { chatMessagesOf, type ModelMessage } from "../../models/messages.js";
import { sentMediaTypesIn } from "../../pii/decision-media-guard.js";
import { sentAndRecorded } from "../../llm/media-audit.js";
import type { MediaSentRecord } from "../../flow/runtime/step-records.js";
import { decisionStateWith, mediaPayloadsOf } from "../../files/decision-parts.js";
import { contentWithPieces, type FilePiece } from "../../files/file-pieces.js";
import type { JudgeModelCalls } from "../../components/judge-call.js";
import type { UsageRecord } from "../../finops/usage.js";
import { ModelKind } from "../../llm/decision-errors.js";
import {
  featuresKept,
  questionsOf,
  withFeatureAnswers,
  type AnswersOfRequest,
  type AskedDecision,
} from "../../llm/features/feature-request.js";
import type { JudgeBinding } from "../../llm/registry.js";
import type { AgentJudge } from "./deps.js";
import type { ModelReadingMask } from "../../pii/model-boundary.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { decisionSpendOf } from "../../finops/failed-decision.js";
import { originalErrorOf } from "../../models/transport/failed-call.js";
import { answeredUsageOf, chargedCall } from "../../finops/charged-call.js";

/** A judge's reading (#708), loaded on its first use: only an agent with PII policies needs it. */
async function judgeReadingOf(mask: ModelReadingMask) {
  const { JudgeReading } = await lazyLoad(import("./judge-reading.js"));
  return new JudgeReading(mask);
}

/** What runs right before each model call of a judge: the budgets' check (#1290), throwing when spent. */
export type BeforeCall = () => void | Promise<void>;

const NO_CHECK: BeforeCall = () => undefined;

/** The cost caller of a judge's model calls (category `review`). */
const judgeCaller = (judge: string): string => `judge:${judge}`;

/** What a judge asks its chat model with the files the agent's model read after it (#899 §8). */
function withPiecesIn(
  input: string | readonly BaseMessage[],
  pieces: readonly FilePiece[],
): string | readonly BaseMessage[] {
  if (pieces.length === 0) return input;
  const files = new HumanMessage({ content: contentWithPieces("", pieces) });
  return typeof input === "string"
    ? [new HumanMessage({ content: contentWithPieces(input, pieces) })]
    : [...input, files];
}

/** `ctx.model.invoke`: one chat call on a chat judge's model; a decision model cannot chat. */
function invokeOf(
  judge: string,
  binding: JudgeBinding,
  spent: UsageRecord[],
  mask: ModelReadingMask | undefined,
  pieces: readonly FilePiece[],
  beforeCall: BeforeCall,
): JudgeModelCalls["invoke"] {
  return async (given: string | readonly ModelMessage[]) => {
    const input = withPiecesIn(typeof given === "string" ? given : chatMessagesOf(given), pieces);
    if (binding.kind !== ModelKind.Chat) {
      throw new ConfigError.ModelKind({
        model: binding.model,
        modelKind: ModelKind.Decisions,
        call: "invoke",
      });
    }
    const { model, settings } = binding.chat;
    await beforeCall(); // a budget of the execution that is spent stops the judge before this call
    const reading = mask === undefined ? undefined : await judgeReadingOf(mask);
    // what it read before a text that cannot be searched is spent all the same
    const keep = () => spent.push(...(reading?.usage ?? []));
    const sent = reading === undefined ? input : await reading.input(input).finally(keep);
    const asked = typeof sent === "string" ? sent : [...sent];
    const spec = {
      caller: judgeCaller(judge),
      settings,
      sent: asked,
      sink: (records: readonly UsageRecord[]) => spent.push(...records),
    };
    const response = await chargedCall(spec, (callbacks) => model.invoke(asked, { callbacks }));
    spent.push(answeredUsageOf(spec, response));
    return reading === undefined ? response.text : reading.revealed(response.text);
  };
}

/** `ctx.model.decide`: one decision on a decision judge's model; a chat model cannot decide. */
function decideOf(
  judge: string,
  binding: JudgeBinding,
  spent: UsageRecord[],
  mask: ModelReadingMask | undefined,
  pieces: readonly FilePiece[],
  beforeCall: BeforeCall,
  sentMedia: MediaSentRecord[],
): JudgeModelCalls["decide"] {
  return async <const R extends AskedDecision>(request: R): Promise<AnswersOfRequest<R>> => {
    if (binding.kind !== ModelKind.Decisions) {
      throw new ConfigError.ModelKind({
        model: binding.model,
        modelKind: ModelKind.Chat,
        call: "decide",
      });
    }
    await beforeCall(); // a budget of the execution that is spent stops the judge before this call
    const reading = mask === undefined ? undefined : await judgeReadingOf(mask);
    const resolved = questionsOf(request); // a feature set's questions (#1703), or the ad hoc ones
    const asked = {
      state: decisionStateWith(resolved.state, pieces),
      questions: resolved.questions,
    };
    const allowed = mediaPayloadsOf(pieces);
    const keep = () => spent.push(...(reading?.usage ?? []));
    const read =
      reading === undefined ? asked : await reading.request(asked, allowed).finally(keep);
    const sent = featuresKept(read, resolved);
    // each unmasked media part that goes to a model is on the record, at the send: type, provider, model, caller
    const mediaTypes =
      reading === undefined ? [] : sentMediaTypesIn(sent, mediaPayloadsOf(pieces, true));
    const outcome = await sentAndRecorded(
      mediaTypes,
      binding.model,
      judgeCaller(judge),
      sentMedia,
      () => binding.decide(sent),
    ).catch((error: unknown) => {
      const billed = decisionSpendOf(error);
      if (billed !== undefined) spent.push(billed); // an answer it billed and could not use (#1399)
      throw originalErrorOf(error);
    });
    const decided = withFeatureAnswers(outcome, sent);
    spent.push(decided.usage);
    // validated against these very questions (readDecision): each id answered with its own type
    return decided.answers as AnswersOfRequest<R>;
  };
}

/** The model of a code judge (#396): it has none, so every call is a mistake, named. */
function noModelOf(judge: string): JudgeModelCalls {
  const refuse = (member: string): never => {
    throw new ConfigError.Component({
      message: `[judge.model-on-code-judge] judge "${judge}" is decided by code and has no model — judgeModel.${member} is not available`,
    });
  };
  return {
    get model(): string {
      return refuse("model");
    },
    invoke: () => Promise.resolve().then(() => refuse("invoke")),
    decide: () => Promise.resolve().then(() => refuse("decide")),
  };
}

/**
 * A judge's model: each call through the gateway, its spend added to `spent`; none for a code
 * judge. In an agent's quality gate its calls read as the agent's model reads (`mask`, #708).
 */
export function meteredModel(
  judge: Pick<AgentJudge, "name" | "binding">,
  spent: UsageRecord[],
  mask?: ModelReadingMask,
  pieces: readonly FilePiece[] = [],
  beforeCall: BeforeCall = NO_CHECK,
  sentMedia: MediaSentRecord[] = [],
): JudgeModelCalls {
  const { binding } = judge;
  if (binding === undefined) return noModelOf(judge.name);
  return {
    model: binding.model,
    invoke: invokeOf(judge.name, binding, spent, mask, pieces, beforeCall),
    decide: decideOf(judge.name, binding, spent, mask, pieces, beforeCall, sentMedia),
  };
}
