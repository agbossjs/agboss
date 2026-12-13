import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { AnthropicHandler } from "../../../src/models/anthropic/anthropic-handler.js";
import { capabilitiesOf } from "../../../src/models/anthropic/anthropic-models.js";
import { CachedPart, CacheRetention, ReasoningEffort } from "../../../src/models/index.js";
import { fakeConnection } from "./anthropic.fixture.js";

const claude = {
  id: "claude-new",
  type: "model",
  capabilities: {
    image_input: { supported: true },
    pdf_input: { supported: true },
    thinking: {
      supported: true,
      types: { enabled: { supported: false }, adaptive: { supported: true } },
    },
    effort: {
      supported: true,
      low: { supported: true },
      medium: { supported: true },
      high: { supported: true },
      xhigh: { supported: true },
      max: { supported: true },
    },
  },
};

describe("#1517: what the API says a model supports", () => {
  it("reads inputs, thinking and effort levels from the model's capabilities", () => {
    expect(capabilitiesOf(claude)).toEqual({
      model: "claude-new",
      inputs: ["text", "image", "file"],
      parameters: ["temperature", "max_tokens"],
      reasoning: {
        supported: true,
        efforts: [
          ReasoningEffort.Low,
          ReasoningEffort.Medium,
          ReasoningEffort.High,
          ReasoningEffort.ExtraHigh,
        ],
        budget: false,
        effortWithBudget: false,
        canTurnOff: true,
      },
      promptCaching: {
        supported: true,
        retentions: [CacheRetention.FiveMinutes, CacheRetention.OneHour],
        cachedParts: Object.values(CachedPart),
      },
    });
  });

  it("declares only what an entry says: text alone, no thinking, no effort", () => {
    const entry = capabilitiesOf({
      id: "old",
      capabilities: {
        image_input: { supported: false },
        pdf_input: {},
        thinking: { supported: false },
      },
    });

    expect(entry.inputs).toEqual(["text"]);
    expect(entry.reasoning).toEqual({
      supported: false,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    });
    expect(capabilitiesOf({ id: "bare" })).not.toHaveProperty("inputs");
    expect(capabilitiesOf({ id: "bare" })).not.toHaveProperty("reasoning");
    expect(
      capabilitiesOf({
        id: "x",
        capabilities: { thinking: { supported: true, types: { enabled: { supported: true } } } },
      }).reasoning,
    ).toMatchObject({ budget: true, efforts: [] });
    expect(capabilitiesOf({ id: "x", capabilities: "no" })).not.toHaveProperty("inputs");
  });
});

describe("#1517: the model list", () => {
  const page = (data: unknown[], more?: string) =>
    Response.json({ data, has_more: more !== undefined, last_id: more ?? null });

  it("pages through GET /v1/models with the key and the version, and answers a model's capabilities", async () => {
    const { connection, sent } = fakeConnection([page([{ id: "a" }], "a"), page([claude])]);
    const handler = new AnthropicHandler({ anthropicVersion: "2023-06-01", betas: [] });

    const found = await handler.capabilities("claude-new", {
      ...connection,
      headers: { "x-team": "t" },
    });

    expect(found?.model).toBe("claude-new");
    expect(sent.map((request) => request.url)).toEqual([
      "https://api.anthropic.test/v1/models?limit=1000",
      "https://api.anthropic.test/v1/models?limit=1000&after_id=a",
    ]);
    expect(sent[0]?.headers).toMatchObject({
      "x-api-key": "sk-ant-test",
      "anthropic-version": "2023-06-01",
      "x-team": "t",
    });
    // fetched once: the next ask is the cache's
    expect(await handler.capabilities("nope", connection)).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  it("serves no model it does not list, and omits the key without one", async () => {
    const { connection, sent } = fakeConnection([page([{ id: 1 }, "x", { id: "ok" }])]);
    const handler = new AnthropicHandler({ anthropicVersion: "v", betas: [] });

    expect(await handler.capabilities("2", { ...connection, apiKey: undefined })).toBeUndefined();
    expect(await handler.capabilities("ok", connection)).toMatchObject({ model: "ok" });
    expect(sent[0]?.headers).not.toHaveProperty("x-api-key");
  });

  it("does not double the slash of a base URL that ends with one, and takes a body of any other shape as no list", async () => {
    const odd = fakeConnection([
      Response.json([]),
      Response.json({ data: "x" }),
      page([{ id: "a" }, null, { id: 5 }, "x", { name: "no id" }]),
    ]);
    const handler = new AnthropicHandler({ anthropicVersion: "v", betas: [] });
    const connection = { ...odd.connection, baseUrl: "https://api.anthropic.test/" };

    await expect(handler.capabilities("a", connection)).rejects.toThrow(
      "answered no list of models",
    );
    await expect(handler.capabilities("a", connection)).rejects.toThrow(
      "answered no list of models",
    );
    expect(await handler.capabilities("a", connection)).toMatchObject({ model: "a" });
    // an entry is an object that names a model: its id is read as the text it is; one with none is no model
    expect(await handler.capabilities("5", connection)).toMatchObject({ model: "5" });
    expect(await handler.capabilities("undefined", connection)).toBeUndefined();
    expect(await handler.capabilities("x", connection)).toBeUndefined();
    expect(odd.sent[0]?.url).toBe("https://api.anthropic.test/v1/models?limit=1000");
  });

  it("asks for another page only when it says there is one, and names it", async () => {
    const { connection, sent } = fakeConnection([
      Response.json({ data: [{ id: "a" }], has_more: false, last_id: "a" }),
    ]);

    await new AnthropicHandler({ anthropicVersion: "v", betas: [] }).capabilities("a", connection);

    expect(sent).toHaveLength(1);
  });

  it("stops at the last page even when it says more", async () => {
    const { connection, sent } = fakeConnection([
      Response.json({ data: [{ id: "a" }], has_more: true }),
    ]);

    await new AnthropicHandler({ anthropicVersion: "v", betas: [] }).capabilities("a", connection);

    expect(sent).toHaveLength(1);
  });

  it("fails closed on a status or a body that is no list, and asks again after a failure", async () => {
    const { connection, sent } = fakeConnection([
      new Response("", { status: 401 }),
      Response.json({ nope: 1 }),
      page([{ id: "a" }]),
    ]);
    const handler = new AnthropicHandler({ anthropicVersion: "v", betas: [] });

    await expect(handler.capabilities("a", connection)).rejects.toThrow(
      "GET /v1/models answered 401",
    );
    await expect(handler.capabilities("a", connection)).rejects.toThrow(
      "answered no list of models",
    );
    expect(await handler.capabilities("a", connection)).toMatchObject({ model: "a" });
    expect(sent).toHaveLength(3);
    expect(ConfigError.ModelProvider).toBeDefined();
  });

  it("does not page for ever", async () => {
    const { connection, sent } = fakeConnection([() => page([], "again")]);

    await new AnthropicHandler({ anthropicVersion: "v", betas: [] }).capabilities("a", connection);

    expect(sent).toHaveLength(50);
  });
});
