import type { CallbackManagerForLLMRun } from "../langchain-adapter/runnables.js";

/**
 * The custom LangChain event a model dispatches when the text it streamed is void (#1005): a
 * provider died after tokens went out and a fallback answers from the start. The answering call's stream handler
 * retracts what it streamed and takes the text that follows as a new start (`stream-broken`, #1006).
 */
export const STREAM_DISCARD_EVENT = "agboss/stream-discard";

/** Tells the call's stream handler the text so far is void; `failure`, what ended the stream, is why (for traces). */
export async function discardStreamedText(
  runManager: CallbackManagerForLLMRun | undefined,
  failure: unknown,
): Promise<void> {
  const reason = failure instanceof Error ? failure.message : "the provider's stream failed";
  await runManager?.handleCustomEvent(STREAM_DISCARD_EVENT, { reason });
}
