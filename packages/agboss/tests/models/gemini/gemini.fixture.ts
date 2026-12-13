import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { secret } from "../../../src/environments/secret.js";
import { createProviderGateway, type DecidingGateway } from "../../../src/llm/gateway.js";
import { ModelFailure, ModelProvider, RetryPolicy } from "../../../src/models/index.js";
import { GeminiDriver, VertexGeminiDriver } from "../../../src/models/model-drivers.js";
import { ModelCost } from "../../../src/models/cost.js";
import { PromptCaching } from "../../../src/models/prompt-caching.js";
import { Reasoning } from "../../../src/models/reasoning.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import type { ProviderFetch } from "../../../src/models/resilient-fetch.js";
import type { ResolvedModelSettings } from "../../../src/config/types.js";
import type { Clock } from "../../../src/infrastructure/clock.js";
import { minutes, seconds, usd } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";

/** One RSA test key for every test of the Gemini driver: made once, never a real credential. */
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const TEST_CLIENT_EMAIL = "agboss-test@test-project.iam.gserviceaccount.com";
export const TOKEN_URL = "https://token.test/oauth2/token";
export const PUBLIC_KEY: KeyObject = pair.publicKey;
export const PRIVATE_PEM = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** The service-account JSON a Vertex provider's secret holds. */
export const serviceAccountJson = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "service_account",
    project_id: "test-project",
    private_key_id: "key-1",
    private_key: PRIVATE_PEM,
    client_email: TEST_CLIENT_EMAIL,
    token_uri: "https://oauth2.googleapis.com/token",
    ...extra,
  });

export const PRICES = {
  "gemini-2.5-flash": {
    inputPerMillion: usd(1),
    outputPerMillion: usd(4),
    cacheReadPerMillion: usd(0.25),
  },
};

const common = {
  timeout: seconds(30),
  maxStreamDuration: minutes(5),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  cost: ModelCost.fromPrices(PRICES),
};

@ModelProvider({
  ...common,
  name: "studio-provider",
  description: "Gemini on AI Studio",
  driver: GeminiDriver({ apiKey: secret("GEMINI_API_KEY") }),
})
export class StudioProvider {}

@ModelProvider({
  ...common,
  name: "retrying-provider",
  description: "Gemini on AI Studio, retried",
  driver: GeminiDriver({ apiKey: secret("GEMINI_API_KEY") }),
  retryPolicy: RetryPolicy.exponential({
    maxAttempts: 3,
    initialDelay: seconds(1),
    maxDelay: seconds(2),
    jitter: false,
    retryOn: [ModelFailure.RateLimited, ModelFailure.ServerError, ModelFailure.Timeout],
  }),
})
export class RetryingProvider {}

@ModelProvider({
  ...common,
  name: "vertex-provider",
  description: "Gemini on Vertex AI",
  driver: VertexGeminiDriver({
    project: "test-project",
    location: "us-central1",
    credentials: secret("VERTEX_CREDENTIALS"),
    tokenUrl: TOKEN_URL,
  }),
})
export class VertexProvider {}

@ModelProvider({
  ...common,
  name: "vertex-global-provider",
  description: "Gemini on Vertex AI, global",
  driver: VertexGeminiDriver({
    project: "test-project",
    location: "global",
    credentials: secret("VERTEX_CREDENTIALS"),
    tokenUrl: TOKEN_URL,
  }),
})
export class VertexGlobalProvider {}

export const ENV = { GEMINI_API_KEY: "studio-key-123", VERTEX_CREDENTIALS: serviceAccountJson() };

export const settingsOf = (
  modelProvider: string,
  extra: Partial<ResolvedModelSettings> = {},
): ResolvedModelSettings => ({
  model: "gemini-2.5-flash",
  temperature: 0.2,
  maxTokens: 500,
  modelProvider,
  price: PRICES["gemini-2.5-flash"],
  ...extra,
});

/** A provider gateway over the test providers, its fetch scripted. */
export function gatewayOn(
  send: ProviderFetch,
  clock?: Clock,
  env: NodeJS.ProcessEnv = ENV,
): DecidingGateway {
  return createProviderGateway(
    ModelProviderDirectory.of([
      StudioProvider,
      RetryingProvider,
      VertexProvider,
      VertexGlobalProvider,
    ]),
    { env, calls: instanceCalls(clock), send, ...(clock === undefined ? {} : { clock }) },
  );
}

/** `value`, or a failed test when it is absent: a plain narrowing for a test's own steps. */
export function present<T>(value: T | null | undefined, what = "a value"): T {
  if (value === undefined || value === null) throw new Error(`the test expected ${what}`);
  return value;
}

/** One request the scripted fetch got. */
export interface Seen {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown> | undefined;
  readonly raw: string;
  readonly method: string | undefined;
  /** Whether the request carried a `signal` option at all (one that is `undefined` is none). */
  readonly hasSignal: boolean;
}

/** What a scripted answer is: a JSON body, or SSE events, or any `Response`. */
export type Scripted = Response | (() => Response | Promise<Response>);

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** The events of a Gemini stream as a `text/event-stream` answer. */
export const sse = (events: readonly unknown[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/**
 * `response` as a new one with the same status, headers and body: a `clone()` is a tee, and cancelling
 * one branch (a retry drops the failed answer) never ends while the other is left unread.
 */
async function freshOf(response: Response): Promise<Response> {
  const { status, statusText, headers } = response;
  if (response.body === null) return new Response(null, { status, statusText, headers });
  return new Response(await response.clone().text(), { status, statusText, headers });
}

/** A fetch that answers `script[i]` to the i-th request (the last repeats), by URL when it is a function of it. */
export function scripted(
  script: readonly Scripted[] | ((url: string, index: number) => Scripted),
): { readonly fetch: ProviderFetch; readonly seen: Seen[] } {
  const seen: Seen[] = [];
  const send: ProviderFetch = async (input, init) => {
    const url = urlOf(input);
    const raw = typeof init?.body === "string" ? init.body : "";
    let body: Record<string, unknown> | undefined;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      body = undefined;
    }
    seen.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body,
      raw,
      method: init?.method,
      hasSignal: init !== undefined && "signal" in init,
    });
    const answer =
      typeof script === "function"
        ? script(url, seen.length - 1)
        : present(script[Math.min(seen.length - 1, script.length - 1)], "a scripted answer");
    return typeof answer === "function" ? await answer() : await freshOf(answer);
  };
  return { fetch: send, seen };
}

/** A token endpoint's answer. */
export const token = (value = "token-1", expiresIn = 3599): Response =>
  json({ access_token: value, expires_in: expiresIn, token_type: "Bearer" });

/** A `generateContent` answer: parts, a finish reason and a usage. */
export const answer = (
  parts: readonly unknown[],
  extra: Record<string, unknown> = {},
  usage: Record<string, number> = {
    promptTokenCount: 10,
    candidatesTokenCount: 5,
    totalTokenCount: 15,
  },
): Record<string, unknown> => ({
  candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }],
  usageMetadata: usage,
  modelVersion: "gemini-2.5-flash-002",
  responseId: "resp-1",
  ...extra,
});
