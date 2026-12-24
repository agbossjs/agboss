import type { BaseMessage } from "../../langchain-adapter/messages.js";
import type { BindToolsInput } from "../../langchain-adapter/models.js";
import type { PromptCaching } from "../prompt-caching.js";
import type { Reasoning } from "../reasoning.js";
import { withCachePoints } from "./bedrock-cache-plan.js";
import { conversationOf } from "./bedrock-messages.js";
import { lacksThinkingToContinue, thinkingFieldsOf } from "./bedrock-thinking.js";
import { toolChoiceOf, wireToolsOf, type ToolBinding } from "./bedrock-tools.js";
import type { ConverseBody } from "./bedrock-types.js";

/** What one request to `converse` or `converse-stream` is made from. */
export interface WireInput {
  readonly provider: string;
  readonly model: string;
  readonly maxTokens: number;
  /** Set by the use, else none is sent (review 0.1.4 M-4). */
  readonly temperature?: number | undefined;
  readonly reasoning: Reasoning;
  readonly promptCaching: PromptCaching;
  readonly messages: readonly BaseMessage[];
  readonly tools: readonly BindToolsInput[];
  readonly binding: ToolBinding;
  readonly guardrail?:
    { readonly guardrailIdentifier: string; readonly guardrailVersion: string } | undefined;
}

/**
 * The exact body the API gets (fingerprints hash it): the system blocks, the messages, the tools sorted by
 * name, the reasoning fields, the guardrail and the cache checkpoints. The output ceiling is `maxTokens`
 * plus a thinking budget (#1462).
 */
export function converseBodyOf(input: WireInput): ConverseBody {
  const { system, messages } = conversationOf(input.messages, input.provider);
  const thinking = thinkingFieldsOf(
    input.reasoning,
    input.maxTokens,
    !lacksThinkingToContinue(messages),
  );
  const tools = wireToolsOf(input.tools);
  const toolChoice = tools.length === 0 ? undefined : toolChoiceOf(input.binding, input.provider);
  return withCachePoints(
    {
      messages,
      ...(system.length === 0 ? {} : { system }),
      inferenceConfig: {
        maxTokens: thinking.maxTokens,
        ...(thinking.sampled && input.temperature !== undefined
          ? { temperature: input.temperature }
          : {}),
      },
      ...(tools.length === 0
        ? {}
        : { toolConfig: { tools, ...(toolChoice === undefined ? {} : { toolChoice }) } }),
      ...(thinking.additionalModelRequestFields === undefined
        ? {}
        : { additionalModelRequestFields: thinking.additionalModelRequestFields }),
      ...(thinking.outputConfig === undefined ? {} : { outputConfig: thinking.outputConfig }),
      ...(input.guardrail === undefined ? {} : { guardrailConfig: { ...input.guardrail } }),
    },
    input.promptCaching,
  );
}
