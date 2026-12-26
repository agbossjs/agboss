/**
 * #1519: the embeddings pieces one by one — what each driver factory keeps, the service's batches and the exact
 * request it hands the gateway, the priced call's refusals, the `Embeddings` base class, the rag-scope collector,
 * the assembly checks' words and the CLI index's services.
 */
import { describe, expect, it } from "vitest";
import { env } from "../../../src/environments/env-readers.js";
import { secret } from "../../../src/environments/secret.js";
import { GcpAuth } from "../../../src/cloud/auth-descriptors.js";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import {
  GeminiEmbeddingsDriver,
  OpenAiCompatibleEmbeddingsDriver,
  VertexGeminiEmbeddingsDriver,
} from "../../../src/models/embeddings/embeddings-drivers.js";
import { driverHandlerOf } from "../../../src/models/model-driver.js";
import { ModelKind } from "../../../src/models/model-kind.js";
import {
  Embeddings,
  LiveEmbeddings,
  collectingRagSpend,
  embeddingServiceOf,
  embeddingServicesOf,
  type EmbeddingService,
  type EmbedOptions,
  type EmbeddedBatch,
} from "../../../src/components/embeddings.js";
import { indexEmbeddingServicesOf } from "../../../src/components/index-embeddings.js";
import { embeddingOf } from "../../../src/llm/embedding-call.js";
import type { EmbedSpec, ModelGateway } from "../../../src/llm/gateway.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import { inRunOnce } from "../../../src/app/idempotency-scope.js";
import { asDeclared } from "../../../src/models/model-pricing.js";
import { checkEmbeddings } from "../../../src/rag/embedding-checks.js";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../../src/rag/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { usd } from "../../../src/units/index.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import {
  GeminiEmbeddingsProvider,
  OpenAiEmbeddingsProvider,
  inStepFrame,
  json,
  present,
  scripted,
} from "./embeddings.fixture.js";

