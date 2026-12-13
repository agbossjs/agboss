import type { BaseMessage } from "../../langchain-adapter/messages.js";
import type { BindToolsInput } from "../../langchain-adapter/models.js";
import type { PromptCaching } from "../prompt-caching.js";
import type { Reasoning } from "../reasoning.js";
import { withBreakpoints } from "./anthropic-cache-plan.js";
import { conversationOf } from "./anthropic-messages.js";
import { lacksThinkingToContinue, thinkingFieldsOf } from "./anthropic-thinking.js";
import { toolChoiceOf, wireToolsOf, type ToolBinding } from "./anthropic-tools.js";
import type { MessagesBody } from "./anthropic-types.js";

/** What one request to `POST /v1/messages` is made from. */
export interface WireInput {
  readonly provider: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly reasoning: Reasoning;
  readonly promptCaching: PromptCaching;
  readonly messages: readonly BaseMessage[];
  readonly tools: readonly BindToolsInput[];
  readonly binding: ToolBinding;
  readonly stream: boolean;
}

/**
 * The exact body the API gets (fingerprints hash it): the system blocks, the turns, the tools sorted by
 * name, the reasoning fields and the cache breakpoints. The output ceiling is `maxTokens` plus a thinking
 * budget (#1462).
 */
export function messagesBodyOf(input: WireInput): MessagesBody {
  const { system, turns } = conversationOf(input.messages, input.provider);
  const thinking = thinkingFieldsOf(
    input.reasoning,
    input.maxTokens,
    !lacksThinkingToContinue(turns),
  );
  const tools = wireToolsOf(input.tools);
  const toolChoice = tools.length === 0 ? undefined : toolChoiceOf(input.binding);
  return withBreakpoints(
    {
      model: input.model,
      max_tokens: thinking.max_tokens,
      messages: turns,
      ...(system.length === 0 ? {} : { system }),
      ...(tools.length === 0 ? {} : { tools }),
      ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
      ...(thinking.thinking === undefined ? {} : { thinking: thinking.thinking }),
      ...(thinking.output_config === undefined ? {} : { output_config: thinking.output_config }),
      ...(thinking.sampled ? { temperature: input.temperature } : {}),
      ...(input.stream ? { stream: true } : {}),
    },
    input.promptCaching,
  );
}
