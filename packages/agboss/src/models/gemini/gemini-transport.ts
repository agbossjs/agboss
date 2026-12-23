import { ConfigError } from "../../core/error-families/config-errors.js";
import { apiErrorOf, INVALID_KEY } from "./gemini-api.js";
import { modelIdOf } from "./gemini-capabilities.js";

/**
 * How a Gemini request is sent (#1518): the URL of a model's method under the endpoint, the headers of
 * the API's authentication, and the answer of a call the credential was refused for, asked again once.
 */

/** What authenticates a request: its headers, and what it does when the API refuses the credential. */
export interface GeminiAuth {
  /** The headers that carry the credential, and the credential itself, so a refusal can name what was sent. */
  readonly headers: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly credential: string;
  }>;
  /** Told the credential the API refused (401): a source of short-lived tokens drops it. Absent: a key is not renewed. */
  readonly refused?: (credential: string) => void;
  /** Told the key the API said is not valid, whatever the status (AI Studio's is a 400): its secret is fetched again (#1619). */
  readonly keyRefused?: (credential: string) => void;
}

/** The pieces of the endpoint and the connection a transport is made of. */
export interface GeminiTransportParts {
  readonly baseUrl: string;
  readonly fetch: typeof fetch;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly auth: GeminiAuth;
}

/** The methods of a model the drivers call: chat's two, and the embeddings drivers' (#1519) of AI Studio and Vertex AI. */
export type GeminiMethod =
  "generateContent" | "streamGenerateContent" | "batchEmbedContents" | "predict";

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The URL of `method` on `model`; a model name that is no plain id (a path, a query) is refused. */
export function methodUrlOf(baseUrl: string, model: string, method: GeminiMethod): string {
  const id = modelIdOf(model);
  if (!MODEL_ID.test(id))
    throw new ConfigError.ModelProvider({
      message: `the Gemini model name "${id.slice(0, 80)}" is not a model id`,
    });
  const url = `${baseUrl.replace(/\/$/, "")}/models/${id}:${method}`;
  return method === "streamGenerateContent" ? `${url}?alt=sse` : url;
}

export class GeminiTransport {
  constructor(private readonly parts: GeminiTransportParts) {}

  /** One POST of `body`; a 401 renews the credential and sends it once more, any other failure is thrown. */
  async post(
    model: string,
    method: GeminiMethod,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const url = methodUrlOf(this.parts.baseUrl, model, method);
    const text = JSON.stringify(body);
    const first = await this.#send(url, text, signal);
    if (first.response.status === 401 && this.parts.auth.refused !== undefined) {
      await first.response.body?.cancel();
      this.parts.auth.refused(first.credential);
      return this.#checked(await this.#send(url, text, signal));
    }
    return this.#checked(first);
  }

  async #send(
    url: string,
    body: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly response: Response; readonly credential: string }> {
    const { headers, credential } = await this.parts.auth.headers();
    const response = await this.parts.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.parts.headers, ...headers },
      body,
      ...(signal === undefined ? {} : { signal }),
    });
    return { response, credential };
  }

  async #checked(sent: {
    readonly response: Response;
    readonly credential: string;
  }): Promise<Response> {
    if (sent.response.ok) return sent.response;
    const error = await apiErrorOf(sent.response);
    if (error.code === INVALID_KEY) this.parts.auth.keyRefused?.(sent.credential);
    throw error;
  }
}