describe("#1519: what each driver factory keeps", () => {
  it("OpenAiCompatibleEmbeddingsDriver: the connection as given, the fields with the batch size, an env base URL described by name", () => {
    const bare = OpenAiCompatibleEmbeddingsDriver({ baseUrl: env("EMB_URL") });
    expect(bare.settings).toStrictEqual({ baseUrl: env("EMB_URL") });
    expect(bare.requestFields).toStrictEqual({});
    expect(bare.describes).toBe("openai-compatible-embeddings $EMB_URL");
    expect("knownModels" in bare).toBe(false);
    const full = OpenAiCompatibleEmbeddingsDriver({
      baseUrl: "https://x.test/v1",
      apiKey: secret("K"),
      headers: { "x-a": "1" },
      requestFields: { truncate: "NONE" },
      maxBatchSize: 1,
      knownModels: ["m"],
    });
    expect(full.settings).toStrictEqual({
      baseUrl: "https://x.test/v1",
      apiKey: secret("K"),
      headers: { "x-a": "1" },
    });
    expect(full.requestFields).toStrictEqual({ truncate: "NONE", maxBatchSize: 1 });
    expect(full.knownModels).toStrictEqual(["m"]);
    expect(Object.isFrozen(full.knownModels)).toBe(true);
    expect(recordedOptionsOf(full)[0]?.decorator).toBe("OpenAiCompatibleEmbeddingsDriver");
  });

  it("GeminiEmbeddingsDriver: AI Studio's URL by default, the key, headers only when given", () => {
    const bare = GeminiEmbeddingsDriver({ apiKey: secret("G") });
    expect(bare.settings).toStrictEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: secret("G"),
    });
    expect(bare.requestFields).toStrictEqual({});
    expect(bare.describes).toBe(
      "gemini-embeddings https://generativelanguage.googleapis.com/v1beta",
    );
    const full = GeminiEmbeddingsDriver({
      apiKey: secret("G"),
      baseUrl: "https://proxy.test",
      headers: { "x-b": "2" },
      maxBatchSize: 2048,
    });
    expect(full.settings).toStrictEqual({
      baseUrl: "https://proxy.test",
      apiKey: secret("G"),
      headers: { "x-b": "2" },
    });
    expect(full.requestFields).toStrictEqual({ maxBatchSize: 2048 });
    expect(recordedOptionsOf(full)[0]?.decorator).toBe("GeminiEmbeddingsDriver");
  });

  it("VertexGeminiEmbeddingsDriver: an identity URL of project and region, the parameters, the endpoint of the region", () => {
    const bare = VertexGeminiEmbeddingsDriver({
      project: env("GCP_PROJECT"),
      location: "europe-west4",
      credentials: secret("C"),
    });
    expect(bare.settings).toStrictEqual({
      baseUrl: "vertex-ai://$GCP_PROJECT/europe-west4",
      apiKey: secret("C"),
      parameters: { project: env("GCP_PROJECT"), location: "europe-west4" },
    });
    expect(bare.describes).toBe("vertex-gemini-embeddings $GCP_PROJECT/europe-west4");
    expect(bare.endpointOf?.({ project: "p", location: "europe-west4" })).toBe(
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/europe-west4/publishers/google",
    );
    const full = VertexGeminiEmbeddingsDriver({
      project: "p",
      location: "global",
      credentials: secret("C"),
      tokenUrl: "https://t.test",
      headers: { "x-c": "3" },
    });
    expect(full.settings).toStrictEqual({
      baseUrl: "vertex-ai://p/global",
      apiKey: secret("C"),
      headers: { "x-c": "3" },
      parameters: { project: "p", location: "global", tokenUrl: "https://t.test" },
    });
    expect(recordedOptionsOf(full)[0]?.decorator).toBe("VertexGeminiEmbeddingsDriver");
    const workload = VertexGeminiEmbeddingsDriver({ project: "p", location: "global" });
    expect("apiKey" in workload.settings).toBe(false);
    expect(() =>
      VertexGeminiEmbeddingsDriver({
        project: "p",
        location: "global",
        auth: GcpAuth.workloadIdentity(),
        credentials: secret("C"),
      }),
    ).toThrow(/^VertexGeminiEmbeddingsDriver: give auth, or credentials/);
  });

  it.each([
    [
      "OpenAiCompatibleEmbeddingsDriver",
      (size: number) => OpenAiCompatibleEmbeddingsDriver({ baseUrl: "u", maxBatchSize: size }),
    ],
    [
      "GeminiEmbeddingsDriver",
      (size: number) => GeminiEmbeddingsDriver({ apiKey: secret("G"), maxBatchSize: size }),
    ],
    [
      "VertexGeminiEmbeddingsDriver",
      (size: number) =>
        VertexGeminiEmbeddingsDriver({
          project: "p",
          location: "l",
          credentials: secret("C"),
          maxBatchSize: size,
        }),
    ],
  ])("%s refuses a batch size outside 1-2048 by its own name", (name, make) => {
    for (const size of [0, 2049, 2.5])
      expect(() => make(size)).toThrow(
        `${name}: maxBatchSize is not a whole number from 1 to 2048`,
      );
    expect(make(1).requestFields).toStrictEqual({ maxBatchSize: 1 });
    expect(make(2048).requestFields).toStrictEqual({ maxBatchSize: 2048 });
  });

  it("each driver's handler speaks its own wire", async () => {
    const answer = json({ data: [{ embedding: [1] }], embeddings: [{ values: [1] }] });
    const cases = [
      [
        OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://o.test", requestFields: { f: 1 } }),
        "https://o.test/embeddings",
      ],
      [
        GeminiEmbeddingsDriver({ apiKey: secret("G"), baseUrl: "https://g.test" }),
        "https://g.test/models/m:batchEmbedContents",
      ],
    ] as const;
    for (const [driver, url] of cases) {
      const stub = scripted([answer]);
      await driverHandlerOf(driver).embed?.({
        model: "m",
        texts: ["a"],
        connection: {
          provider: "p",
          baseUrl: driver.settings.baseUrl as string,
          apiKey: "k",
          fetch: stub.fetch,
          send: stub.fetch,
        },
      });
      expect(stub.seen[0]?.url).toBe(url);
    }
    const stub = scripted([answer]);
    await driverHandlerOf(cases[0][0]).embed?.({
      model: "m",
      texts: ["a"],
      connection: {
        provider: "p",
        baseUrl: "https://o.test",
        apiKey: undefined,
        fetch: stub.fetch,
        send: stub.fetch,
      },
    });
    expect(stub.seen[0]?.body).toMatchObject({ f: 1 });
    expect(
      await driverHandlerOf(
        GeminiEmbeddingsDriver({ apiKey: secret("G"), knownModels: ["x"] }),
      ).capabilities?.("y", {
        provider: "p",
        baseUrl: "u",
        apiKey: "k",
        fetch,
        send: fetch,
      }),
    ).toBeUndefined();
  });
});

