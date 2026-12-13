/**
 * The LangChain names only the framework's own tests use (#1553): the fake chat models, the eager
 * OpenAI client class (the framework loads it lazily: `openai.ts`), the `tool` helper and the chain
 * values type. Neither the root nor any entry of `@agboss/core` imports this module.
 */
export { FakeListChatModel, FakeStreamingChatModel } from "@langchain/core/utils/testing";
export { tool } from "@langchain/core/tools";
export type { ChainValues } from "@langchain/core/utils/types";
export { ChatOpenAI } from "@langchain/openai";
