import type { ToolDefinition } from "../../../langchain-adapter/models.js";
import { AIMessage, HumanMessage, SystemMessage } from "../../../langchain-adapter/messages.js";
import type { ChatDefaults, ResolvedModelSettings, RouterModel } from "../../../config/types.js";
import type { UsageRecord } from "../../../finops/usage.js";
import { DecisionError } from "../../../core/error-families/decision-errors.js";
import { Decision, type DecisionQuestions } from "../../../llm/decisions.js";
import type { ChatModelUser, ModelGateway } from "../../../llm/gateway.js";
import { resolveSettings } from "../../../llm/registry.js";
import {
  LAUNCH_ANSWER_DESCRIPTION,
  LAUNCH_ANSWER_TOOL,
  LAUNCH_ROUTER_SYSTEM,
} from "../../../prompts/router-launch.js";
import { routerCaller, type RouteOutcome } from "../../../routers/index.js";
import { contentWithPieces, type FilePiece } from "../../../files/file-pieces.js";
import { decisionStateWith } from "../../../files/decision-parts.js";
import { withSortedKeys } from "../json.js";
import { decisionSpendOf } from "../../../finops/failed-decision.js";
import { originalErrorOf } from "../../../models/transport/failed-call.js";
import { answeredUsageOf, chargedCall, reportToFrame } from "../../../finops/charged-call.js";

/**
 * How a model router decides the routes of a `chooseMany([…])` launch (#273 S23): one model
 * call, one independent yes/no question per route — its text the route's prompt — keyed by the
 * target's `name` in the order of `@Router({ routes })`. A decision model answers one `decide` with
 * a `Decision.boolean` per route; a chat model one answer tool with a boolean field per route (its keys
 * sorted, like every tool schema). A route is launched when its answer is yes: P(yes) > 0.5 — no
 * threshold setting. Every probability is kept for the trace. The same yes/no machinery answers a
 * model arbiter (#279), under its own caller and texts (`DecisionVoice`).
 */

/** Who asks a yes/no decision: its cost caller (the script key in tests), chat user and texts. */
export interface DecisionVoice {
  /** `router:<name>`, `arbiter:<name>`. */
  readonly caller: string;
  readonly user: ChatModelUser;
  /** The system message of a chat model (the asker's own prompt follows). */
  readonly system: string;
  /** The one answer tool of a chat model: a boolean per question. */
  readonly tool: { readonly name: string; readonly description: string };
}

/** One route as a question. */
export interface LaunchQuestion {
  /** The target's `name`: the question's key. */
  readonly target: string;
  /** The route's prompt: when to launch it. */
  readonly prompt: string;
}

/** What the router decides on: its input message, its own prompt and its questions. */
export interface LaunchDecisionRequest {
  readonly input: string;
  /** What follows the input: a file's heading and text, an image or a PDF part (#899 §8). */
  readonly pieces?: readonly FilePiece[];
  readonly instructions: string;
  readonly questions: readonly LaunchQuestion[];
}

/** The answer: the targets to launch (in the questions' order) and P(yes) of each. */
export interface LaunchDecided {
  readonly kind: "decided";
  readonly launched: readonly string[];
  readonly probabilities: Readonly<Record<string, number>>;
  readonly usage?: UsageRecord;
}

/** The decision, or why there is none (the call failed, or its answer is not readable). */
export type LaunchDecisionOutcome = LaunchDecided | Extract<RouteOutcome, { kind: "failed" }>;

/** A router's launch decisions on its model. */
export interface LaunchDecider {
  readonly decide: (request: LaunchDecisionRequest) => Promise<LaunchDecisionOutcome>;
}

/** What a launch decider is made of. */
export interface LaunchDeciderDeps {
  readonly gateway: ModelGateway;
  readonly chatDefaults: ChatDefaults;
}

const YES = 0.5;

function decidedOf(
  request: LaunchDecisionRequest,
  probabilities: Readonly<Record<string, number>>,
  usage: UsageRecord | undefined,
): LaunchDecided {
  const launched = request.questions
    .map((question) => question.target)
    .filter((target) => (probabilities[target] ?? 0) > YES);
  return { kind: "decided", launched, probabilities, ...(usage === undefined ? {} : { usage }) };
}

const failedOf = (error: unknown, usage?: UsageRecord): LaunchDecisionOutcome => {
  const reason = error instanceof Error ? error.message : String(error);
  const answered = error instanceof DecisionError.InvalidResponse;
  return {
    kind: "failed",
    reason,
    ...(usage === undefined ? {} : { usage }),
    ...(answered ? {} : { cause: error }),
  };
};

