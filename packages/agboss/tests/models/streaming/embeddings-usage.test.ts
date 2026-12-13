/** #1519: the tokens of an embeddings body, for the provider's token rate limit. */
import { describe, expect, it } from "vitest";
import { tokensIn, vertexEmbeddingTokensIn } from "../../../src/models/calls/response-usage.js";

describe("#1519: the tokens an embeddings body reports", () => {
  it("Vertex AI: the sum of every prediction's token_count, spaces or none around the colon", () => {
    const body = JSON.stringify({
      predictions: [
        { embeddings: { values: [1], statistics: { token_count: 12, truncated: false } } },
        { embeddings: { values: [2], statistics: { token_count: 30 } } },
      ],
    });
    expect(vertexEmbeddingTokensIn(body)).toBe(42);
    expect(vertexEmbeddingTokensIn('"token_count" :  7, "token_count":3')).toBe(10);
    expect(vertexEmbeddingTokensIn('"token_count": "x"')).toBe(0);
    expect(vertexEmbeddingTokensIn("{}")).toBe(0);
  });

  it("an embeddings body's tokens: OpenAI's total_tokens, else Vertex AI's token_counts", () => {
    expect(tokensIn('{"usage":{"prompt_tokens":8,"total_tokens":8}}')).toBe(8);
    expect(
      tokensIn(
        '{"predictions":[{"statistics":{"token_count":5}},{"statistics":{"token_count":6}}]}',
      ),
    ).toBe(11);
    expect(tokensIn('{"prompt_tokens":2,"completion_tokens":3,"token_count":4}')).toBe(9);
  });
});
