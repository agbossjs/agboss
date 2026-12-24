import { temperatureOf } from "../sampling.js";
import type { BaseMessage } from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ResolvedModelSettings } from "../../config/types.js";
import { canonicalToolsOf } from "./gemini-tools.js";
import type { Reasoning } from "../reasoning.js";
import type { ModelProviderToolDefinition } from "../transport/transport.js";
import { conversationOf } from "./gemini-contents.js";
import { structuredGenerationOf, toolConfigOf } from "./gemini-options.js";
import { thinkingOf } from "./gemini-thinking.js";

/** What one call is made of: the conversation, the tools bound, the call's settings and its options. */
export interface GeminiCall {
  readonly messages: readonly BaseMessage[];
  readonly tools: readonly ModelProviderToolDefinition[];
  readonly settings: ResolvedModelSettings;
  readonly reasoning: Reasoning;
  /** The call options (`tool_choice`, `response_format`) the caller bound. */
  readonly options: Readonly<Record<string, unknown>>;
}

/**
 * The body of `generateContent` / `streamGenerateContent` (#1518): the conversation, the tools as
 * `functionDeclarations` (sorted by name, so the static part of the request is the same bytes every
 * call), and the generation settings. The thinking budget is counted on top of `maxTokens`.
 */
export function requestBodyOf(call: GeminiCall): Record<string, unknown> {
  const { settings } = call;
  const { systemInstruction, contents } = conversationOf(call.messages, settings.model);
  const thinking = thinkingOf(call.reasoning, settings.model);
  const tools = canonicalToolsOf(call.tools);
  const structured = structuredGenerationOf(call.options);
  // Gemini takes no JSON schema for the answer beside function declarations: neither is dropped quietly
  if (tools.length > 0 && Object.keys(structured).length > 0)
    throw new ConfigError.ModelProvider({
      message: "a Gemini call takes tools or a response_format, not both",
    });
  return {
    contents,
    ...(systemInstruction === undefined ? {} : { systemInstruction }),
    ...(tools.length === 0
      ? {}
      : { tools: [{ functionDeclarations: tools }], ...toolConfigOf(call.options) }),
    generationConfig: {
      temperature: temperatureOf(settings),
      maxOutputTokens: settings.maxTokens + thinking.extraOutputTokens,
      ...(thinking.thinkingConfig === undefined ? {} : { thinkingConfig: thinking.thinkingConfig }),
      ...structured,
    },
  };
}