/** A service over a fake gateway call that answers one vector per text and records each spec it was handed. */
function fakeService(batch = 2, price?: number) {
  const specs: EmbedSpec[] = [];
  const service: EmbeddingService = {
    target: (model) => ({ model, modelProvider: "p" }),
    batchSize: () => batch,
    priceOf: () =>
      price === undefined ? undefined : { inputPerMillion: usd(price), outputPerMillion: usd(0) },
    call: (spec) => {
      specs.push(spec);
      const usage: UsageRecord = {
        caller: spec.caller,
        model: spec.model,
        provider: "p",
        inputTokens: spec.texts.length,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: usd(spec.texts.length / 10),
        costSource: "price-table" as never,
      };
      return Promise.resolve({ vectors: spec.texts.map(() => new Float32Array([1])), usage });
    },
  };
  return { service, specs };
}

describe("#1519: the service's run", () => {
  it("hands the gateway exactly what was asked: caller, provider, model, texts; dimensions, task and signal only when set", async () => {
    const { service, specs } = fakeService();
    const live = new LiveEmbeddings("docs", service);
    const signal = new AbortController().signal;
    await inStepFrame(() => live.embed("m", ["a"], {}), { signal });
    const bare = present(specs[0]);
    expect(Object.keys(bare)).toStrictEqual([
      "caller",
      "model",
      "modelProvider",
      "texts",
      "signal",
    ]);
    expect([bare.caller, bare.model, bare.modelProvider, bare.texts, bare.signal]).toStrictEqual([
      "embeddings:docs",
      "m",
      "p",
      ["a"],
      signal,
    ]);
    await inStepFrame(() => live.embed("m", ["b"], { dimensions: 3, taskType: "document" }));
    expect(present(specs[1])).toMatchObject({ dimensions: 3, taskType: "document" });
  });

  it("outside a step there is no signal to hand on; a given signal wins over the step's", async () => {
    const { service, specs } = fakeService();
    const live = new LiveEmbeddings("docs", service);
    await collectingRagSpend(() => live.embed("m", ["a"]));
    expect("signal" in present(specs[0])).toBe(false);
    const own = new AbortController().signal;
    await inStepFrame(() => live.embed("m", ["a"], { signal: own }));
    expect(specs[1]?.signal).toBe(own);
  });

  it("splits into requests of the batch size and sums the spend; an empty list makes nothing", async () => {
    const { service, specs } = fakeService(2);
    const live = new LiveEmbeddings("docs", service);
    const run = await inStepFrame(() => live.embed("m", ["a", "b", "c", "d", "e"]));
    expect(specs.map((spec) => spec.texts)).toStrictEqual([["a", "b"], ["c", "d"], ["e"]]);
    expect([
      run.value.tokens,
      run.value.costUsd,
      run.value.usage.length,
      run.usage.length,
    ]).toStrictEqual([5, 0.5, 3, 3]);
    expect(await live.embed("m", [])).toStrictEqual({
      vectors: [],
      tokens: 0,
      costUsd: 0,
      usage: [],
    });
  });

  it("checks each request's worst case: its UTF-8 bytes in tokens, at the input price; unpriced, 0 USD", async () => {
    const asked: unknown[] = [];
    const breachIf = (extra: { usd: number; tokens: number }) => {
      asked.push(extra);
      return undefined;
    };
    await inStepFrame(
      () => new LiveEmbeddings("docs", fakeService(10, 1_000_000).service).embed("m", ["é", "ab"]),
      { breachIf },
    );
    await inStepFrame(
      () => new LiveEmbeddings("docs", fakeService(10).service).embed("m", ["abc"]),
      { breachIf },
    );
    expect(asked).toStrictEqual([
      { usd: 4, tokens: 4 },
      { usd: 0, tokens: 3 },
    ]);
  });

  it("refuses texts that are not all texts and dimensions that are no whole number from 1, by the consumer's name", async () => {
    const live = new LiveEmbeddings("docs", fakeService().service);
    await expect(live.embed("m", ["a", 1] as never)).rejects.toThrow(
      "docs: Embeddings.embed takes a list of texts",
    );
    for (const dimensions of [1.5, 0, -2])
      await expect(live.embed("m", ["a"], { dimensions })).rejects.toThrow(
        "[rag.invalid-dimensions] docs: dimensions is not a whole number from 1",
      );
  });

  it("a closed step's frame is no frame: outside any, the spend has nothing to bill and it fails closed by name", async () => {
    const live = new LiveEmbeddings("docs", fakeService().service);
    let later: Promise<unknown> = Promise.resolve();
    await runInFrame(
      {
        execution: { tenant: {}, signal: new AbortController().signal },
        step: {},
        services: { reportUsage: () => undefined },
      } as never,
      () => {
        later = new Promise((resolve) => setImmediate(resolve)).then(() => live.embed("m", ["a"]));
        return Promise.resolve();
      },
    );
    await expect(later).rejects.toThrow(
      "[spend.outside-step] docs embedded texts outside a step, a tool call or a @Rag's retrieve / index — embed while one runs, so its cost has an execution to be billed to",
    );
  });

  it("inside a runOnce it is refused before anything is sent", async () => {
    const { service, specs } = fakeService();
    const live = new LiveEmbeddings("docs", service);
    await expect(inRunOnce("charge", () => live.embed("m", ["a"]))).rejects.toThrow(
      'Embeddings.embed of docs inside runOnce "charge"',
    );
    expect(specs).toHaveLength(0);
  });

  it("inside a re-run for an undo it is refused by consumer name before anything is sent", async () => {
    const { service, specs } = fakeService();
    const live = new LiveEmbeddings("docs", service);
    await expect(
      runInFrame(
        {
          execution: {
            executionId: "e1",
            tenant: {},
            signal: new AbortController().signal,
            lease: { scopeKey: "s", tenantId: "t", leaseExecutionId: "l", token: 1 },
          },
          step: { isForUndo: true },
          services: { reportUsage: () => undefined },
        } as never,
        () => live.embed("m", ["a"]),
      ),
    ).rejects.toThrow("Embeddings.embed of docs");
    expect(specs).toHaveLength(0);
  });

  it("a LiveEmbeddings is frozen", () => {
    expect(Object.isFrozen(new LiveEmbeddings("docs", undefined))).toBe(true);
  });
});

