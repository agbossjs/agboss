/**
 * #1618 second review, Azure OpenAI: an error's code is the status it means, `foundry` mode has its own API
 * version, a missing key is said to be missing, the endpoint carries no query or fragment, and answers are read
 * within a bound.
 */
import { describe, expect, it } from "vitest";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/index.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { AzureOpenAIDriver } from "../../../src/models/azure/azure-drivers.js";
import { AzureEmbeddingsHandler } from "../../../src/models/azure/azure-embeddings.js";
import {
  errorOfObject,
  errorOfResponse,
  MOST_ANSWER_BYTES,
  MOST_ERROR_BYTES,
} from "../../../src/models/azure/azure-errors.js";
import { AzureHandler, type AzureProtocol } from "../../../src/models/azure/azure-handler.js";
import {
  AZURE_API_VERSION,
  AZURE_FOUNDRY_API_VERSION,
  apiVersionOf,
} from "../../../src/models/azure/azure-url.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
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

/** A body of `size` bytes, in chunks of a mebibyte. */
function bodyOf(size: number): ReadableStream<Uint8Array> {
  let left = size;
  return new ReadableStream({
    pull(controller) {
      if (left <= 0) {
        controller.close();
        return;
      }
      const next = Math.min(1024 * 1024, left);
      left -= next;
      controller.enqueue(new Uint8Array(next).fill(32));
    },
  });
}

describe("#1618 review 2 (L3): an error's code is the status it means", () => {
  it.each([
    ["rate_limit_exceeded", 429],
    ["429", 429],
    ["content_filter", 400],
    ["invalid_request_error", 400],
    ["server_error", 500],
  ])("%s in a stream is a %i", (code, status) => {
    expect(errorOfObject({ code, message: "m" })).toMatchObject({ status, code });
  });

  it("a status an answer gives is kept; an error with no code is the server's", () => {
    expect(errorOfObject({ code: "rate_limit_exceeded" }, 503).status).toBe(503);
    expect(errorOfObject({}).status).toBe(500);
    expect(errorOfObject({ code: 429 }).status).toBe(429);
  });
});

describe("#1618 review 2 (L4): the API version of each mode", () => {
  it("foundry mode defaults to the Model Inference API's version, deployments mode to Azure OpenAI's", () => {
    const driverOf = (mode: "deployments" | "foundry" | "v1", apiVersion?: string) =>
      AzureOpenAIDriver({
        endpoint: "https://res.openai.azure.com",
        auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
        mode,
        ...(apiVersion === undefined ? {} : { apiVersion }),
      });

    expect(driverOf("foundry").requestFields.apiVersion).toBe("2024-05-01-preview");
    expect(driverOf("deployments").requestFields.apiVersion).toBe("2025-04-01-preview");
    expect(driverOf("foundry", "2025-05-01").requestFields.apiVersion).toBe("2025-05-01");
    expect(apiVersionOf("foundry")).toBe(AZURE_FOUNDRY_API_VERSION);
    expect(apiVersionOf("deployments")).toBe(AZURE_API_VERSION);
    expect(apiVersionOf("v1")).toBe(AZURE_API_VERSION);
  });
});

describe("#1618 review 2 (L6, L8): the key and the endpoint", () => {
  it("a missing api key is said to be missing", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    const failure = await failureOf(() =>
      new AzureHandler(API_KEY)
        .chat(request({ ...connection, apiKey: undefined }))
        .invoke([new HumanMessage("hi")]),
    );

    expect(failure?.message).toBe(
      "azure-test: AzureAuth.apiKey is not set (its secret was not read)",
    );
    expect(sent).toHaveLength(0);
  });

  it.each(["https://res.openai.azure.com/?x=1", "https://res.openai.azure.com/#frag"])(
    "an endpoint with a query or a fragment (%s) is refused before any request",
    async (baseUrl) => {
      const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

      const failure = await failureOf(() =>
        new AzureHandler(API_KEY)
          .chat(request({ ...connection, baseUrl }))
          .invoke([new HumanMessage("hi")]),
      );

      expect(failure?.message).toBe("azure-test: endpoint must have no query and no fragment");
      expect(sent).toHaveLength(0);
    },
  );

  it("the route is the endpoint's URL, its path kept", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    await new AzureHandler(API_KEY)
      .chat(request({ ...connection, baseUrl: "https://apim.example.com/gw/" }))
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.url).toBe(
      `https://apim.example.com/gw/openai/deployments/${MODEL}/chat/completions?api-version=2025-04-01-preview`,
    );
  });
});

describe("#1618 review 2 (L1): answers read within a bound", () => {
  it("an error's body past the bound is no body: the error says its status", async () => {
    const error = await errorOfResponse(
      new Response(bodyOf(MOST_ERROR_BYTES + 1), { status: 400 }),
    );

    expect(error.message).toBe("the API answered 400");
    expect(error.status).toBe(400);
    expect(MOST_ERROR_BYTES).toBe(1_048_576);
  });

  it("a completion or an embeddings answer past the bound fails the call, read no further", async () => {
    const big = () => new Response(bodyOf(MOST_ANSWER_BYTES + 1), { status: 200 });
    const chat = fakeConnection([big]);
    const embeddings = fakeConnection([big]);

    const chatFailure = await failureOf(() =>
      new AzureHandler(API_KEY).chat(request(chat.connection)).invoke([new HumanMessage("hi")]),
    );
    const embedFailure = await failureOf(() =>
      new AzureEmbeddingsHandler(API_KEY, undefined).embed({
        model: "text-embedding-3-small",
        texts: ["a"],
        connection: embeddings.connection,
      }),
    );

    expect(chatFailure?.message).toBe(
      `Azure OpenAI's completion answered more than ${String(MOST_ANSWER_BYTES)} bytes`,
    );
    expect(embedFailure?.message).toBe(
      `azure-openai-embeddings: the embeddings API answered more than ${String(MOST_ANSWER_BYTES)} bytes`,
    );
    expect(MOST_ANSWER_BYTES).toBe(64 * 1024 * 1024);
  });
});
