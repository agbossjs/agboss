import type { ToolDefinition } from "../langchain-adapter/models.js";
import { AIMessage } from "../langchain-adapter/messages.js";
import type { ResolvedModelSettings } from "../config/types.js";
import { answerToolName } from "../flow/analyse/rules/models.js";
import { ARBITER_ANSWER_TOOL } from "../prompts/arbiter.js";
import { GUARDRAIL_ANSWER_TOOL } from "../prompts/guardrail.js";
import { LAUNCH_ANSWER_TOOL } from "../prompts/router-launch.js";
import { FinishReason } from "../models/finish-reason.js";
import { TestFailure } from "./errors.js";
import { nodeNameOf } from "./failure-facts.js";
import { ModelCallFailedError } from "./script.js";
import type { ComponentScript } from "./component-script.js";
import type { ScriptBook } from "./script-book.js";
import type { ScriptedCall, TurnOf } from "./turns.js";

/** The yes/no answer tools a chat model answers like a decision model (`decideWith`). */
const YES_NO_TOOLS: ReadonlySet<string> = new Set([
  LAUNCH_ANSWER_TOOL,
  ARBITER_ANSWER_TOOL,
  GUARDRAIL_ANSWER_TOOL,
]);

/** Output tokens that cost `usd` at the model's output price (no price or a free model → none). */
const tokensFor = (usd: number, settings: ResolvedModelSettings): number =>
  settings.price === undefined || settings.price.outputPerMillion === 0
    ? 0
    : (usd * 1_000_000) / settings.price.outputPerMillion;

/** A model without a price reports its cost in the reply, as the provider would. */
const costMetadataOf = (usd: number, settings: ResolvedModelSettings) =>
  settings.price === undefined ? { usage: { cost: usd } } : {};

const usageOf = (outputTokens: number) => ({
  input_tokens: 0,
  output_tokens: outputTokens,
  total_tokens: outputTokens,
});

/** Why a scripted truncated call's arguments could not be read, as a provider says it. */
const TRUNCATED_ARGUMENTS = "the arguments are cut: Unexpected end of JSON input";

/** What a reply is built from: the script's book and the model's settings and bound tools. */
export interface ReplySite {
  readonly book: ScriptBook;
  readonly script: ComponentScript;
  readonly settings: ResolvedModelSettings;
  readonly tools: readonly ToolDefinition[];
}

/** A reply that calls one tool (an answer tool, an agent's tool, a yes/no tool), with its cost. */
function toolCallReply(
  site: ReplySite,
  name: string,
  args: Readonly<Record<string, unknown>>,
  cost = 0,
): AIMessage {
  return new AIMessage({
    content: "",
    usage_metadata: usageOf(tokensFor(cost, site.settings)),
    response_metadata: costMetadataOf(cost, site.settings),
    tool_calls: [{ id: site.book.nextToolCallId(), name, args: { ...args } }],
  });
}

/** One move with several tool calls (#508): each its own id, in the order scripted. */
function toolCallsReply(site: ReplySite, turn: TurnOf<"tool-calls">): AIMessage {
  for (const call of turn.calls) site.script.toolCalls.push(call.tool);
  return new AIMessage({
    content: "",
    usage_metadata: usageOf(tokensFor(0, site.settings)),
    response_metadata: costMetadataOf(0, site.settings),
    tool_calls: turn.calls.map((call) => ({
      id: site.book.nextToolCallId(),
      name: call.tool,
      args: { ...call.args },
    })),
  });
}

/** A scripted text answer, with its cost (and a cut-off answer's finish reason). */
function textReply(turn: TurnOf<"reply">, settings: ResolvedModelSettings): AIMessage {
  const cost = turn.details.cost ?? 0;
  return new AIMessage({
    content: turn.text,
    usage_metadata: usageOf(tokensFor(cost, settings)),
    response_metadata: {
      ...costMetadataOf(cost, settings),
      ...(turn.details.truncated === true ? { finish_reason: "length" } : {}),
    },
  });
}

/** A streamed text answer read whole: its chunks joined, as `textReply` of one reply. */
function streamedReply(turn: TurnOf<"stream">, settings: ResolvedModelSettings): AIMessage {
  return textReply({ kind: "reply", text: turn.chunks.join(""), details: turn.details }, settings);
}

/** An answer through the answer tool of its class (#272 S6): a list output as `items`. */
function answerReply(
  site: ReplySite,
  turn: TurnOf<"answer"> | TurnOf<"invalid-answer">,
): AIMessage {
  const args = Array.isArray(turn.value)
    ? { items: turn.value as readonly unknown[] }
    : Object.fromEntries(Object.entries(turn.value ?? {}));
  return toolCallReply(site, answerToolName(turn.dto), args, turn.details.cost);
}

/**
 * A call cut at the output limit (#395 PR 3): its arguments no JSON — the provider's
 * `invalid_tool_calls` — and `finish_reason: "length"`.
 */
