import { statusOfErrorType } from "../model-failure.js";
import { isRecord } from "./anthropic-types.js";

/**
 * An Anthropic error: the API's `{ type: "error", error: { type, message } }`, in an HTTP answer or as
 * an `error` event of a stream. It carries the HTTP status the type means, so what decides a fallback
 * (`isFailoverError`: 401/402/408/429/5xx, 403/404 only when the type names the provider) reads it.
 */

const MAX_MESSAGE = 500;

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
