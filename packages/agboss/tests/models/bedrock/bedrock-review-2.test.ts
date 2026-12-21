/**
 * #1618 second review, Bedrock: each attempt of the provider's fetch is signed again (a retry, or a wait in the
 * rate limit's queue, never sends a signature that has aged); what is signed is what goes on the wire; and the
 * answers are read within a bound.
 */
import { describe, expect, it } from "vitest";
import { signAwsRequest } from "../../../src/cloud/aws-sigv4.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/index.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { BedrockEmbeddingsHandler } from "../../../src/models/bedrock/bedrock-embeddings.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { BedrockError, errorOfResponse } from "../../../src/models/bedrock/bedrock-errors.js";
import { MOST_ANSWER_BYTES, MOST_ERROR_BYTES } from "../../../src/models/bedrock/bedrock-errors.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { ModelFailure, RetryPolicy } from "../../../src/models/index.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";
import { advanceUntil } from "../slow-provider.js";
import { milliseconds } from "../time.js";
import {
  BASE_URL,
  KEYS,
  MODEL,
  REGION,
  chatOn,
  converse,
  fakeConnection,
} from "./bedrock.fixture.js";

const KEYS_AUTH = AwsAuth.credentials({
  accessKeyId: secret("AWS_ACCESS_KEY_ID"),
  secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
});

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

describe("#1618 review 2 (M2): each attempt is signed again", () => {
  it("a retry after a long wait goes with a new x-amz-date and a new signature", async () => {
    const clock = new VirtualClock();
    const { connection, sent } = fakeConnection([
      new Response("busy", { status: 503 }),
      converse([{ text: "hi" }]),
    ]);
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "bedrock-test",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 10,
        failureWindow: seconds(600),
        openDuration: seconds(600),
      }),
    );
    const fetchOf = resilientFetch(
      {
        provider: "bedrock-test",
        timeout: seconds(20),
        maxStreamDuration: minutes(1),
        retryPolicy: RetryPolicy.fixed({
          maxAttempts: 2,
          delay: seconds(30),
          retryOn: [ModelFailure.ServerError],
        }),
        breaker,
        clock,
      },
      connection.fetch,
    );
    const resilient: ProviderConnection = { ...connection, clock, fetch: fetchOf };

    await advanceUntil(clock, chatOn(resilient, { clock }).invoke([new HumanMessage("hi")]));

    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    expect(second?.headers["x-amz-date"]).not.toBe(first?.headers["x-amz-date"]);
    expect(second?.headers.authorization).not.toBe(first?.headers.authorization);
    // thirty seconds apart: each signed at the time it was sent
    expect(
      Date.parse(
        (second?.headers["x-amz-date"] ?? "").replace(
          /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
          "$1-$2-$3T$4:$5:$6Z",
        ),
      ) -
        Date.parse(
          (first?.headers["x-amz-date"] ?? "").replace(
            /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
            "$1-$2-$3T$4:$5:$6Z",
          ),
        ),
    ).toBeGreaterThanOrEqual(30_000);
    expect(milliseconds(1)).toBe(1);
  });
});

describe("#1618 review 2 (L5): what is signed is what goes on the wire", () => {
  /** The signature AWS would compute from the headers the request carried. */
  function serverSignatureOf(headers: Readonly<Record<string, string>>, url: string, body: string) {
    const target = new URL(url);
    const own = Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) =>
          !["authorization", "x-amz-date", "x-amz-content-sha256", "x-amz-security-token"].includes(
            name,
          ),
      ),
    );
    return signAwsRequest(
      {
        method: "POST",
        host: target.host,
        path: target.pathname,
        headers: own,
        body,
        service: "bedrock",
        region: REGION,
        now: new Date(
          (headers["x-amz-date"] ?? "").replace(
            /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
            "$1-$2-$3T$4:$5:$6Z",
          ),
        ),
      },
      KEYS,
    ).authorization;
  }

  it("names that clash in case are one header (the driver's wins), and a value is signed as it is sent", async () => {
    const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);
    const chat = chatOn({
      ...connection,
      headers: {
        "X-Trace": "a",
        "x-trace": "b",
        "Content-Type": "text/plain",
        "x-space": "  one two  ",
      },
    });

    await chat.invoke([new HumanMessage("hi")]);
    const [request] = sent;
    if (request === undefined) throw new Error("no request was sent");
    const { headers } = request;

    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-trace"]).toBe("b");
    expect(headers.authorization).toBe(serverSignatureOf(headers, request.url, request.bodyText));
    expect(headers.authorization).toContain(
      "SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-space;x-trace,",
    );
  });
});

describe("#1618 review 2 (L1): answers read within a bound", () => {
  it("an error's body past the bound is no body: the error says its status", async () => {
    const error = await errorOfResponse(
      new Response(bodyOf(MOST_ERROR_BYTES + 1), {
        status: 400,
        headers: { "x-amzn-errortype": "ValidationException" },
      }),
    );
    const small = await errorOfResponse(
      Response.json({ message: "bad" }, { status: 400, headers: { "x-amzn-errortype": "X" } }),
    );

    expect(error).toBeInstanceOf(BedrockError);
    expect(error.message).toBe("the API answered 400");
    expect(small.message).toBe("bad");
    expect(MOST_ERROR_BYTES).toBe(1_048_576);
  });

  it("an embeddings answer past the bound fails the call, named by its dialect", async () => {
    const { connection } = fakeConnection([
      () => new Response(bodyOf(MOST_ANSWER_BYTES + 1), { status: 200 }),
    ]);
    const handler = new BedrockEmbeddingsHandler({ auth: KEYS_AUTH }, undefined, true);

    await expect(
      handler.embed({
        model: "amazon.titan-embed-text-v2:0",
        texts: ["a"],
        connection: { ...connection, secrets: { accessKeyId: "K", secretAccessKey: "S" } },
      }),
    ).rejects.toThrow(
      `bedrock-embeddings: the embeddings API answered more than ${String(MOST_ANSWER_BYTES)} bytes`,
    );
  });

  it("a Converse answer past the bound fails the call, read no further", async () => {
    const { connection } = fakeConnection([
      () =>
        new Response(bodyOf(MOST_ANSWER_BYTES + 1), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ]);

    await expect(chatOn(connection).invoke([new HumanMessage("hi")])).rejects.toThrow(
      `Bedrock's Converse answered more than ${String(MOST_ANSWER_BYTES)} bytes`,
    );
    expect(MOST_ANSWER_BYTES).toBe(64 * 1024 * 1024);
    expect(MODEL.length).toBeGreaterThan(0);
    expect(BASE_URL.startsWith("https:")).toBe(true);
  });
});
