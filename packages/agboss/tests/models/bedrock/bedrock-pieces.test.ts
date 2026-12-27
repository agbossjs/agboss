/**
 * #1618 AC1 and AC3: the Bedrock driver's file parts, its transport's retry and its embeddings' dialects, edge by edge.
 */
import { describe, expect, it } from "vitest";
import { AwsCredentialSource } from "../../../src/cloud/aws-credentials.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { blockOfPart, type ModelBlobPart } from "../../../src/models/content.js";
import { BedrockError } from "../../../src/models/bedrock/bedrock-errors.js";
import { BedrockEmbeddingsHandler } from "../../../src/models/bedrock/bedrock-embeddings.js";
import { wireBlockOfPart, partBlockOf } from "../../../src/models/bedrock/bedrock-parts.js";
import { BedrockTransport } from "../../../src/models/bedrock/bedrock-transport.js";
import { ModelProviderInputError } from "../../../src/models/transport/input-error.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import {
  BASE_URL,
  KEYS,
  REGION,
  apiError,
  converse,
  drain,
  eventStream,
  exceptionFrame,
  fakeConnection,
} from "./bedrock.fixture.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/index.js";

/** Keys held in secrets: the descriptor of a driver that signs with keys. */
const KEYS_AUTH = AwsAuth.credentials({
  accessKeyId: secret("AWS_ACCESS_KEY_ID"),
  secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
});

const part = (
  kind: ModelBlobPart["kind"],
  mediaType: string,
  filename?: string,
): ModelBlobPart => ({
  kind,
  mediaType,
  data: "QQ==",
  ...(filename === undefined ? {} : { filename }),
});

