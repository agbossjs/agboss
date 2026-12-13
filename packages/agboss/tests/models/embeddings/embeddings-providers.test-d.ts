/** #1519: an embeddings provider's options and the drivers' types. */
import { describe, expectTypeOf, it } from "vitest";
import {
  GeminiEmbeddingsDriver,
  ModelProvider,
  OpenAiCompatibleEmbeddingsDriver,
  VertexGeminiEmbeddingsDriver,
  type EmbeddingsModelDriver,
} from "../../../src/models/index.js";
import { minutes, seconds } from "../../../src/units/index.js";

describe("#1519: embeddings drivers and their provider", () => {
  it("each embeddings driver is an EmbeddingsModelDriver", () => {
    expectTypeOf(OpenAiCompatibleEmbeddingsDriver).returns.toEqualTypeOf<EmbeddingsModelDriver>();
    expectTypeOf(GeminiEmbeddingsDriver).returns.toEqualTypeOf<EmbeddingsModelDriver>();
    expectTypeOf(VertexGeminiEmbeddingsDriver).returns.toEqualTypeOf<EmbeddingsModelDriver>();
  });

  it("an embeddings provider takes timeout and no maxStreamDuration", () => {
    const driver = OpenAiCompatibleEmbeddingsDriver({ baseUrl: "http://x.test/v1" });
    expectTypeOf(ModelProvider).toBeCallableWith({
      name: "embeddings-provider",
      driver,
      timeout: seconds(30),
    });
    // @ts-expect-error -- an embedding does not stream: no maxStreamDuration
    ModelProvider({ driver, timeout: seconds(30), maxStreamDuration: minutes(5) });
  });
});
