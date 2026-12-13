/**
 * The real usage of a call, read from its answer as it is streamed to the caller (#266: a
 * provider's `perMinute.tokens`): OpenAI-compatible bodies — JSON or server-sent events — end with
 * a `usage` object, Gemini's (#1518) with a `usageMetadata`. Only the tail of the body is kept.
 */

/** How much of a body's end is kept to read its usage from. */
const KEPT = 16_384;

const lastNumber = (text: string, field: string): number | undefined => {
  const matches = [...text.matchAll(new RegExp(`"${field}"\\s*:\\s*(\\d+)`, "g"))];
  const last = matches.at(-1)?.[1];
  return last === undefined ? undefined : Number(last);
};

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

/**
 * The tokens a body's usage reports: `total_tokens`, else prompt + completion (an OpenAI-compatible
 * embeddings body: its prompt tokens); a Gemini body's `totalTokenCount`, else its prompt, candidates and
 * thinking; a Vertex AI embeddings body's `token_count`s (#1519); 0 when none.
 */
export function tokensIn(text: string): number {
  const total = lastNumber(text, "total_tokens");
  if (total !== undefined) return total;
  const openAi =
    (lastNumber(text, "prompt_tokens") ?? 0) + (lastNumber(text, "completion_tokens") ?? 0);
  // a body has the usage of one dialect only: the others add nothing
  return openAi + geminiTokensIn(text) + vertexEmbeddingTokensIn(text);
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
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          await release(tokensIn(tail + decoder.decode()));
          return;
        }
        tail = (tail + decoder.decode(value, { stream: true })).slice(-KEPT);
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
