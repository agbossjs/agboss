import { ConfigError } from "../core/error-families/config-errors.js";
import { usd } from "../units/index.js";
import { isRecord } from "./calls/event-stream.js";
import { answeredChat, estimatedTokensOfJson } from "./transport/answered-chat.js";
import type { PartialSpend } from "./transport/stream-partial.js";
import { isReportedCost, isTokenCount } from "./transport/usage-shape.js";

/**
 * A completion checked where the chat client reads the wire (review 0.1.4 H1). LangChain's OpenAI client fails on an
 * answer with no choice, or of no JSON, with an error of its own that says nothing of what the provider billed; so the
 * answer is read here first, and one that is no completion fails the call with its spend. The client's fetch is the one
 * boundary every copy of the client keeps (as `usageOnceFetch`'s).
 */

const countOf = (raw: unknown): number => (isTokenCount(raw) ? raw : 0);

/** The usage of an OpenAI-compatible body, with the cost a gateway reports beside it; none when it counts no input. */
function spentOfCompletion(body: unknown): PartialSpend | undefined {
  const usage = isRecord(body) ? body.usage : undefined;
  if (!isRecord(usage) || !isTokenCount(usage.prompt_tokens)) return undefined;
  const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  const { cost } = usage;
  return {
    usage: {
      inputTokens: usage.prompt_tokens,
      outputTokens: countOf(usage.completion_tokens),
      cacheReadTokens: countOf(details.cached_tokens),
      cacheWriteTokens: countOf(details.cache_write_tokens),
    },
    ...(typeof cost === "number" && isReportedCost(cost) ? { cost: usd(cost) } : {}),
  };
}

const hasChoice = (body: unknown): boolean =>
  isRecord(body) && Array.isArray(body.choices) && isRecord((body.choices as unknown[])[0]);

/** Whether the answer is read as a stream: asked as one, or sent as one. */
const isStreamed = (request: string, response: Response): boolean =>
  /"stream":\s*true/.test(request) ||
  response.headers.get("content-type")?.includes("text/event-stream") === true;

/** The answer again, whole: its length and encoding headers no longer describe the body that was read. */
function rebuilt(response: Response, text: string): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

/** A client whose 2xx answers are completions: any other fails the call with what it was billed. */
export const completionFetch =
  (send: typeof fetch, provider: string): typeof fetch =>
  async (input, init) => {
    const response = await send(input, init);
    const request = typeof init?.body === "string" ? init.body : "";
    if (!response.ok || isStreamed(request, response)) return response;
    return answeredChat({
      input: estimatedTokensOfJson(request),
      text: () => response.text(),
      spentOf: spentOfCompletion,
      read: (body, text) => {
        if (hasChoice(body)) return rebuilt(response, text);
        throw new ConfigError.ModelProvider({
          message: `${provider}: the response is no completion: it holds no choice`,
        });
      },
    });
  };
