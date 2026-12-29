/**
 * The real usage of a call, read from its answer as it is streamed to the caller (#266: a
 * provider's `perMinute.tokens`): OpenAI-compatible bodies — JSON or server-sent events — end with
 * a `usage` object, Gemini's (#1518) with a `usageMetadata`. Only the tail of the body is kept.
 */

/** The header Bedrock tells an `InvokeModel` answer's input tokens in: an embedding's body may tell none. */
const INPUT_TOKENS_HEADER = "x-amzn-bedrock-input-token-count";

/** How much of a body's end is kept to read its usage from. */
const KEPT = 16_384;

/** How much of its start too: Anthropic's stream tells the input tokens first (`message_start`). */
const HEAD = 8_192;

const lastNumber = (text: string, field: string): number | undefined => {
  const matches = [...text.matchAll(new RegExp(`"${field}"\\s*:\\s*(\\d+)`, "g"))];
  const last = matches.at(-1)?.[1];
  return last === undefined ? undefined : Number(last);
};

/** What an Anthropic body bills (#1517): the input, the cache reads and writes, and the output. */
const ANTHROPIC_FIELDS = [
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
] as const;

/**
 * The tokens of a body that reports Anthropic usage; `undefined` for any other body. A JSON answer holds its
 * usage once; a stream tells the input in `message_start` (the head of the body) and the output, cumulative,
 * in `message_delta` (its tail): each field is read from the tail, else from the head.
 */
function anthropicTokensIn(tail: string, head: string): number | undefined {
  const read = (field: string): number | undefined =>
    lastNumber(tail, field) ?? lastNumber(head, field);
  if (read("input_tokens") === undefined) return undefined;
  return ANTHROPIC_FIELDS.reduce((sum, field) => sum + (read(field) ?? 0), 0);
}

/**
 * The tokens a Gemini body's usage reports (#1518), for the provider's token rate limit: `totalTokenCount`,
 * else the prompt, the candidates and the thinking; 0 when it reports none. The thinking is billed as
 * output but is not in `candidatesTokenCount`, so it is counted beside it.
 */
export function geminiTokensIn(text: string): number {
  const total = lastNumber(text, "totalTokenCount");
  if (total !== undefined) return total;
  return (
    (lastNumber(text, "promptTokenCount") ?? 0) +
    (lastNumber(text, "candidatesTokenCount") ?? 0) +
    (lastNumber(text, "thoughtsTokenCount") ?? 0)
  );
}

/**
 * The tokens a Vertex AI embeddings body reports (#1519): the sum of its predictions' `token_count`s that are
 * in the kept tail (each prediction carries its own); 0 when none.
 */
export function vertexEmbeddingTokensIn(text: string): number {
  return [...text.matchAll(/"token_count"\s*:\s*(\d+)/g)].reduce(
    (sum, match) => sum + Number(match[1]),
    0,
  );
}

/** What a Converse body bills (#1618): the uncached input, the cache reads and writes, and the output. */
const CONVERSE_FIELDS = [
  "inputTokens",
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
] as const;

/** Each `usage` object of a body, with the lists in it (`cacheDetails`). */
const USAGE_OBJECTS = /"usage"\s*:\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g;
/** The cache writes by lifetime: already in `cacheWriteInputTokens`, and each holds an `inputTokens` of its own. */
const CACHE_DETAILS = /"cacheDetails"\s*:\s*\[[^\]]*\]/;

/**
 * The tokens of a Converse body or of a `ConverseStream`'s `metadata` frame; `undefined` for any other body. The
 * parts are summed, cached tokens in, as for Anthropic: AWS does not say whether `totalTokens` holds them.
 */
function converseTokensIn(text: string): number | undefined {
  const usage = [...text.matchAll(USAGE_OBJECTS)]
    .map((match) => String(match[1]).replace(CACHE_DETAILS, ""))
    .findLast((fields) => lastNumber(fields, "inputTokens") !== undefined);
  if (usage === undefined) return undefined;
  return CONVERSE_FIELDS.reduce((sum, field) => sum + (lastNumber(usage, field) ?? 0), 0);
}

/**
 * The tokens a body's usage reports: a Converse body's input, cache and output (#1618), else `total_tokens`, else an Anthropic body's input, cache and output (read from
 * its tail, its input from its head); else prompt + completion (an OpenAI-compatible embeddings body: its prompt
 * tokens); a Gemini body's `totalTokenCount`, else its prompt, candidates and thinking; a Vertex AI embeddings body's
 * `token_count`s (#1519); a Titan embedding's `inputTextTokenCount` (#1618); 0 when none.
 */
export function tokensIn(
  text: string,
  // Stryker disable next-line StringLiteral: no head is a head with no usage field, so `tokensIn` reads the same
  head = "",
): number {
  const converse = converseTokensIn(text);
  if (converse !== undefined) return converse;
  const total = lastNumber(text, "total_tokens");
  if (total !== undefined) return total;
  const anthropic = anthropicTokensIn(text, head);
  if (anthropic !== undefined) return anthropic;
  const openAi =
    (lastNumber(text, "prompt_tokens") ?? 0) + (lastNumber(text, "completion_tokens") ?? 0);
  // a body has the usage of one dialect only: the others add nothing
  const titan = lastNumber(text, "inputTextTokenCount") ?? 0;
  return openAi + geminiTokensIn(text) + vertexEmbeddingTokensIn(text) + titan;
}

/** The tokens an answer reports: its body's, else those of Bedrock's header (a long vector pushes the count out of the kept tail). */
function tokensOf(headers: Headers, tail: string, head: string): number {
  const told = tokensIn(tail, head);
  if (told > 0) return told;
  const count = Number(headers.get(INPUT_TOKENS_HEADER));
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/**
 * The same answer, its body passed through as it is read: when it ends, `release(tokens)` gets the
 * usage it reported; when it fails or the caller cancels it, `release(0)`.
 */
export function releasedAtBodyEnd(
  response: Response,
  release: (tokens: number) => Promise<void>,
): Response {
  const source = response.body;
  if (source === null) {
    void release(0);
    return response;
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> = source.getReader();
  const decoder = new TextDecoder();
  // Stryker disable next-line StringLiteral: a stray text before the body holds no usage field, so `tokensIn` reads the same
  let tail = "";
  // Stryker disable next-line StringLiteral: a stray text before the body holds no usage field, so `tokensIn` reads the same
  let head = "";
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          await release(tokensOf(response.headers, tail + decoder.decode(), head));
          return;
        }
        const text = decoder.decode(value, { stream: true });
        head = (head + text).slice(0, HEAD);
        tail = (tail + text).slice(-KEPT);
        controller.enqueue(value);
      } catch (error) {
        await release(0);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await release(0);
      await reader.cancel(reason);
    },
  });
  const { status, statusText, headers } = response;
  return new Response(body, { status, statusText, headers });
}
