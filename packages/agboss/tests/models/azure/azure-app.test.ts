/**
 * #1618 AC2 and AC4, end to end: an agent on `AzureOpenAIDriver` with `AzureAuth.entraId()` (a managed identity)
 * runs a tool loop, streams over SSE past Azure's prompt-filter chunk, and is charged to the token — cached
 * tokens included; the canonical `gpt-4.1` is mapped to the resource's deployment; `agboss check` asks for no key.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/app/types.js";
import { ExecutionStatus } from "../../../src/app/types.js";
import { applicationOf } from "../../../src/application/assemble.js";
import {
  referencedVariablesOf,
  unsetVariablesOf,
} from "../../../src/application/referenced-variables.js";
import { nameOf } from "../../../src/components/name-of.js";
import { StreamEventKind, type ExecutionStreamEvent } from "../../../src/run/types.js";
import { ChatStart } from "../../channels/approval.workflow.js";
import { execute } from "../../helpers/flow.js";
import { appWithKeys } from "../gateway.js";
import {
  FILTER_CHUNK,
  completion,
  delta,
  finish,
  stream,
  toolDelta,
  usageChunk,
  usageOf,
} from "./azure.fixture.js";
import { AzureApplication, AzureFinish, AzureStart } from "./azure-app.workflow.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const ENV = {
  AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com",
  AZURE_DEPLOYMENT: "corp-gpt41",
};

interface Seen {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

/** A fake Azure: the instance metadata service's token, and the completions `replies` in order (the last repeats). */
function azure(replies: readonly (() => Response)[]) {
  const seen: Seen[] = [];
  const tokens: string[] = [];
  const fetch = (
    url: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const text = url instanceof Request ? url.url : url.toString();
    if (text.startsWith("http://169.254.169.254/metadata/identity/oauth2/token")) {
      tokens.push(text);
      return Promise.resolve(Response.json({ access_token: "msi-token", expires_in: "3600" }));
    }
    seen.push({
      url: text,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >,
    });
    const reply = replies[Math.min(seen.length - 1, replies.length - 1)];
    return Promise.resolve((reply ?? (() => new Response("", { status: 500 })))());
  };
  return { fetch, seen, tokens };
}

const call = (id: string, name: string, args: string) => ({
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
});

describe("#1618 AC2: an agent on AzureOpenAIDriver runs tools and answers with a DTO", () => {
  it("the loop ends in the DTO; the canonical model is the deployment of the resource, the bearer a managed identity's, and cached tokens are exact", async () => {
    const stub = azure([
      () =>
        completion(
          call("c1", "azure-clause-text-tool", '{"number":"4.2"}'),
          { usage: usageOf({ prompt_tokens: 100, completion_tokens: 20 }) },
          "tool_calls",
        ),
      () =>
        completion(
          call("c2", "answer-azure-review-dto", '{"clause":"clause 4.2"}'),
          {
            usage: usageOf({
              prompt_tokens: 1100,
              completion_tokens: 10,
              prompt_tokens_details: { cached_tokens: 1000 },
            }),
          },
          "tool_calls",
        ),
    ]);
    app = await appWithKeys(AzureApplication, { processEnv: ENV, providerFetch: stub.fetch });

    const result = await execute(app, AzureStart, { text: "the lease" });

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(result.finish).toMatchObject({ name: nameOf(AzureFinish) });
    expect(result.output).toMatchObject({ clause: "clause 4.2" });
    expect(stub.seen[0]?.url).toBe(
      "https://res.openai.azure.com/openai/deployments/corp-gpt41/chat/completions?api-version=2025-04-01-preview",
    );
    expect(stub.seen[0]?.headers.authorization).toBe("Bearer msi-token");
    // one token for both calls
    expect(stub.tokens).toHaveLength(1);
    // call 1: 100 in, 20 out; call 2: 100 uncached + 1000 cached in, 10 out — at 2 / 8 / 0.5 per million
    const cost = (100 * 2 + 20 * 8) / 1e6 + (100 * 2 + 1000 * 0.5 + 10 * 8) / 1e6;
    expect(result.spend.totalUsd).toBeCloseTo(cost, 12);
  });

  it("a streamed answer survives Azure's prompt-filter chunk, reaches the caller token by token, and is charged the same", async () => {
    const stub = azure([
      () =>
        stream([
          FILTER_CHUNK,
          toolDelta(0, {
            id: "c1",
            type: "function",
            function: { name: "azure-clause-text-tool", arguments: "" },
          }),
          toolDelta(0, { function: { arguments: '{"number":"4.2"}' } }),
          finish("tool_calls"),
          usageChunk(usageOf({ prompt_tokens: 100, completion_tokens: 20 })),
        ]),
      () =>
        stream([
          FILTER_CHUNK,
          delta("The clause is"),
          delta(" 4.2."),
          finish(),
          usageChunk(
            usageOf({
              prompt_tokens: 1100,
              completion_tokens: 10,
              prompt_tokens_details: { cached_tokens: 1000 },
            }),
          ),
        ]),
    ]);
    app = await appWithKeys(AzureApplication, { processEnv: ENV, providerFetch: stub.fetch });
    const streamed: ExecutionStreamEvent[] = [];

    const result = await execute(
      app,
      ChatStart,
      { text: "the lease" },
      { onStream: (event) => streamed.push(event) },
    );

    expect(stub.seen.every((request) => request.body.stream === true)).toBe(true);
    const deltas = streamed.flatMap((event) =>
      event.kind === StreamEventKind.TextDelta ? [event.delta] : [],
    );
    expect(deltas.join("")).toBe("The clause is 4.2.");
    expect(result.output).toEqual({ text: "The clause is 4.2." });
    const cost = (100 * 2 + 20 * 8) / 1e6 + (100 * 2 + 1000 * 0.5 + 10 * 8) / 1e6;
    expect(result.spend.totalUsd).toBeCloseTo(cost, 12);
  });
});

describe("#1618 AC4: what agboss check asks of the environment", () => {
  it("AzureAuth.entraId() asks for the endpoint and the mapped deployment — and no key", async () => {
    const assembled = await applicationOf(AzureApplication, { withoutIdempotencyKeys: true });

    expect(referencedVariablesOf(assembled).map((found) => found.variable)).toEqual([
      "AZURE_OPENAI_ENDPOINT",
      "AZURE_DEPLOYMENT",
    ]);
    expect(unsetVariablesOf(assembled, ENV)).toEqual([]);
    expect(unsetVariablesOf(assembled, {}).map((found) => found.variable)).toEqual([
      "AZURE_OPENAI_ENDPOINT",
      "AZURE_DEPLOYMENT",
    ]);
  });
});