async function decideOnDecisionModel(
  voice: DecisionVoice,
  model: string,
  modelProvider: string | undefined,
  gateway: ModelGateway,
  request: LaunchDecisionRequest,
): Promise<LaunchDecisionOutcome> {
  if (gateway.decide === undefined)
    return failedOf(
      new TypeError(`${voice.caller}: the model gateway has no decisions (${model})`),
    );
  const questions: DecisionQuestions = Object.fromEntries(
    request.questions.map((question) => [question.target, Decision.boolean(question.prompt)]),
  );
  try {
    const text = `${request.instructions}\n\n${request.input}`;
    const state = decisionStateWith(text, request.pieces ?? []);
    const { caller } = voice;
    const outcome = await gateway.decide({
      caller,
      model,
      // the provider its cascade resolved: without it the call has none to go to (#1313)
      ...(modelProvider === undefined ? {} : { modelProvider }),
      request: { state, questions },
    });
    const probabilities = Object.fromEntries(
      Object.entries(outcome.answers).map(([id, answer]) => [
        id,
        answer.type === "boolean" ? answer.probability : 0,
      ]),
    );
    return decidedOf(request, probabilities, outcome.usage);
  } catch (error) {
    // an answer the provider billed and the questions do not fit is spent all the same (#1399)
    return failedOf(originalErrorOf(error), decisionSpendOf(error));
  }
}

function answerToolOf(request: LaunchDecisionRequest, voice: DecisionVoice): ToolDefinition {
  const properties = Object.fromEntries(
    request.questions.map((question) => [
      question.target,
      { type: "boolean", description: question.prompt },
    ]),
  );
  const required = request.questions.map((question) => question.target).sort();
  return {
    type: "function",
    function: {
      name: voice.tool.name,
      description: voice.tool.description,
      parameters: withSortedKeys({ type: "object", properties, required }),
    },
  };
}

/** The booleans of the answer tool's call; a missing or non-boolean answer is not readable. */
function answersOf(
  reply: AIMessage,
  request: LaunchDecisionRequest,
  tool: string,
): Record<string, number> {
  const call = reply.tool_calls?.find((candidate) => candidate.name === tool);
  if (call === undefined)
    throw new DecisionError.InvalidResponse({ message: `no ${tool} call in the reply` });
  const args: Readonly<Record<string, unknown>> = call.args;
  return Object.fromEntries(
    request.questions.map(({ target }) => {
      const answer = args[target];
      if (typeof answer !== "boolean")
        throw new DecisionError.InvalidResponse({
          message: `${tool}: "${target}" is not true or false`,
        });
      return [target, answer ? 1 : 0];
    }),
  );
}

async function decideOnChatModel(
  voice: DecisionVoice,
  settings: ResolvedModelSettings,
  gateway: ModelGateway,
  request: LaunchDecisionRequest,
): Promise<LaunchDecisionOutcome> {
  const { caller } = voice;
  const chat = gateway.chatModel({ user: voice.user, settings });
  if (chat.bindTools === undefined)
    return failedOf(new TypeError(`${caller}: ${settings.model} cannot call tools`));
  let usage: UsageRecord | undefined;
  try {
    const messages = [
      new SystemMessage(`${voice.system}\n\n${request.instructions}`),
      new HumanMessage({ content: contentWithPieces(request.input, request.pieces ?? []) }),
    ];
    const spec = { caller, settings, sent: messages, sink: reportToFrame };
    const bound = chat.bindTools([answerToolOf(request, voice)]);
    const reply = await chargedCall(spec, (callbacks) => bound.invoke(messages, { callbacks }));
    const message = reply instanceof AIMessage ? reply : new AIMessage({ content: reply.content });
    usage = answeredUsageOf(spec, message);
    return decidedOf(request, answersOf(message, request, voice.tool.name), usage);
  } catch (error) {
    return failedOf(error, usage);
  }
}

/** Yes/no decisions on a model for `voice`: one decide on a decision model, one tool on a chat model. */
export function createYesNoDecider(
  voice: DecisionVoice,
  model: RouterModel,
  deps: LaunchDeciderDeps,
): LaunchDecider {
  return {
    decide: (request) =>
      model.kind === "jev"
        ? decideOnDecisionModel(voice, model.model, model.modelProvider, deps.gateway, request)
        : decideOnChatModel(
            voice,
            resolveSettings(model, deps.chatDefaults),
            deps.gateway,
            request,
          ),
  };
}

/** The launch decider of a router on its model: a decision model, or a chat model. */
export function createLaunchDecider(
  name: string,
  model: RouterModel,
  deps: LaunchDeciderDeps,
): LaunchDecider {
  const voice: DecisionVoice = {
    caller: routerCaller(name),
    user: { kind: "router", router: name },
    system: LAUNCH_ROUTER_SYSTEM,
    tool: { name: LAUNCH_ANSWER_TOOL, description: LAUNCH_ANSWER_DESCRIPTION },
  };
  return createYesNoDecider(voice, model, deps);
}
