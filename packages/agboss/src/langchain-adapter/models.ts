/**
 * LangChain's chat model (#1553): the base class every model client of the framework extends, its
 * call options, tools and structured output, a call's results and chunks, the prompt values and
 * template it reads, and the OpenAI tool form. The one module of `@agboss/core` that names
 * `@langchain/core/language_models/*`, `outputs`, `prompts`, `prompt_values` and
 * `utils/function_calling`.
 */
export type {
  BaseLanguageModelInput,
  StructuredOutputMethodOptions,
  ToolDefinition,
} from "@langchain/core/language_models/base";
export {
  BaseChatModel,
  type BaseChatModelCallOptions,
  type BindToolsInput,
  type LangSmithParams,
} from "@langchain/core/language_models/chat_models";
export { ChatGenerationChunk, type ChatResult, type LLMResult } from "@langchain/core/outputs";
export type { BasePromptValueInterface } from "@langchain/core/prompt_values";
export { ChatPromptTemplate } from "@langchain/core/prompts";
export { convertToOpenAITool } from "@langchain/core/utils/function_calling";
