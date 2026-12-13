import { isRecord } from "./anthropic-types.js";

/**
 * An Anthropic error: the API's `{ type: "error", error: { type, message } }`, in an HTTP answer or as
 * an `error` event of a stream. It carries the HTTP status the type means, so what decides a fallback
 * (`isFailoverError`: 401/402/408/429/5xx, 403/404 only when the type names the provider) reads it.
 */

/** The HTTP status each error type of the API means; an unknown type — `api_error` among them — is the server's (500). */
const STATUS_OF_TYPE: ReadonlyMap<unknown, number> = new Map([
  ["invalid_request_error", 400],
  ["authentication_error", 401],
  ["billing_error", 402],
  ["permission_error", 403],
  ["not_found_error", 404],
  ["request_too_large", 413],
  ["rate_limit_error", 429],
  ["timeout_error", 504],
  ["overloaded_error", 529],
]);

const SERVER_ERROR = 500;
const MAX_MESSAGE = 500;

/** The status an error type means. */
export const statusOfErrorType = (type: unknown): number =>
  STATUS_OF_TYPE.get(type) ?? SERVER_ERROR;

export class AnthropicError extends Error {
  override name = "AnthropicError";

  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message.slice(0, MAX_MESSAGE));
  }
}

/** The error of an `error` object (`{ type, message }`), whatever it holds. */
export function errorOfObject(error: unknown, status?: number): AnthropicError {
  const type = isRecord(error) && typeof error.type === "string" ? error.type : "api_error";
  const message =
    isRecord(error) && typeof error.message === "string" ? error.message : "the call failed";
  return new AnthropicError(status ?? statusOfErrorType(type), type, message);
}

/** The error a non-2xx answer is: its body's `error` when it has one, else its status. */
export async function errorOfResponse(response: Response): Promise<AnthropicError> {
  const body: unknown = await response.json().catch(() => undefined);
  const error = isRecord(body) ? body.error : undefined;
  return errorOfObject(
    error ?? { type: "api_error", message: `the API answered ${String(response.status)}` },
    response.status,
  );
}