describe("#1618 AC1: the parts Converse reads", () => {
  it.each([
    ["image/jpeg", "jpeg"],
    ["image/png", "png"],
    ["image/gif", "gif"],
    ["image/webp", "webp"],
  ])("%s is an image of format %s", (mediaType, format) => {
    expect(wireBlockOfPart(part("image", mediaType))).toEqual({
      image: { format, source: { bytes: "QQ==" } },
    });
  });

  it.each([
    ["application/pdf", "pdf"],
    ["text/csv", "csv"],
    ["application/msword", "doc"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
    ["application/vnd.ms-excel", "xls"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
    ["text/html", "html"],
    ["text/plain", "txt"],
    ["text/markdown", "md"],
  ])("%s is a document of format %s", (mediaType, format) => {
    expect(wireBlockOfPart(part("file", mediaType, "x.bin"))).toEqual({
      document: { format, name: "x", source: { bytes: "QQ==" } },
    });
  });

  it.each([
    ["video/mp4", "mp4"],
    ["video/quicktime", "mov"],
    ["video/x-matroska", "mkv"],
    ["video/webm", "webm"],
    ["video/x-flv", "flv"],
    ["video/mpeg", "mpeg"],
    ["video/x-ms-wmv", "wmv"],
    ["video/3gpp", "three_gp"],
  ])("%s is a video of format %s", (mediaType, format) => {
    expect(wireBlockOfPart(part("video", mediaType))).toEqual({
      video: { format, source: { bytes: "QQ==" } },
    });
  });

  it("a document's name has the letters, digits, spaces, hyphens and brackets Converse takes, its extension off", () => {
    const name = (filename: string | undefined) =>
      (wireBlockOfPart(part("file", "application/pdf", filename)) as { document: { name: string } })
        .document.name;

    expect(name("Q3 report.final.pdf")).toBe("Q3 report.final".replace(".", " "));
    expect(name("a_b@c#d.pdf")).toBe("a b c d");
    expect(name("keep-(this) [too].pdf")).toBe("keep-(this) [too]");
    expect(name("  many   spaces .txt")).toBe("many spaces");
    expect(name("---.pdf")).toBe("---");
    expect(name("@@@.pdf")).toBe("document");
    expect(name(undefined)).toBe("document");
    expect(name("")).toBe("document");
    expect(name("noextension")).toBe("noextension");
  });

  it("a part of a kind or type it cannot take is an input the model cannot take, naming both", () => {
    const refusal = (blob: ModelBlobPart) => {
      try {
        wireBlockOfPart(blob);
      } catch (error) {
        return error as ModelProviderInputError;
      }
      return undefined;
    };

    expect(refusal(part("audio", "audio/mpeg"))).toMatchObject({
      kind: "audio",
      mediaType: "audio/mpeg",
    });
    expect(refusal(part("image", "image/tiff"))).toMatchObject({
      kind: "image",
      mediaType: "image/tiff",
    });
    expect(refusal(part("file", "application/zip"))).toBeInstanceOf(ModelProviderInputError);
    // a kind is told by its own type: a PDF sent as an image, an image as a file, are not what they say
    expect(refusal(part("image", "application/pdf"))).toBeInstanceOf(ModelProviderInputError);
    expect(refusal(part("file", "image/png"))).toBeInstanceOf(ModelProviderInputError);
    expect(refusal(part("video", "image/png"))).toBeInstanceOf(ModelProviderInputError);
    expect(refusal(part("image", "video/mp4"))).toBeInstanceOf(ModelProviderInputError);
  });

  it("a block that is no part is no block of the wire", () => {
    expect(partBlockOf({ type: "text", text: "x" })).toBeUndefined();
    expect(partBlockOf("x")).toBeUndefined();
    expect(partBlockOf(blockOfPart(part("image", "image/png")))).toEqual({
      image: { format: "png", source: { bytes: "QQ==" } },
    });
  });
});

describe("#1618 AC1: the transport", () => {
  const transportOver = (
    replies: Parameters<typeof fakeConnection>[0],
    extra: {
      baseUrl?: string;
      headers?: Record<string, string>;
      secretValues?: () => readonly string[];
      sessionToken?: string;
    } = {},
  ) => {
    const { connection, sent } = fakeConnection(replies);
    const clock = new VirtualClock();
    const source = new AwsCredentialSource({
      auth: {
        kind: "credentials",
        keys: {
          ...KEYS,
          ...(extra.sessionToken === undefined ? {} : { sessionToken: extra.sessionToken }),
        },
      },
      region: REGION,
      environment: {},
      fetch: connection.fetch,
      clock,
    });
    const transport = new BedrockTransport({
      baseUrl: extra.baseUrl ?? BASE_URL,
      region: REGION,
      fetch: connection.fetch,
      source,
      headers: extra.headers,
      secretValues: extra.secretValues,
      clock,
    });
    return { transport, sent, source };
  };
  const call = { model: "m:1", operation: "converse" as const, body: "{}" };

  it("scrubs echoed credentials, secret values and session tokens from stream exception frames, and leaves plain text when no secretValues are given", async () => {
    const withSecrets = transportOver(
      [
        eventStream([
          exceptionFrame(
            "validationException",
            `bad ${KEYS.accessKeyId} ${KEYS.secretAccessKey} extra-secret session-tok`,
          ),
        ]),
      ],
      {
        secretValues: () => ["extra-secret"],
        sessionToken: "session-tok",
      },
    );
    const scrubbed = await drain(withSecrets.transport.events({ model: "m:1", body: "{}" })).catch(
      (error: unknown) => error,
    );
    expect(scrubbed).toBeInstanceOf(BedrockError);
    expect((scrubbed as Error).message).not.toContain(KEYS.accessKeyId);
    expect((scrubbed as Error).message).not.toContain(KEYS.secretAccessKey);
    expect((scrubbed as Error).message).not.toContain("extra-secret");
    expect((scrubbed as Error).message).not.toContain("session-tok");

    const plain = transportOver([
      eventStream([exceptionFrame("validationException", "Stryker was here")]),
    ]);
    const untouched = await drain(plain.transport.events({ model: "m:1", body: "{}" })).catch(
      (error: unknown) => error,
    );
    expect((untouched as Error).message).toBe("Stryker was here");
  });

  it("keys the service says are expired are dropped and the call is made again once; a second refusal is the call's", async () => {
    const { transport, sent } = transportOver([
      apiError(403, "ExpiredTokenException"),
      apiError(403, "ExpiredTokenException"),
    ]);

    const failure = await transport.post(call).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BedrockError);
    expect(failure).toMatchObject({ status: 403, type: "ExpiredTokenException" });
    expect(sent).toHaveLength(2);
  });

  it("any other refusal is thrown at once, the keys kept", async () => {
    const { transport, sent } = transportOver([
      apiError(403, "AccessDeniedException"),
      converse([{ text: "x" }]),
    ]);

    await expect(transport.post(call)).rejects.toMatchObject({ type: "AccessDeniedException" });
    expect(sent).toHaveLength(1);
  });

  it("a success is returned as it is; custom headers are sent and signed, the model's id is one path segment", async () => {
    const { transport, sent } = transportOver([converse([{ text: "x" }])], {
      headers: { "x-team": "a" },
    });

    const response = await transport.post({ ...call, operation: "invoke" });

    expect(response.ok).toBe(true);
    expect(sent[0]?.url).toBe(`${BASE_URL}/model/m%3A1/invoke`);
    expect(sent[0]?.headers["x-team"]).toBe("a");
    expect(sent[0]?.headers.accept).toBe("application/json");
    expect(sent[0]?.headers.authorization).toContain(
      "SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-team",
    );
  });

  it("a proxy's path prefix is kept, its port is in the signed host", async () => {
    const { transport, sent } = transportOver([converse([{ text: "x" }])], {
      baseUrl: "http://proxy.test:8080/aws/",
    });

    await transport.post(call);

    expect(sent[0]?.url).toBe("http://proxy.test:8080/aws/model/m%3A1/converse");
  });

  it("the caller's signal goes to the request", async () => {
    const { transport } = transportOver([converse([{ text: "x" }])]);
    const stop = new AbortController();
    stop.abort(new Error("cancelled"));

    const { connection } = fakeConnection([]);
    const aborting = new BedrockTransport({
      baseUrl: BASE_URL,
      region: REGION,
      fetch: (_url, init) =>
        init?.signal?.aborted === true
          ? Promise.reject(new Error("aborted"))
          : Promise.resolve(new Response()),
      source: new AwsCredentialSource({
        auth: { kind: "credentials", keys: KEYS },
        region: REGION,
        environment: {},
        fetch: connection.fetch,
      }),
    });

    await expect(aborting.post({ ...call, signal: stop.signal })).rejects.toThrow("aborted");
    expect((await transport.post(call)).status).toBe(200);
  });
});

describe("#1618 AC3: the embeddings' dialects, edge by edge", () => {
  const handlerOver = (
    replies: Parameters<typeof fakeConnection>[0],
    options: { models?: readonly string[]; normalize?: boolean } = {},
  ) => {
    const { connection, sent } = fakeConnection(replies);
    const handler = new BedrockEmbeddingsHandler(
      { auth: KEYS_AUTH },
      options.models,
      options.normalize ?? true,
    );
    const embed = (request: {
      model: string;
      texts: readonly string[];
      dimensions?: number;
      taskType?: "query" | "document";
      signal?: AbortSignal;
    }) =>
      handler.embed({
        ...request,
        connection: { ...connection, secrets: { accessKeyId: "K", secretAccessKey: "S" } },
      });
    return { embed, sent, handler };
  };
  const json = (body: unknown, headers: Record<string, string> = {}) =>
    Response.json(body, { headers });

  it("no texts is no request; a model of no embedding family is refused; its capabilities need the family and a listed model", async () => {
    const { embed, sent, handler } = handlerOver([], { models: ["amazon.titan-embed-text-v2:0"] });

    expect(await embed({ model: "amazon.titan-embed-text-v2:0", texts: [] })).toEqual({
      vectors: [],
      inputTokens: 0,
    });
    await expect(embed({ model: "anthropic.claude", texts: ["a"] })).rejects.toThrow(
      /no known embedding family for anthropic.claude/,
    );
    expect(sent).toHaveLength(0);
    expect(await handler.capabilities("amazon.titan-embed-text-v2:0")).toEqual({
      model: "amazon.titan-embed-text-v2:0",
      inputs: ["text"],
    });
    expect(await handler.capabilities("amazon.titan-embed-text-v1")).toBeUndefined();
    expect(await handlerOver([]).handler.capabilities("amazon.titan-embed-text-v1")).toBeDefined();
    expect(await handlerOver([]).handler.capabilities("us.cohere.embed-v4:0")).toBeDefined();
    expect(
      await handlerOver([]).handler.capabilities("amazon.nova-2-multimodal-embeddings-v1:0"),
    ).toBeDefined();
    expect(await handlerOver([]).handler.capabilities("amazon.nova-pro-v1:0")).toBeUndefined();
  });

  it("Titan v1 takes no normalize; dimensions asked are sent, for the provider to take or refuse", async () => {
    const { embed, sent } = handlerOver([
      json({ embedding: [1, 2], inputTextTokenCount: 2 }),
      json({ embedding: [1, 2], inputTextTokenCount: 2 }),
    ]);

    await embed({ model: "amazon.titan-embed-text-v1", texts: ["a"] });
    await embed({ model: "amazon.titan-embed-text-v1", texts: ["a"], dimensions: 2 });

    expect(sent[0]?.body).toEqual({ inputText: "a" });
    expect(sent[1]?.body).toEqual({ inputText: "a", dimensions: 2 });
  });

  it("Titan v2 sends dimensions when asked and not otherwise; a cross-region profile is the same model", async () => {
    const { embed, sent } = handlerOver(
      [() => json({ embedding: [1, 2, 3], inputTextTokenCount: 1 })],
      { normalize: false },
    );

    await embed({ model: "us.amazon.titan-embed-text-v2:0", texts: ["a"] });
    await embed({ model: "amazon.titan-embed-text-v2:0", texts: ["a"], dimensions: 3 });

    expect(sent[0]?.body).toEqual({ inputText: "a", normalize: false });
    expect(sent[1]?.body).toEqual({ inputText: "a", normalize: false, dimensions: 3 });
  });

  it("a batch is one request a text in order; a text without a count is estimated, the others count what they reported", async () => {
    const { embed } = handlerOver([
      () => json({ embedding: [1], inputTextTokenCount: 5 }),
      () => json({ embedding: [2] }),
      () => json({ embedding: [3], inputTextTokenCount: 7 }),
    ]);

    const answer = await embed({
      model: "amazon.titan-embed-text-v2:0",
      texts: ["abc", "defghi", "j"],
    });

    expect(answer.vectors.map((vector) => [...vector])).toEqual([[1], [2], [3]]);
    // the second text estimated, one token per three bytes: 5 + 2 + 7
    expect(answer.inputTokens).toBe(14);
  });

  it("a count from the header serves where the body has none; the body's count wins", async () => {
    const { embed } = handlerOver([
      () => json({ embedding: [1] }, { "x-amzn-bedrock-input-token-count": "9" }),
      () =>
        json(
          { embedding: [1], inputTextTokenCount: 3 },
          { "x-amzn-bedrock-input-token-count": "9" },
        ),
    ]);

    expect((await embed({ model: "amazon.titan-embed-text-v2:0", texts: ["a"] })).inputTokens).toBe(
      9,
    );
    expect((await embed({ model: "amazon.titan-embed-text-v2:0", texts: ["a"] })).inputTokens).toBe(
      3,
    );
  });

  it("a count that is no number in the header is no count", async () => {
    const { embed } = handlerOver([
      () => json({ embedding: [1] }, { "x-amzn-bedrock-input-token-count": "many" }),
    ]);

    expect(
      (await embed({ model: "amazon.titan-embed-text-v2:0", texts: ["abc"] })).inputTokens,
    ).toBe(1);
  });

  it("an aborted signal stops a batch before its next text", async () => {
    const { embed, sent } = handlerOver([() => json({ embedding: [1], inputTextTokenCount: 1 })]);
    const stop = new AbortController();
    stop.abort(new Error("cancelled"));

    await expect(
      embed({ model: "amazon.titan-embed-text-v2:0", texts: ["a", "b"], signal: stop.signal }),
    ).rejects.toThrow("cancelled");
    expect(sent).toHaveLength(0);
  });

  it("an answer that is no JSON, or holds no vector, is refused naming the dialect", async () => {
    for (const reply of [
      new Response("nope"),
      json({}),
      json({ embedding: [] }),
      json({ embedding: ["x"] }),
    ]) {
      const { embed } = handlerOver([reply]);

      await expect(embed({ model: "amazon.titan-embed-text-v2:0", texts: ["a"] })).rejects.toThrow(
        ConfigError.ModelProvider,
      );
    }
    await expect(
      handlerOver([new Response("nope")]).embed({
        model: "amazon.titan-embed-text-v2:0",
        texts: ["a"],
      }),
    ).rejects.toThrow(/^bedrock-embeddings: the embeddings API sent an answer that is no JSON/);
  });

  it("Nova: a query is retrieved by TEXT_RETRIEVAL, a document indexed GENERIC_INDEX, no dimension unless asked", async () => {
    const reply = () => json({ embeddings: [{ embeddingType: "TEXT", embedding: [1, 2] }] });
    const { embed, sent } = handlerOver([reply]);

    await embed({
      model: "amazon.nova-2-multimodal-embeddings-v1:0",
      texts: ["a"],
      taskType: "query",
    });
    await embed({ model: "amazon.nova-2-multimodal-embeddings-v1:0", texts: ["b"] });

    const purpose = (index: number) =>
      (sent[index]?.body as { singleEmbeddingParams: Record<string, unknown> })
        .singleEmbeddingParams;
    expect(purpose(0).embeddingPurpose).toBe("TEXT_RETRIEVAL");
    expect(purpose(1).embeddingPurpose).toBe("GENERIC_INDEX");
    expect(purpose(1)).not.toHaveProperty("embeddingDimension");
    for (const bad of [{}, { embeddings: [] }, { embeddings: [{}] }, { embeddings: "x" }])
      await expect(
        handlerOver([json(bad)]).embed({
          model: "amazon.nova-2-multimodal-embeddings-v1:0",
          texts: ["a"],
        }),
      ).rejects.toThrow(ConfigError.ModelProvider);
  });

  it("Cohere: a text list in one request; the vectors of either shape; no dimension unless asked", async () => {
    const { embed, sent } = handlerOver([
      () =>
        json({
          embeddings: [
            [1, 2],
            [3, 4],
          ],
        }),
      () => json({ embeddings: { float: [[1, 2]] } }),
      () => json({ embeddings: { int8: [[1, 2]] } }),
    ]);

    const plain = await embed({ model: "cohere.embed-english-v3", texts: ["a", "b"] });
    await embed({ model: "cohere.embed-v4:0", texts: ["a"], dimensions: 2 });

    expect(plain.vectors).toHaveLength(2);
    expect(sent[0]?.body).not.toHaveProperty("output_dimension");
    expect(sent[1]?.body.output_dimension).toBe(2);
    await expect(embed({ model: "cohere.embed-english-v3", texts: ["a"] })).rejects.toThrow(
      /no embeddings/,
    );
  });

  it("a count of zero tokens is a count", async () => {
    const { embed } = handlerOver([() => json({ embedding: [1], inputTextTokenCount: 0 })]);

    expect(
      (await embed({ model: "amazon.titan-embed-text-v2:0", texts: ["abcdef"] })).inputTokens,
    ).toBe(0);
  });
});