function truncatedReply(site: ReplySite, turn: TurnOf<"truncated-tool-call">): AIMessage {
  return new AIMessage({
    content: "",
    usage_metadata: usageOf(0),
    response_metadata: { finish_reason: FinishReason.Length },
    tool_calls: [],
    invalid_tool_calls: [
      {
        type: "invalid_tool_call",
        id: site.book.nextToolCallId(),
        name: turn.tool,
        args: turn.text,
        error: TRUNCATED_ARGUMENTS,
      },
    ],
  });
}

const wrongScript = (script: ComponentScript): never => {
  throw new TestFailure({
    code: "test.wrong-script",
    message: `${script.label} chats: script it with replyWith(…) / callTool(…), not routeTo(…) / decideWith(…)`,
  });
};

/** The yes/no tool the agent bound (a router before a launch, an arbiter), if any. */
const yesNoToolOf = (site: ReplySite): ToolDefinition | undefined =>
  site.tools.find((candidate) => YES_NO_TOOLS.has(candidate.function.name));

/**
 * A chat-model router before a launch (#273 S23), a chat-model arbiter (#279) and a chat-model
 * guardrail (#120) are scripted like a decision model — `decideWith({ "refund-policy-agent": 1 })`,
 * `decideWith({ counts: 0.9 })`, `decideWith({ blocks: 0.9 })` — and answer through their answer
 * tool: P(yes) > 0.5 is `true`.
 */
function decideReply(site: ReplySite, turn: TurnOf<"decide">): AIMessage {
  const tool = yesNoToolOf(site);
  if (tool === undefined) return wrongScript(site.script);
  const args = Object.fromEntries(
    Object.entries(turn.answers).map(([target, answer]) => [
      target,
      typeof answer === "number" ? answer > 0.5 : answer,
    ]),
  );
  return toolCallReply(site, tool.function.name, args, turn.details.cost);
}

/** The fields of a tool's arguments: the yes/no questions it asks. */
function propertiesOf(tool: ToolDefinition): readonly string[] {
  const parameters: unknown = tool.function.parameters;
  if (typeof parameters !== "object" || parameters === null || !("properties" in parameters))
    return [];
  const properties: unknown = parameters.properties;
  return typeof properties === "object" && properties !== null ? Object.keys(properties) : [];
}

/** `routeTo(…)` of a chat-model router before a launch: yes for each target, no for the others. */
function launchReply(site: ReplySite, turn: TurnOf<"route">): AIMessage {
  const tool = yesNoToolOf(site);
  if (tool?.function.name !== LAUNCH_ANSWER_TOOL) return wrongScript(site.script);
  const properties = propertiesOf(tool);
  const launched = turn.targets.map(nodeNameOf);
  const unknown = launched.filter((name) => !properties.includes(name));
  if (unknown.length > 0) {
    const routes = properties.join(", ");
    const message = `routeTo(${unknown.join(", ")}) for ${site.script.label}: not among the routes it launches (${routes})`;
    throw new TestFailure({ code: "test.not-a-route", message });
  }
  const args = Object.fromEntries(properties.map((name) => [name, launched.includes(name)]));
  return toolCallReply(site, tool.function.name, args, turn.details.cost);
}

/** A turn that calls the agent's tools. */
type ToolTurn = TurnOf<"tool-call" | "invalid-tool-call" | "truncated-tool-call" | "tool-calls">;

const TOOL_TURNS: ReadonlySet<string> = new Set([
  "tool-call",
  "invalid-tool-call",
  "truncated-tool-call",
  "tool-calls",
]);

const isToolTurn = (turn: ScriptedCall["turn"]): turn is ToolTurn => TOOL_TURNS.has(turn.kind);

/** A turn that calls the agent's tools: one call, an invalid or a truncated one, or several. */
function toolTurnReply(site: ReplySite, turn: ToolTurn): AIMessage {
  if (turn.kind === "tool-calls") return toolCallsReply(site, turn);
  site.script.toolCalls.push(turn.tool);
  return turn.kind === "truncated-tool-call"
    ? truncatedReply(site, turn)
    : toolCallReply(site, turn.tool, turn.args);
}

/** One scripted call's turn as the model's reply. */
export function replyOf(site: ReplySite, call: ScriptedCall): AIMessage {
  const { turn } = call;
  if (isToolTurn(turn)) return toolTurnReply(site, turn);
  switch (turn.kind) {
    case "reply":
      return textReply(turn, site.settings);
    case "answer":
    case "invalid-answer":
      return answerReply(site, turn);
    case "stream":
      return streamedReply(turn, site.settings);
    case "failure":
    case "stream-failure":
      throw new ModelCallFailedError({ failure: turn.failure, component: site.script.label });
    case "decide":
      return decideReply(site, turn);
    case "route":
      return launchReply(site, turn);
  }
}
