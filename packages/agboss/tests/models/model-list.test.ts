/**
 * #1609 (manual checks of 0.1.4): a provider that cannot be used says why. The model list and the three places that ask a provider
 * for what it has not were given their reason as a text in place of `{ message }`: it was lost, and its characters became details.
 */
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { decideThrough } from "../../src/llm/decisions-failover.js";
import { chatOfProviders } from "../../src/llm/provider-chat-of.js";
import { fetchModelList, ModelListCache } from "../../src/models/model-list.js";
import { asFixture } from "../helpers/as-fixture.js";

type Connection = Parameters<typeof fetchModelList>[0];

const connectionTo = (reply: () => Response, asked: Request[] = []): Connection =>
  asFixture<Connection>({
    provider: "gateway-provider",
    baseUrl: "https://gateway.example/v1/",
    apiKey: "sk-list-key",
    headers: { "x-team": "core" },
    fetch: (url: string, init: RequestInit) => {
      asked.push(new Request(url, init));
      return Promise.resolve(reply());
    },
  });

const thrownBy = (call: () => unknown): unknown => {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
};

/** The error is a `ConfigError.ModelProvider` with this sentence and nothing in its details. */
function expectReason(error: unknown, message: string): void {
  expect(error).toBeInstanceOf(ConfigError.ModelProvider);
  expect(error).toMatchObject({ message, code: "config.model-provider" });
  expect((error as InstanceType<typeof ConfigError.ModelProvider>).details ?? {}).toEqual({});
}

describe("the model list of a provider", () => {
  it("is asked once with the key and the headers, by model id", async () => {
    const asked: Request[] = [];
    const cache = new ModelListCache();
    const connection = connectionTo(
      () => Response.json({ data: [{ id: "a" }, { id: "b" }] }),
      asked,
    );

    expect(await cache.entryOf("b", connection)).toEqual({ id: "b" });
    expect(await cache.entryOf("c", connection)).toBeUndefined();
    expect(asked.map((one) => one.url)).toEqual(["https://gateway.example/v1/models"]);
    expect(asked[0]?.headers.get("authorization")).toBe("Bearer sk-list-key");
    expect(asked[0]?.headers.get("x-team")).toBe("core");
  });

  it("a refused request says the provider and the status", async () => {
    const error: unknown = await fetchModelList(
      connectionTo(() => new Response("no", { status: 503 })),
    ).catch((thrown: unknown) => thrown);
    expectReason(error, "gateway-provider: GET /models answered 503");
  });

  it("an answer of another shape says what is wrong with it", async () => {
    const error: unknown = await fetchModelList(
      connectionTo(() => Response.json({ data: [{ id: 7 }] })),
    ).catch((thrown: unknown) => thrown);
    expectReason(
      error,
      "gateway-provider: GET /models: ✖ Invalid input: expected string, received number\n  → at data[0].id",
    );
  });
});

describe("a provider asked for what it has not", () => {
  const provider = (handler: object | undefined) =>
    asFixture<Parameters<ReturnType<typeof chatOfProviders>>[0]>({
      type: Object,
      handler,
      options: { name: "gateway-provider" },
    });
  const chatOf = chatOfProviders(
    asFixture<Parameters<typeof chatOfProviders>[0]>({ options: {}, connectionFor: () => ({}) }),
  );
  const settings = asFixture<Parameters<typeof chatOf>[1]>({});

  it("says that it does not decide", () => {
    const decide = decideThrough(() => asFixture<Connection>({}));
    expectReason(
      thrownBy(() => decide(provider({}), asFixture<Parameters<typeof decide>[1]>({}))),
      "gateway-provider does not decide",
    );
  });

  it("says that it has no chat models, or that they are not loaded", () => {
    expectReason(
      thrownBy(() => chatOf(provider({}), settings)),
      "gateway-provider has no chat models",
    );
    expectReason(
      thrownBy(() => chatOf(provider(undefined), settings)),
      "gateway-provider: its chat models are not loaded (chatExtensionsFor)",
    );
  });
});
