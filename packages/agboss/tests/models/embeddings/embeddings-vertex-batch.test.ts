/**
 * #1732: Vertex AI's embeddings driver names no batch ceiling by model. `maxBatchSize` is the user's, the default
 * is the one every driver has, and a model that takes fewer texts is refused by the provider: the typed error.
 */
import { describe, expect, it } from "vitest";
import { LiveEmbeddings } from "../../../src/components/embeddings.js";
import { secret } from "../../../src/environments/secret.js";
import { ModelCost } from "../../../src/models/cost.js";
import { GeminiApiError } from "../../../src/models/gemini/gemini-api.js";
import { VertexGeminiEmbeddingsDriver } from "../../../src/models/embeddings/embeddings-drivers.js";
import { ModelProvider } from "../../../src/models/index.js";
import { seconds } from "../../../src/units/index.js";
import {
  OPENAI_PRICES,
  TOKEN_URL,
  inStepFrame,
  json,
  scripted,
  serviceOver,
  token,
} from "./embeddings.fixture.js";

const connection = {
  project: "test-project",
  location: "us-central1",
  credentials: secret("VERTEX_CREDENTIALS"),
  tokenUrl: TOKEN_URL,
};
const PRICE = OPENAI_PRICES["text-embedding-3-small"];
const PRICES = { "gemini-embedding-001": PRICE, "text-embedding-005": PRICE };

@ModelProvider({
  name: "vertex-open-provider",
  description: "Vertex AI, no ceiling of its own",
  driver: VertexGeminiEmbeddingsDriver(connection),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(PRICES),
})
class VertexOpenProvider {}

@ModelProvider({
  name: "vertex-capped-provider",
  description: "Vertex AI, a ceiling the user set",
  driver: VertexGeminiEmbeddingsDriver({ ...connection, maxBatchSize: 3 }),
  timeout: seconds(30),
  cost: ModelCost.fromPrices(PRICES),
})
class VertexCappedProvider {}

const texts = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `t${String(at)}`);

/** A Vertex server that answers a `predict` of n instances with n vectors, or refuses a request over `most`. */
function vertexServer(most = Infinity) {
  const seen: number[] = [];
  const stub = scripted((url, index) => {
    if (url === TOKEN_URL) return token();
    const instances = (stub.seen[index]?.body?.instances ?? []) as unknown[];
    seen.push(instances.length);
    if (instances.length > most)
      return json({ error: { message: "Unable to submit request: at most 1 input" } }, 400);
    return json({
      predictions: instances.map(() => ({
        embeddings: { values: [1], statistics: { token_count: 1 } },
      })),
    });
  });
  return { fetch: stub.fetch, seen };
}

describe("#1732: Vertex AI embeddings, no per-model batch ceiling", () => {
  it("a gemini-embedding model gets the same default as any model, not one text a request", async () => {
    const server = vertexServer();
    const embeddings = new LiveEmbeddings("docs", serviceOver([VertexOpenProvider], server.fetch));
    await inStepFrame(() => embeddings.embedDocuments("gemini-embedding-001", texts(250)));

    expect(server.seen).toStrictEqual([100, 100, 50]);
  });

  it("a model that is not gemini-embedding gets no 250 either", async () => {
    const server = vertexServer();
    const embeddings = new LiveEmbeddings("docs", serviceOver([VertexOpenProvider], server.fetch));
    await inStepFrame(() => embeddings.embedDocuments("text-embedding-005", texts(250)));

    expect(server.seen).toStrictEqual([100, 100, 50]);
  });

  it("the user's maxBatchSize is the ceiling, for a gemini-embedding model too", async () => {
    const server = vertexServer();
    const embeddings = new LiveEmbeddings(
      "docs",
      serviceOver([VertexCappedProvider], server.fetch),
    );
    await inStepFrame(() => embeddings.embedDocuments("gemini-embedding-001", texts(7)));

    expect(server.seen).toStrictEqual([3, 3, 1]);
  });

  it("the provider's refusal of a batch is the typed GeminiApiError (the Gemini wire's), with its status", async () => {
    const server = vertexServer(1);
    const embeddings = new LiveEmbeddings("docs", serviceOver([VertexOpenProvider], server.fetch));
    const failure = await inStepFrame(() =>
      embeddings.embedDocuments("gemini-embedding-001", texts(5)),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GeminiApiError);
    expect(failure).toMatchObject({ status: 400 });
    expect((failure as Error).message).toContain("at most 1 input");
    expect(server.seen).toStrictEqual([5]);
  });
});
