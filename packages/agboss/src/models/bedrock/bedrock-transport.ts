import type { AwsCredentialSource } from "../../cloud/aws-credentials.js";
import { signAwsRequest } from "../../cloud/aws-sigv4.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { systemClock, type Clock } from "../../infrastructure/clock.js";
import {
  ANSWER_BYTES_AT_MOST,
  HEADERS_PER_ATTEMPT,
  RENEWED_ON_TYPE,
  type PerAttemptRequestInit,
} from "../resilient-fetch.js";
import { tokensSentOf } from "../secret-refusals.js";
import { wireHeadersOf } from "../wire-headers.js";
import { eventsOf, type ConverseEvent } from "./bedrock-frames.js";
import { errorOfResponse, isExpiredToken, MOST_ANSWER_BYTES } from "./bedrock-errors.js";

/** Headers with their names lowercased: one header per name, the later of a clash of case kept. */
const lowercased = (headers: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

/** What a Bedrock transport is made of. */
export interface BedrockTransportParts {
  readonly baseUrl: string;
  readonly region: string;
  readonly fetch: typeof fetch;
  readonly source: AwsCredentialSource;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** What the driver's secrets hold now, the ones of its headers too. */
  readonly secretValues?: (() => readonly string[]) | undefined;
  readonly clock?: Clock | undefined;
}

/** One request to a model of the runtime API. */
export interface ModelRequest {
  readonly model: string;
  readonly operation: "converse" | "converse-stream" | "invoke";
  readonly body: string;
  readonly signal?: AbortSignal | null | undefined;
}

/** An answer, and what its request — the last attempt — was made of. */
interface Sent {
  readonly response: Response;
  readonly accessKeyId: string;
  readonly secrets: readonly string[];
}

/** The headers of a request, and what they were made of. */
type Signed = Omit<Sent, "response"> & { readonly headers: Headers };

/**
 * Signs and sends the requests of one Bedrock connection (#1618): each with SigV4 (service `bedrock`) over
 * the keys of the connection's credential source, through the provider's own `fetch` — its timeout,
 * retry policy, rate limit and breaker. The model's id is one path segment, its ARN colons and slashes
 * encoded (`arn%3Aaws…%2Fabc`). Keys the service says are expired are renewed and the call is made once more.
 */
export class BedrockTransport {
  readonly #parts: BedrockTransportParts;
  readonly #clock: Clock;

  constructor(parts: BedrockTransportParts) {
    this.#parts = parts;
    this.#clock = parts.clock ?? systemClock;
  }

  /** The answer to `request`; a non-2xx answer is thrown as a `BedrockError`. */
  async post(request: ModelRequest): Promise<Response> {
    return (await this.#answered(request)).response;
  }

  /** The events a streamed answer to `request` brings; an error it tells comes without what the request carried. */
  async *events(request: Omit<ModelRequest, "operation">): AsyncGenerator<ConverseEvent, void> {
    const sent = await this.#answered({ ...request, operation: "converse-stream" });
    yield* eventsOf(sent.response, sent.secrets);
  }

  async #answered(request: ModelRequest): Promise<Sent> {
    const first = await this.#send(request, true);
    if (first.response.ok) return first;
    const error = await errorOfResponse(first.response);
    if (!isExpiredToken(error.type)) throw error;
    this.#parts.source.rejected(first.accessKeyId);
    const second = await this.#send(request, false);
    if (second.response.ok) return second;
    throw await errorOfResponse(second.response);
  }

  async #send(request: ModelRequest, renewable: boolean): Promise<Sent> {
    const base = new URL(this.#parts.baseUrl);
    // a dot segment would be resolved away: the request would reach another path than the model's
    if (request.model === "." || request.model === "..")
      throw new ConfigError.ModelProvider({
        message: `Bedrock: "${request.model}" is no model id`,
      });
    const path = `${base.pathname.replace(/\/$/, "")}/model/${encodeURIComponent(request.model)}/${request.operation}`;
    // signed now, and again before each attempt of the provider's fetch: a retry, or a wait in the rate limit's
    // queue, never sends a signature that has aged, nor keys that have expired since
    const first = await this.#signed(request, base, path);
    // the last attempt's: its keys are the ones a refusal of expired keys names
    let { accessKeyId, secrets } = first;
    const init: PerAttemptRequestInit = {
      method: "POST",
      headers: first.headers,
      body: request.body,
      signal: request.signal,
      // a signed request goes where it was signed for, never on to another host
      redirect: "error",
      // the provider's fetch reads an answer, or a refusal's text, no further than the driver will
      [ANSWER_BYTES_AT_MOST]: MOST_ANSWER_BYTES,
      // expired keys are answered here, by new ones: the first refusal is not the provider's failure yet
      ...(renewable ? { [RENEWED_ON_TYPE]: isExpiredToken } : {}),
      [HEADERS_PER_ATTEMPT]: async () => {
        const again = await this.#signed(request, base, path);
        ({ accessKeyId, secrets } = again);
        return again.headers;
      },
    };
    const response = await this.#parts.fetch(`${base.origin}${path}`, init);
    return { response, accessKeyId, secrets };
  }

  /**
   * The headers of `request` as they go on the wire, signed now with the source's keys, those keys' id and every secret in them. What
   * is signed is what is sent: one header per name (the driver's win a clash of case), values as the platform sends
   * them.
   */
  async #signed(request: ModelRequest, base: URL, path: string): Promise<Signed> {
    const credentials = await this.#parts.source.credentials();
    const wire = wireHeadersOf(
      {
        ...lowercased(this.#parts.headers ?? {}),
        "content-type": "application/json",
        accept:
          request.operation === "converse-stream"
            ? "application/vnd.amazon.eventstream"
            : "application/json",
      },
      "Bedrock",
    );
    const signature = signAwsRequest(
      {
        method: "POST",
        host: base.host,
        path,
        headers: Object.fromEntries(wire),
        body: request.body,
        service: "bedrock",
        region: this.#parts.region,
        now: this.#clock.now(),
      },
      credentials,
    );
    for (const [name, value] of Object.entries(signature)) wire.set(name, value);
    const { accessKeyId, secretAccessKey } = credentials;
    // read in one turn with the headers: the values this attempt carries
    const secrets = [accessKeyId, secretAccessKey, ...(this.#parts.secretValues?.() ?? [])];
    return {
      headers: wire,
      accessKeyId,
      secrets: [...secrets, ...tokensSentOf({ headers: wire })],
    };
  }
}
