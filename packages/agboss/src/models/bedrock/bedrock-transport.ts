import type { AwsCredentialSource } from "../../cloud/aws-credentials.js";
import { signAwsRequest } from "../../cloud/aws-sigv4.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { systemClock, type Clock } from "../../infrastructure/clock.js";
import { errorOfResponse, isExpiredToken } from "./bedrock-errors.js";

/**
 * The headers as the platform takes them. A value it refuses (a line break) would be quoted in its error: the
 * refusal names none of them, and keeps no cause.
 */
function wireHeadersOf(headers: Readonly<Record<string, string>>): Headers {
  try {
    return new Headers(headers);
  } catch {
    throw new ConfigError.ModelProvider({
      message: "Bedrock: a request header holds a character a header cannot carry",
    });
  }
}

/** What a Bedrock transport is made of. */
export interface BedrockTransportParts {
  readonly baseUrl: string;
  readonly region: string;
  readonly fetch: typeof fetch;
  readonly source: AwsCredentialSource;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly clock?: Clock | undefined;
}

/** One request to a model of the runtime API. */
export interface ModelRequest {
  readonly model: string;
  readonly operation: "converse" | "converse-stream" | "invoke";
  readonly body: string;
  readonly signal?: AbortSignal | null | undefined;
}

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
    const first = await this.#send(request);
    if (first.response.ok) return first.response;
    const error = await errorOfResponse(first.response);
    if (!isExpiredToken(error)) throw error;
    this.#parts.source.rejected(first.accessKeyId);
    const second = await this.#send(request);
    if (second.response.ok) return second.response;
    throw await errorOfResponse(second.response);
  }

  async #send(request: ModelRequest): Promise<{ response: Response; accessKeyId: string }> {
    const { baseUrl, region, source } = this.#parts;
    const base = new URL(baseUrl);
    // a dot segment would be resolved away: the request would reach another path than the model's
    if (request.model === "." || request.model === "..")
      throw new ConfigError.ModelProvider({
        message: `Bedrock: "${request.model}" is no model id`,
      });
    const path = `${base.pathname.replace(/\/$/, "")}/model/${encodeURIComponent(request.model)}/${request.operation}`;
    const credentials = await source.credentials();
    const headers: Record<string, string> = {
      ...this.#parts.headers,
      "content-type": "application/json",
      accept:
        request.operation === "converse-stream"
          ? "application/vnd.amazon.eventstream"
          : "application/json",
    };
    const signed = signAwsRequest(
      {
        method: "POST",
        host: base.host,
        path,
        headers,
        body: request.body,
        service: "bedrock",
        region,
        now: this.#clock.now(),
      },
      credentials,
    );
    const response = await this.#parts.fetch(`${base.origin}${path}`, {
      method: "POST",
      headers: wireHeadersOf({ ...headers, ...signed }),
      body: request.body,
      signal: request.signal,
      // a signed request goes where it was signed for, never on to another host
      redirect: "error",
    });
    return { response, accessKeyId: credentials.accessKeyId };
  }
}
