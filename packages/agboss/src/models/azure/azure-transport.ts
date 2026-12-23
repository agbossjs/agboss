import type { EntraTokenSource } from "../../cloud/azure-entra-auth.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { ANSWER_BYTES_AT_MOST } from "../resilient-fetch.js";
import { errorOfResponse, MOST_ANSWER_BYTES } from "./azure-errors.js";

/**
 * The headers as the platform takes them. A value it refuses (a line break) would be quoted in its error: the
 * refusal names none of them, and keeps no cause.
 */
function wireHeadersOf(headers: Readonly<Record<string, string>>): Headers {
  try {
    return new Headers(headers);
  } catch {
    throw new ConfigError.ModelProvider({
      message: "Azure OpenAI: a request header holds a character a header cannot carry",
    });
  }
}

/** What an Azure transport is made of: the connection's `fetch` and how a request is authenticated. */
export interface AzureTransportParts {
  readonly fetch: typeof fetch;
  /** The key of `AzureAuth.apiKey`, sent as `api-key`. */
  readonly apiKey?: string | undefined;
  /** The token source of `AzureAuth.entraId`, whose bearer is renewed single-flight. */
  readonly entra?: EntraTokenSource | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

const HTTP_UNAUTHORIZED = 401;

/**
 * Sends the requests of one Azure connection (#1618) through the provider's own `fetch` — its timeout,
 * retry policy, rate limit and breaker. An Entra bearer is read for each request; one the service refuses
 * (401) is dropped, a new one exchanged and the call made once more, while other calls in flight share that one exchange.
 */
export class AzureTransport {
  constructor(private readonly parts: AzureTransportParts) {}

  /** The answer to a JSON `POST`; a non-2xx answer is thrown as an `AzureError`. */
  async post(url: string, body: string, signal?: AbortSignal | null): Promise<Response> {
    const first = await this.#send(url, body, signal);
    if (first.response.ok) return first.response;
    if (
      first.response.status === HTTP_UNAUTHORIZED &&
      // Stryker disable next-line ConditionalExpression: equivalent: a request has a token exactly when it has a token source, so `first.token` below says the same (this one narrows `entra` for the call)
      this.parts.entra !== undefined &&
      // Stryker disable next-line ConditionalExpression: equivalent: the token is a string whenever the token source is there, and without a source `entra` above is false
      first.token !== undefined
    ) {
      this.parts.entra.rejected(first.token);
      const second = await this.#send(url, body, signal);
      if (second.response.ok) return second.response;
      throw await errorOfResponse(second.response);
    }
    throw await errorOfResponse(first.response);
  }

  async #send(
    url: string,
    body: string,
    signal: AbortSignal | null | undefined,
  ): Promise<{ response: Response; token: string | undefined }> {
    const { entra, apiKey } = this.parts;
    const token = entra === undefined ? undefined : await entra.token();
    const init: RequestInit & { readonly [ANSWER_BYTES_AT_MOST]: number } = {
      method: "POST",
      headers: wireHeadersOf({
        ...this.parts.headers,
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(apiKey === undefined ? {} : { "api-key": apiKey }),
      }),
      body,
      signal,
      // a key or a bearer goes where it was meant for, never on to another host
      redirect: "error",
      // the provider's fetch reads an answer, or a refusal's text, no further than the driver will
      [ANSWER_BYTES_AT_MOST]: MOST_ANSWER_BYTES,
    };
    const response = await this.parts.fetch(url, init);
    return { response, token };
  }
}
