/**
 * The texts the framework itself writes around a tool for its agent's model (#1527): a refusal's
 * prefix and a sibling-tool link. Here, beside `renderToolResult`, because `src/tools` imports no
 * prompts module; `prompts/agents.ts` registers them in `agentLoopPromptTexts`, so they are part of
 * the prompt version and `configHash`.
 */

/** What the model reads for a business refusal (#1527): the tool's own reason after it. */
export const toolRefusalText = (reason: string): string => `Tool refused the call: ${reason}`;

/**
 * One `preferInstead` link as the model reads it in the tool's description (#1527): the sibling
 * tool's name and the developer's own `when`.
 */
export const preferInsteadText = (tool: string, when: string): string =>
  `Prefer the tool ${tool} instead when ${when}`;