describe("#1519: the Embeddings base class and the collector", () => {
  class Echo extends Embeddings {
    readonly asked: { texts: readonly string[]; options: EmbedOptions | undefined }[] = [];
    constructor(private readonly vectors: readonly Float32Array[]) {
      super();
    }

    embed(
      _model: string,
      texts: readonly string[],
      options?: EmbedOptions,
    ): Promise<EmbeddedBatch> {
      this.asked.push({ texts, options });
      return Promise.resolve({ vectors: this.vectors, tokens: 1, costUsd: usd(0.5), usage: [] });
    }
  }

  it("embedQuery asks for one query vector and keeps the spend; embedDocuments asks for documents", async () => {
    const echo = new Echo([new Float32Array([7])]);
    const query = await echo.embedQuery("m", "q", { dimensions: 1 });
    await echo.embedDocuments("m", ["a"], { dimensions: 1 });
    expect([[...query.vector], query.tokens, query.costUsd, query.usage]).toStrictEqual([
      [7],
      1,
      0.5,
      [],
    ]);
    expect(echo.asked).toStrictEqual([
      { texts: ["q"], options: { dimensions: 1, taskType: "query" } },
      { texts: ["a"], options: { dimensions: 1, taskType: "document" } },
    ]);
    await expect(new Echo([]).embedQuery("m", "q")).rejects.toThrow(
      "Embeddings: no vector for the query",
    );
  });

  it("a failing pipeline outside any step rethrows its own error; inside a closed one reports nothing", async () => {
    const failure = new Error("boom");
    await expect(
      collectingRagSpend(() => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    const reported: unknown[] = [];
    let later: Promise<unknown> = Promise.resolve();
    await runInFrame(
      {
        execution: { tenant: {}, signal: new AbortController().signal },
        step: {},
        services: { reportUsage: (record: unknown) => reported.push(record) },
      } as never,
      () => {
        later = new Promise((resolve) => setImmediate(resolve)).then(() =>
          collectingRagSpend(async () => {
            await new LiveEmbeddings("docs", fakeService().service).embed("m", ["a"]);
            throw failure;
          }),
        );
        return Promise.resolve();
      },
    );
    await expect(later).rejects.toBe(failure);
    expect(reported).toStrictEqual([]);
  });
});

describe("#1519: the service over a gateway, and the priced call", () => {
  const gateway = (extra: Partial<ModelGateway> = {}): ModelGateway =>
    ({ chatModel: () => undefined, routeTo: () => undefined, ...extra }) as never;

  it("a gateway that does not embed gives no service; one without a batch size, none (#1732)", () => {
    expect(embeddingServiceOf([OpenAiEmbeddingsProvider], gateway(), asDeclared)).toBeUndefined();
    expect(embeddingServicesOf([OpenAiEmbeddingsProvider], gateway(), asDeclared)).toStrictEqual(
      {},
    );
    const service = present(
      embeddingServiceOf(
        [OpenAiEmbeddingsProvider],
        gateway({ embed: () => Promise.reject(new Error("x")) }),
        asDeclared,
      ),
    );
    expect(
      service.batchSize({ model: "m", modelProvider: "openai-embeddings-provider" }),
    ).toBeUndefined();
    expect(service.target("m", OpenAiEmbeddingsProvider)).toStrictEqual({
      model: "m",
      modelProvider: "openai-embeddings-provider",
    });
  });

  it("the priced call refuses a gateway with no embeddings and a model with no price, by caller and provider", async () => {
    const spec = { caller: "embeddings:docs", model: "m", texts: ["a"] };
    await expect(
      embeddingOf(
        { chatModel: () => undefined as never, jevClient: () => Promise.resolve() },
        spec,
      ),
    ).rejects.toThrow("embeddings:docs: this application has no embeddings");
    const embedClient = () => Promise.resolve({ vectors: [new Float32Array([1])], inputTokens: 1 });
    const clients = {
      chatModel: () => undefined as never,
      jevClient: () => Promise.resolve(),
      embedClient,
    };
    await expect(embeddingOf(clients, spec)).rejects.toThrow(
      "embeddings:docs: embedding model m has no price on its provider — a call that cannot be accounted is not sent: price it in the provider's ModelCost.fromPrices table",
    );
    await expect(embeddingOf(clients, { ...spec, modelProvider: "p" })).rejects.toThrow(
      "has no price on p —",
    );
  });

  it("the priced call hands the client what was asked, and the model version only when there is one", async () => {
    const asked: unknown[] = [];
    let version: string | undefined = "v2";
    const clients = {
      chatModel: () => undefined as never,
      jevClient: () => Promise.resolve(),
      pricing: <T>(use: T) => ({ ...use, unpriced: true as const }),
      embedClient: (request: unknown, provider: string | undefined) => {
        asked.push([request, provider]);
        return Promise.resolve({
          vectors: [new Float32Array([1])],
          inputTokens: 2,
          ...(version === undefined ? {} : { modelVersion: version }),
        });
      },
    };
    const signal = new AbortController().signal;
    const first = await embeddingOf(clients, {
      caller: "c",
      model: "m",
      modelProvider: "p",
      texts: ["a"],
      dimensions: 2,
      taskType: "query",
      signal,
    });
    version = undefined;
    const second = await embeddingOf(clients, { caller: "c", model: "m", texts: ["a"] });
    expect(asked).toStrictEqual([
      [{ model: "m", texts: ["a"], dimensions: 2, taskType: "query", signal }, "p"],
      [{ model: "m", texts: ["a"] }, undefined],
    ]);
    expect([first.modelVersion, "modelVersion" in second]).toStrictEqual(["v2", false]);
    expect(first.usage).toMatchObject({
      inputTokens: 2,
      outputTokens: 0,
      costUsd: 0,
      costSource: "unpriced",
    });
  });

  it("the CLI index connects no transport provider: a class with no handler is no embeddings one", () => {
    expect(indexEmbeddingServicesOf([TestModelProvider], {})).toStrictEqual({});
  });
});

/** A class that is no `@ModelProvider`. */
class NotAProvider {
  readonly isProvider = false;
}

describe("#1519: the assembly checks' words", () => {
  const ragWith = (options: Record<string, unknown>) => {
    @Rag({
      name: "docs-rag",
      description: "Docs",
      scope: RagScope.Shared,
      topK: 1,
      ...options,
    })
    class DocsRag extends RagSource {
      protected override retrieve(): RagRetrieval {
        return { results: [] };
      }
    }
    return DocsRag;
  };
  const messagesOf = (options: Record<string, unknown>): readonly string[] => {
    try {
      checkEmbeddings([ragWith(options)]);
      return [];
    } catch (error) {
      return ((error as { violations?: readonly { message: string }[] }).violations ?? []).map(
        (v) => v.message,
      );
    }
  };

  it("each refusal says what was wrong", () => {
    expect(messagesOf({ embeddingModel: "m", dimensions: 8 })).toStrictEqual([]);
    expect(messagesOf({})).toStrictEqual([]);
    expect(messagesOf({ embeddingModel: "m", dimensions: 2.5 })).toStrictEqual([
      expect.stringContaining("docs-rag: dimensions is 2.5, not a whole number from 1"),
    ]);
    expect(messagesOf({ embeddingModel: "m", dimensions: "8" })).toHaveLength(1);
    expect(messagesOf({ dimensions: 8 })).toStrictEqual([
      expect.stringContaining(
        "docs-rag: dimensions 8 without an embeddingModel to ask them of — name the embeddingModel",
      ),
    ]);
    expect(messagesOf({ embeddingModel: 42 })).toStrictEqual([
      expect.stringContaining("docs-rag: embeddingModel is 42, not a model name"),
    ]);
    expect(messagesOf({ embeddingModel: "m", embeddingProvider: NotAProvider })).toStrictEqual([
      expect.stringContaining("docs-rag: embeddingProvider is no @ModelProvider class"),
    ]);
    expect(
      messagesOf({ embeddingModel: "m", embeddingProvider: OpenAiEmbeddingsProvider }),
    ).toStrictEqual([]);
  });

  it("the codes", () => {
    const codesOf = (options: Record<string, unknown>) => {
      try {
        checkEmbeddings([ragWith(options)]);
        return [];
      } catch (error) {
        return ((error as { violations?: readonly { code: string }[] }).violations ?? []).map(
          (v) => v.code,
        );
      }
    };
    expect(codesOf({ embeddingModel: "", embeddingProvider: NotAProvider })).toStrictEqual([
      "rag.invalid-dimensions",
      "model.missing-provider",
    ]);
    expect(ModelKind.Embeddings).toBe("embeddings");
  });
});

describe("#1519: the last edges", () => {
  it("the service's target is the named provider among several, and an unserved model names the use", () => {
    const service = present(
      embeddingServiceOf(
        [OpenAiEmbeddingsProvider, GeminiEmbeddingsProvider],
        {
          chatModel: () => undefined,
          routeTo: () => undefined,
          embed: () => Promise.reject(new Error("x")),
        } as never,
        asDeclared,
      ),
    );
    expect(service.target("m", GeminiEmbeddingsProvider).modelProvider).toBe(
      "gemini-embeddings-provider",
    );
    expect(() => service.target("m")).toThrow(/Embeddings\.embed = m/);
  });

  it("the Vertex AI driver's handler reads its service-account key when asked its capabilities", async () => {
    const handler = driverHandlerOf(
      VertexGeminiEmbeddingsDriver({ project: "p", location: "l", credentials: secret("C") }),
    );
    await expect(
      Promise.resolve().then(() =>
        handler.capabilities?.("m", {
          provider: "p",
          baseUrl: "u",
          apiKey: "not a key",
          fetch,
          send: fetch,
        }),
      ),
    ).rejects.toThrow();
  });

  it("an OpenAI answer's items: one that is no object has no index, an index that is no number is none", async () => {
    const handler = driverHandlerOf(
      OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://o.test" }),
    );
    const connection = (body: unknown) => ({
      provider: "p",
      baseUrl: "https://o.test",
      apiKey: undefined,
      fetch: scripted([json(body)]).fetch,
      send: scripted([json(body)]).fetch,
    });
    await expect(
      handler.embed?.({ model: "m", texts: ["a"], connection: connection({ data: [null] }) }),
    ).rejects.toThrow("openai-compatible-embeddings: the embeddings API sent no vector for text 0");
    const answer = await handler.embed?.({
      model: "m",
      texts: ["a"],
      connection: connection({ data: [{ index: "0", embedding: [3] }] }),
    });
    expect([...present(answer?.vectors[0])]).toStrictEqual([3]);
  });

  it("a class that is no @Rag is refused by the check's own name", () => {
    expect(() => {
      checkEmbeddings([NotAProvider]);
    }).toThrow("workflowOf: NotAProvider is not a @Rag component");
  });
});

describe("#1519: what each embedding violation names", () => {
  const nodesOf = (options: Record<string, unknown>): readonly (readonly string[])[] => {
    @Rag({ name: "nodes-rag", description: "Docs", scope: RagScope.Shared, topK: 1, ...options })
    class NodesRag extends RagSource {
      protected override retrieve(): RagRetrieval {
        return { results: [] };
      }
    }
    try {
      checkEmbeddings([NodesRag]);
      return [];
    } catch (error) {
      return (
        (error as { violations?: readonly { nodes: readonly string[] }[] }).violations ?? []
      ).map((v) => v.nodes);
    }
  };

  it("every violation names the @Rag as its node", () => {
    for (const options of [
      { embeddingModel: "m", dimensions: 0 },
      { dimensions: 4 },
      { embeddingModel: 7 },
      { embeddingModel: "m", embeddingProvider: NotAProvider },
    ])
      expect(nodesOf(options)).toStrictEqual([["nodes-rag"]]);
  });

  it("AI Studio's answer that is no JSON names its dialect", async () => {
    const handler = driverHandlerOf(
      GeminiEmbeddingsDriver({ apiKey: secret("G"), baseUrl: "https://g.test" }),
    );
    await expect(
      handler.embed?.({
        model: "m",
        texts: ["a"],
        connection: {
          provider: "p",
          baseUrl: "https://g.test",
          apiKey: "k",
          fetch: scripted([new Response("<html>")]).fetch,
          send: scripted([new Response("<html>")]).fetch,
        },
      }),
    ).rejects.toThrow("gemini-embeddings: the embeddings API sent an answer that is no JSON");
  });
});
