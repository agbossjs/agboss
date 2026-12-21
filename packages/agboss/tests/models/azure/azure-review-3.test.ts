/**
 * #1618 third review, Azure OpenAI: an endpoint with a bare `?` or `#` is refused (they parse to an empty query or
 * fragment, yet stay in the URL), and the provider's own fetch reads an answer no further than the driver's bound.
 */
import { describe, expect, it } from "vitest";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/index.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { MOST_ANSWER_BYTES } from "../../../src/models/azure/azure-errors.js";
import { AzureEmbeddingsHandler } from "../../../src/models/azure/azure-embeddings.js";
import { AzureHandler, type AzureProtocol } from "../../../src/models/azure/azure-handler.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds } from "../../../src/units/index.js";
import { MODEL, completion, fakeConnection } from "./azure.fixture.js";

const API_KEY: AzureProtocol = {
  auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
  mode: "deployments",
  apiVersion: "2025-04-01-preview",
};

const request = (connection: ProviderConnection) => ({
  settings: { model: MODEL, temperature: 0, maxTokens: 10 },
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  connection,
});

/** A failure, sync or async, of building the model and calling it. */
const failureOf = async (run: () => Promise<unknown>): Promise<Error | undefined> =>
  await Promise.resolve()
    .then(run)
    .then(
      () => undefined,
      (error: unknown) => error as Error,
    );

/** A connection whose `fetch` is the provider's own (`resilientFetch`) over `connection`'s. */
const resilientOn = (connection: ProviderConnection): ProviderConnection => ({
  ...connection,
  fetch: resilientFetch(
    {
      provider: "azure-test",
      timeout: seconds(20),
      maxStreamDuration: minutes(1),
      clock: new VirtualClock(),
    },
    connection.fetch,
  ),
});

/** An answer of `total` bytes in mebibyte chunks, counting what was pulled from it. */
function countedAnswer(total: number) {
  const pulled = { bytes: 0 };
  const answer = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = Math.min(1024 * 1024, total - pulled.bytes);
          if (next <= 0) {
            controller.close();
            return;
          }
          pulled.bytes += next;
          controller.enqueue(new Uint8Array(next).fill(32));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  return { answer, pulled };
}

describe("#1618 review 3 (item 2): a bare ? or # in the endpoint", () => {
  it.each([
    "https://res.openai.azure.com/?",
    "https://res.openai.azure.com/#",
    "https://res.openai.azure.com?",
  ])("%s is refused before any request", async (baseUrl) => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    const failure = await failureOf(() =>
      new AzureHandler(API_KEY)
        .chat(request({ ...connection, baseUrl }))
        .invoke([new HumanMessage("hi")]),
    );

    expect(failure?.message).toBe("azure-test: endpoint must have no query and no fragment");
    expect(sent).toHaveLength(0);
  });

  it("an endpoint without them is still checked as a secure endpoint", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    const failure = await failureOf(() =>
      new AzureHandler(API_KEY)
        .chat(request({ ...connection, baseUrl: "http://res.openai.azure.com" }))
        .invoke([new HumanMessage("hi")]),
    );

    expect(failure).toBeDefined();
    expect(sent).toHaveLength(0);
  });
});

describe("#1618 review 3 (item 1): the provider's fetch reads no further than Azure's bound", () => {
  it("a completion past the bound fails the call, its body not read on past the bound", async () => {
    const { answer, pulled } = countedAnswer(MOST_ANSWER_BYTES + 16 * 1024 * 1024);
    const { connection } = fakeConnection([answer]);

    const failure = await failureOf(() =>
      new AzureHandler(API_KEY)
        .chat(request(resilientOn(connection)))
        .invoke([new HumanMessage("hi")]),
    );

    expect(failure?.message).toBe(
      `Azure OpenAI's completion answered more than ${String(MOST_ANSWER_BYTES)} bytes`,
    );
    expect(pulled.bytes).toBeLessThanOrEqual(MOST_ANSWER_BYTES + 2 * 1024 * 1024);
  });

  it("an embeddings answer past the bound fails the call, its body not read on past the bound", async () => {
    const { answer, pulled } = countedAnswer(MOST_ANSWER_BYTES + 16 * 1024 * 1024);
    const { connection } = fakeConnection([answer]);

    const failure = await failureOf(() =>
      new AzureEmbeddingsHandler(API_KEY, undefined).embed({
        model: "text-embedding-3-small",
        texts: ["a"],
        connection: resilientOn(connection),
      }),
    );

    expect(failure?.message).toBe(
      `azure-openai-embeddings: the embeddings API answered more than ${String(MOST_ANSWER_BYTES)} bytes`,
    );
    expect(pulled.bytes).toBeLessThanOrEqual(MOST_ANSWER_BYTES + 2 * 1024 * 1024);
  });
});
