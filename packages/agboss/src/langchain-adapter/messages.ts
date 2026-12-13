/**
 * LangChain's messages (#1553): what a model is sent and answers, a tool call and its result, a
 * streamed chunk, their content blocks and usage. The one module of `@agboss/core` that names
 * `@langchain/core/messages`.
 */
export {
  AIMessage,
  AIMessageChunk,
  BaseMessage,
  ChatMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
export type {
  BaseMessageLike,
  ContentBlock,
  InvalidToolCall,
  MessageContent,
  ToolCall,
  UsageMetadata,
} from "@langchain/core/messages";
